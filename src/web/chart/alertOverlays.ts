import type { SeriesMarker, UTCTimestamp } from 'lightweight-charts'
import type { LevelAlert } from '../../shared/alerts.ts'
import type { Tf } from '../../shared/types.ts'
import { tfStart } from '../../shared/time.ts'
import type { TimeRange } from './signalOverlays.ts'

/**
 * Seviye alarmı işaretçileri: aşağıdan dokunuş çubuğun üstünde ▼ (üst bölgeye çarpıyor), yukarıdan dokunuş altında ▲.
 * Zaman = dokunan 1m mumun açılışı (`ts`) grafiğin zaman diliminin çubuğuna oturtulmuş + `shiftMs` (TSİ kaydırması).
 * `range` verilirse yüklü mumların dışındaki alarmlar düşer; `null` = mum yok, işaretçi yok.
 * `id` 'a' önekli ('a12'): sinyal işaretçisi tıklamasıyla (yalnızca rakam) karışmaz. Çıktı zamana göre artan sıralıdır.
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
