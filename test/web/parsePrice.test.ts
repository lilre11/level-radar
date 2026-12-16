import { describe, expect, it } from 'vitest'
import { parsePrice } from '../../src/web/chart/parsePrice.ts'

describe('parsePrice', () => {
  it.each([
    ['61,250', 61250], ['61250', 61250], ['61,250.5', 61250.5], ['1600.5', 1600.5], [' 60,828.7 ', 60828.7],
    ['61250.5', 61250.5], ['61.250', 61.25], ['1,234,567.5', 1234567.5], ['92,345.6', 92345.6], ['3,250.25', 3250.25],
  ])('%s -> %d', (raw, want) => expect(parsePrice(raw)).toBe(want))
  it.each(['', 'abc', '1,2,3', '-5', '1.2.3x'])('%j invalid', raw => expect(parsePrice(raw)).toBeNaN())
  // Comma decimals (Turkish style) and ambiguous mixes are never silently read 1000x smaller or larger.
  it.each(['1600,5', '61.250,5', '92.345,6', '61,25,5', '1.234.567', '61250,', ',5', '1,234.5.6', '0,500', '1,23'])('%j ambiguous → invalid', raw => {
    expect(parsePrice(raw)).toBeNaN()
  })
})
