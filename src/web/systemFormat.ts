import { formatTR } from '../shared/format.ts'

const STREAM_LABELS: Record<string, string> = {
  'okx:public': 'OKX · public',
  'okx:business': 'OKX · candles',
  'okx:liquidations': 'OKX · liquidations',
  'okx:funding-predicted': 'OKX · predicted funding',
  'okx:oi-1m': 'OKX · OI (1 min)',
  'okx:trades-taker': 'OKX · taker volume',
}

const REASON_LABELS: Record<string, string> = {
  offline: 'Computer was off / asleep',
  outage: 'OKX connection lost',
}

export const streamLabel = (name: string): string => STREAM_LABELS[name] ?? name
export const gapReasonLabel = (reason: string): string => REASON_LABELS[reason] ?? reason

interface TelegramLabel { text: string; cls: 'ok' | 'warn' | 'bad' }
const TELEGRAM_LABELS: Record<string, TelegramLabel> = {
  disabled: { text: 'Off — no token', cls: 'warn' },
  unbound: { text: 'No chat linked', cls: 'warn' },
  running: { text: 'Running', cls: 'ok' },
  error: { text: 'Error', cls: 'bad' },
}

/** System page label for the server's Telegram status ('disabled' | 'unbound' | 'running' | 'error'). */
export const telegramStatusLabel = (status: string): TelegramLabel => TELEGRAM_LABELS[status] ?? { text: status, cls: 'warn' }

/** "1 s profile" row: error > running > done > pending. `cls` is the class to add to the dd. */
export function profiles1sLabel(p: { done: number; pending: number; running: boolean; lastError: string | null }): { text: string; cls: string } {
  if (p.lastError !== null) return { text: `error: ${p.lastError}`, cls: 'warn-text' }
  if (p.running) return { text: `${p.done}/${p.done + p.pending} days · running`, cls: '' }
  if (p.pending === 0) return { text: 'done', cls: 'ok-text' }
  return { text: `${p.pending} ${p.pending === 1 ? 'day' : 'days'} pending`, cls: '' }
}

/** '18 s' · '1 min 25 s' · '42 min' · '1 h 5 min' · '2 h'. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s >= 3600) {
    const m = Math.floor((s % 3600) / 60)
    return m ? `${Math.floor(s / 3600)} h ${m} min` : `${Math.floor(s / 3600)} h`
  }
  if (s >= 60) return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`
  return `${s} s`
}

/** Decimal point; units are base 1000 (the draft's '145.2 MB'). */
export function formatBytes(n: number): string {
  const units: Array<[number, string]> = [[1e9, 'GB'], [1e6, 'MB'], [1e3, 'KB']]
  for (const [size, unit] of units) {
    if (n >= size) return `${(n / size).toFixed(1)} ${unit}`
  }
  return `${n} B`
}

/** Comma as thousands separator. */
export const formatInt = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

/** '3 s ago'; '—' if there is no timestamp. */
export function agoLabel(nowMs: number, ts: number | null): string {
  if (ts === null) return '—'
  const s = Math.max(0, Math.floor((nowMs - ts) / 1000))
  if (s < 60) return `${s} s ago`
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  return `${Math.floor(s / 3600)} h ago`
}

/** 'dd.MM HH:mm – HH:mm' (TRT); if the end falls on another day it is written in full as 'dd.MM HH:mm'. */
export function formatGapRange(fromTs: number, toTs: number): string {
  const a = formatTR(fromTs)
  const b = formatTR(toTs)
  return `${a} – ${a.slice(0, 5) === b.slice(0, 5) ? b.slice(6) : b}`
}
