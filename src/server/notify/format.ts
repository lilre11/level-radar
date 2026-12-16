import type { InstrumentInfo } from '../../shared/types.ts'
import type { Signal, SignalState, SignalUpdate, Trigger } from '../../shared/signals.ts'
import type { AlertPlan, LevelAlert, PlanSkip } from '../../shared/alerts.ts'
import { formatPct, formatPrice, formatTR } from '../../shared/format.ts'
import { positionSize, rMultiple } from '../signals/plan.ts'
import type { PositionSettings } from '../signals/settings.ts'

const MAX_LEN = 4096

const TRIGGER_TEXT: Record<Trigger, string> = { reaction: 'Level reaction', crt: 'CRT sweep', breakout: 'Breakout' }
// The support line shows only the evidence components (trigger/family/HTF/TF are already in the message); values are not stored, the score is written.
const SUPPORT_TEXT: Array<[key: string, text: string]> = [
  ['liq', 'Liquidation'], ['oi', 'OI'], ['funding', 'Funding'], ['volume', 'Volume'], ['taker', 'Taker'],
]

/** Telegram HTML: & is escaped first. */
export function escapeHtml(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** Truncates to 4096 without leaving a partial entity (&am) or half a surrogate pair. */
function fit(text: string): string {
  if (text.length <= MAX_LEN) return text
  return text.slice(0, MAX_LEN - 1).replace(/(&[a-z]*|[\uD800-\uDBFF])$/, '') + '…'
}

const shortSymbol = (symbol: string): string => symbol.split('-')[0] ?? symbol

/** Decimal point, thousands comma, trailing zeros dropped. */
function num(x: number, maxDecimals: number): string {
  const s = formatPrice(Number(x.toFixed(maxDecimals)), 10 ** -maxDecimals)
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s
}

const rText = (r: number): string => r.toFixed(1)
const signedR = (r: number): string => {
  const body = Math.abs(r).toFixed(1)
  return `${r < 0 && body !== '0.0' ? '−' : '+'}${body}R`
}

function triggerLine(s: Signal, tickSz: number): string {
  const head = `Trigger: ${TRIGGER_TEXT[s.trigger]}`
  const members = s.zoneMembers.flatMap(id => s.levelsSnapshot.find(l => l.id === id) ?? [])
  const [first, ...rest] = members
  if (!first) return head
  let line = `${head} — ${escapeHtml(first.label)} ${formatPrice(first.price, tickSz)}`
  if (rest.length > 0) {
    const extra = [rest.map(l => escapeHtml(l.label)).join(', ')]
    if (s.families.length > 1) extra.push(`${s.families.length} families`)
    line += ` (+ ${extra.join(' · ')})`
  }
  return line
}

function supportLine(s: Signal): string | null {
  const items: string[] = []
  for (const [key, text] of SUPPORT_TEXT) {
    const points = s.scoreParts.find(p => p.key === key)?.points
    if (points !== null && points !== undefined && points > 0) items.push(`${text} +${points}`)
  }
  return items.length > 0 ? `Support: ${items.join(' · ')}` : null
}

function sizeLine(s: Signal, inst: InstrumentInfo, pos: PositionSettings): string | null {
  const size = positionSize(s.entry, s.sl, inst, pos)
  if (size === null || pos.balance === null) return null
  const riskUsd = pos.balance * pos.riskPct / 100
  const lev = (Math.ceil(size.minLeverage * 10 - 1e-9) / 10).toFixed(1)
  return `Size: ${num(size.contracts, 4)} contracts = ${num(size.coin, 4)} ${shortSymbol(s.symbol)} ≈ ${num(size.notional, 0)} $ · risk ${num(riskUsd, 0)} $ · ≥ ${lev}x`
}

/**
 * Spec §12.3 signal message. `test: true` (P2-K8): a "🧪 TEST" line at the top, no buttons.
 * `lateMin`: if the message goes out late after the candle close, a "⚠️ N min late" line at the top.
 */
export function signalMessage(
  s: Signal, o: { inst: InstrumentInfo; pos: PositionSettings; test?: boolean; lateMin?: number },
): { text: string; buttons: Array<{ text: string; data: string }> } {
  const tick = o.inst.tickSz
  const long = s.direction === 'long'
  const tp = (label: string, price: number): string => `${label} ${formatPrice(price, tick)} (${rText(rMultiple(s.direction, s.entry, s.sl, price))}R)`
  const lines = [
    ...(o.lateMin !== undefined ? [`⚠️ ${o.lateMin} min late`] : []),
    ...(o.test ? ['🧪 TEST'] : []),
    `${long ? '🟢 LONG' : '🔴 SHORT'} · ${shortSymbol(s.symbol)} · ${s.tf} · Confidence ${s.score}`,
    triggerLine(s, tick),
    `Entry ${formatPrice(s.entry, tick)} · SL ${formatPrice(s.sl, tick)} (${formatPct((s.sl - s.entry) / s.entry)})`,
    [tp('TP1', s.tp1), ...(s.tp2 === null ? [] : [tp('TP2', s.tp2)])].join(' · '),
  ]
  const support = supportLine(s)
  if (support !== null) lines.push(support)
  const size = sizeLine(s, o.inst, o.pos)
  if (size !== null) lines.push(size)
  const buttons = o.test ? [] : [{ text: '✅ Took it', data: `t:${s.id}` }, { text: '❌ Skipped', data: `k:${s.id}` }]
  return { text: fit(lines.join('\n')), buttons }
}

const MAX_ALERT_LABELS = 4

const SKIP_TEXT: Record<PlanSkip, string> = {
  no_key_level: 'no non-VWAP zone in the trade direction',
  tp_behind_entry: 'target is on the wrong side of the entry',
  fee_over_cap: 'fee in R exceeds the cap',
}

const feeText = (feeR: number): string => feeR.toFixed(2)

/** Plan line: for an open plan the direction, entry, TP/SL (% from entry) and fee in R; if there is no trade, the reason. */
function planLine(p: AlertPlan, tick: number): string {
  if (p.skip !== null) return `➡️ No trade (${SKIP_TEXT[p.skip]}${p.skip === 'fee_over_cap' && p.feeR !== null ? `: ${feeText(p.feeR)}R` : ''})`
  const pct = (price: number): string => formatPct((price - p.entry) / p.entry)
  return `➡️ ${p.dir === 'long' ? 'Long' : 'Short'} · Entry ${formatPrice(p.entry, tick)} · TP ${formatPrice(p.tp, tick)} (${pct(p.tp)}) · SL ${formatPrice(p.sl, tick)} (${pct(p.sl)}) · fee ${feeText(p.feeR)}R`
}

/** Plan outcome: a silent reply to the alert message. Net R with two decimals. */
export function alertOutcomeMessage(a: LevelAlert): string | null {
  const o = a.outcome
  if (!o) return null
  const body = Math.abs(o.rNet).toFixed(2)
  const r = `${o.rNet < 0 && body !== '0.00' ? '−' : '+'}${body}R net`
  return `${o.result === 'tp' ? '🎯 TP hit' : '🛑 Stopped out'} · ${r}`
}

/**
 * Level touch alert: which zone was touched from which direction (which touch, whether a retest), members, neighbouring zones.
 * No confidence line; the trade plan follows fixed rules and its edge is unproven (docs/alert-forward-test.md).
 * `price`: the last price at send time; if given, it is shown on the second line with its distance to the zone.
 * `test: true`: a "🧪 TEST" line at the top.
 * For an alert with a plan, the plan line follows the header (an open plan or the no-trade reason); for old rows (no plan) the message is unchanged.
 */
export function alertMessage(a: LevelAlert, o: { inst: InstrumentInfo; test?: boolean; price?: number | null }): string {
  const tick = o.inst.tickSz
  const zone = a.zoneLow === a.zoneHigh
    ? formatPrice(a.zoneLow, tick)
    : `${formatPrice(a.zoneLow, tick)}–${formatPrice(a.zoneHigh, tick)}`
  const labels = a.members.map(m => escapeHtml(m.label))
  const shown = labels.length > MAX_ALERT_LABELS
    ? [...labels.slice(0, MAX_ALERT_LABELS), `+${labels.length - MAX_ALERT_LABELS}`]
    : labels
  const neighbours = [
    a.nextAbove === null ? null : `Above: ${formatPrice(a.nextAbove, tick)}`,
    a.nextBelow === null ? null : `Below: ${formatPrice(a.nextBelow, tick)}`,
  ].filter(x => x !== null)
  const head = `🔔 ${shortSymbol(a.symbol)} ${zone} ${a.zoneLow === a.zoneHigh ? 'level' : 'zone'} touched ${a.side === 'from_below' ? 'from below' : 'from above'} (${shown.join(', ')}) — touch ${a.touchNo}${a.retest ? ', retest' : ''}`
  const lines = [...(o.test ? ['🧪 TEST'] : []), neighbours.length > 0 ? `${head}. ${neighbours.join(' · ')}` : head]
  if (a.plan) lines.push(planLine(a.plan, tick))
  if (o.price != null) lines.push(`💲 Now: ${formatPrice(o.price, tick)} · ${priceVsZone(o.price, a.zoneLow, a.zoneHigh, tick)}`)
  return fit(lines.join('\n'))
}

/** Price position relative to the zone: '108.0 below the zone (0.23%)', for a single level 'the level'; if inside, 'inside the zone' / 'at the level'. */
function priceVsZone(price: number, low: number, high: number, tick: number): string {
  const noun = low === high ? 'the level' : 'the zone'
  if (price >= low && price <= high) return low === high ? 'at the level' : 'inside the zone'
  const diff = price < low ? low - price : price - high
  const pct = (diff / price * 100).toFixed(2)
  return `${formatPrice(diff, tick)} ${price < low ? 'below' : 'above'} ${noun} (${pct}%)`
}

const UPDATE_TEXT: Record<SignalState, { head: string; tail?: string }> = {
  open: { head: '🔔 Open' },
  tp1: { head: '🎯 TP1 hit', tail: ' — consider moving the stop to entry' },
  tp2: { head: '🏁 TP2 hit' },
  sl: { head: '🛑 Stopped out' },
  be: { head: '⚖️ Breakeven (BE)', tail: ' · stop closed at entry after TP1' },
  timeout: { head: '⏱ Timeout' },
  ambiguous: { head: '❓ Ambiguous', tail: ' — both SL and TP1 were seen in the same minute, order unknown (not counted as a win)' },
}

/**
 * Spec §12.3 signal follow-up (a silent reply to the signal message). R is not written for BE and ambiguous: the meaning is in the state text.
 * For a two-target signal the tracker emits the intermediate TP1 update with rGross null (outcome.ts); R is computed from the plan.
 * The "move the stop" tail only makes sense when TP2 exists: with a single target TP1 is the final outcome.
 */
export function updateMessage(s: Signal, u: SignalUpdate): string {
  const { head, tail: baseTail = '' } = UPDATE_TEXT[u.state]
  const tail = u.state === 'tp1' && s.tp2 === null ? '' : baseTail
  const r = u.state === 'tp1' && u.rGross === null ? rMultiple(s.direction, s.entry, s.sl, s.tp1) : u.rGross
  const showR = r !== null && u.state !== 'be' && u.state !== 'ambiguous'
  const who = `${shortSymbol(s.symbol)} ${s.direction === 'long' ? 'LONG' : 'SHORT'} #${s.id}`
  return `${head} · ${who}${showR ? ` · ${signedR(r)}` : ''}${tail}`
}

/**
 * P2-K1: /start reply; the ID is not written to the database, the user puts it in .env themselves.
 * While connected, only the connected chat gets a reply (other chats get none).
 */
export function startReply(chatId: number, configured: boolean): string {
  const id = `This chat's ID: <code>${chatId}</code>`
  const how = 'Put it in the <code>.env</code> file as <code>TELEGRAM_CHAT_ID</code> and restart the app.'
  return configured
    ? `${id}\nThe app is already connected to this chat; signals and alerts arrive here. Commands: /test, /mute [min], /unmute`
    : `${id}\n${how}`
}

export const MUTE_USAGE = 'Usage: /mute [min] — a whole number from 1 to 1440, 60 if omitted. To unmute: /unmute'
export const UNMUTE_REPLY = 'Sound notifications are on'
export const floodNotice = (kind: 'signal' | 'alert', max: number): string =>
  `More than ${max} ${kind === 'signal' ? 'signals' : 'alerts'} in the last 30 min: the next 30 min will be silent. To unmute: /unmute`

/** /mute reply; time in Turkey time (HH:MM). */
export function muteReply(until: number, now: number): string {
  // If the end falls on a different TRT day (at most 1440 min) the day.month is also written; otherwise only HH:MM.
  const end = formatTR(until)
  const when = end.slice(0, 5) === formatTR(now).slice(0, 5) ? end.slice(-5) : end
  return `Signals will be silent until ${when} TRT. To unmute: /unmute`
}
