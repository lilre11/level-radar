import { describe, expect, it } from 'vitest'
import { formatPct, formatPrice, formatTR } from '../../src/shared/format.ts'

describe('formatTR', () => {
  it('UTC+3 olarak dd.MM HH:mm yazar', () => {
    expect(formatTR(Date.UTC(2026, 11, 3, 13, 30))).toBe('03.12 16:30')
    expect(formatTR(Date.UTC(2026, 11, 31, 22, 15))).toBe('01.01 01:15')
  })
})

describe('formatPct', () => {
  it('işaretli yüzde yazar, eksi için U+2212 kullanır', () => {
    expect(formatPct(0.0084)).toBe('+%0,84')
    expect(formatPct(-0.012)).toBe('−%1,20')
  })
  it('0,00 olarak yuvarlanan değeri eksisiz yazar', () => {
    expect(formatPct(-0.00001)).toBe('+%0,00')
    expect(formatPct(-0)).toBe('+%0,00')
  })
})

describe('formatPrice', () => {
  it('tickSz ondalığıyla ve binlik noktayla yazar', () => {
    expect(formatPrice(94312.5, 0.1)).toBe('94.312,5')
    expect(formatPrice(3512.07, 0.01)).toBe('3.512,07')
  })
})
