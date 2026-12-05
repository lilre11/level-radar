import type { Tf } from './types.ts'

export const MIN = 60_000
export const HOUR = 60 * MIN
export const DAY = 24 * HOUR

const FIXED_SIZE: Record<Exclude<Tf, '1w' | '1M'>, number> = {
  '1m': MIN,
  '5m': 5 * MIN,
  '15m': 15 * MIN,
  '1h': HOUR,
  '4h': 4 * HOUR,
  '6h': 6 * HOUR,
  '1d': DAY,
}

/** ts'yi içeren kovanın açılışı (UTC ms). Hafta pazartesi, ay ayın 1'i başlar. */
export function tfStart(ts: number, tf: Tf): number {
  if (tf === '1M') {
    const d = new Date(ts)
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
  }
  if (tf === '1w') {
    // Epoch (1970-01-01) perşembe; pazartesiden bu yana geçen gün = (gün + 3) % 7
    const day = Math.floor(ts / DAY)
    return (day - ((day + 3) % 7)) * DAY
  }
  const size = FIXED_SIZE[tf]
  return ts - (ts % size)
}

/** Bir sonraki kovanın başı (dışlayıcı uç). `start` kova açılışı olmalı. */
export function tfEnd(start: number, tf: Tf): number {
  if (tf === '1M') {
    const d = new Date(start)
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
  }
  if (tf === '1w') return start + 7 * DAY
  return start + FIXED_SIZE[tf]
}
