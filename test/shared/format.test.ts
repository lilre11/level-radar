import { describe, expect, it } from 'vitest'
import { formatPct, formatPrice, formatTR } from '../../src/shared/format.ts'

describe('formatTR', () => {
  it('writes dd.MM HH:mm in UTC+3', () => {
    expect(formatTR(Date.UTC(2026, 11, 3, 13, 30))).toBe('03.12 16:30')
    expect(formatTR(Date.UTC(2026, 11, 31, 22, 15))).toBe('01.01 01:15')
  })
})

describe('formatPct', () => {
  it('writes a signed percentage, using U+2212 for minus', () => {
    expect(formatPct(0.0084)).toBe('+0.84%')
    expect(formatPct(-0.012)).toBe('−1.20%')
  })
  it('writes values that round to 0.00 without a minus', () => {
    expect(formatPct(-0.00001)).toBe('+0.00%')
    expect(formatPct(-0)).toBe('+0.00%')
  })
})

describe('formatPrice', () => {
  it('uses the tickSz decimals and comma thousands separators', () => {
    expect(formatPrice(94312.5, 0.1)).toBe('94,312.5')
    expect(formatPrice(3512.07, 0.01)).toBe('3,512.07')
  })
})
