import { describe, expect, it } from 'vitest'
import { tfEnd, tfStart } from '../../src/shared/time.ts'

// 2026-12-03 perşembe
describe('tfStart', () => {
  it('haftayı pazartesi 00:00 UTC başlatır', () => {
    expect(tfStart(Date.UTC(2026, 11, 3, 15, 7), '1w')).toBe(Date.UTC(2026, 10, 30))
    expect(tfStart(Date.UTC(2026, 10, 30, 0, 0), '1w')).toBe(Date.UTC(2026, 10, 30))
    expect(tfStart(Date.UTC(2026, 10, 29, 23, 59), '1w')).toBe(Date.UTC(2026, 10, 23))
  })
  it('ayı ayın 1i 00:00 UTC başlatır', () => {
    expect(tfStart(Date.UTC(2026, 11, 3, 5), '1M')).toBe(Date.UTC(2026, 11, 1))
  })
  it('5m kovasını epoch aritmetiğiyle hizalar', () => {
    expect(tfStart(Date.UTC(2026, 11, 3, 7, 44, 59), '5m')).toBe(Date.UTC(2026, 11, 3, 7, 40))
    expect(tfStart(Date.UTC(2026, 11, 3, 7, 45), '5m')).toBe(Date.UTC(2026, 11, 3, 7, 45))
    expect(tfStart(Date.UTC(2026, 11, 3, 7, 49, 59), '5m')).toBe(Date.UTC(2026, 11, 3, 7, 45))
  })
  it('6h, 4h ve 15m kovalarını epoch aritmetiğiyle hizalar', () => {
    expect(tfStart(Date.UTC(2026, 11, 3, 13, 59), '6h')).toBe(Date.UTC(2026, 11, 3, 12))
    expect(tfStart(Date.UTC(2026, 11, 3, 7, 30), '4h')).toBe(Date.UTC(2026, 11, 3, 4))
    expect(tfStart(Date.UTC(2026, 11, 3, 7, 44, 59), '15m')).toBe(Date.UTC(2026, 11, 3, 7, 30))
  })
})

describe('tfEnd', () => {
  it('bir sonraki kovanın başını döndürür', () => {
    expect(tfEnd(Date.UTC(2026, 11, 1), '1M')).toBe(Date.UTC(2027, 0, 1))
    expect(tfEnd(Date.UTC(2028, 1, 1), '1M')).toBe(Date.UTC(2028, 2, 1))
    expect(tfEnd(Date.UTC(2026, 11, 3, 7, 40), '5m')).toBe(Date.UTC(2026, 11, 3, 7, 45))
    expect(tfEnd(Date.UTC(2026, 10, 30), '1w')).toBe(Date.UTC(2026, 11, 7))
  })
})
