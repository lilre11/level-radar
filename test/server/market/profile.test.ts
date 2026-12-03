import { describe, it, expect } from 'vitest'
import { buildProfile, rowSizeFor } from '../../../src/server/market/profile.ts'
import { makeCandles } from '../../helpers/candles.ts'

const t0 = Date.UTC(2026, 11, 1)
const A = makeCandles(t0, 1, () => ({ h: 100.9, l: 100.0, volCoin: 10 }))[0]!
const B = makeCandles(t0 + 60_000, 1, () => ({ h: 100.4, l: 100.1, volCoin: 6 }))[0]!

describe('rowSizeFor', () => {
  it('tickSz ondalığına yuvarlar', () => {
    expect(rowSizeFor(95000, 0.1)).toBe(19)
    expect(rowSizeFor(3500, 0.01)).toBe(0.7)
  })
  it('en az tickSz', () => {
    expect(rowSizeFor(10, 0.1)).toBe(0.1)
  })
})

describe('buildProfile', () => {
  it('POC ve değer alanı', () => {
    expect(buildProfile([A, B], 0.5)).toEqual({ rowSize: 0.5, poc: 100.25, vah: 101.0, val: 100.0, totalVol: 16 })
  })
  it('hacim 0 ise null', () => {
    expect(buildProfile([{ ...A, volCoin: 0 }], 0.5)).toBeNull()
    expect(buildProfile([], 0.5)).toBeNull()
  })
  it('eşitlikte POC oturum orta noktasına en yakın satır', () => {
    // rowSize 1: satır 100 ve 104 eşit hacim; orta nokta 102.9 -> satır 104 (merkez 104.5) daha yakın
    const lo = makeCandles(t0, 1, () => ({ h: 100.9, l: 100.9, volCoin: 5 }))[0]!
    const hi = makeCandles(t0 + 60_000, 1, () => ({ h: 104.9, l: 104.9, volCoin: 5 }))[0]!
    expect(buildProfile([lo, hi], 1)!.poc).toBe(104.5)
  })
})
