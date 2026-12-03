import { describe, expect, it } from 'vitest'
import { parsePrice } from '../../src/web/chart/parsePrice.ts'

describe('parsePrice', () => {
  it.each([
    ['61.250', 61250], ['61250', 61250], ['61.250,5', 61250.5], ['1600,5', 1600.5], ['1600.5', 1600.5], [' 60.828,7 ', 60828.7],
  ])('%s -> %d', (raw, want) => expect(parsePrice(raw)).toBe(want))
  it.each(['', 'abc', '1,2,3', '-5', '1.2.3x'])('%j geçersiz', raw => expect(parsePrice(raw)).toBeNaN())
})
