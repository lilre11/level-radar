// Kullanım: npm run check:profile -- --days 3
// Hacim profilini (gün oturumu) yerel 1m mumlardan (mevcut yöntem: mum hacmi [l,h] satırlarına eşit dağılır) ve OKX'in
// 1 sn mumlarından (her saniyenin hacmi VWAP = volCcyQuote/volCcy fiyatındaki tek satıra) kurup POC/VAH/VAL farkını
// satır cinsinden gösterir. Aşama 1 ön koşulu (b): herhangi bir günde POC farkı > 2 satırsa çıkış kodu 1.
// DB_PATH kaynağını SALT OKUNUR açar (hiçbir şey yazılmaz); ağ yalnızca OKX herkese açık REST.
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { firstCandleTs, getCandles, lastCandleTs } from '../src/server/db/candles.ts'
import { kvGet } from '../src/server/db/kv.ts'
import { parseCandleRow } from '../src/server/feeds/okx/normalize.ts'
import { OkxRest, fetchInstrument } from '../src/server/feeds/okx/rest.ts'
import { buildProfile, rowSizeFor } from '../src/server/market/profile.ts'
import type { Profile } from '../src/server/market/profile.ts'
import { DAY, MIN, tfStart } from '../src/shared/time.ts'
import type { Candle, InstrumentInfo } from '../src/shared/types.ts'

/** POC farkı bunu aşarsa yöntem gözden geçirilmeli. */
export const MAX_POC_ROWS = 2

export interface ProfileDiff { poc: number; vah: number; val: number }

/** İki profilin POC/VAH/VAL farkı, `rowSize` satırı cinsinden (mutlak, yuvarlanmış). */
export function compareProfiles(a: Profile, b: Profile): ProfileDiff {
  const rows = (x: number, y: number) => Math.round(Math.abs(x - y) / a.rowSize)
  return { poc: rows(a.poc, b.poc), vah: rows(a.vah, b.vah), val: rows(a.val, b.val) }
}

/** 1 sn mumlarından profil: her saniyenin hacmi tek fiyata (VWAP = volQuote/volCoin) konur. */
export function profileFromSeconds(seconds: Candle[], rowSize: number): Profile | null {
  const pts = seconds.filter(k => k.volCoin > 0).map(k => {
    const p = k.volQuote / k.volCoin
    return { ...k, o: p, h: p, l: p, c: p }
  })
  return buildProfile(pts, rowSize)
}

/** [fromTs, toTs) aralığının onaylı 1 sn mumları (eskiden yeniye); `after` sayfalaması, tek istekte en çok 300. */
export async function fetchSeconds(
  rest: OkxRest, instId: string, fromTs: number, toTs: number, onPage?: (cursor: number) => void,
): Promise<Candle[]> {
  const out: Candle[] = []
  let cursor = toTs
  while (cursor > fromTs) {
    const rows = await rest.get<string[]>('/api/v5/market/history-candles', { instId, bar: '1s', limit: 300, after: cursor })
    if (rows.length === 0) break
    const parsed = rows.map(parseCandleRow)
    const oldest = Math.min(...parsed.map(p => p.candle.ts))
    if (oldest >= cursor) break // imleç ilerlemedi
    for (const p of parsed) if (p.confirm && p.candle.ts >= fromTs && p.candle.ts < toTs) out.push(p.candle)
    cursor = oldest
    onPage?.(cursor)
  }
  return out.sort((a, b) => a.ts - b.ts)
}

export interface DayRow {
  symbol: string
  day: number
  rowSize: number
  minutes: number
  seconds: number
  /** 1m / 1 sn toplam coin hacmi oranı (sağlama: ~1 olmalı). */
  volRatio: number
  poc1m: number
  poc1s: number
  diff: ProfileDiff
}

/** Tek sembol-gün için iki profili kurup karşılaştırır; veri yoksa null. */
export async function checkDay(
  db: DatabaseSync, rest: OkxRest, inst: InstrumentInfo, day: number, onPage?: (cursor: number) => void,
): Promise<DayRow | null> {
  const minutes = getCandles(db, inst.instId, day, day + DAY)
  if (minutes.length === 0) return null
  const rowSize = rowSizeFor(minutes[0]!.o, inst.tickSz) // npoc.ts ile aynı: oturum açılışından
  const p1m = buildProfile(minutes, rowSize)
  const seconds = await fetchSeconds(rest, inst.instId, day, day + DAY, onPage)
  const p1s = profileFromSeconds(seconds, rowSize)
  if (!p1m || !p1s) return null
  return {
    symbol: inst.instId, day, rowSize, minutes: minutes.length, seconds: seconds.length,
    volRatio: p1m.totalVol / p1s.totalVol, poc1m: p1m.poc, poc1s: p1s.poc, diff: compareProfiles(p1m, p1s),
  }
}

export function formatRow(r: DayRow): string {
  return [
    r.symbol.padEnd(15), new Date(r.day).toISOString().slice(0, 10), String(r.rowSize).padStart(7),
    String(r.minutes).padStart(7), String(r.seconds).padStart(8), r.volRatio.toFixed(4).padStart(8),
    String(r.poc1m).padStart(10), String(r.poc1s).padStart(10),
    String(r.diff.poc).padStart(5), String(r.diff.vah).padStart(5), String(r.diff.val).padStart(5),
  ].join('  ')
}

export const HEADER = 'sembol           gün         satır  1m adet  1s adet  hacim 1m/1s     POC 1m     POC 1s  POC Δ  VAH Δ  VAL Δ'

function numArg(args: string[], name: string, fallback: number): number {
  const i = args.indexOf(name)
  if (i < 0) return fallback
  const v = Number(args[i + 1])
  if (!Number.isInteger(v) || v <= 0) throw new Error(`${name} pozitif bir tam sayı olmalı`)
  return v
}

async function main(): Promise<void> {
  const days = numArg(process.argv.slice(2), '--days', 3)
  const dbPath = process.env.DB_PATH ?? 'data/radar.db'
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rest = new OkxRest()
    const cached = kvGet<InstrumentInfo[]>(db, 'instruments') ?? []
    const rows: DayRow[] = []
    console.log(`kaynak: ${dbPath} (salt okunur)  son ${days} tam UTC günü`)
    console.log(HEADER)
    for (const id of ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']) {
      const inst = cached.find(i => i.instId === id) ?? await fetchInstrument(rest, id)
      const first = firstCandleTs(db, id)
      const last = lastCandleTs(db, id)
      if (first === null || last === null) { console.log(`${id}: yerel 1m mum yok`); continue }
      // Yalnızca 1m verisinin tamamen kapsadığı UTC günleri; bugün (bitmemiş) hariç.
      const lastFullDay = tfStart(last + MIN, '1d') - DAY
      let printedAt = 0
      for (let d = days - 1; d >= 0; d--) {
        const day = lastFullDay - d * DAY
        if (day < first) { console.log(`${id}: ${new Date(day).toISOString().slice(0, 10)} için 1m verisi yok, atlandı`); continue }
        const row = await checkDay(db, rest, inst, day, cursor => {
          if (Date.now() - printedAt < 15_000) return
          printedAt = Date.now()
          console.error(`  ${id} ${new Date(day).toISOString().slice(0, 10)}: ${(((day + DAY - cursor) / DAY) * 100).toFixed(0)}%`)
        })
        if (!row) { console.log(`${id}: ${new Date(day).toISOString().slice(0, 10)} için profil kurulamadı`); continue }
        rows.push(row)
        console.log(formatRow(row))
      }
    }
    const bad = rows.filter(r => r.diff.poc > MAX_POC_ROWS)
    if (bad.length > 0) {
      console.log(`\nPOC farkı > ${MAX_POC_ROWS} satır: ${bad.map(r => `${r.symbol} ${new Date(r.day).toISOString().slice(0, 10)} (${r.diff.poc})`).join(', ')}`)
      console.log('yöntem gözden geçirilmeli')
      process.exitCode = 1
    } else {
      console.log(`\ntüm günlerde POC farkı <= ${MAX_POC_ROWS} satır (${rows.length} sembol-gün)`)
    }
  } finally {
    db.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
