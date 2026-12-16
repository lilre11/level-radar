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

/** Open of the bucket containing ts (UTC ms). A week starts on Monday, a month on the 1st. */
export function tfStart(ts: number, tf: Tf): number {
  if (tf === '1M') {
    const d = new Date(ts)
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
  }
  if (tf === '1w') {
    // The epoch (1970-01-01) is a Thursday; days since Monday = (day + 3) % 7
    const day = Math.floor(ts / DAY)
    return (day - ((day + 3) % 7)) * DAY
  }
  const size = FIXED_SIZE[tf]
  return ts - (ts % size)
}

/** Start of the next bucket (exclusive end). `start` must be a bucket open. */
export function tfEnd(start: number, tf: Tf): number {
  if (tf === '1M') {
    const d = new Date(start)
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
  }
  if (tf === '1w') return start + 7 * DAY
  return start + FIXED_SIZE[tf]
}
