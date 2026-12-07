import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import {
  CandlestickSeries, createChart, createSeriesMarkers, CrosshairMode, LineStyle, TickMarkType,
  type CandlestickData, type IChartApi, type IPriceLine, type ISeriesApi, type ISeriesMarkersPluginApi, type Time, type UTCTimestamp,
} from 'lightweight-charts'
import type { LevelAlert } from '../../shared/alerts.ts'
import type { Signal } from '../../shared/signals.ts'
import type { Candle, Tf } from '../../shared/types.ts'
import { formatPct, formatPrice } from '../../shared/format.ts'
import { getCandles } from '../api.ts'
import { cssColor, readChartColors, type ChartColors } from '../chart/colors.ts'
import type { Band, ChartLine } from '../chart/levelsToLines.ts'
import { mergeLiveCandle, toBar, TR_OFFSET_S, type Bar } from '../chart/liveMerge.ts'
import { parsePrice } from '../chart/parsePrice.ts'
import { alertMarkers } from '../chart/alertOverlays.ts'
import { planRange, signalBarTime, signalInRange, signalMarkers, type TimeRange } from '../chart/signalOverlays.ts'
import { ZoneBands } from '../chart/zoneBands.ts'

const CANDLE_LIMIT = 500
const TFS: Array<{ tf: Tf; label: string }> = [
  { tf: '15m', label: '15m' }, { tf: '1h', label: '1h' }, { tf: '4h', label: '4h' }, { tf: '1d', label: '1G' },
]
const VISIBLE_BARS: Partial<Record<Tf, number>> = { '15m': 160, '1h': 150, '4h': 110, '1d': 140 }
const LINE_STYLE = { solid: LineStyle.Solid, dotted: LineStyle.Dotted, dashed: LineStyle.Dashed } as const

const DAYS = ['Paz', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt']
const MONTHS = ['Oca', 'Şub', 'Mar', 'Nis', 'May', 'Haz', 'Tem', 'Ağu', 'Eyl', 'Eki', 'Kas', 'Ara']
const pad2 = (n: number) => String(n).padStart(2, '0')

// Bar.time zaten TSİ'ye kaydırılmış saniye; grafiğe verirken yalnızca tür daraltılır.
const lwc = (b: Bar) => b as CandlestickData<UTCTimestamp>

/** Yüklü çubukların ilk / son zamanı; çubuk yoksa null. */
function loadedRange(bars: readonly Bar[]): TimeRange | null {
  const first = bars[0]
  const last = bars[bars.length - 1]
  return first && last ? { from: first.time, to: last.time } : null
}

export function barTimeLabel(t: number, tf: Tf): string {
  const d = new Date(t * 1000)
  const date = `${pad2(d.getUTCDate())}.${pad2(d.getUTCMonth() + 1)}.${String(d.getUTCFullYear()).slice(2)}`
  return tf === '1d' ? `${DAYS[d.getUTCDay()]} ${date}` : `${DAYS[d.getUTCDay()]} ${date} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
}

export function tickLabel(t: number, type: TickMarkType): string {
  const d = new Date(t * 1000)
  switch (type) {
    case TickMarkType.Year: return String(d.getUTCFullYear())
    case TickMarkType.Month: return MONTHS[d.getUTCMonth()]!
    case TickMarkType.DayOfMonth: return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`
    default: return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
  }
}

interface Props {
  symbol: string
  tickSz: number
  lines: ChartLine[]
  bands: Band[]
  /** Ok işaretçileri için gönderilmiş sinyaller (hepsi aynı sembolün). */
  signals: Signal[]
  /** Seviye dokunma alarmları (isteğe bağlı işaretçiler). */
  alerts?: LevelAlert[]
  /** Bir sinyal işaretçisine tıklanınca (yeni seviye penceresi açılmaz). */
  onSignalClick: (id: number) => void
  /** Seçili sinyal (Panel'de `?sig=`); giriş / SL / TP fiyatları fiyat ölçeğine katılır, tetik mumu yüklüyse görünüme alınır. */
  selected: Signal | null
  /** Seçili sinyalin tetik mumunun yüklü mumların içinde olup olmadığı (seçim yok / yükleniyorsa true). */
  onSelectedInRange: (inRange: boolean) => void
  live: { candle: Candle; closed: boolean } | undefined
  /** Her değişimde (sunucuda biten yakalama) mumlar yerinde yeniden yüklenir. */
  reloadKey: number
  /** Manuel seviye ekler; sunucu hatasında `Error(mesaj)` ile reddeder. */
  onAdd: (price: number, label: string) => Promise<void>
  /** Grafiğin altına (aile anahtarları). */
  children?: ReactNode
}

type Status = 'loading' | 'ready' | 'empty' | 'error'
interface Pop { x: number; y: number }

const POP_W = 296
const POP_H = 200

export function Chart({ symbol, tickSz, lines, bands, signals, alerts, onSignalClick, selected, onSelectedInRange, live, reloadKey, onAdd, children }: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const bandsRef = useRef<ZoneBands | null>(null)
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null)
  const onSignalClickRef = useRef(onSignalClick)
  onSignalClickRef.current = onSignalClick
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const colorsRef = useRef<ChartColors | null>(null)
  const priceLines = useRef(new Map<string, { line: IPriceLine; sig: string }>())
  const ghostRef = useRef<IPriceLine | null>(null)
  const barsRef = useRef<Bar[]>([])
  const hoveringRef = useRef(false)
  const tickRef = useRef(tickSz)
  tickRef.current = tickSz

  const [tf, setTf] = useState<Tf>('1h')
  const [status, setStatus] = useState<Status>('loading')
  // Her mum yüklemesinde artar: işaretçiler yüklü aralığa göre yeniden süzülür.
  const [loadSeq, setLoadSeq] = useState(0)
  const [shown, setShown] = useState<Bar | null>(null)
  const [pop, setPop] = useState<Pop | null>(null)
  const [popPrice, setPopPrice] = useState('')
  const [popLabel, setPopLabel] = useState('')
  const [popErr, setPopErr] = useState('')
  const [busy, setBusy] = useState(false)
  const popLabelRef = useRef<HTMLInputElement>(null)
  const tfRef = useRef(tf)
  tfRef.current = tf

  // Grafiği bir kez kur.
  useEffect(() => {
    const host = hostRef.current!
    const c = readChartColors()
    colorsRef.current = c
    const chart = createChart(host, {
      autoSize: true,
      layout: { background: { color: c.surface }, textColor: c.text3, fontFamily: getComputedStyle(document.body).fontFamily, fontSize: 11 },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      rightPriceScale: { borderColor: c.border, scaleMargins: { top: 0.08, bottom: 0.08 } },
      timeScale: {
        borderColor: c.border, timeVisible: true, secondsVisible: false, rightOffset: 8, barSpacing: 7,
        tickMarkFormatter: (t: Time, type: TickMarkType) => tickLabel(t as number, type),
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: c.text3, labelBackgroundColor: c.surface2 },
        horzLine: { color: c.text3, labelBackgroundColor: c.surface2 },
      },
      localization: { locale: 'tr-TR', timeFormatter: (t: Time) => barTimeLabel(t as number, tfRef.current), priceFormatter: (p: number) => formatPrice(p, tickRef.current) },
    })
    const series = chart.addSeries(CandlestickSeries, {
      // Yükselen mum içi boş, düşen dolu; renkler bilerek soluk.
      upColor: 'rgba(0,0,0,0)', downColor: c.candleDown,
      borderVisible: true, borderUpColor: c.candleUp, borderDownColor: c.candleDown,
      wickUpColor: c.candleUp, wickDownColor: c.candleDown,
      priceLineColor: c.text3, priceLineStyle: LineStyle.Dotted,
      // Seçili sinyalin giriş / SL / TP'si mumların dışında kalsa bile ölçeğe girer; seçim yokken ölçek yalnızca mumlara bakar.
      autoscaleInfoProvider: (original: () => { priceRange: { minValue: number; maxValue: number } } | null) => {
        const r = original()
        const sel = selectedRef.current
        if (!r || !sel) return r
        const { lo, hi } = planRange(sel)
        return { ...r, priceRange: { minValue: Math.min(r.priceRange.minValue, lo), maxValue: Math.max(r.priceRange.maxValue, hi) } }
      },
    })
    const zb = new ZoneBands()
    series.attachPrimitive(zb)
    markersRef.current = createSeriesMarkers(series, [])
    chartRef.current = chart
    seriesRef.current = series
    bandsRef.current = zb

    chart.subscribeCrosshairMove(p => {
      const bar = p.time !== undefined ? (p.seriesData.get(series) as Bar | undefined) : undefined
      hoveringRef.current = bar !== undefined
      setShown(bar ?? barsRef.current[barsRef.current.length - 1] ?? null)
    })
    chart.subscribeClick(p => {
      if (!p.point) return
      // Sinyal işaretçisi: seçimi değiştirir, "yeni seviye" penceresi açılmaz.
      const hit = p.hoveredInfo?.objectId ?? p.hoveredObjectId
      if (typeof hit === 'string' && /^\d+$/.test(hit)) { onSignalClickRef.current(Number(hit)); return }
      if (typeof hit === 'string' && /^a\d+$/.test(hit)) return // alarm işaretçisi: "yeni seviye" penceresi açılmaz
      const price = series.coordinateToPrice(p.point.y)
      if (price === null || price <= 0) return
      const t = tickRef.current
      const rounded = Math.round(price / t) * t
      setPop({ x: p.point.x, y: p.point.y })
      setPopPrice(formatPrice(rounded, t))
      setPopLabel('')
      setPopErr('')
    })
    const lines = priceLines.current
    return () => {
      chart.remove()
      chartRef.current = null
      seriesRef.current = null
      bandsRef.current = null
      markersRef.current = null
      ghostRef.current = null
      lines.clear()
    }
  }, [])

  useEffect(() => {
    seriesRef.current?.applyOptions({ priceFormat: { type: 'price', precision: Math.max(0, Math.round(-Math.log10(tickSz))), minMove: tickSz } })
  }, [tickSz])

  // Sembol / zaman dilimi değişince mumları sıfırdan yükle; sunucuda yakalama bitince (reloadKey) yerinde yenile:
  // REST ile dolan dakikalar canlı birleştirmeyle gelmez. Yenileme hatasında eldeki çubuklar kalır; 'error'dan yeniden denenir.
  const loadedFor = useRef('')
  useEffect(() => {
    let off = false
    const series = seriesRef.current!
    const key = `${symbol}|${tf}`
    if (loadedFor.current !== key) {
      loadedFor.current = key
      setStatus('loading')
      setPop(null)
      barsRef.current = []
      series.setData([])
    }
    getCandles(symbol, tf, CANDLE_LIMIT).then(candles => {
      if (off) return
      const ts = chartRef.current!.timeScale()
      const fresh = barsRef.current.length === 0
      const atEdge = !fresh && ts.scrollPosition() >= 0 // sağ kenardaysa yeni çubuklar görünür kalsın
      const bars = candles.map(toBar)
      barsRef.current = bars
      series.setData(bars.map(lwc))
      const n = bars.length
      if (fresh) ts.setVisibleLogicalRange({ from: n - (VISIBLE_BARS[tf] ?? 150), to: n + 8 })
      else if (atEdge) ts.scrollToRealTime()
      if (fresh || !hoveringRef.current) setShown(bars[n - 1] ?? null)
      setStatus(n ? 'ready' : 'empty')
      setLoadSeq(k => k + 1)
    }).catch(() => { if (!off && barsRef.current.length === 0) setStatus('error') })
    return () => { off = true }
  }, [symbol, tf, reloadKey])

  // Canlı 1m mumu, seçili zaman diliminin son çubuğuna katılır (yeni kova ise yeni çubuk açılır).
  useEffect(() => {
    if (!live || status !== 'ready') return
    const m = mergeLiveCandle(barsRef.current, live.candle, tf)
    if (!m) return
    barsRef.current = m.bars
    seriesRef.current!.update(lwc(m.bar))
    if (!hoveringRef.current) setShown(m.bar)
  }, [live, status, tf])

  // Seviye çizgileri anahtara göre farklanır: yalnızca değişen eklenir/silinir/güncellenir.
  useEffect(() => {
    const series = seriesRef.current!
    const c = colorsRef.current!
    const map = priceLines.current
    const want = new Set(lines.map(l => l.key))
    for (const [key, { line }] of map) {
      if (!want.has(key)) { series.removePriceLine(line); map.delete(key) }
    }
    for (const l of lines) {
      const sig = `${l.price}|${l.title}|${l.color}|${l.style}|${l.axisLabel}`
      const opts = {
        price: l.price, color: l.color, lineWidth: 1 as const, lineStyle: LINE_STYLE[l.style], title: l.title,
        axisLabelVisible: l.axisLabel, axisLabelColor: l.color, axisLabelTextColor: c.bg,
      }
      const have = map.get(l.key)
      if (!have) map.set(l.key, { line: series.createPriceLine(opts), sig })
      else if (have.sig !== sig) { have.line.applyOptions(opts); have.sig = sig }
    }
  }, [lines])

  useEffect(() => {
    bandsRef.current?.set(bands, colorsRef.current!.band)
  }, [bands])

  // Sinyal okları: renkler CSS ifadesi olarak gelir, grafiğe rgb olarak verilir.
  // Yüklü mumların dışındaki sinyaller çizilmez (kitaplık onları ilk çubuğa yığar); her mum yüklemesinden sonra yeniden süzülür.
  useEffect(() => {
    const rgb = new Map<string, string>()
    const range = loadedRange(barsRef.current)
    const all = [...signalMarkers(signals, tf, TR_OFFSET_S * 1000, range), ...alertMarkers(alerts ?? [], tf, TR_OFFSET_S * 1000, range)]
      .sort((a, b) => a.time - b.time)
    markersRef.current?.setMarkers(all.map(m => {
      if (!rgb.has(m.color)) rgb.set(m.color, cssColor(m.color))
      return { ...m, color: rgb.get(m.color)! }
    }))
  }, [signals, alerts, tf, loadSeq])

  // Seçim değişince fiyat ölçeği yeniden hesaplanır (plan fiyatları katılır / çıkar); tetik mumu yüklüyse ve görünür değilse ortalanır.
  const selId = selected?.id ?? null
  useEffect(() => {
    const chart = chartRef.current!
    chart.priceScale('right').applyOptions({ autoScale: true })
    const sel = selectedRef.current
    if (!sel || status !== 'ready') return
    const bars = barsRef.current
    const time = signalBarTime(sel, tf, TR_OFFSET_S * 1000)
    const idx = bars.findIndex(b => b.time === time)
    if (idx < 0) return
    const ts = chart.timeScale()
    const vis = ts.getVisibleLogicalRange()
    if (vis && idx >= vis.from && idx <= vis.to) return
    const width = VISIBLE_BARS[tf] ?? 150
    const to = Math.min(idx + width / 2, bars.length + 8)
    ts.setVisibleLogicalRange({ from: to - width, to })
  }, [selId, status, tf]) // eslint-disable-line react-hooks/exhaustive-deps -- seçim kimliği değişince; sinyal nesnesi ref'ten okunur

  // Panel'e seçili sinyalin yüklü aralıkta olup olmadığı bildirilir (şerit metni için).
  useEffect(() => {
    const sel = selectedRef.current
    onSelectedInRange(!sel || status !== 'ready' || signalInRange(sel, tf, TR_OFFSET_S * 1000, loadedRange(barsRef.current)))
  }, [selId, status, tf, loadSeq]) // eslint-disable-line react-hooks/exhaustive-deps -- onSelectedInRange kararlı değil; yalnızca bu girdiler değişince

  // Açılır penceredeki fiyata uyan "yeni" kılavuz çizgisi.
  const ghostPrice = pop ? parsePrice(popPrice) : NaN
  useEffect(() => {
    const series = seriesRef.current
    if (!series) return
    if (!(ghostPrice > 0)) {
      if (ghostRef.current) { series.removePriceLine(ghostRef.current); ghostRef.current = null }
      return
    }
    const c = colorsRef.current!
    const opts = { price: ghostPrice, color: c.manual, lineWidth: 1 as const, lineStyle: LineStyle.LargeDashed, axisLabelVisible: true, axisLabelColor: c.manual, axisLabelTextColor: c.bg, title: 'yeni' }
    if (ghostRef.current) ghostRef.current.applyOptions(opts)
    else ghostRef.current = series.createPriceLine(opts)
  }, [ghostPrice])

  // Açılınca odak etikete geçer; kapanınca odak grafiğe döner.
  useEffect(() => {
    if (pop) popLabelRef.current?.focus({ preventScroll: true })
  }, [pop === null])

  const [popPos, setPopPos] = useState({ left: 8, top: 8 })
  useLayoutEffect(() => {
    if (!pop || !wrapRef.current) return
    const { width, height } = wrapRef.current.getBoundingClientRect()
    let left = pop.x + 12
    let top = pop.y + 12
    if (left + POP_W > width - 70) left = pop.x - POP_W - 12
    if (top + POP_H > height - 30) top = pop.y - POP_H - 12
    setPopPos({ left: Math.max(8, left), top: Math.max(8, top) })
  }, [pop])

  const closePop = () => { setPop(null); setPopErr('') }

  async function submitPop(e: FormEvent) {
    e.preventDefault()
    const p = parsePrice(popPrice)
    if (!(p > 0)) { setPopErr('Geçerli bir fiyat gir.'); return }
    setBusy(true)
    try {
      await onAdd(Math.round(p / tickSz) * tickSz, popLabel)
      closePop()
    } catch (err) {
      setPopErr(err instanceof Error ? err.message : 'Seviye eklenemedi.')
    } finally { setBusy(false) }
  }

  const onPopKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); closePop() } }

  const chg = shown ? (shown.close - shown.open) / shown.open : 0

  return (
    <div className="chart-col">
      <div className="chart-bar">
        <div className="seg" role="group" aria-label="Zaman dilimi">
          {TFS.map(x => (
            <button key={x.tf} type="button" aria-pressed={x.tf === tf} onClick={() => setTf(x.tf)}>{x.label}</button>
          ))}
        </div>
        <div className="ohlc num" aria-label="Mum değerleri">
          {shown && (
            <>
              <span className="t">{barTimeLabel(shown.time, tf)}</span>
              <span>A <b>{formatPrice(shown.open, tickSz)}</b></span>
              <span>Y <b>{formatPrice(shown.high, tickSz)}</b></span>
              <span>D <b>{formatPrice(shown.low, tickSz)}</b></span>
              <span>K <b>{formatPrice(shown.close, tickSz)}</b></span>
              <span style={{ color: chg >= 0 ? 'var(--pos)' : 'var(--neg)' }}>{formatPct(chg)}</span>
            </>
          )}
        </div>
        <div className="hint">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M1 7h12" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2 2" /><path d="M7 3v8M3 7h8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
          Grafiğe tıkla: seviye ekle
        </div>
      </div>

      <div className="chart-wrap" ref={wrapRef}>
        <div className="chart" ref={hostRef} role="img" aria-label="Mum grafiği ve kilit seviyeler" />
        {status !== 'ready' && (
          <div className="chart-msg" role="status">
            {status === 'loading' ? 'Veri yükleniyor…' : status === 'empty' ? 'Bu sembol için henüz veri yok' : 'Mumlar alınamadı. Sunucu çalışıyor mu?'}
          </div>
        )}
        {pop && (
          <form className="pop" style={popPos} onSubmit={submitPop} onKeyDown={onPopKey} aria-labelledby="pop-title" autoComplete="off" noValidate>
            <div className="pop-head"><strong id="pop-title">Yeni manuel seviye</strong></div>
            <div className="pop-fields">
              <div className="field">
                <label htmlFor="pop-price">Fiyat</label>
                <input className="input num" id="pop-price" inputMode="decimal" value={popPrice} aria-invalid={popErr ? true : undefined}
                  onChange={e => setPopPrice(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="pop-label">Etiket</label>
                <input className="input" id="pop-label" ref={popLabelRef} maxLength={40} placeholder="ör. Haftalık direnç" value={popLabel}
                  onChange={e => setPopLabel(e.target.value)} />
              </div>
            </div>
            <div className="field-error" role="alert">{popErr}</div>
            <div className="pop-actions">
              <button type="button" className="btn btn-ghost" onClick={closePop}>Vazgeç</button>
              <button type="submit" className="btn btn-primary" disabled={busy}>Ekle</button>
            </div>
          </form>
        )}
      </div>
      {children}
    </div>
  )
}
