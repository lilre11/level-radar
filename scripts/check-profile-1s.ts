// Usage: npm run check:profile -- --days 3
// Builds the volume profile (day session) from local 1m candles (current method: candle volume is spread evenly over
// the [l,h] rows) and from OKX's 1 s candles (each second's volume goes to the single row at its VWAP price =
// volCcyQuote/volCcy) and shows the POC/VAH/VAL difference in rows. Phase 1 precondition (b): exit code 1 if the POC
// difference exceeds 2 rows on any day.
// Opens the DB_PATH source READ-ONLY (nothing is written); the only network use is OKX's public REST.
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { firstCandleTs, getCandles, lastCandleTs } from '../src/server/db/candles.ts'
import { kvGet } from '../src/server/db/kv.ts'
import { OkxRest, fetchInstrument } from '../src/server/feeds/okx/rest.ts'
import { fetchSeconds } from '../src/server/feeds/okx/seconds.ts'
import { buildProfile, profileFromSeconds, rowSizeFor } from '../src/server/market/profile.ts'
import type { Profile } from '../src/server/market/profile.ts'
import { DAY, MIN, tfStart } from '../src/shared/time.ts'
import type { InstrumentInfo } from '../src/shared/types.ts'

/** If the POC difference exceeds this, the method should be reviewed. */
export const MAX_POC_ROWS = 2

export interface ProfileDiff { poc: number; vah: number; val: number }

/** POC/VAH/VAL difference of two profiles, in `rowSize` rows (absolute, rounded). */
export function compareProfiles(a: Profile, b: Profile): ProfileDiff {
  const rows = (x: number, y: number) => Math.round(Math.abs(x - y) / a.rowSize)
  return { poc: rows(a.poc, b.poc), vah: rows(a.vah, b.vah), val: rows(a.val, b.val) }
}

export interface DayRow {
  symbol: string
  day: number
  rowSize: number
  minutes: number
  seconds: number
  /** Ratio of total coin volume, 1m / 1 s (sanity check: should be ~1). */
  volRatio: number
  poc1m: number
  poc1s: number
  diff: ProfileDiff
}

/** Builds and compares both profiles for a single symbol-day; null if there is no data. */
export async function checkDay(
  db: DatabaseSync, rest: OkxRest, inst: InstrumentInfo, day: number, onPage?: (cursor: number) => void,
): Promise<DayRow | null> {
  const minutes = getCandles(db, inst.instId, day, day + DAY)
  if (minutes.length === 0) return null
  const rowSize = rowSizeFor(minutes[0]!.o, inst.tickSz) // same as npoc.ts: from the session open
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
    String(r.minutes).padStart(7), String(r.seconds).padStart(8), r.volRatio.toFixed(4).padStart(9),
    String(r.poc1m).padStart(10), String(r.poc1s).padStart(10),
    String(r.diff.poc).padStart(5), String(r.diff.vah).padStart(5), String(r.diff.val).padStart(5),
  ].join('  ')
}

export const HEADER = 'symbol           day         rowSize  1m bars   1s bars  vol ratio      POC 1m      POC 1s  POC Δ  VAH Δ  VAL Δ'

function numArg(args: string[], name: string, fallback: number): number {
  const i = args.indexOf(name)
  if (i < 0) return fallback
  const v = Number(args[i + 1])
  if (!Number.isInteger(v) || v <= 0) throw new Error(`${name} must be a positive integer`)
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
    console.log(`source: ${dbPath} (read-only)  last ${days} full UTC days`)
    console.log(HEADER)
    for (const id of ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']) {
      const inst = cached.find(i => i.instId === id) ?? await fetchInstrument(rest, id)
      const first = firstCandleTs(db, id)
      const last = lastCandleTs(db, id)
      if (first === null || last === null) { console.log(`${id}: no local 1m candles`); continue }
      // Only UTC days fully covered by 1m data; today (unfinished) excluded.
      const lastFullDay = tfStart(last + MIN, '1d') - DAY
      let printedAt = 0
      for (let d = days - 1; d >= 0; d--) {
        const day = lastFullDay - d * DAY
        if (day < first) { console.log(`${id}: no 1m data for ${new Date(day).toISOString().slice(0, 10)}, skipped`); continue }
        const row = await checkDay(db, rest, inst, day, cursor => {
          if (Date.now() - printedAt < 15_000) return
          printedAt = Date.now()
          console.error(`  ${id} ${new Date(day).toISOString().slice(0, 10)}: ${(((day + DAY - cursor) / DAY) * 100).toFixed(0)}%`)
        })
        if (!row) { console.log(`${id}: could not build a profile for ${new Date(day).toISOString().slice(0, 10)}`); continue }
        rows.push(row)
        console.log(formatRow(row))
      }
    }
    const bad = rows.filter(r => r.diff.poc > MAX_POC_ROWS)
    if (bad.length > 0) {
      console.log(`\nPOC difference > ${MAX_POC_ROWS} rows: ${bad.map(r => `${r.symbol} ${new Date(r.day).toISOString().slice(0, 10)} (${r.diff.poc})`).join(', ')}`)
      console.log('the method should be reviewed')
      process.exitCode = 1
    } else {
      console.log(`\nPOC difference <= ${MAX_POC_ROWS} rows on all days (${rows.length} symbol-days)`)
    }
  } finally {
    db.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
