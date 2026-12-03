import { describe, it, expect } from 'vitest'
import { buildZones, zoneTolerance } from '../../../src/server/levels/confluence.ts'
import type { Level, LevelFamily } from '../../../src/shared/types.ts'

let n = 0
const L = (price: number, family: LevelFamily): Level =>
  ({ id: `L${n++}`, symbol: 'X', kind: 'PDH', family, price, label: 'x' })

describe('buildZones', () => {
  it('yakın seviyeleri tek bölgede toplar; skor = farklı aile sayısı', () => {
    const zs = buildZones([L(100, 'daily'), L(100.1, 'weekly'), L(100.25, 'npoc'), L(101, 'daily')], 0.15)
    expect(zs.map(z => [z.low, z.high, z.score])).toEqual([[100, 100.25, 3], [101, 101, 1]])
    expect(zs[0]!.mid).toBeCloseTo((100 + 100.1 + 100.25) / 3, 9)
  })

  it('genişlik sınırı: bölge 2·tol’u aşamaz', () => {
    const zs = buildZones([L(100, 'daily'), L(100.14, 'daily'), L(100.28, 'daily'), L(100.42, 'daily')], 0.15)
    expect(zs.map(z => [z.low, z.high])).toEqual([[100, 100.28], [100.42, 100.42]])
  })

  it('girdi sırasından bağımsız, low artan; aynı aile iki kez sayılmaz', () => {
    const zs = buildZones([L(200, 'daily'), L(100.05, 'daily'), L(100, 'daily')], 0.15)
    expect(zs.map(z => [z.low, z.score])).toEqual([[100, 1], [200, 1]])
    expect(zs[0]!.members.map(m => m.price)).toEqual([100, 100.05])
  })

  it('boş girdi → boş; tol 0 yalnızca aynı fiyatı birleştirir', () => {
    expect(buildZones([], 1)).toEqual([])
    expect(buildZones([L(100, 'daily'), L(100, 'weekly'), L(100.01, 'npoc')], 0).map(z => z.members.length)).toEqual([2, 1])
  })
})

describe('zoneTolerance', () => {
  it('max(pct·fiyat, atrMult·atr); atr null → pct·fiyat', () => {
    expect(zoneTolerance(95000, 400)).toBeCloseTo(142.5, 9)
    expect(zoneTolerance(95000, 800)).toBeCloseTo(200, 9)
    expect(zoneTolerance(95000, null)).toBeCloseTo(142.5, 9)
  })
})
