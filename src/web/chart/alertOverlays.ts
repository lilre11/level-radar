import type { SeriesMarker, UTCTimestamp } from 'lightweight-charts'
import type { LevelAlert } from '../../shared/alerts.ts'
import type { Tf } from '../../shared/types.ts'
import { tfStart } from '../../shared/time.ts'
import type { TimeRange } from './signalOverlays.ts'

/**
 * Level alert markers: a touch from below gets ▼ above the bar (hitting the upper zone), a touch from above gets ▲ below it.
 * Time = open of the touching 1m candle (`ts`) snapped to the bar of the chart's timeframe + `shiftMs` (TRT shift).
 * If `range` is given, alerts outside the loaded candles are dropped; `null` = no candles, no markers.
 * `id` has an 'a' prefix ('a12'): it cannot be confused with a signal marker click (digits only). Output is sorted ascending by time.
 */
export function alertMarkers(alerts: LevelAlert[], tf: Tf, shiftMs: number, range?: TimeRange | null): SeriesMarker<UTCTimestamp>[] {
  return alerts
    .map(a => {
      const below = a.side === 'from_below'
      return {
        time: ((tfStart(a.ts, tf) + shiftMs) / 1000) as UTCTimestamp,
        position: below ? 'aboveBar' : 'belowBar',
        shape: below ? 'arrowDown' : 'arrowUp',
        color: 'var(--warn)',
        id: `a${a.id}`,
      } satisfies SeriesMarker<UTCTimestamp>
    })
    .filter(m => range === undefined || (range !== null && m.time >= range.from && m.time <= range.to))
    .sort((a, b) => a.time - b.time)
}
