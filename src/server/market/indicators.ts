import type { Candle } from '../../shared/types.ts'

/** Wilder ATR; null if there are fewer than period+1 candles. */
export function atrWilder(candles: Candle[], period = 14): number | null {
  if (candles.length < period + 1) return null
  const tr = (i: number): number => {
    const k = candles[i]!
    const prevC = candles[i - 1]!.c
    return Math.max(k.h - k.l, Math.abs(k.h - prevC), Math.abs(k.l - prevC))
  }
  let atr = 0
  for (let i = 1; i <= period; i++) atr += tr(i)
  atr /= period
  for (let i = period + 1; i < candles.length; i++) atr = (atr * (period - 1) + tr(i)) / period
  return atr
}

/** Mean of the last n values; null if there are fewer than n values. */
export function sma(values: number[], n: number): number | null {
  if (n <= 0 || values.length < n) return null
  let sum = 0
  for (let i = values.length - n; i < values.length; i++) sum += values[i]!
  return sum / n
}
