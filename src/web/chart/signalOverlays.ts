import type { SeriesMarker, UTCTimestamp } from 'lightweight-charts'
import type { Signal } from '../../shared/signals.ts'
import type { Tf } from '../../shared/types.ts'
import { tfStart } from '../../shared/time.ts'

/** Renkler CSS ifadesidir (`var(--pos)`); grafiğe verilmeden önce `cssColor` ile rgb'ye çözülür. */
export interface SignalLine {
  price: number
  title: string
  color: string
  style: 'solid' | 'dotted' | 'dashed'
}

/**
 * Gönderilmiş sinyallerin ok işaretçileri: long altta ↑, short üstte ↓.
 * Zaman = tetik mumunun açılışı (sinyal `ts`'i kapanıştır) grafiğin zaman diliminin çubuğuna oturtulmuş + `shiftMs` (TSİ kaydırması).
 * Çıktı zamana göre artan sıralıdır; `id` sinyal kimliğidir (tıklamayı sinyale bağlar).
 */
export function signalMarkers(signals: Signal[], tf: Tf, shiftMs: number): SeriesMarker<UTCTimestamp>[] {
  return signals
    .filter(s => s.sent)
    .map(s => {
      const triggerOpen = tfStart(s.ts - 1, s.tf)
      const long = s.direction === 'long'
      return {
        time: ((tfStart(triggerOpen, tf) + shiftMs) / 1000) as UTCTimestamp,
        position: long ? 'belowBar' : 'aboveBar',
        shape: long ? 'arrowUp' : 'arrowDown',
        color: long ? 'var(--pos)' : 'var(--neg)',
        id: String(s.id),
      } satisfies SeriesMarker<UTCTimestamp>
    })
    .sort((a, b) => a.time - b.time)
}

/** Seçili sinyalin giriş / SL / TP1 / TP2 çizgileri (TP2 yoksa 3 çizgi). */
export function signalLines(s: Signal): SignalLine[] {
  const lines: SignalLine[] = [
    { price: s.entry, title: 'Giriş', color: 'var(--text-2)', style: 'solid' },
    { price: s.sl, title: 'SL', color: 'var(--neg)', style: 'dashed' },
    { price: s.tp1, title: 'TP1', color: 'var(--pos)', style: 'solid' },
  ]
  if (s.tp2 !== null) lines.push({ price: s.tp2, title: 'TP2', color: 'var(--pos)', style: 'solid' })
  return lines
}

export interface CandleWindow {
  /** Tetik mumunun açılışı (UTC ms). */
  triggerOpen: number
  /** Gösterilecek mumlar: from <= ts < to. */
  from: number
  to: number
  /** `/api/candles` yalnızca "son N mum" verir; pencere başına kadar uzanan N (en çok sunucu sınırı). */
  limit: number
}

const BARS_BEFORE = 40
const BARS_AFTER_OPEN = 40
const BARS_AFTER_MIN = 20
const BARS_AFTER_MAX = 120
const BARS_AFTER_RESOLVED = 3
/** src/server/api/app.ts MAX_LIMIT. */
export const CANDLE_LIMIT_MAX = 1500

/**
 * Sinyal anı grafiğinin mum penceresi: tetik mumundan 40 mum önce; sonuçlanmışsa sonuçtan 3 mum sonrasına
 * (20–120 mum), açıksa 40 mum sonrasına kadar.
 */
export function signalCandleWindow(s: Signal, nowMs: number): CandleWindow {
  const triggerOpen = tfStart(s.ts - 1, s.tf)
  const size = s.ts - triggerOpen
  const after = s.resolvedAt === null
    ? BARS_AFTER_OPEN
    : Math.min(BARS_AFTER_MAX, Math.max(BARS_AFTER_MIN, Math.ceil((s.resolvedAt - triggerOpen) / size) + BARS_AFTER_RESOLVED))
  const from = triggerOpen - BARS_BEFORE * size
  return {
    triggerOpen, from, to: triggerOpen + (after + 1) * size,
    limit: Math.min(CANDLE_LIMIT_MAX, Math.max(1, Math.ceil((nowMs - from) / size) + 1)),
  }
}
