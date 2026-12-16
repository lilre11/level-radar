import { describe, expect, it } from 'vitest'
import type { Signal } from '../../src/shared/signals.ts'
import { formatPoints, priceToR, scorePartLabel } from '../../src/web/signalFormat.ts'
import { planRange, signalCandleWindow, signalInRange, signalLines, signalMarkers } from '../../src/web/chart/signalOverlays.ts'

const HOUR = 3_600_000
const SHIFT = 3 * HOUR
const T0 = Date.UTC(2026, 11, 1, 20, 30) // open of the trigger candle (15m)

const sig = (p: Partial<Signal> = {}): Signal => ({
  id: 7, ts: T0 + 15 * 60_000, symbol: 'BTC-USDT-SWAP', tf: '15m', trigger: 'reaction', direction: 'long', entry: 100, sl: 99, tp1: 102, tp2: 104,
  score: 51, scoreParts: [], zoneMembers: [], families: ['daily'], levelsSnapshot: [], notes: [], paramVersion: 1, sent: true,
  reasons: [], primaryState: null, state: 'open', tp1Hit: false, rGross: null, rNet: null, mfeR: 0, maeR: 0, resolvedAt: null,
  lastCheckedTs: 0, userAction: null, telegramMsgId: null, ...p,
})

describe('signalMarkers', () => {
  it('time = trigger candle open + TR shift (seconds); not the close', () => {
    const [m] = signalMarkers([sig()], '15m', SHIFT)
    expect(m!.time).toBe((T0 + SHIFT) / 1000)
  })
  it('long: up arrow below; short: down arrow above; id is the signal id', () => {
    const [l, s] = signalMarkers([sig({ id: 1 }), sig({ id: 2, direction: 'short' })], '15m', SHIFT)
    expect(l).toMatchObject({ id: '1', position: 'belowBar', shape: 'arrowUp' })
    expect(s).toMatchObject({ id: '2', position: 'aboveBar', shape: 'arrowDown' })
  })
  it('only sent signals', () => {
    expect(signalMarkers([sig({ id: 1, sent: false }), sig({ id: 2 })], '15m', SHIFT).map(m => m.id)).toEqual(['2'])
  })
  it('if the chart timeframe is larger, the marker snaps to the open of the bar that contains it', () => {
    const [h] = signalMarkers([sig()], '1h', SHIFT)
    expect(h!.time).toBe((Date.UTC(2026, 11, 1, 20, 0) + SHIFT) / 1000)
    const [d] = signalMarkers([sig()], '1d', SHIFT)
    expect(d!.time).toBe((Date.UTC(2026, 11, 1, 0, 0) + SHIFT) / 1000)
  })
  it('4h signal: trigger candle is the 4h open', () => {
    const open = Date.UTC(2026, 11, 1, 16, 0)
    const [m] = signalMarkers([sig({ tf: '4h', ts: open + 4 * HOUR })], '4h', SHIFT)
    expect(m!.time).toBe((open + SHIFT) / 1000)
  })
  it('returns sorted ascending by time', () => {
    const a = sig({ id: 1, ts: T0 + 3 * 15 * 60_000 })
    const b = sig({ id: 2, ts: T0 + 15 * 60_000 })
    expect(signalMarkers([a, b], '15m', SHIFT).map(m => m.id)).toEqual(['2', '1'])
  })
})

describe('signalMarkers: loaded candle range (F2)', () => {
  const M15 = 15 * 60_000
  const t0 = (T0 + SHIFT) / 1000 // bar time of the sig() marker
  const range = { from: t0 - 10 * M15 / 1000, to: t0 + 10 * M15 / 1000 }
  it('signals before the first bar and after the last bar are dropped; those in range (ends included) stay', () => {
    const before = sig({ id: 1, ts: T0 - 11 * M15 + M15 })
    const first = sig({ id: 2, ts: T0 - 10 * M15 + M15 })
    const inside = sig({ id: 3 })
    const last = sig({ id: 4, ts: T0 + 10 * M15 + M15 })
    const after = sig({ id: 5, ts: T0 + 11 * M15 + M15 })
    expect(signalMarkers([before, first, inside, last, after], '15m', SHIFT, range).map(m => m.id)).toEqual(['2', '3', '4'])
  })
  it('no filtering if no range is given (signal-time chart)', () => {
    expect(signalMarkers([sig({ ts: T0 - 9999 * M15 })], '15m', SHIFT)).toHaveLength(1)
  })
  it('empty range (no candles): no markers', () => {
    expect(signalMarkers([sig()], '15m', SHIFT, null)).toEqual([])
  })
  it('4h signal on a finer timeframe: bar time is the 4h open, filtered by the range', () => {
    const open = Date.UTC(2026, 11, 1, 16, 0)
    const s4 = sig({ tf: '4h', ts: open + 4 * HOUR })
    const at = (open + SHIFT) / 1000
    expect(signalMarkers([s4], '15m', SHIFT, { from: at - 3600, to: at + 3600 }).map(m => m.id)).toEqual(['7'])
    expect(signalMarkers([s4], '15m', SHIFT, { from: at + 900, to: at + 7200 })).toEqual([])
  })
})

describe('signalInRange / planRange (F3)', () => {
  const at = (T0 + SHIFT) / 1000
  it('true if the trigger bar is in range, false if not, false if there is no range', () => {
    expect(signalInRange(sig(), '15m', SHIFT, { from: at, to: at + 900 })).toBe(true)
    expect(signalInRange(sig(), '15m', SHIFT, { from: at + 900, to: at + 1800 })).toBe(false)
    expect(signalInRange(sig(), '15m', SHIFT, { from: at - 1800, to: at - 900 })).toBe(false)
    expect(signalInRange(sig(), '15m', SHIFT, null)).toBe(false)
  })
  it('plan range: lowest / highest price among entry, SL, TP1 and TP2 if present', () => {
    expect(planRange(sig())).toEqual({ lo: 99, hi: 104 })
    expect(planRange(sig({ tp2: null }))).toEqual({ lo: 99, hi: 102 })
    expect(planRange(sig({ direction: 'short', entry: 100, sl: 101, tp1: 98, tp2: 95 }))).toEqual({ lo: 95, hi: 101 })
  })
})

describe('signalLines', () => {
  it('entry, SL, TP1, TP2', () => {
    expect(signalLines(sig()).map(l => [l.title, l.price])).toEqual([['Entry', 100], ['SL', 99], ['TP1', 102], ['TP2', 104]])
  })
  it('3 lines if there is no TP2', () => {
    expect(signalLines(sig({ tp2: null })).map(l => l.title)).toEqual(['Entry', 'SL', 'TP1'])
  })
  it('styles and colours: SL dashed negative, TP positive, entry neutral', () => {
    const [e, sl, tp1] = signalLines(sig())
    expect(e).toMatchObject({ style: 'solid', color: 'var(--text-2)' })
    expect(sl).toMatchObject({ style: 'dashed', color: 'var(--neg)' })
    expect(tp1).toMatchObject({ style: 'solid', color: 'var(--pos)' })
  })
})

describe('signalCandleWindow', () => {
  const M15 = 15 * 60_000
  it('trigger candle is between the first/last bar of the window; 40 candles after for an open signal', () => {
    const w = signalCandleWindow(sig())
    expect(w.triggerOpen).toBe(T0)
    expect(w.from).toBe(T0 - 40 * M15)
    expect(w.to).toBe(T0 + 41 * M15)
  })
  it('for a resolved signal, up to 3 candles after the outcome (min 20, max 120)', () => {
    expect(signalCandleWindow(sig({ resolvedAt: T0 + 50 * M15 })).to).toBe(T0 + 54 * M15)
    expect(signalCandleWindow(sig({ resolvedAt: T0 + M15 })).to).toBe(T0 + 21 * M15)
    expect(signalCandleWindow(sig({ resolvedAt: T0 + 9000 * M15 })).to).toBe(T0 + 121 * M15)
  })
  it('limit = number of bars in the window (below the server limit)', () => {
    for (const r of [null, T0 + M15, T0 + 50 * M15, T0 + 9000 * M15]) {
      const w = signalCandleWindow(sig({ resolvedAt: r }))
      expect(w.limit).toBe((w.to - w.from) / M15)
      expect(w.limit).toBeLessThanOrEqual(1500)
    }
  })
  it('window does not depend on now: an old signal gives the same window', () => {
    const old = sig({ ts: T0 - 400 * 24 * 3_600_000 + 15 * 60_000 })
    expect(signalCandleWindow(old).limit).toBe(81)
  })
})

describe('priceToR', () => {
  it('R multiple for long and short', () => {
    expect(priceToR(sig(), 102)).toBe(2)
    expect(priceToR(sig(), 99)).toBe(-1)
    expect(priceToR(sig({ direction: 'short', entry: 100, sl: 101 }), 98)).toBe(2)
    expect(priceToR(sig({ direction: 'short', entry: 100, sl: 101 }), 101)).toBe(-1)
  })
})

describe('scorePartLabel', () => {
  it('labels that depend on trigger and breakout', () => {
    expect(scorePartLabel('trigger', 'crt')).toBe('Trigger: CRT sweep')
    expect(scorePartLabel('oi', 'reaction')).toBe('OI decrease ≥ 0.5% (30 min)')
    expect(scorePartLabel('oi', 'breakout')).toBe('OI increase ≥ 0.5% (30 min)')
    expect(scorePartLabel('macro', 'reaction')).toBe('Macro event within ±30 min')
    expect(scorePartLabel('new_key', 'reaction')).toBe('new_key')
  })
})

describe('formatPoints', () => {
  it('signed points', () => {
    expect([formatPoints(25), formatPoints(0), formatPoints(-15)]).toEqual(['+25', '0', '−15'])
  })
})
