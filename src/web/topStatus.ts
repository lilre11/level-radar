import type { StreamStatus } from '../shared/types.ts'

/** Seçili sembolün fiyatı bu süredir gelmiyorsa OKX bağlantısı yok sayılır. */
export const PRICE_STALE_MS = 15_000

export interface BackfillProgress { symbol: string; doneMs: number; totalMs: number }

export interface StatusInput {
  /** Yerel sunucuyla SSE bağlantısı. */
  connected: boolean
  streams: Record<string, StreamStatus>
  /** Sembol başına son fiyatın tarayıcıya ulaştığı an (istemci saati: cihaz saat farkından etkilenmez). */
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

/** Üst çubuğun tek durum şeridi; öncelik: yerel sunucu yok > OKX yok > geri dolduruluyor. */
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

/** Telegram noktası: sunucunun `telegram` durumu ('disabled' | 'unbound' | 'running' | 'error'). */
export function telegramView(status: string | null, sseUp: boolean): ConnView {
  if (!sseUp || status === null) return { cls: 'warn', txt: 'bilinmiyor' }
  switch (status) {
    case 'running': return { cls: 'ok', txt: 'bağlı' }
    case 'error': return { cls: 'bad', txt: 'hata' }
    case 'unbound': return { cls: 'warn', txt: 'sohbet bağlı değil' }
    case 'disabled': return { cls: 'warn', txt: 'kapalı' }
    default: return { cls: 'warn', txt: 'bilinmiyor' }
  }
}
