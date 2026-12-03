import type { Candle, Tf } from '../../shared/types.ts'
import { HOUR, tfStart } from '../../shared/time.ts'

/**
 * Lightweight Charts saat dilimi bilmez; zaman damgaları +3 sa kaydırılır ki eksen Türkiye saatini (UTC+3) göstersin.
 * Kaydırılmış değerler yalnızca grafiğe girer; tfStart / API her zaman gerçek UTC ms ile çalışır.
 */
export const TR_OFFSET_S = 3 * HOUR / 1000

/** Grafik çubuğu; `time` TSİ'ye kaydırılmış saniye. */
export interface Bar { time: number; open: number; high: number; low: number; close: number }

export const toBar = (c: Candle): Bar => ({ time: c.ts / 1000 + TR_OFFSET_S, open: c.o, high: c.h, low: c.l, close: c.c })

/**
 * Canlı 1m mumu seçili zaman diliminin son çubuğuna katar; yeni kova ise yeni çubuk açar.
 * Son çubuktan eski kova (ya da hiç çubuk yoksa) null. Girdi dizisi değişmez.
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
