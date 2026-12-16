import { describe, expect, it } from 'vitest'
import { tfEnd, tfStart } from '../../src/shared/time.ts'

// 2026-12-03 is a Thursday
describe('tfStart', () => {
  it('starts the week on Monday 00:00 UTC', () => {
    expect(tfStart(Date.UTC(2026, 11, 3, 15, 7), '1w')).toBe(Date.UTC(2026, 10, 30))
    expect(tfStart(Date.UTC(2026, 10, 30, 0, 0), '1w')).toBe(Date.UTC(2026, 10, 30))
    expect(tfStart(Date.UTC(2026, 10, 29, 23, 59), '1w')).toBe(Date.UTC(2026, 10, 23))
  })
  it('starts the month on the 1st at 00:00 UTC', () => {
    expect(tfStart(Date.UTC(2026, 11, 3, 5), '1M')).toBe(Date.UTC(2026, 11, 1))
  })
  it('aligns the 5m bucket with epoch arithmetic', () => {
    expect(tfStart(Date.UTC(2026, 11, 3, 7, 44, 59), '5m')).toBe(Date.UTC(2026, 11, 3, 7, 40))
    expect(tfStart(Date.UTC(2026, 11, 3, 7, 45), '5m')).toBe(Date.UTC(2026, 11, 3, 7, 45))
    expect(tfStart(Date.UTC(2026, 11, 3, 7, 49, 59), '5m')).toBe(Date.UTC(2026, 11, 3, 7, 45))
  })
  it('aligns the 6h, 4h and 15m buckets with epoch arithmetic', () => {
    expect(tfStart(Date.UTC(2026, 11, 3, 13, 59), '6h')).toBe(Date.UTC(2026, 11, 3, 12))
    expect(tfStart(Date.UTC(2026, 11, 3, 7, 30), '4h')).toBe(Date.UTC(2026, 11, 3, 4))
    expect(tfStart(Date.UTC(2026, 11, 3, 7, 44, 59), '15m')).toBe(Date.UTC(2026, 11, 3, 7, 30))
  })
})

describe('tfEnd', () => {
  it('returns the start of the next bucket', () => {
    expect(tfEnd(Date.UTC(2026, 11, 1), '1M')).toBe(Date.UTC(2027, 0, 1))
    expect(tfEnd(Date.UTC(2028, 1, 1), '1M')).toBe(Date.UTC(2028, 2, 1))
    expect(tfEnd(Date.UTC(2026, 11, 3, 7, 40), '5m')).toBe(Date.UTC(2026, 11, 3, 7, 45))
    expect(tfEnd(Date.UTC(2026, 10, 30), '1w')).toBe(Date.UTC(2026, 11, 7))
  })
})
