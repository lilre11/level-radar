import { describe, it, expect } from 'vitest'
import { atrWilder, sma } from '../../../src/server/market/indicators.ts'
import { makeCandles } from '../../helpers/candles.ts'

const t0 = Date.UTC(2026, 11, 1)
const flat = (i: number) => ({ h: 110, l: 100, c: 105 })

describe('atrWilder', () => {
  const fifteen = makeCandles(t0, 15, flat)
  it('the first ATR is the mean of the first 14 TR', () => {
    expect(atrWilder(fifteen)).toBe(10)
  })
  it('applies Wilder smoothing on later candles', () => {
    const sixteen = [...fifteen, ...makeCandles(t0 + 15 * 60_000, 1, () => ({ h: 130, l: 120, c: 125 }))]
    // TR = max(10, |130-105|, |120-105|) = 25
    expect(atrWilder(sixteen)).toBeCloseTo(11.0714, 3)
  })
  it('returns null with too few candles', () => {
    expect(atrWilder(fifteen.slice(0, 14))).toBeNull()
  })
})

describe('sma', () => {
  it('mean of the last n values', () => {
    expect(sma([1, 2, 3, 4], 2)).toBe(3.5)
    expect(sma([1, 2], 3)).toBeNull()
  })
})
