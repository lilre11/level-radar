import { describe, expect, it } from 'vitest'
import { applyH5, bootstrapDayMean, computeMetrics, evaluateAll, evalAlertRules, fundingSum, makeBars, makeFunding, simulateAdv } from '../../scripts/research/s15-eval.ts'
import type { Bars, Decision, Trade } from '../../scripts/research/s15-eval.ts'
import type { S15Alert, S15AlertFile } from '../../scripts/research/s15-alerts.ts'
import { HOUR, MIN } from '../../src/shared/time.ts'

const T0 = Date.UTC(2025, 10, 29)
const DAY = 1440 * MIN

function alert(over: Partial<S15Alert> = {}): S15Alert {
  return {
    id: 1, ts: T0, symbol: 'BTC-USDT-SWAP', side: 'from_below', price: 99, zoneLow: 99, zoneHigh: 101,
    members: [{ id: 'm1', kind: 'NPOC_D', family: 'npoc', price: 100 }], nextAbove: 110, nextBelow: 90,
    touchNo: 1, retest: false, prevClose: 99.9,
    plan: { dir: 'long', entry: 100, tp: 105, sl: 98, feeR: 0.1, skip: null },
    ...over,
  }
}

/** idx0 is the alert candle, the following ones come from the o/h/l/c array; the scale is consistent with tick=0.1. */
function barsOf(symbol: string, rows: Array<[number, number, number, number]>): Bars {
  const all: Array<[number, number, number, number, number]> = [[T0, 100, 101, 99, 100], ...rows.map((r, i) => [T0 + (i + 1) * MIN, r[0], r[1], r[2], r[3]] as [number, number, number, number, number])]
  return makeBars(symbol, T0, all)
}

const trendNone = { ema20: new Float64Array(0), ema50: new Float64Array(0) }
const emptyFunding = makeFunding([])

describe('S15 simulator', () => {
  it('if TP and SL are seen in the same candle, SL comes first; slippage, fee and the R formula apply', () => {
    const bars = barsOf('BTC-USDT-SWAP', [[100, 101, 99, 100], [100, 110, 95, 100]])
    const res = simulateAdv({ bars, funding: emptyFunding, alert: alert(), variant: 'H0', entryIdx: 1, dir: 1, tp: 105, sl: 98, tick: 0.1 })
    const tr = res.trade!
    expect(tr.exitReason).toBe('sl')
    expect(tr.entryFill).toBeCloseTo(100.1)
    expect(tr.exitFill).toBeCloseTo(97.9)
    expect(tr.risk).toBeCloseTo(2.1)
    expect(tr.grossR).toBeCloseTo(-2.2 / 2.1)
    expect(tr.feeR).toBeCloseTo((0.0005 * (100.1 + 97.9)) / 2.1)
    expect(tr.fundingR).toBeCloseTo(0)
    expect(tr.netR).toBeCloseTo(tr.grossR! - tr.feeR!)
    expect(tr.holdMin).toBe(2)
  })

  it('in the short direction slippage and fee work against the trade; TP works if it is not below the short stop', () => {
    const bars = barsOf('BTC-USDT-SWAP', [[100, 101, 99, 100], [100, 101, 94, 95]])
    const res = simulateAdv({ bars, funding: emptyFunding, alert: alert({ plan: { dir: 'short', entry: 100, tp: 95, sl: 102, feeR: 0.1, skip: null } }), variant: 'H0', entryIdx: 1, dir: -1, tp: 95, sl: 102, tick: 0.1 })
    const tr = res.trade!
    expect(tr.entryFill).toBeCloseTo(99.9)
    expect(tr.exitReason).toBe('tp')
    expect(tr.exitFill).toBeCloseTo(95.1)
    expect(tr.risk).toBeCloseTo(2.1)
    expect(tr.grossR).toBeCloseTo((99.9 - 95.1) / 2.1)
  })

  it('the H3 time stop exits at the close of the 240th candle with 1 tick against; TP/SL take priority up to that candle', () => {
    const flat = Array.from({ length: 250 }, () => [100, 101, 99, 100] as [number, number, number, number])
    const bars = barsOf('BTC-USDT-SWAP', flat)
    const res = simulateAdv({ bars, funding: emptyFunding, alert: alert(), variant: 'H3', entryIdx: 1, dir: 1, tp: 105, sl: 98, tick: 0.1, timeStopBars: 240 })
    const tr = res.trade!
    expect(tr.exitReason).toBe('time')
    expect(tr.holdMin).toBe(240)
    expect(tr.exitFill).toBeCloseTo(99.9)
    // If SL is seen in the 240th candle, SL applies before the time stop.
    const hit = flat.slice(); hit[239] = [100, 110, 97, 100]
    const bars2 = barsOf('BTC-USDT-SWAP', hit)
    const tr2 = simulateAdv({ bars: bars2, funding: emptyFunding, alert: alert(), variant: 'H3', entryIdx: 1, dir: 1, tp: 105, sl: 98, tick: 0.1, timeStopBars: 240 }).trade!
    expect(tr2.exitReason).toBe('sl')
    expect(tr2.exitTs).toBe(T0 + 240 * MIN)
  })

  it('funding applies only in the (entry open, exit close] range; long pays, short receives', () => {
    const bars = barsOf('BTC-USDT-SWAP', [[100, 101, 99, 100], [100, 106, 99, 105]])
    const f = makeFunding([
      { t: T0 + MIN, r: 0.01 }, // entry candle open: excluded
      { t: T0 + 3 * MIN, r: 0.001 }, // exit close: included
      { t: T0 + 4 * MIN, r: 0.5 }, // after: excluded
    ])
    expect(fundingSum(f, T0 + MIN, T0 + 3 * MIN)).toBeCloseTo(0.001)
    const long = simulateAdv({ bars, funding: f, alert: alert(), variant: 'H0', entryIdx: 1, dir: 1, tp: 105, sl: 90, tick: 0.1 }).trade!
    expect(long.exitReason).toBe('tp')
    expect(long.exitFill).toBeCloseTo(104.9)
    expect(long.risk).toBeCloseTo(10.1)
    expect(long.fundingR).toBeCloseTo((-1 * 100.1 * 0.001) / 10.1)
    const barsShort = barsOf('BTC-USDT-SWAP', [[100, 101, 99, 100], [100, 101, 94, 95]])
    const short = simulateAdv({ bars: barsShort, funding: f, alert: alert(), variant: 'H0', entryIdx: 1, dir: -1, tp: 95, sl: 110, tick: 0.1 }).trade!
    expect(short.exitReason).toBe('tp')
    expect(short.fundingR).toBeCloseTo((1 * 99.9 * 0.001) / 10.1)
  })

  it('the trade is skipped if the entry after slippage is beyond TP/SL', () => {
    const bars = barsOf('BTC-USDT-SWAP', [[120, 121, 119, 120]])
    expect(simulateAdv({ bars, funding: emptyFunding, alert: alert(), variant: 'H0', entryIdx: 1, dir: 1, tp: 105, sl: 98, tick: 0.1 }).reason).toBe('entry-beyond-tp')
  })
})

describe('S15 pre-registered rules', () => {
  it('H2: opens a trade with the H1 stop if the reward is ≥1.5R, otherwise skips with rr-filter', () => {
    const bars = barsOf('BTC-USDT-SWAP', [[100, 101, 99, 100], [100, 111, 99, 110]])
    const ok = evalAlertRules(alert({ plan: { dir: 'long', entry: 100, tp: 110, sl: 95, feeR: 0.1, skip: null } }), bars, emptyFunding, 0.1, trendNone)
    expect(ok.H1.kind).toBe('trade')
    expect((ok.H1 as Extract<Decision, { kind: 'trade' }>).trade.sl).toBeCloseTo(98.9)
    expect(ok.H2.kind).toBe('trade')
    expect((ok.H2 as Extract<Decision, { kind: 'trade' }>).trade.sl).toBeCloseTo(98.9)
    const bad = evalAlertRules(alert({ plan: { dir: 'long', entry: 100, tp: 100.5, sl: 95, feeR: 0.1, skip: null } }), bars, emptyFunding, 0.1, trendNone)
    expect(bad.H2).toEqual({ kind: 'skip', reason: 'rr-filter' })
  })

  it('H4: enters at the open of the candle after the confirmation close; an SL in the same candle cancels the confirmation', () => {
    const bars = barsOf('BTC-USDT-SWAP', [
      [100, 101, 99, 100],
      [100, 102, 99, 100], // no confirmation (the close is not above zoneHigh)
      [100, 105, 99, 104], // confirmation: close > 101
      [104, 111, 103, 110], // entry is this candle's open; TP 110 is seen
    ])
    const r = evalAlertRules(alert({ plan: { dir: 'long', entry: 100, tp: 110, sl: 95, feeR: 0.1, skip: null } }), bars, emptyFunding, 0.1, trendNone)
    expect(r.H4.kind).toBe('trade')
    const tr = (r.H4 as Extract<Decision, { kind: 'trade' }>).trade
    expect(tr.entryTs).toBe(T0 + 4 * MIN)
    expect(tr.entryFill).toBeCloseTo(104.1)
    expect(tr.exitReason).toBe('tp')

    const invalid = barsOf('BTC-USDT-SWAP', [[100, 101, 99, 100], [100, 106, 94, 104]])
    expect(evalAlertRules(alert({ plan: { dir: 'long', entry: 100, tp: 110, sl: 95, feeR: 0.1, skip: null } }), invalid, emptyFunding, 0.1, trendNone).H4).toEqual({ kind: 'skip', reason: 'confirm-invalidated' })

    const none = barsOf('BTC-USDT-SWAP', Array.from({ length: 35 }, () => [100, 101, 99, 100] as [number, number, number, number]))
    expect(evalAlertRules(alert({ plan: { dir: 'long', entry: 100, tp: 110, sl: 95, feeR: 0.1, skip: null } }), none, emptyFunding, 0.1, trendNone).H4).toEqual({ kind: 'skip', reason: 'no-confirm' })
  })

  it('H7 skips the VWAP zone, H8 skips a zone without an HTF level, H9 applies the reverse direction', () => {
    const bars = barsOf('BTC-USDT-SWAP', [[100, 101, 99, 100], [100, 106, 99, 105]])
    const vwap = alert({ members: [{ id: 'v', kind: 'VWAP_D', family: 'vwap', price: 100 }] })
    expect(evalAlertRules(vwap, bars, emptyFunding, 0.1, trendNone).H7).toEqual({ kind: 'skip', reason: 'vwap-zone' })
    expect(evalAlertRules(alert(), bars, emptyFunding, 0.1, trendNone).H8).toEqual({ kind: 'skip', reason: 'no-htf-level' })
    const htf = alert({ members: [{ id: 'n', kind: 'NPOC_W', family: 'npoc', price: 100 }] })
    expect(evalAlertRules(htf, bars, emptyFunding, 0.1, trendNone).H8.kind).toBe('trade')
    const inverse = evalAlertRules(alert(), bars, emptyFunding, 0.1, trendNone).H9
    expect(inverse.kind).toBe('trade')
    const tr = (inverse as Extract<Decision, { kind: 'trade' }>).trade
    expect(tr.dir).toBe(-1)
    expect(tr.tp).toBe(98)
    expect(tr.sl).toBe(105)
    expect(tr.exitReason).toBe('sl') // short SL 105, the candle's high is 106
  })

  it('H5: skips an alert that intersects within 24 hours the zone stopped by SL in H0, trades again once the time is up', () => {
    const a1 = alert({ id: 1, ts: 0, zoneLow: 99, zoneHigh: 101, members: [{ id: 'm1', kind: 'X', family: 'npoc', price: 100 }] })
    const a2 = alert({ id: 2, ts: 2 * HOUR, zoneLow: 100, zoneHigh: 102, members: [{ id: 'm2', kind: 'X', family: 'npoc', price: 100 }] })
    const a3 = alert({ id: 3, ts: 3 * HOUR, zoneLow: 110, zoneHigh: 112, members: [{ id: 'm3', kind: 'X', family: 'npoc', price: 100 }] })
    const a4 = alert({ id: 4, ts: 26 * HOUR, zoneLow: 99, zoneHigh: 101, members: [{ id: 'm4', kind: 'X', family: 'npoc', price: 100 }] })
    const baseTrade = (a: S15Alert, v: Trade['variant']): Decision => ({ kind: 'trade', trade: { variant: v, alertId: a.id, ts: a.ts, symbol: a.symbol, dir: 1, group: '', entryTs: a.ts + MIN, entryFill: 100, sl: 98, tp: 105, risk: 2, exitReason: a.id === 1 ? 'sl' : 'tp', exitTs: a.id === 1 ? HOUR : null, exitFill: 98, holdMin: 1, grossR: 1, feeR: 0, fundingR: 0, netR: 1 } })
    const h0 = [baseTrade(a1, 'H0'), baseTrade(a2, 'H0'), baseTrade(a3, 'H0'), baseTrade(a4, 'H0')]
    const h5 = applyH5([a1, a2, a3, a4], h0)
    expect(h5[0].kind).toBe('trade')
    expect(h5[1]).toEqual({ kind: 'skip', reason: 'stopped-zone-24h' })
    expect(h5[2].kind).toBe('trade')
    expect(h5[3].kind).toBe('trade')
  })
})

describe('S15 H6, metrics and bootstrap', () => {
  it('H6 holds a single position across two symbols; BTC first, a later alert is skipped while busy', () => {
    const flatRows: Array<[number, number, number, number]> = Array.from({ length: 5 }, () => [100, 106, 99, 100])
    const barsBtc = barsOf('BTC-USDT-SWAP', flatRows)
    const barsEth = barsOf('ETH-USDT-SWAP', flatRows)
    const mk = (symbol: string, ts: number, id: number): S15Alert => alert({ id, symbol, ts, plan: { dir: 'long', entry: 100, tp: 105, sl: 98, feeR: 0.1, skip: null } })
    const btc = mk('BTC-USDT-SWAP', T0, 1)
    const eth1 = mk('ETH-USDT-SWAP', T0, 2)
    const eth2 = mk('ETH-USDT-SWAP', T0 + 2 * MIN, 3)
    const file = (symbol: string, alerts: S15Alert[]): S15AlertFile => ({ symbol, source: 'test', from: T0, alertsFrom: T0, to: T0 + 6 * MIN, actualLastTs: T0 + 5 * MIN, cache: false, commit: null, dirty: null, generatedAt: '', durationSec: 0, minutes: 6, alertCount: alerts.length, cacheStats: null, alerts })
    const ev = evaluateAll([file('BTC-USDT-SWAP', [btc]), file('ETH-USDT-SWAP', [eth1, eth2])], {
      barsBySymbol: new Map([['BTC-USDT-SWAP', barsBtc], ['ETH-USDT-SWAP', barsEth]]),
      fundingBySymbol: new Map([['BTC-USDT-SWAP', emptyFunding], ['ETH-USDT-SWAP', emptyFunding]]),
    })
    expect(ev.decisionsByVariant.H0.map((d) => d.kind)).toEqual(['trade', 'trade', 'trade'])
    expect(ev.decisionsByVariant.H6[0].kind).toBe('trade')
    expect(ev.decisionsByVariant.H6[1]).toEqual({ kind: 'skip', reason: 'busy' })
    expect(ev.decisionsByVariant.H6[2].kind).toBe('trade')
  })

  it('metrics: mean, median, total, maxDD and day-clustered bootstrap', () => {
    const tr = (ts: number, netR: number): Trade => ({ variant: 'H0', alertId: ts, ts, symbol: 'BTC-USDT-SWAP', dir: 1, group: '', entryTs: ts + MIN, entryFill: 100, sl: 98, tp: 105, risk: 2, exitReason: 'tp', exitTs: ts + MIN, exitFill: 104, holdMin: 1, grossR: netR + 0.05, feeR: 0.05, fundingR: 0, netR })
    const decisions: Array<{ ts: number; decision: Decision }> = [
      { ts: T0, decision: { kind: 'trade', trade: tr(T0, 1) } },
      { ts: T0 + HOUR, decision: { kind: 'trade', trade: tr(T0 + HOUR, -2) } },
      { ts: T0 + DAY, decision: { kind: 'trade', trade: tr(T0 + DAY, 0.5) } },
      { ts: T0, decision: { kind: 'skip', reason: 'rr-filter' } },
      { ts: T0, decision: { kind: 'trade', trade: { ...tr(T0, 0), exitReason: 'open', exitTs: null, exitFill: null, holdMin: null, grossR: null, feeR: null, fundingR: null, netR: null } } },
    ]
    const m = computeMetrics(decisions, T0, T0 + 2 * DAY, 500, 20261215)
    expect(m.alerts).toBe(5)
    expect(m.resolved).toBe(3)
    expect(m.open).toBe(1)
    expect(m.skipped).toBe(1)
    expect(m.skipReasons).toEqual({ 'rr-filter': 1 })
    expect(m.avgNetR).toBeCloseTo(-0.5 / 3)
    expect(m.sumNetR).toBeCloseTo(-0.5)
    expect(m.medianNetR).toBeCloseTo(0.5)
    expect(m.maxDrawdownR).toBeCloseTo(2) // +1 → −2 (drawdown 2) → −0.5 (drawdown 1.5)
    expect(m.bootstrap!.lower).toBeLessThanOrEqual(m.avgNetR!)
    expect(m.bootstrap!.upper).toBeGreaterThanOrEqual(m.avgNetR!)
    expect(bootstrapDayMean([], 100, 1)).toEqual({ B: 100, seed: 1, lower: null, upper: null })
  })
})
