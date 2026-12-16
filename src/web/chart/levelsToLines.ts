import type { Level, LevelFamily, LevelsPayload, Zone } from '../../shared/types.ts'

export type EnabledFamilies = Record<LevelFamily, boolean>
export type LineColors = Record<LevelFamily | 'zone', string>
export interface ChartLine {
  price: number
  title: string
  color: string
  style: 'solid' | 'dotted' | 'dashed'
  key: string
  /** Price label on the right axis; off for zone members (the zone border carries the label). */
  axisLabel: boolean
}
export interface Band { low: number; high: number; key: string }
export interface Nearby { above: Zone[]; below: Zone[]; inside: Zone[] }

const zoneKey = (z: Pick<Zone, 'low' | 'high'>) => `zone:${z.low}:${z.high}`

/**
 * Keeps the server's grouping but only counts members of enabled families:
 * the borders and the score (number of distinct families) are recomputed from the active members; a zone with no members left is dropped.
 */
function enabledZones(p: LevelsPayload, enabled: EnabledFamilies): Zone[] {
  const out: Zone[] = []
  for (const z of p.zones) {
    const members: Level[] = z.members.filter(m => enabled[m.family])
    if (members.length === 0) continue
    const prices = members.map(m => m.price)
    out.push({
      low: Math.min(...prices),
      high: Math.max(...prices),
      mid: prices.reduce((s, x) => s + x, 0) / prices.length,
      score: new Set(members.map(m => m.family)).size,
      members,
    })
  }
  return out
}

/** Solid lines (dotted for VWAP) of the enabled families + dashed, neutral-coloured border lines of zones with score ≥ 2. */
export function levelsToLines(p: LevelsPayload, enabled: EnabledFamilies, colors: LineColors): ChartLine[] {
  const lines: ChartLine[] = []
  for (const z of enabledZones(p, enabled)) {
    const isZone = z.score >= 2
    for (const m of z.members) {
      lines.push({
        price: m.price, title: isZone ? '' : m.label, color: colors[m.family],
        style: m.family === 'vwap' ? 'dotted' : 'solid', key: `lvl:${m.id}`, axisLabel: !isZone,
      })
    }
    if (isZone) {
      const key = zoneKey(z)
      const title = `zone · ${z.score} families · ${z.members.map(m => m.label).join(' · ')}`
      lines.push({ price: z.high, title, color: colors.zone, style: 'dashed', key: `${key}:high`, axisLabel: true })
      if (z.low !== z.high) lines.push({ price: z.low, title: '', color: colors.zone, style: 'dashed', key: `${key}:low`, axisLabel: true })
    }
  }
  return lines
}

/** Filled bands: zones with score ≥ 2 (counting active members). */
export function zonesToBands(p: LevelsPayload, enabled: EnabledFamilies): Band[] {
  return enabledZones(p, enabled).filter(z => z.score >= 2).map(z => ({ low: z.low, high: z.high, key: zoneKey(z) }))
}

const ALL_ON: EnabledFamilies = { daily: true, weekly: true, monthly: true, npoc: true, vwap: true, va: true, manual: true }

/** Zones within ±maxPct of the price: the nearest `perSide` above/below (nearest first), those containing the price separate. */
export function nearbyZones(p: LevelsPayload, price: number, maxPct = 0.10, perSide = 5, enabled: EnabledFamilies = ALL_ON): Nearby {
  const zones = enabledZones(p, enabled)
  const above = zones.filter(z => z.low > price && (z.low - price) / price <= maxPct)
    .sort((a, b) => a.low - b.low).slice(0, perSide)
  const below = zones.filter(z => z.high < price && (price - z.high) / price <= maxPct)
    .sort((a, b) => b.high - a.high).slice(0, perSide)
  const inside = zones.filter(z => z.low <= price && z.high >= price)
  return { above, below, inside }
}
