import type { Reason, Signal, SignalState, SignalTf, SignalUpdate, Trigger } from '../shared/signals.ts'
import type { LevelFamily } from '../shared/types.ts'
import { HOUR } from '../shared/time.ts'
import type { StatsBreakdownRow, StatsTotals } from './api.ts'
import { FAMILIES } from './chart/colors.ts'

const MINUS = '−'

export const STATE_LABEL: Record<SignalState, string> = {
  open: 'Open', tp1: 'TP1', tp2: 'TP2', be: 'Breakeven', sl: 'Stop', timeout: 'Timeout', ambiguous: 'Ambiguous',
}
export const TRIGGER_LABEL: Record<Trigger, string> = {
  reaction: 'Level reaction', crt: 'CRT sweep', breakout: 'Breakout',
}
/** Reasons a signal was not sent (short; in the list row). */
export const REASON_LABEL: Record<Reason, string> = {
  filtered: 'TP1 < 1.5R', low_score: 'low score', conflict: 'opposing direction conflict', dedup: 'duplicate (4 h)',
  sl_too_wide: 'SL > 3%', no_target: 'no target', data_gap: 'data gap',
}

/** Reasons a signal was not sent (long form in the drawer). */
export const REASON_LONG: Record<Reason, string> = {
  filtered: 'TP1 gross R is below 1.5',
  low_score: 'Confidence is below the threshold (50)',
  conflict: 'There was a candidate in the opposite direction on the same close; neither was sent',
  dedup: 'A signal in the same direction sharing a level was sent in the last 4 hours',
  sl_too_wide: 'Stop distance is greater than 3%',
  no_target: 'No target zone in the signal direction',
  data_gap: 'There was a data gap at trigger time',
}

/** The price's R multiple relative to entry/SL (SL = −1, entry = 0). */
export function priceToR(s: Pick<Signal, 'direction' | 'entry' | 'sl'>, price: number): number {
  return s.direction === 'long' ? (price - s.entry) / (s.entry - s.sl) : (s.entry - price) / (s.sl - s.entry)
}

const SCORE_LABEL: Record<string, string> = {
  families: 'Extra families in the zone',
  htf: 'Weekly or monthly/yearly family',
  tf4h: 'Trigger timeframe is 4h',
  liq: 'Liquidation on the swept side ≥ 1 M$ (60 min)',
  funding: 'Funding extreme against the crowd',
  volume: 'Trigger candle volume ≥ 2 × avg.',
  taker: 'Taker share aligned with the direction (≥ 55%)',
  macro: 'Macro event within ±30 min',
}

/** Score component label (spec §10.5); an unknown key is returned as is. */
export function scorePartLabel(key: string, trigger: Trigger): string {
  if (key === 'trigger') return `Trigger: ${TRIGGER_LABEL[trigger]}`
  if (key === 'oi') return trigger === 'breakout' ? 'OI increase ≥ 0.5% (30 min)' : 'OI decrease ≥ 0.5% (30 min)'
  return SCORE_LABEL[key] ?? key
}

/** '+25' / '0' / '−15' */
export function formatPoints(n: number): string {
  return n > 0 ? `+${n}` : n < 0 ? `${MINUS}${-n}` : '0'
}

export const stateLabel = (s: SignalState): string => STATE_LABEL[s]
export const triggerLabel = (t: Trigger): string => TRIGGER_LABEL[t]
export const reasonLabel = (r: Reason): string => REASON_LABEL[r]
/** 'BTC-USDT-SWAP' → 'BTC' */
export const symbolShort = (instId: string): string => instId.split('-')[0] ?? instId

/** '+1.80R' / '−1.00R' / '0.00R' (unsigned when it rounds to zero); null → '—'. */
export function formatR(x: number | null, digits = 2): string {
  if (x === null) return '—'
  const body = Math.abs(x).toFixed(digits)
  if (Number(body) === 0) return `${body}R`
  return `${x < 0 ? MINUS : '+'}${body}R`
}

/** API percentages are already 0–100: '11.1%'; null → '—'. */
export function formatPercent(x: number | null, digits = 1): string {
  return x === null ? '—' : `${x.toFixed(digits)}%`
}

/** Colour class of an R value (values that formatR rounds to zero are neutral). */
export function rClass(x: number | null, digits = 2): 'pos' | 'neg' | 'zero' | '' {
  if (x === null) return ''
  if (Number(Math.abs(x).toFixed(digits)) === 0) return 'zero'
  return x > 0 ? 'pos' : 'neg'
}

/** English input: '0.05', '5,000', '1,234.5'. Null if empty or invalid. */
export function parseDecimal(text: string): number | null {
  const t = text.replace(/\s/g, '')
  if (!t) return null
  let norm: string
  if (t.includes(',')) {
    if (!/^[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/.test(t)) return null
    norm = t.replace(/,/g, '')
  } else {
    norm = t
  }
  return /^\d+(\.\d+)?$/.test(norm) ? Number(norm) : null
}

/** Average family count: '3.1'. */
export const formatDecimalOne = (x: number): string => x.toFixed(1)

const decimalFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 8 })
export const formatDecimal = (x: number): string => decimalFmt.format(x)

/** Wilson 95% interval (as percent [low, high]); null if n = 0. */
export function wilson(k: number, n: number, z = 1.96): [number, number] | null {
  if (n === 0) return null
  const p = k / n
  const d = 1 + (z * z) / n
  const c = p + (z * z) / (2 * n)
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  return [(100 * (c - m)) / d, (100 * (c + m)) / d]
}

/** '0–79%' */
export function formatCi(k: number, n: number): string | null {
  const w = wilson(k, n)
  return w ? `${Math.max(0, Math.round(w[0]))}–${Math.round(w[1])}%` : null
}

/** The API only gives a rate; count = rate × denominator (exact once rounded). */
export const hitCount = (pct: number | null, of: number): number => (pct === null ? 0 : Math.round((pct * of) / 100))

/** Zone tags: member ids are mapped to label + family from the signal-time snapshot. */
export function zoneTags(s: Signal): Array<{ label: string; family: LevelFamily }> {
  const byId = new Map(s.levelsSnapshot.map(l => [l.id, l]))
  return s.zoneMembers.flatMap(id => {
    const l = byId.get(id)
    return l ? [{ label: l.label, family: l.family }] : []
  })
}

const TF_ORDER: readonly SignalTf[] = ['1m', '5m', '15m', '1h', '4h']
const FAMILY_ORDER: readonly LevelFamily[] = FAMILIES.map(f => f.id)

/** Breakdown table: timeframe, trigger (alphabetical), family (draft order). */
export function orderBreakdown<T extends Pick<StatsBreakdownRow, 'trigger' | 'tf' | 'family'>>(rows: T[]): T[] {
  return [...rows].sort((a, b) =>
    TF_ORDER.indexOf(a.tf) - TF_ORDER.indexOf(b.tf)
    || (a.trigger < b.trigger ? -1 : a.trigger > b.trigger ? 1 : 0)
    || FAMILY_ORDER.indexOf(a.family) - FAMILY_ORDER.indexOf(b.family))
}

export type DistKey = 'sl' | 'tp1be' | 'tp2' | 'timeout' | 'ambiguous' | 'open'

/**
 * Outcome bar segments. The API totals give no per-state count: counts are derived from the SL and TP2 percentages,
 * and the TP1 / breakeven remainder of the decided signals is collected in a single segment.
 */
export function distSegments(t: StatsTotals): Array<{ key: DistKey; count: number }> {
  const sl = hitCount(t.slPct, t.decided)
  const tp2 = hitCount(t.tp2Pct, t.decided)
  const segs: Array<{ key: DistKey; count: number }> = [
    { key: 'sl', count: sl },
    { key: 'tp1be', count: Math.max(0, t.decided - sl - tp2) },
    { key: 'tp2', count: tp2 },
    { key: 'timeout', count: t.timeout },
    { key: 'ambiguous', count: t.ambiguous },
    { key: 'open', count: t.open },
  ]
  return segs.filter(s => s.count > 0)
}

export interface SignalFilter {
  /** My trades = userAction 'taken'. */
  scope: 'all' | 'mine'
  showUnsent: boolean
  /** null = all versions. */
  version: number | null
  /** instId ('' = all). */
  symbol: string
  trigger: '' | Trigger
  tf: '' | SignalTf
  /** Family and state are not filtered on the server: the client filters the loaded rows. */
  family: '' | LevelFamily
  state: '' | SignalState
  /** [from, to) ms (UTC). */
  from: number | null
  to: number | null
}

export const DEFAULT_FILTER: SignalFilter = {
  scope: 'all', showUnsent: false, version: null, symbol: '', trigger: '', tf: '', family: '', state: '', from: null, to: null,
}

/**
 * /api/signals query. statsOnly: /api/signals/stats only accepts scope, version and sent;
 * the statistics never count candidates that were not sent.
 */
export function signalQuery(f: SignalFilter, statsOnly = false): URLSearchParams {
  const q = new URLSearchParams()
  q.set('sent', statsOnly || !f.showUnsent ? 'sent' : 'all')
  if (f.scope === 'mine') q.set('taken', 'taken')
  if (f.version !== null) q.set('version', String(f.version))
  if (statsOnly) return q
  if (f.symbol) q.set('symbol', f.symbol)
  if (f.trigger) q.set('trigger', f.trigger)
  if (f.tf) q.set('tf', f.tf)
  if (f.from !== null) q.set('from', String(f.from))
  if (f.to !== null) q.set('to', String(f.to))
  return q
}

/** Client-side counterpart of the filters the server applies (to apply SSE events to the list). */
export function matchesServerFilter(s: Signal, f: SignalFilter): boolean {
  return (f.showUnsent || s.sent)
    && (f.scope === 'all' || s.userAction === 'taken')
    && (f.version === null || s.paramVersion === f.version)
    && (!f.symbol || s.symbol === f.symbol)
    && (!f.trigger || s.trigger === f.trigger)
    && (!f.tf || s.tf === f.tf)
    && (f.from === null || s.ts >= f.from)
    && (f.to === null || s.ts < f.to)
}

export function matchesClientFilter(s: Signal, f: SignalFilter): boolean {
  return (!f.family || s.families.includes(f.family)) && (!f.state || s.state === f.state)
}

export type SignalEvent =
  | { kind: 'new'; signal: Signal }
  | { kind: 'update'; signal: Signal; update: SignalUpdate }

/**
 * Applies an SSE event to the list sorted by id descending: a matching row is changed in place or inserted in order, a non-matching one is removed.
 * While paging continues (hasMore), a new row that would fall below the loaded window is not added: the next page brings it.
 */
export function applySignalEvent(rows: Signal[], ev: SignalEvent, f: SignalFilter, hasMore: boolean): Signal[] {
  const s = ev.signal
  const without = rows.filter(r => r.id !== s.id)
  const had = without.length !== rows.length
  if (!matchesServerFilter(s, f)) return had ? without : rows
  const last = rows[rows.length - 1]
  if (!had && hasMore && last && s.id < last.id) return rows
  const at = without.findIndex(r => r.id < s.id)
  return at < 0 ? [...without, s] : [...without.slice(0, at), s, ...without.slice(at)]
}

/**
 * 'YYYY-MM-DD' (Turkey day) → UTC ms; if endOfDay, 00:00 TRT of the next day (exclusive upper bound). Null if invalid.
 * While the year is being typed the browser sends intermediate values like '0002-12-04': anything before 1970 counts as invalid (the server rejects a negative ts).
 */
export function dateToTs(value: string, endOfDay: boolean): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) return null
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const midnight = Date.UTC(y, mo - 1, d)
  const back = new Date(midnight)
  if (y < 1970 || back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null
  return midnight - 3 * HOUR + (endOfDay ? 24 * HOUR : 0)
}
