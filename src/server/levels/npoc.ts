import type { DatabaseSync } from 'node:sqlite'
import type { InstrumentInfo, Level, LevelKind, Tf } from '../../shared/types.ts'
import { DAY, tfEnd, tfStart } from '../../shared/time.ts'
import { getCandles } from '../db/candles.ts'
import { listProfiles, listUntouchedProfiles, markTouched, setSecondsProfile, upsertProfile } from '../db/levels.ts'
import type { ProfileRow } from '../db/levels.ts'
import { buildProfile, rowSizeFor } from '../market/profile.ts'

export interface NpocLimits {
  maxDistancePct: number
  maxAgeDays: { D: number; W: number; M: number }
}

type Session = 'D' | 'W' | 'M'
/** Only a D/W/M profile row (Y is a deep level and does not enter the nPOC tracker). */
export type NpocProfileRow = ProfileRow & { session: Session }
const SESSIONS: Session[] = ['D', 'W', 'M']
const TF: Record<Session, Tf> = { D: '1d', W: '1w', M: '1M' }
const KIND: Record<Session, LevelKind> = { D: 'NPOC_D', W: 'NPOC_W', M: 'NPOC_M' }
const LABEL: Record<Session, string> = { D: 'nPOC-D', W: 'nPOC-W', M: 'nPOC-M' }
/** The first 1m candle that price touches after the session end (inclusive). */
const FIRST_TOUCH_SQL = 'SELECT MIN(ts) AS ts FROM candles_1m WHERE symbol = ? AND ts >= ? AND l <= ? AND h >= ?'

/** Per-session volume profiles and tracking of untouched POCs (nPOC). */
export class NpocTracker {
  private readonly db: DatabaseSync
  private readonly inst: InstrumentInfo

  constructor(db: DatabaseSync, inst: InstrumentInfo) {
    this.db = db
    this.inst = inst
  }

  /** Builds the missing profiles of completed sessions within the age limit; processes touch times. */
  ensureProfiles(now: number, limits: NpocLimits): void {
    const symbol = this.inst.instId
    const touchStmt = this.db.prepare(FIRST_TOUCH_SQL)
    const earlierStmt = this.db.prepare(
      'SELECT MIN(ts) AS ts FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ? AND l <= ? AND h >= ?')
    for (const session of SESSIONS) {
      const tf = TF[session]
      const cutoff = now - limits.maxAgeDays[session] * DAY
      const existing = new Map(listProfiles(this.db, symbol, session, cutoff).map(p => [p.sessionStart, p]))
      let start = tfStart(cutoff, tf)
      if (start < cutoff) start = tfEnd(start, tf)
      for (; tfEnd(start, tf) <= now; start = tfEnd(start, tf)) {
        const end = tfEnd(start, tf)
        let row = existing.get(start)
        if (!row) {
          const candles = getCandles(this.db, symbol, start, end)
          if (candles.length === 0) continue
          const prof = buildProfile(candles, rowSizeFor(candles[0]!.o, this.inst.tickSz))
          if (!prof) continue
          row = { symbol, session, sessionStart: start, rowSize: prof.rowSize, poc: prof.poc, vah: prof.vah, val: prof.val, touchedAt: null }
          upsertProfile(this.db, row)
        }
        if (row.touchedAt !== null) {
          // A backfill may have brought in an earlier touch afterwards.
          const early = earlierStmt.get(symbol, end, row.touchedAt, row.poc, row.poc) as { ts: number | null }
          if (early.ts !== null) markTouched(this.db, symbol, session, start, early.ts)
          continue
        }
        const hit = touchStmt.get(symbol, end, row.poc, row.poc) as { ts: number | null }
        if (hit.ts !== null) markTouched(this.db, symbol, session, start, hit.ts)
      }
    }
  }

  /**
   * Replaces the finished daily session's profile with the 1 s profile (source = '1s'). Because the POC changes, touched_at is recomputed from scratch
   * for the new POC (markTouched is not used because it only decreases). Touches published for the old POC
   * and the snapshots of recorded signals are deliberately left unchanged.
   */
  applySecondsProfile(sessionStart: number, p: { poc: number; vah: number; val: number }): void {
    const symbol = this.inst.instId
    const hit = this.db.prepare(FIRST_TOUCH_SQL).get(symbol, tfEnd(sessionStart, '1d'), p.poc, p.poc) as { ts: number | null }
    setSecondsProfile(this.db, symbol, sessionStart, p, hit.ts)
  }

  /** Marks and returns the untouched POCs of finished sessions that fall within [l, h]. */
  onForming(h: number, l: number, ts: number): NpocProfileRow[] {
    const touched: NpocProfileRow[] = []
    for (const session of SESSIONS) {
      // Only rows untouched up to ts are read: old touched W/M rows are not scanned on every update.
      for (const p of listUntouchedProfiles(this.db, this.inst.instId, session, ts)) {
        if (tfEnd(p.sessionStart, TF[session]) > ts) continue
        if (l <= p.poc && p.poc <= h) {
          markTouched(this.db, p.symbol, session, p.sessionStart, ts)
          touched.push({ ...p, session, touchedAt: ts })
        }
      }
    }
    return touched
  }

  /** Also marks the touch using the stored 1m candle's H/L (same as onForming; safe to call repeatedly). */
  onStored(h: number, l: number, ts: number): NpocProfileRow[] {
    return this.onForming(h, l, ts)
  }

  npocLevels(price: number, now: number, limits: NpocLimits): Level[] {
    const out: Level[] = []
    for (const session of SESSIONS) {
      const cutoff = now - limits.maxAgeDays[session] * DAY
      for (const p of listProfiles(this.db, this.inst.instId, session, cutoff)) {
        if (p.touchedAt !== null) continue
        if (Math.abs(p.poc - price) / price > limits.maxDistancePct / 100) continue
        out.push({ id: `${KIND[session]}:${p.sessionStart}`, symbol: this.inst.instId, kind: KIND[session], family: 'npoc', price: p.poc, label: LABEL[session] })
      }
    }
    return out
  }

  /**
   * nPOCs untouched at ts: the session ended before ts and (never touched, or the touch is at or after ts).
   * Age and distance filters are relative to ts.
   */
  npocLevelsAt(price: number, ts: number, limits: NpocLimits): Level[] {
    const out: Level[] = []
    for (const session of SESSIONS) {
      const cutoff = ts - limits.maxAgeDays[session] * DAY
      for (const p of listProfiles(this.db, this.inst.instId, session, cutoff)) {
        if (tfEnd(p.sessionStart, TF[session]) > ts) continue
        if (p.touchedAt !== null && p.touchedAt < ts) continue
        if (Math.abs(p.poc - price) / price > limits.maxDistancePct / 100) continue
        out.push({ id: `${KIND[session]}:${p.sessionStart}`, symbol: this.inst.instId, kind: KIND[session], family: 'npoc', price: p.poc, label: LABEL[session] })
      }
    }
    return out
  }

  /** The previous day's value area (VAH/VAL); empty if there is no profile. */
  prevDayValueArea(now: number): Level[] {
    const prevStart = tfStart(now, '1d') - DAY
    const p = listProfiles(this.db, this.inst.instId, 'D', prevStart).find(r => r.sessionStart === prevStart)
    if (!p) return []
    const symbol = this.inst.instId
    return [
      { id: `VAH:${prevStart}`, symbol, kind: 'VAH', family: 'va', price: p.vah, label: 'VAH' },
      { id: `VAL:${prevStart}`, symbol, kind: 'VAL', family: 'va', price: p.val, label: 'VAL' },
    ]
  }
}
