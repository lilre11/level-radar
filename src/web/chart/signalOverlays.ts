import type { SeriesMarker, UTCTimestamp } from 'lightweight-charts'
import type { Signal } from '../../shared/signals.ts'
import type { Tf } from '../../shared/types.ts'
import { tfStart } from '../../shared/time.ts'

/** Colours are CSS expressions (`var(--pos)`); they are resolved to rgb with `cssColor` before being given to the chart. */
export interface SignalLine {
  price: number
  title: string
  color: string
  style: 'solid' | 'dotted' | 'dashed'
}

/** First / last time of the bars loaded in the chart (TRT-shifted seconds, ends included). */
export interface TimeRange { from: number; to: number }

/** Time of the chart bar containing the signal's trigger candle (TRT-shifted seconds). */
export function signalBarTime(s: Signal, tf: Tf, shiftMs: number): UTCTimestamp {
  const triggerOpen = tfStart(s.ts - 1, s.tf)
  return ((tfStart(triggerOpen, tf) + shiftMs) / 1000) as UTCTimestamp
}

/** True if the trigger bar is in the loaded range; false if there is no range (no candles). */
export function signalInRange(s: Signal, tf: Tf, shiftMs: number, range: TimeRange | null): boolean {
  if (range === null) return false
  const time = signalBarTime(s, tf, shiftMs)
  return time >= range.from && time <= range.to
}

/** Lowest and highest of the entry / SL / TP1 / TP2 prices (the chart scale must cover them). */
export function planRange(s: Signal): { lo: number; hi: number } {
  const planned = [s.entry, s.sl, s.tp1, ...(s.tp2 === null ? [] : [s.tp2])]
  return { lo: Math.min(...planned), hi: Math.max(...planned) }
}

/**
 * Arrow markers for sent signals: long ↑ below, short ↓ above.
 * Time = open of the trigger candle (the signal `ts` is the close) snapped to the bar of the chart's timeframe + `shiftMs` (TRT shift).
 * If `range` is given, signals outside the loaded candles are dropped (the library would pile them onto the first bar); `null` = no candles, no markers.
 * Output is sorted ascending by time; `id` is the signal id (it ties a click to the signal).
 */
export function signalMarkers(signals: Signal[], tf: Tf, shiftMs: number, range?: TimeRange | null): SeriesMarker<UTCTimestamp>[] {
  return signals
    .filter(s => s.sent && (range === undefined || signalInRange(s, tf, shiftMs, range)))
    .map(s => {
      const long = s.direction === 'long'
      return {
        time: signalBarTime(s, tf, shiftMs),
        position: long ? 'belowBar' : 'aboveBar',
        shape: long ? 'arrowUp' : 'arrowDown',
        color: long ? 'var(--pos)' : 'var(--neg)',
        id: String(s.id),
      } satisfies SeriesMarker<UTCTimestamp>
    })
    .sort((a, b) => a.time - b.time)
}

/** Entry / SL / TP1 / TP2 lines of the selected signal (3 lines if there is no TP2). */
export function signalLines(s: Signal): SignalLine[] {
  const lines: SignalLine[] = [
    { price: s.entry, title: 'Entry', color: 'var(--text-2)', style: 'solid' },
    { price: s.sl, title: 'SL', color: 'var(--neg)', style: 'dashed' },
    { price: s.tp1, title: 'TP1', color: 'var(--pos)', style: 'solid' },
  ]
  if (s.tp2 !== null) lines.push({ price: s.tp2, title: 'TP2', color: 'var(--pos)', style: 'solid' })
  return lines
}

export interface CandleWindow {
  /** Open of the trigger candle (UTC ms). */
  triggerOpen: number
  /** Candles to show: from <= ts < to; `/api/candles` gets `end = to`, `limit` = number of bars. */
  from: number
  to: number
  limit: number
}

const BARS_BEFORE = 40
const BARS_AFTER_OPEN = 40
const BARS_AFTER_MIN = 20
const BARS_AFTER_MAX = 120
const BARS_AFTER_RESOLVED = 3

/**
 * Candle window of the signal-time chart: 40 candles before the trigger candle; if resolved, up to 3 candles after the
 * outcome (20–120 candles), if open, up to 40 candles after.
 */
export function signalCandleWindow(s: Signal): CandleWindow {
  const triggerOpen = tfStart(s.ts - 1, s.tf)
  const size = s.ts - triggerOpen
  const after = s.resolvedAt === null
    ? BARS_AFTER_OPEN
    : Math.min(BARS_AFTER_MAX, Math.max(BARS_AFTER_MIN, Math.ceil((s.resolvedAt - triggerOpen) / size) + BARS_AFTER_RESOLVED))
  return {
    triggerOpen, from: triggerOpen - BARS_BEFORE * size, to: triggerOpen + (after + 1) * size,
    limit: BARS_BEFORE + after + 1,
  }
}
