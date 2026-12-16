import { describe, it, expect } from 'vitest'
import { computeStats } from '../../../src/server/signals/stats.ts'
import type { Signal } from '../../../src/shared/signals.ts'

let nextId = 1
/** Default: a resolved TP2 signal. */
function sig(over: Partial<Signal> = {}): Signal {
  return {
    id: nextId++, ts: 0, symbol: 'BTC-USDT-SWAP', tf: '1h', trigger: 'reaction', direction: 'long',
    entry: 100, sl: 95, tp1: 110, tp2: 120, score: 70, scoreParts: [],
    zoneMembers: [], families: ['daily'], levelsSnapshot: [], notes: [],
    paramVersion: 1, sent: true, reasons: [], primaryState: null,
    state: 'tp2', tp1Hit: true, rGross: 3, rNet: 2.9, mfeR: 4, maeR: -0.2,
    resolvedAt: 1, lastCheckedTs: 1, userAction: null, telegramMsgId: null,
    ...over,
  }
}
const sl = (o: Partial<Signal> = {}) => sig({ state: 'sl', tp1Hit: false, rGross: -1, rNet: -1.1, ...o })
const tp1 = (o: Partial<Signal> = {}) => sig({ state: 'tp1', tp2: null, rGross: 2, rNet: 1.9, ...o })
const be = (o: Partial<Signal> = {}) => sig({ state: 'be', rGross: 1, rNet: 0.9, ...o })
const ambiguous = (o: Partial<Signal> = {}) => sig({ state: 'ambiguous', tp1Hit: false, rGross: -1, rNet: -1.1, ...o })
const timeout = (o: Partial<Signal> = {}) => sig({ state: 'timeout', tp1Hit: false, rGross: 0.5, rNet: 0.4, ...o })
/** Open: no resolvedAt. */
const open = (o: Partial<Signal> = {}) => sig({ state: 'open', tp1Hit: false, rGross: null, rNet: null, resolvedAt: null, ...o })
/** Skipped (data_gap / no_target): state 'open', no R, but resolvedAt is set. */
const skipped = (o: Partial<Signal> = {}) => sig({
  state: 'open', tp1Hit: false, rGross: null, rNet: null, resolvedAt: 5, reasons: ['no_target'], primaryState: 'no_target', ...o,
})

describe('computeStats', () => {
  it('empty input: zeros and null ratios', () => {
    const s = computeStats([])
    expect(s.totals).toEqual({
      n: 0, decided: 0, tp1Pct: null, tp2Pct: null, slPct: null, avgRGross: null, avgRNet: null,
      ambiguous: 0, timeout: 0, open: 0,
    })
    expect(s.breakdown).toEqual([])
  })

  it('decided = sl | tp1 (resolved) | tp2 | be; percentages are divided by decided', () => {
    const s = computeStats([sl(), sl(), tp1(), sig(), be()]) // 2 sl, 1 tp1, 1 tp2, 1 be
    expect(s.totals.n).toBe(5)
    expect(s.totals.decided).toBe(5)
    expect(s.totals.slPct).toBeCloseTo(40)
    expect(s.totals.tp1Pct).toBeCloseTo(60) // those that reached TP1: tp1 + tp2 + be
    expect(s.totals.tp2Pct).toBeCloseTo(20)
    expect(s.totals.avgRGross).toBeCloseTo((-1 - 1 + 2 + 3 + 1) / 5)
    expect(s.totals.avgRNet).toBeCloseTo((-1.1 - 1.1 + 1.9 + 2.9 + 0.9) / 5)
  })

  it('ambiguous: excluded from the decided count and the hit-rate denominator, counts as -1 in the average R', () => {
    const s = computeStats([tp1(), ambiguous()])
    expect(s.totals.ambiguous).toBe(1)
    expect(s.totals.decided).toBe(1)
    expect(s.totals.tp1Pct).toBeCloseTo(100)
    expect(s.totals.avgRGross).toBeCloseTo((2 - 1) / 2)
    expect(s.totals.avgRNet).toBeCloseTo((1.9 - 1.1) / 2)
  })

  it('an ambiguous row without R counts as -1', () => {
    const s = computeStats([ambiguous({ rGross: null, rNet: null })])
    expect(s.totals.avgRGross).toBe(-1)
    expect(s.totals.avgRNet).toBe(-1)
  })

  it('timeout: excluded from the decided count and hitRate, enters the average R; TP1 % (§10.7) counts a timeout after TP1', () => {
    const s = computeStats([sl(), timeout(), timeout({ tp1Hit: true, rGross: 1.5, rNet: 1.4 })])
    expect(s.totals.timeout).toBe(2)
    expect(s.totals.decided).toBe(1)
    expect(s.totals.tp1Pct).toBeCloseTo(100 / 3) // among sl + 2 timeouts, 1 reached TP1
    expect(s.breakdown[0]!.hitRate).toBe(0) // hitRate is among decided only
    expect(s.totals.slPct).toBe(100)
    expect(s.totals.avgRGross).toBeCloseTo((-1 + 0.5 + 1.5) / 3)
  })

  it('open = resolvedAt unset; an intermediate TP1 (no R) counts as open and does not enter the average', () => {
    const mid = open({ state: 'tp1', tp1Hit: true })
    const s = computeStats([open(), mid, sl()])
    expect(s.totals.open).toBe(2)
    expect(s.totals.decided).toBe(1)
    expect(s.totals.avgRGross).toBe(-1)
  })

  it('skipped (resolvedAt set, state open, no R): not open, not decided, not in the average', () => {
    const s = computeStats([skipped(), tp1()])
    expect(s.totals.open).toBe(0)
    expect(s.totals.decided).toBe(1)
    expect(s.totals.avgRGross).toBe(2)
    expect(s.totals.avgRNet).toBe(1.9)
  })

  it('TP1 % denominator: excluding ambiguous, skipped and open rows', () => {
    const s = computeStats([tp1(), ambiguous(), skipped(), open(), open({ state: 'tp1', tp1Hit: true })])
    expect(s.totals.tp1Pct).toBe(100)
    expect(computeStats([ambiguous(), skipped(), open()]).totals.tp1Pct).toBeNull()
  })

  it('with nothing decided the tp2/sl ratios are null; the average only counts rows that have R', () => {
    const s = computeStats([open(), timeout()])
    expect(s.totals.decided).toBe(0)
    expect(s.totals.tp1Pct).toBe(0) // denominator: timeout
    expect(s.totals.tp2Pct).toBeNull()
    expect(s.totals.slPct).toBeNull()
    expect(s.totals.avgRGross).toBe(0.5)
    expect(computeStats([open()]).totals.avgRGross).toBeNull()
  })

  it('breakdown: per (trigger, tf, family); a multi-family signal is counted in each of its families', () => {
    const s = computeStats([
      tp1({ families: ['daily', 'weekly'] }),
      sl({ families: ['daily'] }),
      sl({ trigger: 'crt', tf: '4h', families: ['npoc'] }),
    ])
    const row = (trigger: string, tf: string, family: string) =>
      s.breakdown.find(b => b.trigger === trigger && b.tf === tf && b.family === family)
    const daily = row('reaction', '1h', 'daily')!
    expect(daily.n).toBe(2)
    expect(daily.decided).toBe(2)
    expect(daily.hitRate).toBeCloseTo(50)
    expect(daily.avgRGross).toBeCloseTo(0.5)
    expect(daily.familyCountAvg).toBeCloseTo(1.5) // 2 and 1 families
    const weekly = row('reaction', '1h', 'weekly')!
    expect(weekly.n).toBe(1)
    expect(weekly.hitRate).toBeCloseTo(100)
    expect(weekly.familyCountAvg).toBe(2)
    expect(row('crt', '4h', 'npoc')!.hitRate).toBe(0)
    expect(s.breakdown).toHaveLength(3)
    // the totals count once per signal
    expect(s.totals.n).toBe(3)
  })

  it('in the breakdown, ambiguous/timeout/skipped: excluded from the hitRate share, counted by R', () => {
    const s = computeStats([tp1(), ambiguous(), timeout(), skipped()])
    const b = s.breakdown[0]!
    expect(b.n).toBe(4)
    expect(b.decided).toBe(1)
    expect(b.hitRate).toBeCloseTo(100)
    expect(b.avgRGross).toBeCloseTo((2 - 1 + 0.5) / 3)
    expect(b.avgRNet).toBeCloseTo((1.9 - 1.1 + 0.4) / 3)
  })

  it('in the breakdown, hitRate is null if nothing is decided', () => {
    expect(computeStats([open()]).breakdown[0]!.hitRate).toBeNull()
  })

  it('lowSample = decided < 100', () => {
    const many = (n: number) => Array.from({ length: n }, () => sl())
    expect(computeStats(many(99)).breakdown[0]!.lowSample).toBe(true)
    expect(computeStats(many(100)).breakdown[0]!.lowSample).toBe(false)
    // ambiguous/open rows do not inflate the decided count
    expect(computeStats([...many(99), open(), ambiguous(), timeout()]).breakdown[0]!.lowSample).toBe(true)
  })

  it('a signal without a family is not in the breakdown but is in the totals', () => {
    const s = computeStats([sl({ families: [] })])
    expect(s.breakdown).toEqual([])
    expect(s.totals.n).toBe(1)
  })

  it('the breakdown order is deterministic (trigger, tf, family)', () => {
    const s = computeStats([
      sl({ trigger: 'reaction', tf: '4h', families: ['weekly', 'daily'] }),
      sl({ trigger: 'breakout', tf: '15m', families: ['vwap'] }),
    ])
    expect(s.breakdown.map(b => `${b.trigger}/${b.tf}/${b.family}`)).toEqual([
      'breakout/15m/vwap', 'reaction/4h/daily', 'reaction/4h/weekly',
    ])
  })
})
