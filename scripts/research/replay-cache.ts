// Behaviour-preserving cache for the S15 alert generator (adaptation of S12's s12-cache.ts to the current app).
// Does not touch application code: it only wraps prepare/exec of the replay's in-memory DB object. Three parts:
//  1) Statement cache: the same SQL text is compiled once. Each prepare call gets its own wrapper; the wrapper writes its
//     own setReturnArrays flag to the real statement before every call. On the application path, a statement does not
//     re-run the same SQL inside its own iterate loop.
//  2) Result cache: the all() result (SQL + arguments) of SELECTs that read only the profiles or deep_extremes table is
//     invalidated on every write to that table (the run() of an INSERT/UPDATE/DELETE statement) and on every ROLLBACK.
//     Callers only read the rows and map them to new objects; the array is never modified.
//  3) 1m mirror: a JS copy of the rows written to candles_1m (per symbol, ts ascending). The iterate of the queryTfCandles
//     SQL with setReturnArrays(true) (atr1hAt's 101-hour scan) is served from the mirror, with the same arrays SQLite
//     would return. If the point where the mirror is complete (completeFrom) is unknown, or the write order is not
//     ascending, it falls back to the real DB.
//  4) Closed range: the get() result of the ohlcRange statement is stored if the range is at least 1 hour and its end (t)
//     does not pass the close of that symbol's last written candle.
// Proof: the alert lists of the cached and uncached paths must be identical (s15.ts cache-check).
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import { HOUR, MIN } from '../../src/shared/time.ts'

type Row = [ts: number, o: number, h: number, l: number, c: number, vc: number, vq: number, tb: number | null, tc: number | null]

/** History kept in the mirror (atr1hAt 101 hours + margin); if anything older is requested, it falls back to the DB. */
const MIRROR_KEEP_MS = 200 * HOUR
const CACHED_TABLES = ['profiles', 'deep_extremes'] as const
const RESULT_CAP = 5000

const norm = (sql: string): string => sql.replace(/\s+/g, ' ').trim()
const CANDLE_SELECT = 'SELECT ts, o, h, l, c, vol_coin, vol_quote, taker_buy_coin, taker_coverage FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts'
const isOhlcRange = (n: string): boolean =>
  n.includes('MAX(h) AS h, MIN(l) AS l,') && n.includes('SUM(vol_coin) AS volCoin, COUNT(*) AS n') && n.endsWith('FROM candles_1m WHERE symbol = @s AND ts >= @f AND ts < @t')
const CANDLE_UPSERT_HEAD = 'INSERT INTO candles_1m (symbol, ts, o, h, l, c, vol_coin, vol_quote, taker_buy_coin, taker_coverage) VALUES'

/** The table if this is a SELECT reading only one of CACHED_TABLES; otherwise null. */
function cachedTableOf(n: string): string | null {
  if (!n.startsWith('SELECT ')) return null
  const froms = [...n.matchAll(/\b(?:FROM|JOIN)\s+([a-z_0-9]+)/gi)].map((m) => m[1])
  if (froms.length !== 1) return null
  return (CACHED_TABLES as readonly string[]).includes(froms[0]!) ? froms[0]! : null
}

/** The cached tables affected, if this is a write statement. */
function writtenTables(n: string): string[] {
  if (!/^(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(n)) return []
  return CACHED_TABLES.filter((t) => new RegExp(`\\b${t}\\b`).test(n))
}

export interface ReplayCacheStats { stmtHits: number; resultHits: number; mirrorHits: number; mirrorMisses: number; rangeHits: number }

/**
 * db must be an empty replay DB (no rows in candles_1m): the mirror is complete from the first write.
 * Returns the stats object.
 */
export function installReplayCache(db: DatabaseSync): ReplayCacheStats {
  const n0 = (db.prepare('SELECT COUNT(*) AS n FROM candles_1m').get() as { n: number }).n
  if (n0 !== 0) throw new Error('installReplayCache: candles_1m must be empty')
  const origPrepare = db.prepare.bind(db)
  const origExec = db.exec.bind(db)
  const stats: ReplayCacheStats = { stmtHits: 0, resultHits: 0, mirrorHits: 0, mirrorMisses: 0, rangeHits: 0 }
  const ranges = new Map<string, unknown>()
  const stmts = new Map<string, StatementSync>()
  const version = new Map<string, number>(CACHED_TABLES.map((t) => [t, 0]))
  const results = new Map<string, Map<string, { ver: number; rows: unknown[] }>>(CACHED_TABLES.map((t) => [t, new Map()]))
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
      if (rows[m]![0] < ts) lo = m + 1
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
          const last = m && m.rows.length > 0 ? m.rows[m.rows.length - 1]![0] : -Infinity
          if (m && !m.broken && a.t - a.f >= HOUR && a.t <= last + MIN) {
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
          if (last && ts <= last[0]) m.broken = true // out-of-order/rewrite: the mirror is never used again
          else {
            m.rows.push([ts, o, h, l, c, vc, vq, tb ?? null, tc ?? null])
            if (m.rows.length > 2 * (MIRROR_KEEP_MS / MIN)) {
              const cut = lowerIdx(m.rows, ts - MIRROR_KEEP_MS)
              m.rows = m.rows.slice(cut)
              m.completeFrom = m.rows[0]![0]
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
