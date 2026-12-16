import type { DatabaseSync } from 'node:sqlite'
import type { Candle, Zone } from '../../shared/types.ts'
import type { Direction, ScorePart, SignalTf, Trigger } from '../../shared/signals.ts'
import { MIN } from '../../shared/time.ts'
import { getFunding, getOi, sumLiquidationNotional } from '../db/series.ts'
import { hasGap } from '../db/gaps.ts'
import { sma } from '../market/indicators.ts'
import { gte, lte } from './num.ts'

export interface ScoreInput {
  db: DatabaseSync
  symbol: string
  tf: SignalTf
  trigger: Trigger
  direction: Direction
  zone: Zone
  bar: Candle // trigger timeframe candle (aggregated from 1m: takerCoverage 1 = full coverage across all 1m candles)
  prevBars: Candle[] // timeframe candles before the trigger (≥ 20)
  closeTs: number
}

const TRIGGER_POINTS: Record<Trigger, number> = { crt: 30, reaction: 25, breakout: 25 }
const LIQ_STREAM = 'okx:liquidations' // same name as in catchup.ts UNRECOVERABLE_STREAMS
const LIQ_WINDOW = 60 * MIN
const LIQ_MIN_USD = 1_000_000
const OI_WINDOW = 30 * MIN
const OI_SLACK = 3 * MIN // the 1m OI record is written one minute late; the edge samples can shift by this much
const OI_MIN_CHANGE = 0.005
const FUNDING_FRESH = 10 * MIN
const FUNDING_LONG_MAX = -0.0002 // 8-hour rate
const FUNDING_SHORT_MIN = 0.0005
const FAMILY_POINTS = 8
const FAMILY_MAX_EXTRA = 3

/** Spec §10.5 components; null = unknown (not counted in the score). */
export function scoreParts(d: ScoreInput): ScorePart[] {
  const reactionLike = d.trigger !== 'breakout'
  const parts: ScorePart[] = [{ key: 'trigger', points: TRIGGER_POINTS[d.trigger] }]

  const families = new Set(d.zone.members.map(m => m.family))
  parts.push({ key: 'families', points: Math.min(Math.max(families.size - 1, 0), FAMILY_MAX_EXTRA) * FAMILY_POINTS })
  parts.push({ key: 'htf', points: families.has('weekly') || families.has('monthly') ? 10 : 0 })
  parts.push({ key: 'tf4h', points: d.tf === '4h' ? 5 : 0 })
  parts.push({ key: 'liq', points: liqPoints(d, reactionLike) })
  parts.push({ key: 'oi', points: oiPoints(d, reactionLike) })
  parts.push({ key: 'funding', points: fundingPoints(d) })
  parts.push({ key: 'volume', points: volumePoints(d) })
  if (!reactionLike) parts.push({ key: 'taker', points: takerPoints(d) })
  parts.push({ key: 'macro', points: null }) // P2-K2: macro calendar comes in Phase 3
  return parts
}

export function totalScore(parts: ScorePart[]): number {
  let sum = 0
  for (const p of parts) if (p.points !== null) sum += p.points
  return sum
}

function liqPoints(d: ScoreInput, reactionLike: boolean): number | null {
  const from = d.closeTs - LIQ_WINDOW
  if (hasGap(d.db, LIQ_STREAM, from, d.closeTs)) return null
  // For reaction/CRT, LONG looks for swept long liquidations; for breakouts it is the opposite.
  const side = (d.direction === 'long') === reactionLike ? 'long' : 'short'
  return sumLiquidationNotional(d.db, 'okx', d.symbol, side, from, d.closeTs) >= LIQ_MIN_USD ? 10 : 0
}

function oiPoints(d: ScoreInput, reactionLike: boolean): number | null {
  const startTs = d.closeTs - OI_WINDOW
  const samples = getOi(d.db, d.symbol, '1m', startTs - OI_SLACK, d.closeTs)
  let start = null
  for (const s of samples) if (s.ts <= startTs) start = s
  const end = samples.at(-1)
  if (!start || !end || end.ts < d.closeTs - OI_SLACK || start.oiCoin <= 0) return null
  const change = (end.oiCoin - start.oiCoin) / start.oiCoin
  return (reactionLike ? lte(change, -OI_MIN_CHANGE) : gte(change, OI_MIN_CHANGE)) ? 10 : 0
}

function fundingPoints(d: ScoreInput): number | null {
  const last = getFunding(d.db, d.symbol, 'predicted', d.closeTs - FUNDING_FRESH, d.closeTs).at(-1)
  if (!last || !(last.intervalH > 0)) return null
  const r8 = last.rate * 8 / last.intervalH
  return (d.direction === 'long' ? lte(r8, FUNDING_LONG_MAX) : gte(r8, FUNDING_SHORT_MIN)) ? 10 : 0
}

function volumePoints(d: ScoreInput): number | null {
  const avg = sma(d.prevBars.map(k => k.volCoin), 20)
  if (avg === null) return null
  return gte(d.bar.volCoin, 2 * avg) ? 5 : 0
}

function takerPoints(d: ScoreInput): number | null {
  const { takerBuyCoin, takerCoverage, volCoin } = d.bar
  if (takerCoverage !== 1 || takerBuyCoin === null || !(volCoin > 0)) return null
  const share = takerBuyCoin / volCoin
  return (d.direction === 'long' ? gte(share, 0.55) : lte(share, 0.45)) ? 5 : 0
}
