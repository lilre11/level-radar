import type { Candle } from '../../src/shared/types.ts'
import { HOUR, MIN } from '../../src/shared/time.ts'

/** 1m aralıklı mumlar; varsayılan o=h=l=c=100, volCoin=1, volQuote=1. */
export function makeCandles(startTs: number, n: number, f?: (i: number) => Partial<Candle>): Candle[] {
  return Array.from({ length: n }, (_, i) => ({
    ts: startTs + i * MIN,
    o: 100, h: 100, l: 100, c: 100,
    volCoin: 1, volQuote: 1,
    takerBuyCoin: null, takerCoverage: null,
    ...f?.(i),
  }))
}

/** Deterministik rastgele yürüyüş (mulberry32); geçerli OHLC: h ≥ max(o,c), l ≤ min(o,c). */
export function seededCandles(startTs: number, n: number, seed: number): Candle[] {
  let s = seed >>> 0
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  let price = 1000
  return Array.from({ length: n }, (_, i) => {
    const o = price
    const c = Math.max(1, o + (rand() - 0.5) * 10)
    const h = Math.max(o, c) + rand() * 3
    const l = Math.min(o, c) - rand() * 3
    const volCoin = 1 + rand() * 9
    price = c
    return {
      ts: startTs + i * MIN, o, h, l: Math.max(0.5, l), c,
      volCoin, volQuote: volCoin * c,
      takerBuyCoin: null, takerCoverage: null,
    }
  })
}

/** 1H aralıklı mumlar; varsayılan o=h=l=c=100, volCoin=1, volQuote=1. */
export function makeHourlyCandles(startTs: number, n: number, f?: (i: number) => Partial<Candle>): Candle[] {
  return Array.from({ length: n }, (_, i) => ({
    ts: startTs + i * HOUR,
    o: 100, h: 100, l: 100, c: 100,
    volCoin: 1, volQuote: 1,
    takerBuyCoin: null, takerCoverage: null,
    ...f?.(i),
  }))
}
