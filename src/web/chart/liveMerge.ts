import type { Candle, Tf } from '../../shared/types.ts'
import { HOUR, tfStart } from '../../shared/time.ts'

/**
 * Lightweight Charts has no time zone support; timestamps are shifted by +3 h so the axis shows Turkey time (UTC+3).
 * Shifted values only go into the chart; tfStart / the API always work with real UTC ms.
 */
export const TR_OFFSET_S = 3 * HOUR / 1000

/** Chart bar; `time` is seconds shifted to TRT. */
export interface Bar { time: number; open: number; high: number; low: number; close: number }

export const toBar = (c: Candle): Bar => ({ time: c.ts / 1000 + TR_OFFSET_S, open: c.o, high: c.h, low: c.l, close: c.c })

/**
 * Merges the live 1m candle into the last bar of the selected timeframe; opens a new bar if it is a new bucket.
 * Null if the bucket is older than the last bar (or there are no bars). The input array is not mutated.
 */
export function mergeLiveCandle(bars: readonly Bar[], c: Candle, tf: Tf): { bars: Bar[]; bar: Bar } | null {
  const last = bars[bars.length - 1]
  const time = tfStart(c.ts, tf) / 1000 + TR_OFFSET_S
  if (!last || time < last.time) return null
  if (time === last.time) {
    const bar = { time, open: last.open, high: Math.max(last.high, c.h), low: Math.min(last.low, c.l), close: c.c }
    return { bars: [...bars.slice(0, -1), bar], bar }
  }
  const bar = { time, open: c.o, high: c.h, low: c.l, close: c.c }
  return { bars: [...bars, bar], bar }
}
