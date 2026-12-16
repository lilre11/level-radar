import { describe, expect, it } from 'vitest'
import { compareBars } from '../../../src/server/verify/compareBars.ts'
import type { Candle } from '../../../src/shared/types.ts'

const bar = (ts: number, o: number, h: number, l: number, c: number): Candle =>
  ({ ts, o, h, l, c, volCoin: 0, volQuote: 0, takerBuyCoin: null, takerCoverage: null })

const TICK = 0.1

describe('compareBars', () => {
  it('same bars: all match', () => {
    const a = [bar(1, 10, 12, 9, 11), bar(2, 11, 13, 10, 12)]
    expect(compareBars(a, a.map(b => ({ ...b })), TICK)).toEqual({ matched: 2, mismatches: [] })
  })

  it('a 1-tick difference in h counts as a mismatch', () => {
    const local = [bar(1, 10, 12, 9, 11)]
    const remote = [bar(1, 10, 12.1, 9, 11)]
    const r = compareBars(local, remote, TICK)
    expect(r.matched).toBe(0)
    expect(r.mismatches).toEqual([{ ts: 1, field: 'h', local: 12, remote: 12.1 }])
  })

  it('a difference under half a tick counts as equal', () => {
    const r = compareBars([bar(1, 10, 12, 9, 11)], [bar(1, 10.04, 12, 9, 11)], TICK)
    expect(r).toEqual({ matched: 1, mismatches: [] })
  })

  it('a bucket present remotely but not locally becomes missing', () => {
    const r = compareBars([bar(1, 10, 12, 9, 11)], [bar(1, 10, 12, 9, 11), bar(2, 5, 6, 4, 5)], TICK)
    expect(r.matched).toBe(1)
    expect(r.mismatches).toEqual([{ ts: 2, field: 'missing', local: null, remote: null }])
  })
})
