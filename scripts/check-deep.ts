// Usage: npm run check:deep
// For each symbol, lists the deep levels at the current price (DeepTracker) and recomputes the same list from raw
// 1H/1m candles without consulting DeepTracker at all, then compares the two. As proof that each level is untouched,
// the time of the candle that came closest to the level since the period end and its price gap are printed.
// POC is rebuilt from 1H only for source = '1h' rows; the POC of preserved rows built from 1m is taken as is
// (untouched status is still checked against raw candles). Exit code 1 on mismatch.
// Opens the DB_PATH source READ-ONLY (nothing is written); uses no network.
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { getCandles, lastCandleTs } from '../src/server/db/candles.ts'
import { getCandles1h, newestCandle1hTs } from '../src/server/db/candles1h.ts'
import { kvGet } from '../src/server/db/kv.ts'
import { DEEP_START, DeepTracker, deepReadyKey } from '../src/server/levels/deep.ts'
import { DEFAULT_LEVEL_SETTINGS } from '../src/server/levels/engine.ts'
import type { LevelSettings } from '../src/server/levels/engine.ts'
import { buildProfile, rowSizeFor } from '../src/server/market/profile.ts'
import { DAY, HOUR } from '../src/shared/time.ts'
import type { Candle, InstrumentInfo } from '../src/shared/types.ts'

export interface IndependentLevel {
  id: string
  price: number
  /** Time of the candle closest to the level between the period end and asOf (1H: close, 1m: open); null if no candle. */
  nearestTs: number | null
  /** That candle's price gap to the level (0 if it touched); null if no candle. */
  nearestGap: number | null
}

export interface DeepDiff { missing: string[]; extra: string[]; priceDiff: string[] }

type Kind = 'H' | 'L' | 'POC'

/** First index in the sorted candle array with ts ≥ from. */
function lowerBound(arr: Candle[], from: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid]!.ts < from) lo = mid + 1
    else hi = mid
  }
  return lo
}

const between = (arr: Candle[], from: number, to: number) => arr.slice(lowerBound(arr, from), lowerBound(arr, to))

const touches = (kind: Kind, p: number, c: Candle) =>
  kind === 'H' ? c.h >= p : kind === 'L' ? c.l <= p : c.l <= p && p <= c.h

/** First touch of the level after from: close (ts + HOUR) for a 1H candle, ts for a 1m candle; the earlier of the two. */
function firstTouchAt(h1: Candle[], m1: Candle[], kind: Kind, p: number, from: number): number | null {
  let best: number | null = null
  for (let i = lowerBound(h1, from); i < h1.length; i++) {
    if (touches(kind, p, h1[i]!)) { best = h1[i]!.ts + HOUR; break }
  }
  for (let i = lowerBound(m1, from); i < m1.length; i++) {
    if (best !== null && m1[i]!.ts >= best) break
    if (touches(kind, p, m1[i]!)) { best = m1[i]!.ts; break }
  }
  return best
}

/** Candle closest to the level between from and asOf (the earlier one on ties); gap = distance of the [l, h] range to the level. */
function nearest(h1: Candle[], m1: Candle[], p: number, from: number, asOf: number): { nearestTs: number | null; nearestGap: number | null } {
  let ts: number | null = null
  let gap = Infinity
  const consider = (time: number, c: Candle) => {
    if (time > asOf) return
    const g = Math.max(c.l - p, p - c.h, 0)
    if (g < gap || (g === gap && ts !== null && time < ts)) { gap = g; ts = time }
  }
  for (let i = lowerBound(h1, from); i < h1.length; i++) consider(h1[i]!.ts + HOUR, h1[i]!)
  for (let i = lowerBound(m1, from); i < m1.length; i++) consider(m1[i]!.ts, m1[i]!)
  return ts === null ? { nearestTs: null, nearestGap: null } : { nearestTs: ts, nearestGap: gap }
}

interface Period { start: number; end: number }

/** Calendar periods starting at DEEP_START whose end does not pass until (inclusive) (UTC; weeks start on Monday). */
function periodsOf(unit: 'W' | 'M' | 'Y', until: number): Period[] {
  const out: Period[] = []
  if (unit === 'W') {
    let start = DEEP_START
    while (new Date(start).getUTCDay() !== 1) start += DAY
    for (; start + 7 * DAY <= until; start += 7 * DAY) out.push({ start, end: start + 7 * DAY })
    return out
  }
  const from = new Date(DEEP_START)
  for (let i = 0; ; i++) {
    const start = unit === 'M' ? Date.UTC(from.getUTCFullYear(), i, 1) : Date.UTC(from.getUTCFullYear() + i, 0, 1)
    const end = unit === 'M' ? Date.UTC(from.getUTCFullYear(), i + 1, 1) : Date.UTC(from.getUTCFullYear() + i + 1, 0, 1)
    if (end > until) return out
    out.push({ start, end })
  }
}

const iso = (ts: number) => new Date(ts).toISOString()

/**
 * Deep levels within ±deep.maxDistancePct of the price at asOf, computed from raw 1H and 1m candles without DeepTracker:
 * month/year extremes, W/M nPOCs beyond the age limit, the yearly nPOC and last year's VAH/VAL. Empty if not ready.
 */
export function independentDeepLevels(
  db: DatabaseSync, inst: InstrumentInfo, price: number, asOf: number, s: LevelSettings,
): IndependentLevel[] {
  const symbol = inst.instId
  if (kvGet<boolean>(db, deepReadyKey(symbol)) !== true) return []
  const newest = newestCandle1hTs(db, symbol)
  if (newest === null) return []
  // A period is valid only if the 1H store covers it up to its end and it has ended by asOf.
  const until = Math.min(asOf, newest + HOUR)

  const h1 = getCandles1h(db, symbol, DEEP_START, asOf)
  const m1 = getCandles(db, symbol, DEEP_START, asOf)
  // Synthetic gap rows count as touches but are not extremes.
  const synthetic = new Set((db.prepare('SELECT ts FROM candles_1h WHERE symbol = ? AND synthetic = 1').all(symbol) as unknown as Array<{ ts: number }>).map(r => r.ts))
  const real = h1.filter(c => !synthetic.has(c.ts))

  interface StoredProfile { poc: number; vah: number; val: number; source: string }
  const stored = new Map<string, StoredProfile>()
  const rows = db.prepare(`SELECT session, session_start, poc, vah, val, source FROM profiles
                           WHERE symbol = ? AND session IN ('W', 'M', 'Y')`).all(symbol) as unknown as Array<StoredProfile & { session: string; session_start: number }>
  for (const r of rows) stored.set(`${r.session}:${r.session_start}`, r)
  /** Rebuilt from 1H if source = '1h' or the row is missing; a row built from 1m stays as is. */
  const profileOf = (session: 'W' | 'M' | 'Y', per: Period): { poc: number; vah: number; val: number } | null => {
    const row = stored.get(`${session}:${per.start}`)
    if (row && row.source !== '1h') return row
    const cs = between(h1, per.start, per.end)
    if (cs.length === 0) return null
    return buildProfile(cs, rowSizeFor(cs[0]!.o, inst.tickSz))
  }

  const within = (p: number) => Math.abs(p - price) / price <= s.deep.maxDistancePct / 100
  const alive = (kind: Kind, p: number, end: number) => {
    const t = firstTouchAt(h1, m1, kind, p, end)
    return t === null || t >= asOf
  }
  const out: IndependentLevel[] = []
  const push = (id: string, p: number, end: number) => out.push({ id, price: p, ...nearest(h1, m1, p, end, asOf) })

  interface Ext { start: number; end: number; side: 'H' | 'L'; price: number }
  const extremesOf = (unit: 'M' | 'Y'): Ext[] => {
    const res: Ext[] = []
    for (const per of periodsOf(unit, until)) {
      const cs = between(real, per.start, per.end)
      if (cs.length === 0) continue
      let hi = cs[0]!.h
      let lo = cs[0]!.l
      for (const c of cs) { if (c.h > hi) hi = c.h; if (c.l < lo) lo = c.l }
      res.push({ ...per, side: 'H', price: hi }, { ...per, side: 'L', price: lo })
    }
    return res
  }
  const months = extremesOf('M')
  const prevMonthStart = Date.UTC(new Date(asOf).getUTCFullYear(), new Date(asOf).getUTCMonth() - 1, 1)

  // Year extremes: an extreme at the same price in the previous month is PMH/PML and does not enter the deep set (January
  // rule). Even if the year extreme is not shown in January, it suppresses the older month extreme at the same price:
  // that price is already shown as PMH/PML.
  const aliveYears: Ext[] = []
  for (const e of extremesOf('Y')) {
    if (!alive(e.side, e.price, e.end)) continue
    aliveYears.push(e)
    if (months.some(m => m.start === prevMonthStart && m.side === e.side && m.price === e.price)) continue
    if (within(e.price)) push(`${e.side === 'H' ? 'NYH' : 'NYL'}:${e.start}`, e.price, e.end)
  }
  // Older months (excluding the previous month); if the price equals the live year extreme of the same year and side,
  // only the year remains.
  for (const e of months) {
    if (e.start >= prevMonthStart || !within(e.price)) continue
    const yearStart = Date.UTC(new Date(e.start).getUTCFullYear(), 0, 1)
    if (aliveYears.some(y => y.start === yearStart && y.side === e.side && y.price === e.price)) continue
    if (!alive(e.side, e.price, e.end)) continue
    push(`${e.side === 'H' ? 'NMH' : 'NML'}:${e.start}`, e.price, e.end)
  }

  // W/M sessions beyond the age limit (those within the limit are in the nPOC tracker).
  for (const session of ['W', 'M'] as const) {
    const cutoff = asOf - s.npoc.maxAgeDays[session] * DAY
    for (const per of periodsOf(session, until)) {
      if (per.start >= cutoff) continue
      const prof = profileOf(session, per)
      if (!prof || !within(prof.poc) || !alive('POC', prof.poc, per.end)) continue
      push(`${session === 'W' ? 'NPOC_W' : 'NPOC_M'}:${per.start}`, prof.poc, per.end)
    }
  }

  const lastYear = Date.UTC(new Date(asOf).getUTCFullYear() - 1, 0, 1)
  for (const per of periodsOf('Y', until)) {
    const prof = profileOf('Y', per)
    if (!prof) continue
    if (within(prof.poc) && alive('POC', prof.poc, per.end)) push(`NPOC_Y:${per.start}`, prof.poc, per.end)
    if (per.start === lastYear) {
      // Stays even if touched (like the previous day's VA).
      if (within(prof.vah)) push(`VAH_Y:${per.start}`, prof.vah, per.end)
      if (within(prof.val)) push(`VAL_Y:${per.start}`, prof.val, per.end)
    }
  }
  return out
}

/** a: independent computation, b: DeepTracker. missing: only in a; extra: only in b; priceDiff: in both but with a different price. */
export function compareDeep(a: Array<{ id: string; price: number }>, b: Array<{ id: string; price: number }>): DeepDiff {
  const am = new Map(a.map(l => [l.id, l]))
  const bm = new Map(b.map(l => [l.id, l]))
  const priceDiff: string[] = []
  for (const [id, x] of am) {
    const y = bm.get(id)
    if (y && Math.abs(x.price - y.price) > 1e-9 * Math.max(1, Math.abs(x.price))) priceDiff.push(`${id}: ${x.price} ≠ ${y.price}`)
  }
  return {
    missing: [...am.keys()].filter(id => !bm.has(id)),
    extra: [...bm.keys()].filter(id => !am.has(id)),
    priceDiff,
  }
}

export const HEADER = 'label                      price  distance %  direction  nearest pass (UTC)           gap'

export function formatRow(label: string, p: number, price: number, near: IndependentLevel | undefined): string {
  const pct = ((p - price) / price) * 100
  const when = near?.nearestTs != null ? iso(near.nearestTs).slice(0, 16).replace('T', ' ') : '-'
  const gap = near?.nearestGap != null ? String(Number(near.nearestGap.toFixed(4))) : '-'
  return [
    label.padEnd(18), String(p).padStart(12), `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}`.padStart(10),
    (p < price ? 'below' : 'above').padEnd(9), when.padEnd(20), gap.padStart(10),
  ].join('  ')
}

function main(): void {
  const dbPath = process.env.DB_PATH ?? 'data/radar.db'
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const instruments = kvGet<InstrumentInfo[]>(db, 'instruments') ?? []
    const saved = kvGet<Partial<LevelSettings>>(db, 'levelSettings')
    const s: LevelSettings = saved
      ? { ...DEFAULT_LEVEL_SETTINGS, ...saved, deep: { ...DEFAULT_LEVEL_SETTINGS.deep, ...saved.deep } }
      : DEFAULT_LEVEL_SETTINGS
    const now = Date.now()
    console.log(`source: ${dbPath} (read-only)  deep level distance ±${s.deep.maxDistancePct}%`)
    let bad = 0
    for (const symbol of ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']) {
      const inst = instruments.find(i => i.instId === symbol)
      if (!inst) { console.log(`\n${symbol}: no instrument info, skipped`); continue }
      if (kvGet<boolean>(db, deepReadyKey(symbol)) !== true) { console.log(`\n${symbol}: not ready (1H backfill did not reach 2020)`); continue }
      const ts = lastCandleTs(db, symbol)
      const price = ts === null ? undefined : getCandles(db, symbol, ts, ts + 1)[0]?.c
      if (price === undefined) { console.log(`\n${symbol}: no local 1m candles, skipped`); continue }

      const actual = new DeepTracker(db, inst).levelsAt(price, now, s)
      const indep = independentDeepLevels(db, inst, price, now, s)
      const diff = compareDeep(indep, actual)
      const nearById = new Map(indep.map(l => [l.id, l]))
      console.log(`\n${symbol}  price ${price}  deep levels: ${actual.length}`)
      console.log(HEADER)
      for (const l of [...actual].sort((x, y) => y.price - x.price)) console.log(formatRow(l.label, l.price, price, nearById.get(l.id)))
      const below = actual.filter(l => l.price < price).length
      console.log(`${below} below the price, ${actual.length - below} above`)
      if (diff.missing.length + diff.extra.length + diff.priceDiff.length === 0) {
        console.log('matches the independent computation')
        continue
      }
      bad++
      if (diff.missing.length) console.log(`MISMATCH — missing in DeepTracker: ${diff.missing.join(', ')}`)
      if (diff.extra.length) console.log(`MISMATCH — extra in DeepTracker: ${diff.extra.join(', ')}`)
      if (diff.priceDiff.length) console.log(`MISMATCH — price difference: ${diff.priceDiff.join('; ')}`)
    }
    if (bad > 0) process.exitCode = 1
  } finally {
    db.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
