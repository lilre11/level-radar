import type { LevelFamily } from '../../shared/types.ts'

export const FAMILIES: Array<{ id: LevelFamily; name: string }> = [
  { id: 'daily', name: 'Daily' },
  { id: 'weekly', name: 'Weekly' },
  { id: 'monthly', name: 'Monthly/Yearly' },
  { id: 'npoc', name: 'nPOC' },
  { id: 'vwap', name: 'VWAP' },
  { id: 'va', name: 'Value area' },
  { id: 'manual', name: 'Manual' },
]
export const familyName = (id: LevelFamily) => FAMILIES.find(f => f.id === id)!.name

let ctx: CanvasRenderingContext2D | null = null

/**
 * Converts a CSS expression (e.g. `var(--fam-daily)`, OKLCH) to the rgb() that Lightweight Charts understands.
 * The browser resolves it and the canvas reduces it to rgb: the styles.css tokens remain the single source of colours.
 */
export function cssColor(expr: string, alpha = 1): string {
  ctx ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
  ctx.canvas.width = ctx.canvas.height = 1
  const probe = document.createElement('span')
  probe.style.color = expr
  document.body.appendChild(probe)
  const val = getComputedStyle(probe).color
  probe.remove()
  ctx.clearRect(0, 0, 1, 1)
  ctx.fillStyle = val
  ctx.fillRect(0, 0, 1, 1)
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
  return alpha === 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alpha})`
}

export interface ChartColors {
  surface: string; surface2: string; border: string; text3: string; bg: string
  candleUp: string; candleDown: string; grid: string; band: string; manual: string
  zone: string
  family: Record<LevelFamily, string>
}

export function readChartColors(): ChartColors {
  return {
    surface: cssColor('var(--surface)'), surface2: cssColor('var(--surface-2)'), border: cssColor('var(--border)'),
    text3: cssColor('var(--text-3)'), bg: cssColor('var(--bg)'),
    candleUp: cssColor('var(--candle-up)'), candleDown: cssColor('var(--candle-down)'),
    grid: cssColor('var(--border)', 0.45), band: cssColor('var(--zone-line)', 0.16),
    manual: cssColor('var(--fam-manual)'), zone: cssColor('var(--zone-line)'),
    family: Object.fromEntries(FAMILIES.map(f => [f.id, cssColor(`var(--fam-${f.id})`)])) as Record<LevelFamily, string>,
  }
}
