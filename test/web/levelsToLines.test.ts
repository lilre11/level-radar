import { describe, expect, it } from 'vitest'
import type { Level, LevelFamily, LevelsPayload, Zone } from '../../src/shared/types.ts'
import { levelsToLines, nearbyZones, zonesToBands } from '../../src/web/chart/levelsToLines.ts'

const ALL: Record<LevelFamily, boolean> = { daily: true, weekly: true, monthly: true, npoc: true, vwap: true, va: true, manual: true }
const COLORS = {
  daily: 'd', weekly: 'w', monthly: 'm', npoc: 'n', vwap: 'v', va: 'a', manual: 'u', zone: 'z',
} as const

const lv = (id: string, family: LevelFamily, price: number, label = id): Level =>
  ({ id, symbol: 'BTC-USDT-SWAP', kind: 'PDH', family, price, label })
const zone = (members: Level[]): Zone => {
  const prices = members.map(m => m.price)
  return {
    low: Math.min(...prices), high: Math.max(...prices), mid: prices.reduce((a, b) => a + b, 0) / prices.length,
    score: new Set(members.map(m => m.family)).size, members,
  }
}
const payload = (zones: Zone[], price: number | null = 100): LevelsPayload =>
  ({ symbol: 'BTC-USDT-SWAP', levels: zones.flatMap(z => z.members), zones, tol: 1, price })

describe('levelsToLines', () => {
  it('no line for a disabled family', () => {
    const p = payload([zone([lv('a', 'daily', 100)]), zone([lv('b', 'weekly', 120)])])
    const lines = levelsToLines(p, { ...ALL, weekly: false }, COLORS)
    expect(lines.map(l => l.key)).toEqual(['lvl:a'])
  })

  it('no dashed line for a score-1 zone; solid line is labelled and family-coloured', () => {
    const lines = levelsToLines(payload([zone([lv('a', 'daily', 100, 'PDH')])]), ALL, COLORS)
    expect(lines).toEqual([{ price: 100, title: 'PDH', color: 'd', style: 'solid', key: 'lvl:a', axisLabel: true }])
  })

  it('VWAP is drawn dotted', () => {
    const lines = levelsToLines(payload([zone([lv('v', 'vwap', 100)])]), ALL, COLORS)
    expect(lines[0]!.style).toBe('dotted')
  })

  it('score-3 zone gets two dashed lines at low and high (neutral colour, label on top)', () => {
    const z = zone([lv('a', 'daily', 100, 'PDH'), lv('b', 'weekly', 101, 'PWH'), lv('c', 'vwap', 102, 'VWAP-D')])
    const dashed = levelsToLines(payload([z]), ALL, COLORS).filter(l => l.style === 'dashed')
    expect(dashed.map(l => l.price).sort()).toEqual([100, 102])
    expect(dashed.every(l => l.color === 'z')).toBe(true)
    expect(dashed.find(l => l.price === 102)!.title).toMatch(/^zone · 3 families/)
    expect(dashed.find(l => l.price === 100)!.title).toBe('')
  })

  it('family toggle recounts the zone: a 2-family zone disappears when VWAP is turned off', () => {
    const z = zone([lv('a', 'daily', 100), lv('v', 'vwap', 101)])
    const p = payload([z])
    expect(levelsToLines(p, ALL, COLORS).filter(l => l.style === 'dashed')).toHaveLength(2)
    const off = levelsToLines(p, { ...ALL, vwap: false }, COLORS)
    expect(off.filter(l => l.style === 'dashed')).toHaveLength(0)
    expect(off.map(l => l.key)).toEqual(['lvl:a'])
  })

  it('keys are unique and the same across two calls', () => {
    const p = payload([
      zone([lv('a', 'daily', 100), lv('b', 'weekly', 101), lv('c', 'vwap', 102)]),
      zone([lv('d', 'va', 110), lv('e', 'npoc', 110)]),
      zone([lv('f', 'manual', 130)]),
    ])
    const k1 = levelsToLines(p, ALL, COLORS).map(l => l.key)
    const k2 = levelsToLines(p, ALL, COLORS).map(l => l.key)
    expect(k1).toEqual(k2)
    expect(new Set(k1).size).toBe(k1.length)
  })

  it('a single dashed line for a zone with low === high', () => {
    const z = zone([lv('d', 'va', 110), lv('e', 'npoc', 110)])
    expect(levelsToLines(payload([z]), ALL, COLORS).filter(l => l.style === 'dashed')).toHaveLength(1)
  })
})

describe('zonesToBands', () => {
  it('only zones with ≥ 2 families among active members; borders from active members', () => {
    const z = zone([lv('a', 'daily', 100), lv('b', 'weekly', 101), lv('c', 'vwap', 102)])
    const p = payload([z, zone([lv('x', 'va', 200)])])
    expect(zonesToBands(p, ALL)).toEqual([{ low: 100, high: 102, key: 'zone:100:102' }])
    expect(zonesToBands(p, { ...ALL, vwap: false })).toEqual([{ low: 100, high: 101, key: 'zone:100:101' }])
    expect(zonesToBands(p, { ...ALL, vwap: false, weekly: false })).toEqual([])
  })
})

describe('nearbyZones', () => {
  const zones = [
    ...[1, 2, 3, 4, 5, 6, 7].map(i => zone([lv(`u${i}`, 'daily', 100 + i)])),
    ...[1, 2, 3, 4, 5, 6, 7].map(i => zone([lv(`d${i}`, 'weekly', 100 - i)])),
    zone([lv('far-up', 'va', 111)]),
    zone([lv('far-dn', 'va', 89)]),
    zone([lv('in-a', 'daily', 99.9), lv('in-b', 'weekly', 100.1)]),
  ]
  const p = payload(zones)

  it('drops anything beyond ±10%, at most 5 per side, nearest first', () => {
    const r = nearbyZones(p, 100)
    expect(r.above.map(z => z.members[0]!.id)).toEqual(['u1', 'u2', 'u3', 'u4', 'u5'])
    expect(r.below.map(z => z.members[0]!.id)).toEqual(['d1', 'd2', 'd3', 'd4', 'd5'])
    expect(r.inside.map(z => z.members.map(m => m.id))).toEqual([['in-a', 'in-b']])
  })

  it('the farthest zone within the limit is included, anything outside is excluded', () => {
    const r = nearbyZones(p, 100, 0.10, 20)
    const ids = [...r.above, ...r.below].map(z => z.members[0]!.id)
    expect(ids).not.toContain('far-up')
    expect(ids).not.toContain('far-dn')
    expect(ids).toContain('u7')
  })

  it('members of a disabled family drop out of the list', () => {
    const r = nearbyZones(p, 100, 0.10, 5, { ...ALL, daily: false })
    // in-a (99.9) is in the disabled family; in-b (100.1) is now alone above the price
    expect(r.above.map(z => z.members[0]!.id)).toEqual(['in-b'])
    expect(r.inside).toEqual([])
  })
})
