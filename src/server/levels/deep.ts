import type { DatabaseSync } from 'node:sqlite'
import type { InstrumentInfo, Level, LevelFamily, LevelKind } from '../../shared/types.ts'
import { DAY, HOUR, tfEnd, tfStart } from '../../shared/time.ts'
import { firstTouch, getCandles1h, newestCandle1hTs } from '../db/candles1h.ts'
import { listExtremes, markExtremeTouched, upsertExtreme } from '../db/deep.ts'
import type { DeepExtreme } from '../db/deep.ts'
import { kvGet, kvSet } from '../db/kv.ts'
import { listProfiles, markTouched, upsertProfile } from '../db/levels.ts'
import { buildProfile, rowSizeFor } from '../market/profile.ts'
import type { LevelSettings } from './engine.ts'
import type { NpocLimits } from './npoc.ts'

/** Start of the history the deep levels are built from (swap 1H history). */
export const DEEP_START = Date.UTC(2020, 0, 1)
/** If true, the symbol's 1H backfill has reached 2020; otherwise no deep levels are produced. */
export const deepReadyKey = (symbol: string) => `deep1h:ready:${symbol}`
/** Up to which time (ms) untouched deep rows have been checked. */
export const deepCheckedKey = (symbol: string) => `deep1h:checked:${symbol}`

type Period = 'W' | 'M' | 'Y'
type TouchKind = 'H' | 'L' | 'POC'

/** End of the period (exclusive). */
function periodEnd(period: Period, start: number): number {
  if (period === 'W') return tfEnd(start, '1w')
  if (period === 'M') return tfEnd(start, '1M')
  return Date.UTC(new Date(start).getUTCFullYear() + 1, 0, 1)
}

/** Period starts whose start is ≥ DEEP_START and whose end is ≤ until. */
function periodStarts(period: Period, until: number): number[] {
  let start = period === 'W' ? tfStart(DEEP_START, '1w') : DEEP_START
  if (start < DEEP_START) start = periodEnd(period, start)
  const out: number[] = []
  for (; periodEnd(period, start) <= until; start = periodEnd(period, start)) out.push(start)
  return out
}

const iso = (ts: number) => new Date(ts).toISOString()
const yearOf = (ts: number) => iso(ts).slice(0, 4)
const monthOf = (ts: number) => iso(ts).slice(0, 7)
const dayOf = (ts: number) => iso(ts).slice(0, 10)

/** An untouched extreme or yearly POC under live touch tracking. */
interface Watch { end: number; kind: TouchKind; price: number; mark: (ts: number) => void }

/**
 * Deep levels from 1H candles since 2020: old month/year extremes, W/M nPOCs beyond the age limit,
 * the yearly nPOC and last year's value area. Only ensure and onCandle write; levelsAt works on a read-only DB.
 */
export class DeepTracker {
  private readonly db: DatabaseSync
  private readonly inst: InstrumentInfo
  /** Untouched extreme and Y rows for onCandle; loaded on the first onCandle, reloaded after ensure. */
  private watch: Watch[] | null = null

  constructor(db: DatabaseSync, inst: InstrumentInfo) {
    this.db = db
    this.inst = inst
  }

  private ready(): boolean {
    return kvGet<boolean>(this.db, deepReadyKey(this.inst.instId)) === true
  }

  /** Builds missing profiles and extremes, checks existing untouched rows. The only entry point that writes. */
  ensure(now: number, limits: NpocLimits): void {
    if (!this.ready()) return
    const newest = newestCandle1hTs(this.db, this.inst.instId)
    if (newest === null) return
    // Single transaction: if the hundreds of writes in the first round were committed one by one, the event loop would stall for seconds.
    this.db.exec('BEGIN')
    try {
      this.build(now, limits, newest)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    this.watch = null
  }

  private build(now: number, limits: NpocLimits, newest: number): void {
    const db = this.db
    const symbol = this.inst.instId
    const cov = newest + HOUR
    const closed = Math.min(cov, now)
    const checked = kvGet<number>(db, deepCheckedKey(symbol)) ?? DEEP_START
    // An existing row is not checked before its period end: a candle within its own period does not retire the level.
    const recheckFrom = (end: number) => Math.max(end, checked - HOUR)

    for (const session of ['W', 'M', 'Y'] as const) {
      const cutoff = session === 'Y' ? Infinity : now - limits.maxAgeDays[session] * DAY
      const existing = new Map(listProfiles(db, symbol, session, 0).map(p => [p.sessionStart, p]))
      for (const p of existing.values()) {
        if (p.touchedAt !== null || p.sessionStart >= cutoff) continue
        const hit = firstTouch(db, symbol, recheckFrom(periodEnd(session, p.sessionStart)), { kind: 'POC', price: p.poc })
        if (hit !== null) markTouched(db, symbol, session, p.sessionStart, hit)
      }
      for (const start of periodStarts(session, session === 'Y' ? closed : cov)) {
        if (start >= cutoff || existing.has(start)) continue
        const end = periodEnd(session, start)
        const candles = getCandles1h(db, symbol, start, end)
        if (candles.length === 0) continue
        const prof = buildProfile(candles, rowSizeFor(candles[0]!.o, this.inst.tickSz))
        if (!prof) continue
        const touchedAt = firstTouch(db, symbol, end, { kind: 'POC', price: prof.poc })
        upsertProfile(db, {
          symbol, session, sessionStart: start, rowSize: prof.rowSize, poc: prof.poc, vah: prof.vah, val: prof.val, touchedAt,
        }, '1h')
      }
    }

    const key = (period: 'M' | 'Y', start: number, side: 'H' | 'L') => `${period}:${start}:${side}`
    const existing = new Map(listExtremes(db, symbol).map(e => [key(e.period, e.periodStart, e.side), e]))
    for (const e of existing.values()) {
      if (e.touchedAt !== null) continue
      const hit = firstTouch(db, symbol, recheckFrom(periodEnd(e.period, e.periodStart)), { kind: e.side, price: e.price })
      if (hit !== null) markExtremeTouched(db, symbol, e.period, e.periodStart, e.side, hit)
    }
    // Extremes come only from real candles; a synthetic gap row produces no extreme. At an equal price the first candle wins.
    const extremeStmt = {
      H: db.prepare(`SELECT ts, h AS price FROM candles_1h WHERE symbol = ? AND ts >= ? AND ts < ? AND synthetic = 0
                     ORDER BY h DESC, ts LIMIT 1`),
      L: db.prepare(`SELECT ts, l AS price FROM candles_1h WHERE symbol = ? AND ts >= ? AND ts < ? AND synthetic = 0
                     ORDER BY l ASC, ts LIMIT 1`),
    }
    for (const period of ['M', 'Y'] as const) {
      for (const start of periodStarts(period, closed)) {
        const end = periodEnd(period, start)
        for (const side of ['H', 'L'] as const) {
          if (existing.has(key(period, start, side))) continue
          const row = extremeStmt[side].get(symbol, start, end) as { ts: number; price: number } | undefined
          if (!row) continue
          upsertExtreme(db, {
            symbol, period, periodStart: start, side, price: row.price, atTs: row.ts,
            touchedAt: firstTouch(db, symbol, end, { kind: side, price: row.price }),
          })
        }
      }
    }

    // End of 1H coverage: the next check runs from the last 1H candle and over the whole 1m tail after it;
    // so a 1H candle that later closes a gap in the 1m data is read as well.
    kvSet(db, deepCheckedKey(symbol), cov)
  }

  /** Live 1m candle: marks the untouched extreme and Y rows whose period ended by ts and that intersect [l, h]. */
  onCandle(h: number, l: number, ts: number): void {
    this.watch ??= this.loadWatch()
    this.watch = this.watch.filter(w => {
      if (w.end > ts) return true
      const hit = w.kind === 'H' ? h >= w.price : w.kind === 'L' ? l <= w.price : l <= w.price && w.price <= h
      if (hit) w.mark(ts)
      return !hit
    })
  }

  private loadWatch(): Watch[] {
    const db = this.db
    const symbol = this.inst.instId
    const out: Watch[] = []
    for (const e of listExtremes(db, symbol)) {
      if (e.touchedAt !== null) continue
      out.push({
        end: periodEnd(e.period, e.periodStart), kind: e.side, price: e.price,
        mark: ts => markExtremeTouched(db, symbol, e.period, e.periodStart, e.side, ts),
      })
    }
    for (const p of listProfiles(db, symbol, 'Y', 0)) {
      if (p.touchedAt !== null) continue
      out.push({
        end: periodEnd('Y', p.sessionStart), kind: 'POC', price: p.poc,
        mark: ts => markTouched(db, symbol, 'Y', p.sessionStart, ts),
      })
    }
    return out
  }

  /**
   * Deep levels at asOf; reads from the DB on every call, does not write. live: every touched row is hidden (live payload);
   * otherwise the "at that moment" rule: period ended by asOf, with no touch or a touch at or after asOf. VAH_Y/VAL_Y stay even when touched.
   */
  levelsAt(price: number, asOf: number, s: LevelSettings, live = false): Level[] {
    if (!this.ready()) return []
    const db = this.db
    const symbol = this.inst.instId
    const alive = (end: number, touchedAt: number | null) =>
      end <= asOf && (touchedAt === null || (!live && touchedAt >= asOf))
    const out: Level[] = []
    const add = (kind: LevelKind, family: LevelFamily, start: number, p: number, label: string) => {
      if (Math.abs(p - price) / price > s.deep.maxDistancePct / 100) return
      out.push({ id: `${kind}:${start}`, symbol, kind, family, price: p, label })
    }

    const prevMonthStart = tfStart(tfStart(asOf, '1M') - 1, '1M')
    const extremes = listExtremes(db, symbol)
    const years: DeepExtreme[] = extremes.filter(e => e.period === 'Y' && alive(periodEnd('Y', e.periodStart), e.touchedAt))
    for (const e of years) {
      // January rule: the same price as the previous month's extreme in the same direction is already PMH/PML.
      const prev = extremes.find(m => m.period === 'M' && m.periodStart === prevMonthStart && m.side === e.side)
      if (prev && prev.price === e.price) continue
      add(e.side === 'H' ? 'NYH' : 'NYL', 'monthly', e.periodStart, e.price, `Year ${e.side} ${yearOf(e.periodStart)}`)
    }
    for (const e of extremes) {
      if (e.period !== 'M' || e.periodStart >= prevMonthStart) continue
      if (!alive(periodEnd('M', e.periodStart), e.touchedAt)) continue
      // Same price as the listable year extreme of the same year in the same direction: only the year level remains.
      const yearStart = Date.UTC(new Date(e.periodStart).getUTCFullYear(), 0, 1)
      if (years.some(y => y.periodStart === yearStart && y.side === e.side && y.price === e.price)) continue
      add(e.side === 'H' ? 'NMH' : 'NML', 'monthly', e.periodStart, e.price, `Month ${e.side} ${monthOf(e.periodStart)}`)
    }

    // W/M sessions beyond the age limit (those within the limit are in the existing nPOC tracker).
    for (const session of ['W', 'M'] as const) {
      const cutoff = asOf - s.npoc.maxAgeDays[session] * DAY
      for (const p of listProfiles(db, symbol, session, 0)) {
        if (p.sessionStart >= cutoff || !alive(periodEnd(session, p.sessionStart), p.touchedAt)) continue
        if (session === 'W') add('NPOC_W', 'npoc', p.sessionStart, p.poc, `nPOC-W ${dayOf(p.sessionStart)}`)
        else add('NPOC_M', 'npoc', p.sessionStart, p.poc, `nPOC-M ${monthOf(p.sessionStart)}`)
      }
    }

    const lastYear = Date.UTC(new Date(asOf).getUTCFullYear() - 1, 0, 1)
    for (const p of listProfiles(db, symbol, 'Y', 0)) {
      if (alive(periodEnd('Y', p.sessionStart), p.touchedAt)) {
        add('NPOC_Y', 'npoc', p.sessionStart, p.poc, `nPOC-Y ${yearOf(p.sessionStart)}`)
      }
      if (p.sessionStart === lastYear) {
        add('VAH_Y', 'va', p.sessionStart, p.vah, `VAH-Y ${yearOf(p.sessionStart)}`)
        add('VAL_Y', 'va', p.sessionStart, p.val, `VAL-Y ${yearOf(p.sessionStart)}`)
      }
    }
    return out
  }
}
