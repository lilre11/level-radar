import { describe, expect, it } from 'vitest'
import type { AlertOutcome, AlertPlan, LevelAlert } from '../../src/shared/alerts.ts'
import { alertMarkers } from '../../src/web/chart/alertOverlays.ts'
import { alertQuery, formatFeeR, formatNextZone, formatZoneRange, memberTags, planStatus, SIDE_LABEL, summarizeAlerts } from '../../src/web/alertFormat.ts'

const SHIFT = 3 * 3_600_000
const T0 = Date.UTC(2026, 11, 1, 20, 7) // 20:07 UTC (1m candle open)

const alert = (p: Partial<LevelAlert> = {}): LevelAlert => ({
  id: 1, ts: T0, symbol: 'BTC-USDT-SWAP', side: 'from_below', price: 95_000, zoneLow: 95_000, zoneHigh: 95_120.5,
  members: [{ id: 'a', symbol: 'BTC-USDT-SWAP', kind: 'PDH', family: 'daily', price: 95_000, label: 'PDH' }],
  nextAbove: 96_000, nextBelow: null, sent: true, touchNo: 1, retest: false, ...p,
})

describe('alert formats', () => {
  it('zone range', () => {
    expect(formatZoneRange(95_000, 95_120.5, 0.1)).toBe('95,000.0 – 95,120.5')
    expect(formatZoneRange(95_000, 95_000, 0.1)).toBe('95,000.0')
  })
  it('next zone: price or —', () => {
    expect(formatNextZone(96_000, 0.1)).toBe('96,000.0')
    expect(formatNextZone(null, 0.1)).toBe('—')
  })
  it('side labels', () => {
    expect(SIDE_LABEL.from_below).toContain('From below')
    expect(SIDE_LABEL.from_above).toContain('From above')
  })
  it('member tags', () => {
    expect(memberTags(alert())).toEqual([{ label: 'PDH', family: 'daily' }])
  })
  it('query: empty symbol is not added', () => {
    expect(alertQuery('', 200).toString()).toBe('limit=200')
    expect(alertQuery('ETH-USDT-SWAP', 50).toString()).toBe('symbol=ETH-USDT-SWAP&limit=50')
  })
})

const open: AlertPlan = { dir: 'long', entry: 100, tp: 101, sl: 98, feeR: 0.05, skip: null }
const skip: AlertPlan = { dir: 'short', entry: 100, skip: 'no_key_level', feeR: null }
const out = (result: 'tp' | 'sl', rNet: number): AlertOutcome => ({ result, ts: T0, rNet })

describe('alert plan', () => {
  it('fee R format', () => {
    expect(formatFeeR(0.049)).toBe('0.05')
    expect(formatFeeR(null)).toBe('—')
  })
  it('plan status', () => {
    expect(planStatus({ plan: null, outcome: null })).toBe('none')
    expect(planStatus({})).toBe('none')
    expect(planStatus({ plan: skip, outcome: null })).toBe('skip')
    expect(planStatus({ plan: open, outcome: null })).toBe('open')
    expect(planStatus({ plan: open, outcome: out('tp', 0.45) })).toBe('tp')
    expect(planStatus({ plan: open, outcome: out('sl', -1.05) })).toBe('sl')
  })
  it('summary: old rows are not counted, no-trade is separate, average over closed', () => {
    const s = summarizeAlerts([
      alert({ plan: null }),
      alert({ plan: skip }),
      alert({ plan: open }),
      alert({ plan: open, outcome: out('tp', 0.45) }),
      alert({ plan: open, outcome: out('sl', -1.05) }),
      alert({ plan: open, outcome: out('tp', 0.5) }),
    ])
    expect(s).toMatchObject({ planned: 4, closed: 3, open: 1, wins: 2, skipped: 1 })
    expect(s.winPct).toBeCloseTo(66.667, 2)
    expect(s.totalR).toBeCloseTo(-0.1, 10)
    expect(s.avgR).toBeCloseTo(-0.1 / 3, 10)
  })
  it('summary: no closed rows means null rate and average', () => {
    expect(summarizeAlerts([alert({ plan: open })])).toMatchObject({ planned: 1, closed: 0, open: 1, winPct: null, avgR: null, totalR: 0 })
    expect(summarizeAlerts([])).toMatchObject({ planned: 0, skipped: 0, winPct: null })
  })
})

describe('alertMarkers', () => {
  it('from below ▼ above the bar, from above ▲ below it; id has an a prefix', () => {
    const [a, b] = alertMarkers([alert({ id: 3 }), alert({ id: 4, side: 'from_above', ts: T0 + 15 * 60_000 })], '1m', SHIFT)
    expect(a).toMatchObject({ id: 'a3', position: 'aboveBar', shape: 'arrowDown' })
    expect(b).toMatchObject({ id: 'a4', position: 'belowBar', shape: 'arrowUp' })
  })
  it('snaps to the timeframe bar open, TRT-shifted', () => {
    const [m] = alertMarkers([alert()], '1h', SHIFT)
    expect(m!.time).toBe((Date.UTC(2026, 11, 1, 20, 0) + SHIFT) / 1000)
  })
  it('those outside the loaded range are dropped; none if the range is null', () => {
    const t = (T0 - 7 * 60_000 + SHIFT) / 1000
    expect(alertMarkers([alert()], '1h', SHIFT, { from: t, to: t })).toHaveLength(1)
    expect(alertMarkers([alert()], '1h', SHIFT, { from: t + 1, to: t + 2 })).toHaveLength(0)
    expect(alertMarkers([alert()], '1h', SHIFT, null)).toHaveLength(0)
  })
  it('sorted ascending by time', () => {
    const ms = alertMarkers([alert({ id: 1, ts: T0 + 120_000 }), alert({ id: 2 })], '1m', SHIFT)
    expect(ms.map(m => m.id)).toEqual(['a2', 'a1'])
  })
})
