import type { Level } from './types.ts'

// Level touch alert: produced when the price touches a zone. A fixed trade plan (or a no-trade reason) is written to
// each alert; the rules are fixed in docs/alert-forward-test.md.
export type TouchSide = 'from_below' | 'from_above' // whether the price before the touch was below or above the zone

export type PlanDir = 'long' | 'short'
/** No-trade reason: no non-VWAP zone in the trade direction / TP on the wrong side of the entry / fee in R exceeded the cap. */
export type PlanSkip = 'no_key_level' | 'tp_behind_entry' | 'fee_over_cap'

/** Fixed trade plan. `skip === null` → open plan (tp/sl present); otherwise no trade. feeR: fee in R (null if it could not be computed). */
export type AlertPlan =
  | { dir: PlanDir; entry: number; tp: number; sl: number; feeR: number; skip: null }
  | { dir: PlanDir; entry: number; skip: PlanSkip; feeR: number | null }

/** Resolved plan: ts = open of the 1m candle that decided it; rNet = gross R − fee R. */
export interface AlertOutcome { result: 'tp' | 'sl'; ts: number; rNet: number }

export interface LevelAlert {
  id: number
  ts: number // open of the touching 1m candle, UTC ms
  symbol: string
  side: TouchSide
  price: number // price at the touch (the extreme closest to the zone: high from below, low from above)
  zoneLow: number
  zoneHigh: number
  members: Level[] // levels in the zone (snapshot at the touch)
  nextAbove: number | null // mid price of the next zone above
  nextBelow: number | null // mid price of the next zone below
  sent: boolean // whether it was sent to Telegram
  touchNo: number // touch sequence on the same zone in the last 24 hours (direction does not matter; first touch = 1)
  retest: boolean // true if the previous touch was in the opposite direction: a retest after a breakout
  // The following are null on old rows (no plan); the type is optional but the store always returns null or a value.
  plan?: AlertPlan | null
  outcome?: AlertOutcome | null // the plan's outcome; null while open or when there is no plan
  telegramMsgId?: number | null // Telegram ID of the alert message (null if not sent)
}
