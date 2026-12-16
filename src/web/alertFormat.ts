import type { AlertPlan, LevelAlert, PlanSkip, TouchSide } from '../shared/alerts.ts'
import { formatPrice } from '../shared/format.ts'
import type { LevelFamily } from '../shared/types.ts'

/** Used for the price format in list rows when tickSz is unknown. */
export const FALLBACK_TICK = 0.01

export const SIDE_LABEL: Record<TouchSide, string> = { from_below: '▲ From below', from_above: '▼ From above' }

/** '95,000.0 – 95,120.5'; a single price if low and high are the same. */
export function formatZoneRange(low: number, high: number, tickSz: number): string {
  const a = formatPrice(low, tickSz)
  const b = formatPrice(high, tickSz)
  return a === b ? a : `${a} – ${b}`
}

/** Next zone above / below: price or '—'. */
export const formatNextZone = (p: number | null, tickSz: number): string => (p === null ? '—' : formatPrice(p, tickSz))

/** Zone members: label + family (for the badge colour). */
export function memberTags(a: Pick<LevelAlert, 'members'>): Array<{ label: string; family: LevelFamily }> {
  return a.members.map(m => ({ label: m.label, family: m.family }))
}

/** /api/alerts query; symbol is an instId ('' = all). */
export function alertQuery(symbol: string, limit: number): URLSearchParams {
  const q = new URLSearchParams()
  if (symbol) q.set('symbol', symbol)
  q.set('limit', String(limit))
  return q
}

/** Reasons for no trade (same text as the Telegram message). */
export const PLAN_SKIP_LABEL: Record<PlanSkip, string> = {
  no_key_level: 'no non-VWAP zone in the trade direction',
  tp_behind_entry: 'target is on the wrong side of the entry',
  fee_over_cap: 'fee in R exceeds the cap',
}

/** Fee in R: '0.04'; null → '—'. */
export const formatFeeR = (x: number | null): string => (x === null ? '—' : x.toFixed(2))

/** Is the row's plan an open plan (has TP/SL)? False if there is no plan or no trade. */
export const isTradePlan = (p: AlertPlan | null | undefined): p is Extract<AlertPlan, { skip: null }> => !!p && p.skip === null

/** Plan status: 'none' = old row (no plan), 'skip' = no trade, 'open' = awaiting outcome, 'tp' | 'sl' = settled. */
export type PlanStatus = 'none' | 'skip' | 'open' | 'tp' | 'sl'
export function planStatus(a: Pick<LevelAlert, 'plan' | 'outcome'>): PlanStatus {
  if (!a.plan) return 'none'
  if (a.plan.skip !== null) return 'skip'
  return a.outcome ? a.outcome.result : 'open'
}

export interface AlertSummary {
  planned: number // number of open plans (excluding no-trade rows)
  closed: number
  open: number
  wins: number
  winPct: number | null // TP share among closed; null if none closed
  totalR: number // sum of net R of closed
  avgR: number | null // average net R per closed; null if none closed
  skipped: number // no trade
}

/** Summary of the loaded alerts: only rows with a plan count (old rows are ignored). */
export function summarizeAlerts(rows: Array<Pick<LevelAlert, 'plan' | 'outcome'>>): AlertSummary {
  let planned = 0, closed = 0, wins = 0, totalR = 0, skipped = 0
  for (const a of rows) {
    const st = planStatus(a)
    if (st === 'skip') skipped++
    else if (st === 'open') planned++
    else if (st === 'tp' || st === 'sl') {
      planned++
      closed++
      if (st === 'tp') wins++
      totalR += a.outcome!.rNet
    }
  }
  return {
    planned, closed, open: planned - closed, wins,
    winPct: closed > 0 ? (100 * wins) / closed : null,
    totalR, avgR: closed > 0 ? totalR / closed : null, skipped,
  }
}
