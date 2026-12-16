import type { IPrimitivePaneRenderer, ISeriesApi, ISeriesPrimitive, SeriesAttachedParameter, SeriesType, Time } from 'lightweight-charts'
import type { Band } from './levelsToLines.ts'

/** Series primitive that draws zones behind the candles as lightly filled horizontal bands between the two dashed borders. */
export class ZoneBands implements ISeriesPrimitive<Time> {
  private bands: Band[] = []
  private fill = 'rgba(128,128,128,0.16)'
  private series: ISeriesApi<SeriesType> | null = null
  private requestUpdate: (() => void) | null = null

  attached({ series, requestUpdate }: SeriesAttachedParameter<Time>): void {
    this.series = series
    this.requestUpdate = requestUpdate
  }

  detached(): void {
    this.series = null
    this.requestUpdate = null
  }

  set(bands: Band[], fill: string): void {
    this.bands = bands
    this.fill = fill
    this.requestUpdate?.()
  }

  updateAllViews(): void {}

  paneViews() {
    return [{
      zOrder: () => 'bottom' as const,
      renderer: () => ({
        draw: (target: Parameters<IPrimitivePaneRenderer['draw']>[0]) => {
          const series = this.series
          if (!series) return
          target.useBitmapCoordinateSpace(({ context: ctx, bitmapSize, verticalPixelRatio: vr }) => {
            ctx.fillStyle = this.fill
            for (const b of this.bands) {
              const y1 = series.priceToCoordinate(b.high)
              const y2 = series.priceToCoordinate(b.low)
              if (y1 === null || y2 === null) continue
              // ±2 px margin so a single-price zone is visible too.
              const top = Math.round(Math.min(y1, y2) * vr) - Math.round(2 * vr)
              const h = Math.round(Math.abs(y2 - y1) * vr) + Math.round(4 * vr)
              ctx.fillRect(0, top, bitmapSize.width, h)
            }
          })
        },
      }),
    }]
  }
}
