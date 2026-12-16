import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { NpocTracker } from '../../../src/server/levels/npoc.ts'
import type { NpocLimits } from '../../../src/server/levels/npoc.ts'
import {
  upsertProfile, listProfiles, markTouched, addManualLevel, deleteManualLevel, listManualLevels,
} from '../../../src/server/db/levels.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { DAY, HOUR, MIN } from '../../../src/shared/time.ts'

const SYM = 'BTC-USDT-SWAP'
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const limits: NpocLimits = { maxDistancePct: 8, maxAgeDays: { D: 30, W: 182, M: 365 } }
const d1 = Date.UTC(2026, 11, 1)
const d2 = d1 + DAY
const d3 = d2 + DAY
const now = d3 + 10 * HOUR
const P = 100.05 // POC of row 100 (rowSize = tickSz = 0.1)

/** Day 1: at 100, including a candle that touches p in its own session; days 2 and 3: at 120. */
function seed(extraDay2?: (i: number) => object) {
  const db = openDb(':memory:')
  upsertCandles(db, SYM, makeCandles(d1, 1440, i => (i === 10 ? { h: 101.5, l: 99 } : {})))
  upsertCandles(db, SYM, makeCandles(d2, 1440, i => ({ o: 120, h: 120, l: 120, c: 120, ...extraDay2?.(i) })))
  upsertCandles(db, SYM, makeCandles(d3, 600, () => ({ o: 120, h: 120, l: 120, c: 120 })))
  return db
}

describe('NpocTracker', () => {
  it('ensureProfiles + npocLevels: the untouched day-1 POC is listed; its own session does not count as a touch', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const ps = listProfiles(db, SYM, 'D', 0)
    expect(ps.map(p => p.sessionStart)).toEqual([d1, d2])
    expect(ps[0]!.poc).toBeCloseTo(P, 6)
    expect(ps[0]!.touchedAt).toBeNull()
    const ls = t.npocLevels(101, now, limits)
    expect(ls.map(l => l.id)).toEqual(['NPOC_D:' + d1])
    expect(ls[0]).toMatchObject({ kind: 'NPOC_D', family: 'npoc', label: 'nPOC-D', symbol: SYM })
    expect(ls[0]!.price).toBeCloseTo(P, 6)
  })

  it('onForming: marks and returns the touched one, once', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const hit = t.onForming(101, 99, now)
    expect(hit).toHaveLength(1)
    expect(hit[0]!.sessionStart).toBe(d1)
    expect(t.onForming(101, 99, now + MIN)).toEqual([])
    expect(t.npocLevels(101, now, limits)).toEqual([])
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(now)
  })

  it('onForming: does not touch a profile whose session has not ended yet', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    upsertProfile(db, { symbol: SYM, session: 'D', sessionStart: d3, rowSize: 0.1, poc: 120.05, vah: 121, val: 119, touchedAt: null })
    expect(t.onForming(130, 110, now).map(p => p.sessionStart)).toEqual([d2])
  })

  it('npocLevelsAt: untouched at ts (including ones touched later), excluding an unfinished session', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    t.onForming(101, 99, now) // the day-1 POC was touched at now
    expect(t.npocLevelsAt(101, now, limits).map(l => l.id)).toEqual(['NPOC_D:' + d1]) // touchedAt >= ts
    expect(t.npocLevelsAt(101, now + MIN, limits)).toEqual([])
    expect(t.npocLevelsAt(101, d1 + DAY - MIN, limits)).toEqual([]) // the session has not ended yet
    expect(t.npocLevelsAt(101, now, { ...limits, maxDistancePct: 0.01 })).toEqual([])
    expect(t.npocLevelsAt(101, d1 + 31 * DAY, limits)).toEqual([]) // age is relative to ts
  })

  it("onStored: an nPOC touched by the stored candle's H/L is marked (touchedAt = candle ts), idempotent", () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const hit = t.onStored(101, 99, now + 5 * MIN)
    expect(hit.map(p => p.sessionStart)).toEqual([d1])
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(now + 5 * MIN)
    expect(t.onStored(101, 99, now + 6 * MIN)).toEqual([])
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(now + 5 * MIN)
  })

  it('sleep scenario: a late forming mark, then ensureProfiles finds the earlier REST touch', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const late = d3 + 8 * HOUR + 7 * MIN
    t.onForming(101, 99, late)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(late)
    upsertCandles(db, SYM, makeCandles(d3 + 5 * HOUR, 1, () => ({ l: 99, h: 101, o: 100, c: 100 })))
    t.ensureProfiles(now, limits)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(d3 + 5 * HOUR)
    expect(t.npocLevelsAt(101, d3 + 8 * HOUR, limits)).toEqual([])
  })

  it('onForming: an update arriving with an earlier ts pulls the mark earlier', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    t.onForming(101, 99, now)
    t.onForming(101, 99, now - HOUR)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(now - HOUR)
  })

  it('markTouched never moves touchedAt forward', () => {
    const db = openDb(':memory:')
    upsertProfile(db, { symbol: SYM, session: 'D', sessionStart: 1000, rowSize: 1, poc: 5, vah: 6, val: 4, touchedAt: null })
    markTouched(db, SYM, 'D', 1000, 50)
    markTouched(db, SYM, 'D', 1000, 90)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(50)
    markTouched(db, SYM, 'D', 1000, 20)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(20)
  })

  it('distance: not listed for a price 9% away', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    expect(t.npocLevels(P * 1.09, now, limits)).toEqual([])
    expect(t.npocLevels(P * 1.07, now, limits)).toHaveLength(1)
  })

  it('age: a profile from 31 days ago is not listed', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const later = d1 + 31 * DAY
    expect(t.npocLevels(101, later, limits)).toEqual([])
  })

  it('a profile already touched in history: ensureProfiles fills touchedAt', () => {
    const db = seed(i => (i === 5 ? { l: 99, h: 101 } : {}))
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(d2 + 5 * MIN)
    expect(t.npocLevels(101, now, limits)).toEqual([])
  })

  it('ensureProfiles is idempotent: the second call does not rebuild the profile', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const p = listProfiles(db, SYM, 'D', 0)[0]!
    upsertProfile(db, { ...p, poc: 555 })
    t.ensureProfiles(now, limits)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.poc).toBe(555)
  })

  it('weekly and monthly sessions: the profile is built if complete', () => {
    const db = openDb(':memory:')
    const w1 = Date.UTC(2026, 10, 2) // Monday
    upsertCandles(db, SYM, makeCandles(w1, 7 * 1440))
    const t = new NpocTracker(db, inst)
    const n = Date.UTC(2026, 11, 15)
    t.ensureProfiles(n, limits)
    expect(listProfiles(db, SYM, 'W', 0).map(p => p.sessionStart)).toEqual([w1])
    expect(listProfiles(db, SYM, 'M', 0)).toHaveLength(1) // November: complete and has candles
  })

  it("prevDayValueArea: the previous day's VAH/VAL, [] if none", () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    expect(t.prevDayValueArea(now)).toEqual([])
    t.ensureProfiles(now, limits)
    const va = t.prevDayValueArea(now)
    const p2 = listProfiles(db, SYM, 'D', d2)[0]!
    expect(va.map(l => l.id)).toEqual(['VAH:' + d2, 'VAL:' + d2])
    expect(va[0]).toMatchObject({ kind: 'VAH', family: 'va', label: 'VAH', price: p2.vah })
    expect(va[1]).toMatchObject({ kind: 'VAL', label: 'VAL', price: p2.val })
  })

  it('applySecondsProfile: poc/vah/val are written, touched_at from scratch for the new POC; ensureProfiles does not overwrite', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const source = () => (db.prepare("SELECT source FROM profiles WHERE symbol = ? AND session = 'D' AND session_start = ?")
      .get(SYM, d1) as { source: string }).source
    expect(source()).toBe('1m')
    const before = listProfiles(db, SYM, 'D', 0)[0]!
    expect(before.touchedAt).toBeNull()

    t.applySecondsProfile(d1, { poc: 120, vah: 121, val: 119 }) // day 2's first candle is at 120
    const after = { ...before, poc: 120, vah: 121, val: 119, touchedAt: d2 }
    expect(listProfiles(db, SYM, 'D', 0)[0]).toEqual(after)
    expect(source()).toBe('1s')

    t.ensureProfiles(now, limits)
    expect(listProfiles(db, SYM, 'D', 0)[0]).toEqual(after)
    expect(source()).toBe('1s')

    // The old touch is not decreased, it is recomputed: 100.05 was never touched after day 1.
    t.applySecondsProfile(d1, { poc: P, vah: 101, val: 99 })
    expect(listProfiles(db, SYM, 'D', 0)[0]).toEqual({ ...before, poc: P, vah: 101, val: 99, touchedAt: null })
  })
})

describe('db/levels', () => {
  it('profile upsert/list/markTouched', () => {
    const db = openDb(':memory:')
    const r = { symbol: SYM, session: 'W' as const, sessionStart: 1000, rowSize: 1, poc: 5, vah: 6, val: 4, touchedAt: null }
    upsertProfile(db, r)
    expect(listProfiles(db, SYM, 'W', 0)).toEqual([r])
    expect(listProfiles(db, SYM, 'W', 1001)).toEqual([])
    markTouched(db, SYM, 'W', 1000, 77)
    expect(listProfiles(db, SYM, 'W', 0)[0]!.touchedAt).toBe(77)
  })

  it('manual levels', () => {
    const db = openDb(':memory:')
    const id = addManualLevel(db, SYM, 100, 'a')
    expect(listManualLevels(db, SYM)).toEqual([{ id, price: 100, label: 'a' }])
    expect(listManualLevels(db, 'ETH-USDT-SWAP')).toEqual([])
    expect(deleteManualLevel(db, id)).toBe(true)
    expect(deleteManualLevel(db, id)).toBe(false)
  })
})
