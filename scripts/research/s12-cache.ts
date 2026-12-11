// S12 alarm üreticisi için davranışı değiştirmeyen önbellek (ön kayıt §2.1 "Hız"). Uygulama koduna dokunmaz: yalnızca
// oynatmanın bellek içi DB nesnesinin prepare/exec'ini sarar. Üç parça:
//  1) Deyim önbelleği: aynı SQL metni bir kez derlenir. Her prepare çağrısı kendi sarmalayıcısını alır; sarmalayıcı kendi
//     setReturnArrays bayrağını her çağrıdan önce gerçek deyime yazar (paylaşılan deyimin durumu sızmaz). Uygulama yolunda
//     bir deyim, kendi iterate döngüsü içinde aynı SQL'i yeniden çalıştırmaz.
//  2) Sonuç önbelleği: yalnızca profiles ya da deep_extremes tablosunu okuyan SELECT'lerin all() sonucu (SQL + argümanlar),
//     o tabloya her yazımda (INSERT/UPDATE/DELETE deyiminin run()'ı) ve her ROLLBACK'te geçersizlenir. Çağıranlar satırları
//     yalnızca okuyup yeni nesnelere eşler (toProfileRow, listExtremes); dizi değiştirilmez.
//  3) 1m ayna: candles_1m'e yazılan satırların JS kopyası (sembol başına, ts artan). queryTfCandles/getCandles SQL'inin
//     setReturnArrays(true) ile iterate'i (atr1hAt'in 101 saatlik taraması) aynadan, SQLite'ın döndüreceği aynı dizilerle
//     karşılanır. Aynanın tam olduğu an (complete-from) bilinmiyorsa ya da yazım sırası artan değilse gerçek DB'ye düşülür.
//  4) Kapanmış aralık: ohlcRange deyiminin (tf.ts) get() sonucu, aralık en az 1 saatse ve sonu (t) o sembolün son yazılan
//     mumunun kapanışını geçmiyorsa saklanır. candles_1m'e yalnızca daha yeni ts eklendiği sürece (aynada sıra bozulmadıysa)
//     [f, t) satırları bir daha değişmez; önceki gün/hafta/ay aralıkları her dakika yeniden taranmaz.
// Kanıt: önbellekli ve önbelleksiz yolların alarm listeleri birebir aynı olmalı (test/research/s12.test.ts, s12-alerts.ts cache-check,
// ve §2.3(a)'da aday önbellekli koşturulur; kaynak replaySignals önbelleksizdir).
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import { HOUR_MS } from './data.ts'

type Row = [ts: number, o: number, h: number, l: number, c: number, vc: number, vq: number, tb: number | null, tc: number | null]

/** Aynada tutulan geçmiş (atr1hAt 101 saat + pay); daha eskisi istenirse DB'ye düşülür. */
const MIRROR_KEEP_MS = 200 * HOUR_MS
const CACHED_TABLES = ['profiles', 'deep_extremes'] as const
const RESULT_CAP = 5000

const norm = (sql: string): string => sql.replace(/\s+/g, ' ').trim()
const CANDLE_SELECT = 'SELECT ts, o, h, l, c, vol_coin, vol_quote, taker_buy_coin, taker_coverage FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts'
const isOhlcRange = (n: string): boolean =>
  n.includes('MAX(h) AS h, MIN(l) AS l,') && n.includes('SUM(vol_coin) AS volCoin, COUNT(*) AS n') && n.endsWith('FROM candles_1m WHERE symbol = @s AND ts >= @f AND ts < @t')
const CANDLE_UPSERT_HEAD = 'INSERT INTO candles_1m (symbol, ts, o, h, l, c, vol_coin, vol_quote, taker_buy_coin, taker_coverage) VALUES'

/** Yalnızca CACHED_TABLES'tan birini okuyan SELECT ise o tablo; değilse null. */
function cachedTableOf(n: string): string | null {
  if (!n.startsWith('SELECT ')) return null
  const froms = [...n.matchAll(/\b(?:FROM|JOIN)\s+([a-z_0-9]+)/gi)].map((m) => m[1])
  if (froms.length !== 1) return null
  return (CACHED_TABLES as readonly string[]).includes(froms[0]) ? froms[0] : null
}

/** Yazım deyimiyse etkilediği önbellekli tablolar. */
function writtenTables(n: string): string[] {
  if (!/^(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(n)) return []
  return CACHED_TABLES.filter((t) => new RegExp(`\\b${t}\\b`).test(n))
}

export interface ReplayCacheStats { stmtHits: number; resultHits: number; mirrorHits: number; mirrorMisses: number; rangeHits: number }

/**
 * db boş bir oynatma DB'si olmalı (candles_1m'de satır yok): ayna ilk yazımdan itibaren tamdır.
 * İstatistik nesnesini döndürür.
 */
export function installReplayCache(db: DatabaseSync): ReplayCacheStats {
  const n0 = (db.prepare('SELECT COUNT(*) AS n FROM candles_1m').get() as { n: number }).n
  if (n0 !== 0) throw new Error('installReplayCache: candles_1m boş olmalı')
  const origPrepare = db.prepare.bind(db)
  const origExec = db.exec.bind(db)
  const stats: ReplayCacheStats = { stmtHits: 0, resultHits: 0, mirrorHits: 0, mirrorMisses: 0, rangeHits: 0 }
  const ranges = new Map<string, unknown>()
  const stmts = new Map<string, StatementSync>()
  const version = new Map<string, number>(CACHED_TABLES.map((t) => [t, 0]))
  // Tablo başına sonuçlar; yazımda o tablonun hepsi atılır (eskimiş). Dakikaya bağlı argümanlı anahtarlar (yaş sınırı) birikmesin diye
  // tablo başına en çok RESULT_CAP girdi tutulur, aşılınca boşaltılır (yalnızca hız etkilenir).
  const results = new Map<string, Map<string, { ver: number; rows: unknown[] }>>(CACHED_TABLES.map((t) => [t, new Map()]))
  // Ayna: sembol başına satırlar ve aynanın tam olduğu ilk ts (bundan eski satırlar atıldı).
  const mirror = new Map<string, { rows: Row[]; completeFrom: number; broken: boolean }>()

  const bump = (tables: string[]): void => {
    for (const t of tables) {
      version.set(t, (version.get(t) ?? 0) + 1)
      results.get(t)?.clear()
    }
  }
  ;(db as unknown as { exec: (sql: string) => void }).exec = (sql: string): void => {
    origExec(sql)
    if (/^\s*ROLLBACK\b/i.test(sql)) bump([...CACHED_TABLES])
  }

  const lowerIdx = (rows: Row[], ts: number): number => {
    let lo = 0, hi = rows.length
    while (lo < hi) {
      const m = (lo + hi) >> 1
      if (rows[m][0] < ts) lo = m + 1
      else hi = m
    }
    return lo
  }

  ;(db as unknown as { prepare: (sql: string) => StatementSync }).prepare = (sql: string): StatementSync => {
    let real = stmts.get(sql)
    if (real) stats.stmtHits++
    else { real = origPrepare(sql); stmts.set(sql, real) }
    const st = real
    const n = norm(sql)
    const table = cachedTableOf(n)
    const writes = writtenTables(n)
    const isCandleSelect = n === CANDLE_SELECT
    const isCandleUpsert = n.startsWith(CANDLE_UPSERT_HEAD)
    const isRange = isOhlcRange(n)
    let arrays = false
    const prep = (): StatementSync => { st.setReturnArrays(arrays); return st }
    return {
      setReturnArrays: (v: boolean) => { arrays = v },
      get: (...args: SQLInputValue[]) => {
        if (isRange) {
          const a = args[0] as unknown as { s: string; f: number; t: number }
          const m = mirror.get(a.s)
          const last = m && m.rows.length > 0 ? m.rows[m.rows.length - 1][0] : -Infinity
          if (m && !m.broken && a.t - a.f >= HOUR_MS && a.t <= last + 60_000) {
            const key = `${a.s}|${a.f}|${a.t}`
            if (ranges.has(key)) { stats.rangeHits++; return ranges.get(key) }
            const v = prep().get(...(args as []))
            ranges.set(key, v)
            return v
          }
        }
        return prep().get(...(args as []))
      },
      run: (...args: SQLInputValue[]) => {
        const r = prep().run(...(args as []))
        if (writes.length > 0) bump(writes)
        if (isCandleUpsert) {
          const [symbol, ts, o, h, l, c, vc, vq, tb, tc] = args as [string, number, number, number, number, number, number, number, number | null, number | null]
          let m = mirror.get(symbol)
          if (!m) { m = { rows: [], completeFrom: -Infinity, broken: false }; mirror.set(symbol, m) }
          const last = m.rows[m.rows.length - 1]
          if (last && ts <= last[0]) m.broken = true // sıra dışı/yeniden yazım: ayna bir daha kullanılmaz
          else {
            m.rows.push([ts, o, h, l, c, vc, vq, tb ?? null, tc ?? null])
            if (m.rows.length > 2 * (MIRROR_KEEP_MS / 60_000)) {
              const cut = lowerIdx(m.rows, ts - MIRROR_KEEP_MS)
              m.rows = m.rows.slice(cut)
              m.completeFrom = m.rows[0][0]
            }
          }
        }
        return r
      },
      all: (...args: SQLInputValue[]) => {
        if (table === null) return prep().all(...(args as []))
        const key = `${arrays ? 1 : 0}|${sql}|${JSON.stringify(args)}`
        const ver = version.get(table) as number
        const res = results.get(table) as Map<string, { ver: number; rows: unknown[] }>
        const hit = res.get(key)
        if (hit && hit.ver === ver) { stats.resultHits++; return hit.rows }
        const rows = prep().all(...(args as []))
        if (res.size >= RESULT_CAP) res.clear()
        res.set(key, { ver, rows })
        return rows
      },
      iterate: (...args: SQLInputValue[]) => {
        if (isCandleSelect && arrays) {
          const [symbol, from, to] = args as [string, number, number]
          const m = mirror.get(symbol)
          if (m && !m.broken && from >= m.completeFrom) {
            stats.mirrorHits++
            const i0 = lowerIdx(m.rows, from), i1 = lowerIdx(m.rows, to)
            return m.rows.slice(i0, i1).map((r) => [...r])[Symbol.iterator]()
          }
          stats.mirrorMisses++
        }
        return prep().iterate(...(args as []))
      },
    } as unknown as StatementSync
  }
  return stats
}
