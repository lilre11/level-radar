import type { InstrumentInfo, Zone } from '../../shared/types.ts'
import type { Direction, Reason, SignalTf, Trigger } from '../../shared/signals.ts'
import type { TriggerHit } from './triggers.ts'
import { gte, lte } from './num.ts'

/** Spec §10.3: the near edge of the zones in the trade direction; excludes the trigger zone and edges closer than tolTf to the entry. */
export function selectTargets(hit: TriggerHit, zones: Zone[], tolTf: number): { tp1: number; tp2: number | null } | null {
  if (hit.targetsOverride) return hit.targetsOverride
  const trigIds = new Set(hit.zone.members.map(m => m.id))
  const long = hit.direction === 'long'
  const edges = zones
    .filter(z => !z.members.some(m => trigIds.has(m.id)))
    .map(z => (long ? z.low : z.high))
    .filter(edge => (long ? edge > hit.entry : edge < hit.entry))
    .filter(edge => gte(Math.abs(edge - hit.entry), tolTf))
    .sort((a, b) => Math.abs(a - hit.entry) - Math.abs(b - hit.entry))
  if (edges.length === 0) return null
  return { tp1: edges[0]!, tp2: edges[1] ?? null }
}

/** Spec §10.4: SL = slBase ± ATR buffer; at least minAtr×ATR, at most maxPct×entry. */
export function applyStops(
  hit: TriggerHit, atr: number, bufferMult = 0.25, minAtr = 0.3, maxPct = 0.03,
): { sl: number } | { reason: 'sl_too_wide' } {
  const sign = hit.direction === 'long' ? -1 : 1
  let sl = hit.slBase + sign * bufferMult * atr
  if (!gte(Math.abs(hit.entry - sl), minAtr * atr) || (sl - hit.entry) * sign < 0) sl = hit.entry + sign * minAtr * atr
  if (!lte(Math.abs(hit.entry - sl), maxPct * hit.entry)) return { reason: 'sl_too_wide' }
  return { sl }
}

export function rMultiple(direction: Direction, entry: number, sl: number, price: number): number {
  const risk = Math.abs(entry - sl)
  return (direction === 'long' ? price - entry : entry - price) / risk
}

/** Net R: gross R minus the round-trip fee (feePct % per side). */
export function netR(rGross: number, entry: number, sl: number, feePct: number): number {
  return rGross - (2 * feePct / 100 * entry) / Math.abs(entry - sl)
}

const TF_RANK: Record<SignalTf, number> = { '1m': 0, '5m': 1, '15m': 2, '1h': 3, '4h': 4 }
const rankOf = (c: { tf: SignalTf; trigger: Trigger }): number => TF_RANK[c.tf] * 2 + (c.trigger === 'crt' ? 1 : 0)

/** Spec §10.4: one candidate per direction (highest timeframe, then CRT); the winners of opposite directions are a conflict. */
export function resolveConflicts(
  cands: Array<{ tf: SignalTf; trigger: Trigger; direction: Direction }>,
): { keep: number[]; conflict: number[]; superseded: number[] } {
  const winners: number[] = []
  const superseded: number[] = []
  for (const dir of ['long', 'short'] as const) {
    const idx = cands.map((_, i) => i).filter(i => cands[i]!.direction === dir)
    if (idx.length === 0) continue
    const win = idx.reduce((best, i) => (rankOf(cands[i]!) > rankOf(cands[best]!) ? i : best))
    winners.push(win)
    superseded.push(...idx.filter(i => i !== win))
  }
  superseded.sort((a, b) => a - b)
  return winners.length > 1
    ? { keep: [], conflict: winners, superseded }
    : { keep: winners, conflict: [], superseded }
}

const STATE_ORDER: Reason[] = ['data_gap', 'no_target', 'sl_too_wide', 'conflict', 'filtered', 'dedup', 'low_score']

export function primaryState(reasons: Reason[]): Reason | null {
  return STATE_ORDER.find(r => reasons.includes(r)) ?? null
}

/** Spec §10.6: contracts = floor(risk_usd / (|entry−SL| × ctVal) / lotSz) × lotSz; minLeverage = notional / balance. */
export function positionSize(
  entry: number, sl: number, inst: InstrumentInfo, pos: { balance: number | null; riskPct: number },
): { contracts: number; coin: number; notional: number; minLeverage: number } | null {
  if (pos.balance === null || pos.balance <= 0 || entry === sl) return null
  const riskUsd = pos.balance * pos.riskPct / 100
  const lots = Math.floor(riskUsd / (Math.abs(entry - sl) * inst.ctVal) / inst.lotSz + 1e-9) // 1e-9: floating-point loss such as 0.3/0.1
  if (!(lots >= 1)) return null
  const contracts = Number((lots * inst.lotSz).toPrecision(12))
  const coin = contracts * inst.ctVal
  const notional = coin * entry
  return { contracts, coin, notional, minLeverage: notional / pos.balance }
}
