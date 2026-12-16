import type { AlertPlan, PlanDir, TouchSide } from '../../shared/alerts.ts'
import type { Zone } from '../../shared/types.ts'

/** SL distance = this multiple × |TP − entry| (reward:risk = 1 : SL_MULT). docs/alert-forward-test.md */
export const PLAN_SL_MULT = 2
/** If the fee in R exceeds this cap there is no trade. */
export const PLAN_FEE_CAP = 0.1
/** Gross R: TP → +1/SL_MULT, SL → −1. */
export const PLAN_R_TP = 1 / PLAN_SL_MULT
export const PLAN_R_SL = -1

/** Direction hint: on a normal touch from below → long, from above → short; a retest flips the direction. */
export function planDir(side: TouchSide, retest: boolean): PlanDir {
  return (side === 'from_above') !== retest ? 'short' : 'long'
}

interface PlanInput {
  side: TouchSide
  retest: boolean
  /** Close of the touching 1m candle. */
  entry: number
  zoneLow: number
  zoneHigh: number
  /** Zones excluding the VWAP family (snapshot.staticZones). */
  staticZones: Zone[]
  /** Fee percentage (stored position setting; 0.05 = 0.05%). */
  feePct: number
}

/**
 * Alert trade plan. TP: the mid price of the nearest non-VWAP zone on the trade-direction side, strictly above (long) /
 * below (short) the touched zone; SL = entry ∓ SL_MULT × |TP − entry|. No trade: no zone, TP on the wrong side,
 * or fee in R > PLAN_FEE_CAP.
 */
export function alertPlan(i: PlanInput): AlertPlan {
  const dir = planDir(i.side, i.retest)
  const long = dir === 'long'
  let next: Zone | null = null
  for (const z of i.staticZones) {
    if (long ? z.low > i.zoneHigh && (next === null || z.low < next.low) : z.high < i.zoneLow && (next === null || z.high > next.high)) next = z
  }
  if (next === null) return { dir, entry: i.entry, skip: 'no_key_level', feeR: null }
  const tp = next.mid
  const dist = long ? tp - i.entry : i.entry - tp
  if (dist <= 0) return { dir, entry: i.entry, skip: 'tp_behind_entry', feeR: null }
  const risk = PLAN_SL_MULT * dist
  const feeR = 2 * (i.feePct / 100) * i.entry / risk
  if (feeR > PLAN_FEE_CAP) return { dir, entry: i.entry, skip: 'fee_over_cap', feeR }
  return { dir, entry: i.entry, tp, sl: long ? i.entry - risk : i.entry + risk, feeR, skip: null }
}
