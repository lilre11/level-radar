import type { TouchSide } from '../../shared/alerts.ts'
import type { Zone } from '../../shared/types.ts'

/** Minimum hours between two alerts for the same symbol + direction whose zone ranges overlap (or share members). */
export const ALERT_DEDUP_HOURS = 4

/** Window (hours) examined for the touch count/retest: earlier alerts on the same zone within this time are counted. */
export const TOUCH_WINDOW_HOURS = 24

export interface ZoneTouch { zone: Zone; side: TouchSide }

/**
 * A 1m candle [l, h] has touched the zone [low, high] if they intersect (every zone counts, score ≥ 1).
 * Direction is relative to the previous close: below the zone → from_below, above it → from_above; if inside the zone
 * the price is already there, so no new alert.
 */
export function detectTouches(prevClose: number, bar: { h: number; l: number }, zones: Zone[]): ZoneTouch[] {
  const out: ZoneTouch[] = []
  for (const zone of zones) {
    if (bar.l > zone.high || bar.h < zone.low) continue
    if (prevClose < zone.low) out.push({ zone, side: 'from_below' })
    else if (prevClose > zone.high) out.push({ zone, side: 'from_above' })
  }
  return out
}

/** Touch price: the extreme closest to the zone (high from below, low from above). */
export const touchPrice = (bar: { h: number; l: number }, side: TouchSide): number => side === 'from_below' ? bar.h : bar.l

/** Mid price of the nearest other zone above/below the zone (strictly above/below); null if none. */
export function neighbourMids(zone: Zone, zones: Zone[]): { nextAbove: number | null; nextBelow: number | null } {
  let above: Zone | null = null
  let below: Zone | null = null
  for (const z of zones) {
    if (z.low > zone.high && (above === null || z.low < above.low)) above = z
    if (z.high < zone.low && (below === null || z.high > below.high)) below = z
  }
  return { nextAbove: above?.mid ?? null, nextBelow: below?.mid ?? null }
}
