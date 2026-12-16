import { describe, it, expect } from 'vitest'
import { ALERT_DEDUP_HOURS, detectTouches, neighbourMids, touchPrice } from '../../../src/server/alerts/touch.ts'
import type { Level, Zone } from '../../../src/shared/types.ts'

const lvl = (id: string, price: number): Level => ({ id, symbol: 'BTC-USDT-SWAP', kind: 'PDL', family: 'daily', price, label: id })
const zone = (low: number, high = low): Zone => {
  const members = low === high ? [lvl(`z${low}`, low)] : [lvl(`z${low}`, low), lvl(`z${high}`, high)]
  return { low, high, mid: (low + high) / 2, score: members.length, members }
}

describe('detectTouches', () => {
  it('from below: the previous close is below the zone, the candle reaches the zone', () => {
    const z = zone(100, 101)
    expect(detectTouches(99, { l: 98.5, h: 100 }, [z])).toEqual([{ zone: z, side: 'from_below' }])
  })

  it('from above: the previous close is above the zone', () => {
    const z = zone(100, 101)
    expect(detectTouches(102, { l: 101, h: 102.5 }, [z])).toEqual([{ zone: z, side: 'from_above' }])
  })

  it('touching the edges is enough (closed interval); a single-level (zero-width) zone counts too', () => {
    const z = zone(100)
    expect(detectTouches(99, { l: 99, h: 100 }, [z])).toHaveLength(1)
    expect(detectTouches(101, { l: 100, h: 101 }, [z])).toHaveLength(1)
  })

  it('no touch if the candle does not reach the zone', () => {
    expect(detectTouches(98, { l: 97.5, h: 99.99 }, [zone(100, 101)])).toEqual([])
    expect(detectTouches(103, { l: 101.01, h: 103.5 }, [zone(100, 101)])).toEqual([])
  })

  it('no new alert if the previous close is inside the zone (edges included)', () => {
    const z = zone(100, 101)
    for (const prev of [100, 100.5, 101]) expect(detectTouches(prev, { l: 99, h: 102 }, [z])).toEqual([])
  })

  it('if a candle touches several zones, one touch per zone', () => {
    const a = zone(100); const b = zone(105); const c = zone(120)
    const out = detectTouches(98, { l: 98, h: 106 }, [a, b, c])
    expect(out.map(t => [t.zone.low, t.side])).toEqual([[100, 'from_below'], [105, 'from_below']])
  })
})

describe('touchPrice', () => {
  it('high from below, low from above', () => {
    expect(touchPrice({ h: 10, l: 8 }, 'from_below')).toBe(10)
    expect(touchPrice({ h: 10, l: 8 }, 'from_above')).toBe(8)
  })
})

describe('neighbourMids', () => {
  it('mid price of the nearest zone strictly above and strictly below', () => {
    const zs = [zone(90, 92), zone(100, 102), zone(110), zone(120, 124), zone(80)]
    expect(neighbourMids(zs[1]!, zs)).toEqual({ nextAbove: 110, nextBelow: 91 })
  })

  it('null if there is no neighbour', () => {
    const only = zone(100)
    expect(neighbourMids(only, [only])).toEqual({ nextAbove: null, nextBelow: null })
    const zs = [zone(100), zone(110)]
    expect(neighbourMids(zs[0]!, zs)).toEqual({ nextAbove: 110, nextBelow: null })
    expect(neighbourMids(zs[1]!, zs)).toEqual({ nextAbove: null, nextBelow: 100 })
  })
})

it('dedup period is 4 hours', () => {
  expect(ALERT_DEDUP_HOURS).toBe(4)
})
