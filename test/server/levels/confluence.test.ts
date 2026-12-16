import { describe, it, expect } from 'vitest'
import { buildZones, zoneTolerance } from '../../../src/server/levels/confluence.ts'
import type { Level, LevelFamily } from '../../../src/shared/types.ts'

let n = 0
const L = (price: number, family: LevelFamily): Level =>
  ({ id: `L${n++}`, symbol: 'X', kind: 'PDH', family, price, label: 'x' })

describe('buildZones', () => {
  it('groups nearby levels into one zone; score = number of distinct families', () => {
    const zs = buildZones([L(100, 'daily'), L(100.1, 'weekly'), L(100.25, 'npoc'), L(101, 'daily')], 0.15)
    expect(zs.map(z => [z.low, z.high, z.score])).toEqual([[100, 100.25, 3], [101, 101, 1]])
    expect(zs[0]!.mid).toBeCloseTo((100 + 100.1 + 100.25) / 3, 9)
  })

  it('width limit: a zone cannot exceed 2·tol', () => {
    const zs = buildZones([L(100, 'daily'), L(100.14, 'daily'), L(100.28, 'daily'), L(100.42, 'daily')], 0.15)
    expect(zs.map(z => [z.low, z.high])).toEqual([[100, 100.28], [100.42, 100.42]])
  })

  it('independent of input order, low ascending; the same family is not counted twice', () => {
    const zs = buildZones([L(200, 'daily'), L(100.05, 'daily'), L(100, 'daily')], 0.15)
    expect(zs.map(z => [z.low, z.score])).toEqual([[100, 1], [200, 1]])
    expect(zs[0]!.members.map(m => m.price)).toEqual([100, 100.05])
  })

  it('empty input → empty; tol 0 merges only the same price', () => {
    expect(buildZones([], 1)).toEqual([])
    expect(buildZones([L(100, 'daily'), L(100, 'weekly'), L(100.01, 'npoc')], 0).map(z => z.members.length)).toEqual([2, 1])
  })
})

describe('zoneTolerance', () => {
  it('max(pct·price, atrMult·atr); atr null → pct·price', () => {
    expect(zoneTolerance(95000, 400)).toBeCloseTo(142.5, 9)
    expect(zoneTolerance(95000, 800)).toBeCloseTo(200, 9)
    expect(zoneTolerance(95000, null)).toBeCloseTo(142.5, 9)
  })
})
