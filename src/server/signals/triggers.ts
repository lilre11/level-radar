import type { Candle, Zone } from '../../shared/types.ts'
import type { Direction, Trigger } from '../../shared/signals.ts'
import { gte, lte } from './num.ts'

export interface TriggerHit {
  trigger: Trigger
  direction: Direction
  zone: Zone
  entry: number
  slBase: number // the extreme before the buffer
  targetsOverride?: { tp1: number; tp2: number | null }
  note?: string
}

/** Distance from the price to the zone range (0 if inside). */
function distToZone(price: number, z: Zone): number {
  if (price < z.low) return z.low - price
  if (price > z.high) return price - z.high
  return 0
}

const zoneText = (z: Zone): string => `${z.low}–${z.high}`

/** The eligible zone nearest to the wick tip; the others go into note. */
function pickNearest(direction: Direction, tip: number, entry: number, cands: Zone[]): TriggerHit {
  const sorted = [...cands].sort((a, b) => distToZone(tip, a) - distToZone(tip, b) || b.score - a.score)
  const [zone, ...others] = sorted
  return {
    trigger: 'reaction', direction, zone: zone!, entry, slBase: tip,
    ...(others.length > 0 ? { note: `other eligible zones: ${others.map(zoneText).join(', ')}` } : {}),
  }
}

/** Spec §10.2(a): level reaction. At most one hit per direction. */
export function detectReaction(bar: Candle, zones: Zone[], tolTf: number): TriggerHit[] {
  const shortZones = zones.filter(z => bar.o < z.low && gte(bar.h, z.low) && lte(bar.h, z.high + tolTf) && bar.c < z.low)
  const longZones = zones.filter(z => bar.o > z.high && lte(bar.l, z.high) && gte(bar.l, z.low - tolTf) && bar.c > z.high)
  const hits: TriggerHit[] = []
  if (shortZones.length > 0) hits.push(pickNearest('short', bar.h, bar.c, shortZones))
  if (longZones.length > 0) hits.push(pickNearest('long', bar.l, bar.c, longZones))
  return hits
}

export interface CrtState { mother: Candle | null }
export interface CrtSweep { direction: Direction; mother: Candle; bothEnds: boolean }

/**
 * Spec §10.2(b): first the sweep against the previous mother candle, then the mother update.
 * When bothEnds is true, `direction` is only nominal (short if the close is above the midpoint); no signal is produced.
 */
export function crtStep(state: CrtState, bar: Candle): { state: CrtState; sweep: CrtSweep | null } {
  const m = state.mother
  if (m === null) return { state: { mother: bar }, sweep: null }
  const closeInside = gte(bar.c, m.l) && lte(bar.c, m.h)
  const shortSweep = gte(bar.h, m.h) && closeInside
  const longSweep = lte(bar.l, m.l) && closeInside
  let sweep: CrtSweep | null = null
  if (shortSweep && longSweep) sweep = { direction: bar.c > (m.h + m.l) / 2 ? 'short' : 'long', mother: m, bothEnds: true }
  else if (shortSweep) sweep = { direction: 'short', mother: m, bothEnds: false }
  else if (longSweep) sweep = { direction: 'long', mother: m, bothEnds: false }
  const mother = gte(bar.h, m.h) || lte(bar.l, m.l) ? bar : m
  return { state: { mother }, sweep }
}

/** null if the swept extreme is not within tolTf of a zone. */
export function crtHit(sweep: CrtSweep, bar: Candle, zones: Zone[], tolTf: number): TriggerHit | null {
  if (sweep.bothEnds) return null
  const m = sweep.mother
  const short = sweep.direction === 'short'
  const swept = short ? m.h : m.l
  const near = zones
    .map(z => ({ z, d: distToZone(swept, z) }))
    .filter(x => lte(x.d, tolTf))
    .sort((a, b) => a.d - b.d)[0]
  if (!near) return null
  const mid = (m.h + m.l) / 2
  const pastHalf = short ? lte(bar.c, mid) : gte(bar.c, mid)
  const far = short ? m.l : m.h
  return {
    trigger: 'crt', direction: sweep.direction, zone: near.z, entry: bar.c,
    slBase: short ? bar.h : bar.l,
    targetsOverride: pastHalf ? { tp1: far, tp2: null } : { tp1: mid, tp2: far },
  }
}
