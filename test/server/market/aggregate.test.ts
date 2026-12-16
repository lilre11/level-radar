import { describe, it, expect } from 'vitest'
import { aggregate, isBucketComplete } from '../../../src/server/market/aggregate.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { MIN } from '../../../src/shared/time.ts'

const t0 = Date.UTC(2026, 11, 1)

describe('aggregate', () => {
  it('merges 15 1m candles into a single 15m candle', () => {
    const cs = makeCandles(t0, 15, i => ({ o: 100 + i, h: 101 + i, l: 99 + i, c: 100.5 + i }))
    expect(aggregate(cs, '15m')).toEqual([
      { ts: t0, o: 100, h: 115, l: 99, c: 114.5, volCoin: 15, volQuote: 15, takerBuyCoin: null, takerCoverage: null },
    ])
  })

  it('merges 1m candles into 5m buckets aligned to 5 minutes (including a partial first bucket)', () => {
    const cs = makeCandles(t0 + 3 * MIN, 7, i => ({ o: 100 + i, h: 101 + i, l: 99 + i, c: 100.5 + i }))
    const out = aggregate(cs, '5m')
    expect(out.map(k => k.ts)).toEqual([t0, t0 + 5 * MIN])
    expect(out[1]).toEqual({ ts: t0 + 5 * MIN, o: 102, h: 107, l: 101, c: 106.5, volCoin: 5, volQuote: 5, takerBuyCoin: null, takerCoverage: null })
    expect(out[0]!.volCoin).toBe(2)
  })

  it('includes the partial bucket too and sorts ascending', () => {
    const out = aggregate(makeCandles(t0, 20), '15m')
    expect(out.map(k => k.ts)).toEqual([t0, t0 + 15 * MIN])
    expect(out[1]!.volCoin).toBe(5)
  })

  it('week boundary: Sunday 23:59 and Monday 00:00 are separate buckets', () => {
    const monday = Date.UTC(2026, 11, 7) // 2026-12-07 Monday
    const cs = makeCandles(monday - MIN, 2)
    const out = aggregate(cs, '1w')
    expect(out.map(k => k.ts)).toEqual([monday - 7 * 24 * 60 * MIN, monday])
  })

  it('taker fields: the sum if all are set, null if one is null', () => {
    const full = makeCandles(t0, 2, () => ({ takerBuyCoin: 0.5, takerCoverage: 1 }))
    expect(aggregate(full, '15m')[0]).toMatchObject({ takerBuyCoin: 1, takerCoverage: 1 })
    const part = makeCandles(t0, 2, i => (i === 0 ? { takerBuyCoin: 0.5, takerCoverage: 1 } : {}))
    expect(aggregate(part, '15m')[0]).toMatchObject({ takerBuyCoin: null, takerCoverage: 0 })
    const mixed = makeCandles(t0, 2, i => ({ takerBuyCoin: 0.5, takerCoverage: i === 0 ? 1 : 0 }))
    expect(aggregate(mixed, '15m')[0]).toMatchObject({ takerBuyCoin: 1, takerCoverage: 0 })
  })

  it('empty input returns empty', () => {
    expect(aggregate([], '1h')).toEqual([])
  })
})

describe('isBucketComplete', () => {
  it('a bucket is complete if its end is equal to or less than the last closed 1m + 1 min', () => {
    expect(isBucketComplete(t0, '15m', t0 + 14 * MIN)).toBe(true)
    expect(isBucketComplete(t0, '15m', t0 + 13 * MIN)).toBe(false)
  })
})
