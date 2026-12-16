import { useEffect, useRef, useState } from 'react'
import {
  CandlestickSeries, createChart, createSeriesMarkers, CrosshairMode, LineStyle,
  type CandlestickData, type TickMarkType, type Time, type UTCTimestamp,
} from 'lightweight-charts'
import type { Signal } from '../../shared/signals.ts'
import { formatPrice } from '../../shared/format.ts'
import { getCandles } from '../api.ts'
import { cssColor, readChartColors } from '../chart/colors.ts'
import { toBar, TR_OFFSET_S } from '../chart/liveMerge.ts'
import { signalCandleWindow, signalLines, signalMarkers } from '../chart/signalOverlays.ts'
import { ZoneBands } from '../chart/zoneBands.ts'
import { barTimeLabel, tickLabel } from './Chart.tsx'

const LINE_STYLE = { solid: LineStyle.Solid, dotted: LineStyle.Dotted, dashed: LineStyle.Dashed } as const

type Status = 'loading' | 'ready' | 'missing' | 'error'

/**
 * Chart of the signal moment: the candles around the trigger candle (in the signal's timeframe), the level snapshot at signal time,
 * the zone band and the entry / SL / TP lines. Candles are requested from `/api/candles` up to the end of the window (`end`); for an open signal the end is after the data, so the latest candles come back.
 * The signal is immutable: the chart is rebuilt only when its id changes.
 */
export function SignalChart({ signal, tickSz }: { signal: Signal; tickSz: number }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<Status>('loading')
  const sigRef = useRef(signal)
  sigRef.current = signal

  useEffect(() => {
    const s = sigRef.current
    const host = hostRef.current!
    let off = false
    let dispose = () => {}
    setStatus('loading')
    const w = signalCandleWindow(s)
    getCandles(s.symbol, s.tf, w.limit, w.to).then(candles => {
      if (off) return
      const inWindow = candles.filter(c => c.ts >= w.from && c.ts < w.to)
      if (!inWindow.some(c => c.ts === w.triggerOpen)) { setStatus('missing'); return }
      const bars = inWindow.map(toBar)

      const c = readChartColors()
      const chart = createChart(host, {
        autoSize: true,
        layout: { background: { color: c.surface }, textColor: c.text3, fontFamily: getComputedStyle(document.body).fontFamily, fontSize: 11 },
        grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
        rightPriceScale: { borderColor: c.border, scaleMargins: { top: 0.08, bottom: 0.08 } },
        timeScale: {
          borderColor: c.border, timeVisible: true, secondsVisible: false, rightOffset: 2, barSpacing: 6,
          tickMarkFormatter: (t: Time, type: TickMarkType) => tickLabel(t as number, type),
        },
        crosshair: {
          mode: CrosshairMode.Normal,
          vertLine: { color: c.text3, labelBackgroundColor: c.surface2 },
          horzLine: { color: c.text3, labelBackgroundColor: c.surface2 },
        },
        localization: { locale: 'en-US', timeFormatter: (t: Time) => barTimeLabel(t as number, s.tf), priceFormatter: (p: number) => formatPrice(p, tickSz) },
      })
      dispose = () => chart.remove()

      // Entry / SL / TP stay in the scale even if the candles fall outside them.
      const planned = [s.entry, s.sl, s.tp1, ...(s.tp2 === null ? [] : [s.tp2])]
      const planLo = Math.min(...planned)
      const planHi = Math.max(...planned)
      const series = chart.addSeries(CandlestickSeries, {
        upColor: 'rgba(0,0,0,0)', downColor: c.candleDown,
        borderVisible: true, borderUpColor: c.candleUp, borderDownColor: c.candleDown,
        wickUpColor: c.candleUp, wickDownColor: c.candleDown,
        lastValueVisible: false, priceLineVisible: false,
        priceFormat: { type: 'price', precision: Math.max(0, Math.round(-Math.log10(tickSz))), minMove: tickSz },
        autoscaleInfoProvider: (original: () => { priceRange: { minValue: number; maxValue: number } } | null) => {
          const r = original()
          return r && { ...r, priceRange: { minValue: Math.min(r.priceRange.minValue, planLo), maxValue: Math.max(r.priceRange.maxValue, planHi) } }
        },
      })
      series.setData(bars as CandlestickData<UTCTimestamp>[])

      // Levels in the snapshot: zone members are labelled in the family colour, the others are faded; only within the visible price range.
      const lo = Math.min(planLo, ...bars.map(b => b.low))
      const hi = Math.max(planHi, ...bars.map(b => b.high))
      const pad = (hi - lo) * 0.1
      const members = new Set(s.zoneMembers)
      for (const l of s.levelsSnapshot) {
        if (l.price < lo - pad || l.price > hi + pad) continue
        const inZone = members.has(l.id)
        series.createPriceLine({
          price: l.price, color: cssColor(`var(--fam-${l.family})`, inZone ? 1 : 0.4), lineWidth: 1,
          lineStyle: l.family === 'vwap' ? LineStyle.Dotted : LineStyle.Solid,
          title: inZone ? l.label : '', axisLabelVisible: false,
        })
      }
      const zone = s.levelsSnapshot.filter(l => members.has(l.id)).map(l => l.price)
      if (zone.length > 0) {
        const zb = new ZoneBands()
        series.attachPrimitive(zb)
        zb.set([{ low: Math.min(...zone), high: Math.max(...zone), key: 'zone' }], c.band)
      }
      for (const l of signalLines(s)) {
        const color = cssColor(l.color)
        series.createPriceLine({
          price: l.price, color, lineWidth: 1, lineStyle: LINE_STYLE[l.style], title: l.title,
          axisLabelVisible: true, axisLabelColor: color, axisLabelTextColor: c.bg,
        })
      }
      // signalMarkers only marks sent signals; the detail view also shows the trigger candle of a candidate signal.
      createSeriesMarkers(series, signalMarkers([{ ...s, sent: true }], s.tf, TR_OFFSET_S * 1000).map(m => ({ ...m, color: cssColor(m.color) })))
      chart.timeScale().fitContent()
      setStatus('ready')
    }).catch(() => { if (!off) setStatus('error') })

    return () => { off = true; dispose() }
  }, [signal.id, tickSz])

  return (
    <div className="dr-chart">
      <div className="dr-chart-host" ref={hostRef} role="img" aria-label="Signal-time candle chart with entry, stop and target lines" />
      {status !== 'ready' && (
        <div className="chart-msg" role="status">
          {status === 'loading' ? 'Loading candles…'
            : status === 'missing' ? 'No stored candles for this signal\'s time.'
            : 'Could not load candles.'}
        </div>
      )}
    </div>
  )
}
