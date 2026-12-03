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
  it('kapalı ailenin çizgisi yok', () => {
    const p = payload([zone([lv('a', 'daily', 100)]), zone([lv('b', 'weekly', 120)])])
    const lines = levelsToLines(p, { ...ALL, weekly: false }, COLORS)
    expect(lines.map(l => l.key)).toEqual(['lvl:a'])
  })

  it('puanı 1 olan bölge için kesikli çizgi yok; düz çizgi etiketli ve aile renkli', () => {
    const lines = levelsToLines(payload([zone([lv('a', 'daily', 100, 'PDH')])]), ALL, COLORS)
    expect(lines).toEqual([{ price: 100, title: 'PDH', color: 'd', style: 'solid', key: 'lvl:a', axisLabel: true }])
  })

  it('VWAP noktalı çizilir', () => {
    const lines = levelsToLines(payload([zone([lv('v', 'vwap', 100)])]), ALL, COLORS)
    expect(lines[0]!.style).toBe('dotted')
  })

  it('puanı 3 olan bölge için low ve high\'da iki kesikli çizgi (nötr renk, üstte etiket)', () => {
    const z = zone([lv('a', 'daily', 100, 'PDH'), lv('b', 'weekly', 101, 'PWH'), lv('c', 'vwap', 102, 'VWAP-G')])
    const dashed = levelsToLines(payload([z]), ALL, COLORS).filter(l => l.style === 'dashed')
    expect(dashed.map(l => l.price).sort()).toEqual([100, 102])
    expect(dashed.every(l => l.color === 'z')).toBe(true)
    expect(dashed.find(l => l.price === 102)!.title).toMatch(/^bölge · 3 aile/)
    expect(dashed.find(l => l.price === 100)!.title).toBe('')
  })

  it('aile anahtarı bölgeyi yeniden sayar: VWAP kapanınca 2 aileli bölge kaybolur', () => {
    const z = zone([lv('a', 'daily', 100), lv('v', 'vwap', 101)])
    const p = payload([z])
    expect(levelsToLines(p, ALL, COLORS).filter(l => l.style === 'dashed')).toHaveLength(2)
    const off = levelsToLines(p, { ...ALL, vwap: false }, COLORS)
    expect(off.filter(l => l.style === 'dashed')).toHaveLength(0)
    expect(off.map(l => l.key)).toEqual(['lvl:a'])
  })

  it('anahtarlar benzersiz ve iki çağrıda aynı', () => {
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

  it('low === high olan bölgede tek kesikli çizgi', () => {
    const z = zone([lv('d', 'va', 110), lv('e', 'npoc', 110)])
    expect(levelsToLines(payload([z]), ALL, COLORS).filter(l => l.style === 'dashed')).toHaveLength(1)
  })
})

describe('zonesToBands', () => {
  it('yalnızca etkin üyelerde ≥ 2 aileli bölgeler; sınırlar etkin üyelerden', () => {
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

  it('±%10 dışını atar, her yönde en çok 5, en yakın önce', () => {
    const r = nearbyZones(p, 100)
    expect(r.above.map(z => z.members[0]!.id)).toEqual(['u1', 'u2', 'u3', 'u4', 'u5'])
    expect(r.below.map(z => z.members[0]!.id)).toEqual(['d1', 'd2', 'd3', 'd4', 'd5'])
    expect(r.inside.map(z => z.members.map(m => m.id))).toEqual([['in-a', 'in-b']])
  })

  it('sınırın içindeki en uzak bölge dahil, dışı hariç', () => {
    const r = nearbyZones(p, 100, 0.10, 20)
    const ids = [...r.above, ...r.below].map(z => z.members[0]!.id)
    expect(ids).not.toContain('far-up')
    expect(ids).not.toContain('far-dn')
    expect(ids).toContain('u7')
  })

  it('kapalı ailenin üyeleri listeden düşer', () => {
    const r = nearbyZones(p, 100, 0.10, 5, { ...ALL, daily: false })
    // in-a (99,9) kapalı ailede; in-b (100,1) artık tek başına fiyatın üstünde
    expect(r.above.map(z => z.members[0]!.id)).toEqual(['in-b'])
    expect(r.inside).toEqual([])
  })
})
