import type { StreamStatus } from '../shared/types.ts'

/** If the selected symbol's price has not arrived for this long, the OKX connection counts as down. */
export const PRICE_STALE_MS = 15_000

export interface BackfillProgress { symbol: string; doneMs: number; totalMs: number }

export interface StatusInput {
  /** SSE connection to the local server. */
  connected: boolean
  streams: Record<string, StreamStatus>
  /** Per symbol, when the last price reached the browser (client clock: unaffected by device clock skew). */
  priceAt: Record<string, number>
  backfill: Record<string, BackfillProgress>
}

export type TopStatus =
  | { kind: 'live' }
  | { kind: 'sse' }
  | { kind: 'offline' }
  | { kind: 'backfill'; symbol: string; pct: number }

export function backfillPct(b: { doneMs: number; totalMs: number }): number {
  return b.totalMs > 0 ? Math.min(100, Math.floor((b.doneMs / b.totalMs) * 100)) : 100
}

/** The top bar's single status strip; priority: no local server > no OKX > backfilling. */
export function topStatus(s: StatusInput, symbol: string, now: number): TopStatus {
  if (!s.connected) return { kind: 'sse' }
  const at = s.priceAt[symbol]
  if (s.streams['okx:public']?.connected === false || (at !== undefined && now - at > PRICE_STALE_MS)) return { kind: 'offline' }
  for (const b of Object.values(s.backfill)) {
    const pct = backfillPct(b)
    if (pct < 100) return { kind: 'backfill', symbol: b.symbol, pct }
  }
  return { kind: 'live' }
}

export interface ConnView { cls: 'ok' | 'warn' | 'bad'; txt: string }

/** Telegram dot: the server's `telegram` status ('disabled' | 'unbound' | 'running' | 'error'). */
export function telegramView(status: string | null, sseUp: boolean): ConnView {
  if (!sseUp || status === null) return { cls: 'warn', txt: 'unknown' }
  switch (status) {
    case 'running': return { cls: 'ok', txt: 'connected' }
    case 'error': return { cls: 'bad', txt: 'error' }
    case 'unbound': return { cls: 'warn', txt: 'no chat linked' }
    case 'disabled': return { cls: 'warn', txt: 'off' }
    default: return { cls: 'warn', txt: 'unknown' }
  }
}
