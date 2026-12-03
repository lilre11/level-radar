import type { Level, LevelFamily, LevelsPayload, Zone } from '../../shared/types.ts'

export type EnabledFamilies = Record<LevelFamily, boolean>
export type LineColors = Record<LevelFamily | 'zone', string>
export interface ChartLine {
  price: number
  title: string
  color: string
  style: 'solid' | 'dotted' | 'dashed'
  key: string
  /** Sağ eksendeki fiyat etiketi; bölge üyelerinde kapalı (bölge sınırı etiket taşır). */
  axisLabel: boolean
}
export interface Band { low: number; high: number; key: string }
export interface Nearby { above: Zone[]; below: Zone[]; inside: Zone[] }

const zoneKey = (z: Pick<Zone, 'low' | 'high'>) => `zone:${z.low}:${z.high}`

/**
 * Sunucunun gruplamasını korur, ama yalnızca açık ailelerin üyelerini sayar:
 * sınırlar ve puan (farklı aile sayısı) etkin üyelerden yeniden hesaplanır; üyesi kalmayan bölge düşer.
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

/** Açık ailelerin düz (VWAP noktalı) çizgileri + puanı ≥ 2 bölgelerin kesikli, nötr renkli sınır çizgileri. */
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
      const title = `bölge · ${z.score} aile · ${z.members.map(m => m.label).join(' · ')}`
      lines.push({ price: z.high, title, color: colors.zone, style: 'dashed', key: `${key}:high`, axisLabel: true })
      if (z.low !== z.high) lines.push({ price: z.low, title: '', color: colors.zone, style: 'dashed', key: `${key}:low`, axisLabel: true })
    }
  }
  return lines
}

/** Dolgulu bantlar: puanı ≥ 2 (etkin üyelerle) bölgeler. */
export function zonesToBands(p: LevelsPayload, enabled: EnabledFamilies): Band[] {
  return enabledZones(p, enabled).filter(z => z.score >= 2).map(z => ({ low: z.low, high: z.high, key: zoneKey(z) }))
}

const ALL_ON: EnabledFamilies = { daily: true, weekly: true, monthly: true, npoc: true, vwap: true, va: true, manual: true }

/** Fiyata ±maxPct içindeki bölgeler: üstte/altta en yakın `perSide` tane (en yakın önce), fiyatı içerenler ayrı. */
export function nearbyZones(p: LevelsPayload, price: number, maxPct = 0.10, perSide = 5, enabled: EnabledFamilies = ALL_ON): Nearby {
  const zones = enabledZones(p, enabled)
  const above = zones.filter(z => z.low > price && (z.low - price) / price <= maxPct)
    .sort((a, b) => a.low - b.low).slice(0, perSide)
  const below = zones.filter(z => z.high < price && (price - z.high) / price <= maxPct)
    .sort((a, b) => b.high - a.high).slice(0, perSide)
  const inside = zones.filter(z => z.low <= price && z.high >= price)
  return { above, below, inside }
}
