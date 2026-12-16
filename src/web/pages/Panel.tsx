import { useEffect, useMemo, useRef, useState } from 'react'
import type { LevelAlert } from '../../shared/alerts.ts'
import type { Signal } from '../../shared/signals.ts'
import { formatTR } from '../../shared/format.ts'
import type { LevelFamily, LevelsPayload } from '../../shared/types.ts'
import { addManualLevel, deleteManualLevel, getAlerts, getLevels, getSignal, getSignals } from '../api.ts'
import { cssColor, FAMILIES, readChartColors } from '../chart/colors.ts'
import { levelsToLines, zonesToBands, type ChartLine, type EnabledFamilies, type LineColors } from '../chart/levelsToLines.ts'
import { signalLines } from '../chart/signalOverlays.ts'
import { Chart } from '../components/Chart.tsx'
import { NearbyLevels } from '../components/NearbyLevels.tsx'
import { instId, type Sym } from '../route.ts'
import { alertQuery } from '../alertFormat.ts'
import { applySignalEvent, DEFAULT_FILTER, triggerLabel } from '../signalFormat.ts'
import { onSignalEvent, type StreamState } from '../useStream.ts'

interface Props {
  sym: Sym
  tickSz: number | null
  stream: StreamState
  /** Selected signal id (`?sig=`); null = no selection. */
  sig: number | null
  onSig: (sig: number | null) => void
}

/** Maximum number of signals to mark on the chart (the server's page limit). */
const MARKER_LIMIT = 200
const ALERT_REFRESH_MS = 60_000

const ALL_ON: EnabledFamilies = { daily: true, weekly: true, monthly: true, npoc: true, vwap: true, va: true, manual: true }

export function Panel({ sym, tickSz, stream, sig, onSig }: Props) {
  const id = instId(sym)
  const streamed = stream.levels[id]
  const [levels, setLevels] = useState<LevelsPayload | null>(null)
  // Family toggles only filter the view; the server setting does not change.
  const [enabled, setEnabled] = useState<EnabledFamilies>(ALL_ON)
  const colors = useMemo<LineColors>(() => { const c = readChartColors(); return { ...c.family, zone: c.zone } }, [])

  const [levelsErr, setLevelsErr] = useState(false)
  const idRef = useRef(id)
  idRef.current = id

  // Levels from the stream are the most current.
  useEffect(() => { if (streamed) { setLevels(streamed); setLevelsErr(false) } }, [streamed])
  useEffect(() => { setLevels(stream.levels[id] ?? null); setLevelsErr(false) }, [id]) // eslint-disable-line react-hooks/exhaustive-deps -- only when the symbol changes
  // Fetch if it is not in the stream; if that fails, retried when the stream reconnects (or when levels arrive from the stream).
  useEffect(() => {
    if (stream.levels[id] || !stream.connected) return
    let off = false
    getLevels(id)
      .then(p => { if (!off) { setLevels(p); setLevelsErr(false) } })
      .catch(() => { if (!off) setLevelsErr(true) })
    return () => { off = true }
  }, [id, stream.connected]) // eslint-disable-line react-hooks/exhaustive-deps -- stream levels are handled by a separate effect

  // Sent signals (arrow markers): loaded when the symbol / reconnect changes, updated by live events.
  const [signals, setSignals] = useState<Signal[]>([])
  const signalFilter = useMemo(() => ({ ...DEFAULT_FILTER, symbol: id }), [id])
  useEffect(() => {
    let off = false
    setSignals([])
    getSignals(new URLSearchParams({ sent: 'sent', symbol: id }), MARKER_LIMIT)
      .then(rows => { if (!off) setSignals(rows) })
      .catch(() => { /* the chart still works without markers */ })
    return () => { off = true }
  }, [id, stream.catchupSeq])
  useEffect(() => onSignalEvent(ev => setSignals(r => applySignalEvent(r, ev, signalFilter, false))), [signalFilter])

  // Level alerts (yellow arrows): loaded when the symbol / reconnect changes, refreshed every minute.
  const [alerts, setAlerts] = useState<LevelAlert[]>([])
  useEffect(() => {
    let off = false
    setAlerts([])
    const load = () => getAlerts(alertQuery(id, MARKER_LIMIT))
      .then(rows => { if (!off) setAlerts(rows) })
      .catch(() => { /* the chart still works without markers */ })
    load()
    const timer = setInterval(load, ALERT_REFRESH_MS)
    return () => { off = true; clearInterval(timer) }
  }, [id, stream.catchupSeq])

  // Selected signal (`?sig=`): a single signal is fetched for the entry / SL / TP lines; another symbol's signal is not drawn.
  const [selected, setSelected] = useState<{ id: number; signal: Signal | null } | null>(null)
  useEffect(() => {
    if (sig === null) { setSelected(null); return }
    let off = false
    getSignal(sig)
      .then(r => { if (!off) setSelected({ id: sig, signal: r.signal }) })
      .catch(() => { if (!off) setSelected({ id: sig, signal: null }) })
    return () => { off = true }
  }, [sig])
  const selectedSignal = sig !== null && selected?.id === sig ? selected.signal : null
  const sigLines = useMemo<ChartLine[]>(() => {
    if (!selectedSignal || selectedSignal.symbol !== id) return []
    return signalLines(selectedSignal).map(l => ({
      price: l.price, title: l.title, color: cssColor(l.color), style: l.style, key: `sig:${l.title}`, axisLabel: true,
    }))
  }, [selectedSignal, id])

  // Only this symbol's selected signal is given to the chart; if the trigger candle is outside the loaded range, the strip says so.
  const chartSelected = selectedSignal && selectedSignal.symbol === id ? selectedSignal : null
  const [selInRange, setSelInRange] = useState(true)

  const payload = levels?.symbol === id ? levels : null
  const price = stream.prices[id]?.last ?? payload?.price ?? null

  const levelLines = useMemo(() => payload ? levelsToLines(payload, enabled, colors) : [], [payload, enabled, colors])
  const lines = useMemo(() => [...levelLines, ...sigLines], [levelLines, sigLines])
  const bands = useMemo(() => payload ? zonesToBands(payload, enabled) : [], [payload, enabled])
  const counts = useMemo(() => {
    const c = Object.fromEntries(FAMILIES.map(f => [f.id, 0])) as Record<LevelFamily, number>
    for (const l of payload?.levels ?? []) c[l.family]++
    return c
  }, [payload])

  // Refresh without waiting for SSE after an add/delete. A refresh error does not count as a failed operation (SSE catches up);
  // the old symbol's response does not overwrite the new symbol's levels.
  const refresh = () => {
    const forId = id
    getLevels(forId).then(p => { if (idRef.current === forId) setLevels(p) }).catch(() => { /* SSE catches up */ })
  }

  async function add(p: number, label: string) {
    await addManualLevel(id, p, label.trim() || 'Manual')
    setEnabled(e => ({ ...e, manual: true }))
    refresh()
  }
  async function del(levelId: string) {
    await deleteManualLevel(Number(levelId.slice(levelId.indexOf(':') + 1)))
    refresh()
  }

  if (tickSz === null) {
    return (
      <section className="page" role="tabpanel" id="page-panel" aria-labelledby="tab-panel">
        <h1 className="sr-only">Panel</h1>
        <p className="lv-empty">Loading data…</p>
      </section>
    )
  }

  return (
    <section className="panel" role="tabpanel" id="page-panel" aria-labelledby="tab-panel">
      <h1 className="sr-only">Panel</h1>
      <Chart symbol={id} tickSz={tickSz} lines={lines} bands={bands} signals={signals} alerts={alerts} onSignalClick={onSig}
        selected={chartSelected} onSelectedInRange={setSelInRange}
        live={stream.lastCandle[id]} reloadKey={stream.catchupSeq} onAdd={add}>
        <div className="chart-foot">
          {sig !== null && (
            <div className="sel-strip" role="status">
              {selected?.id !== sig
                ? <span>Loading the selected signal…</span>
                : !selectedSignal
                  ? <span>Selected signal not found.</span>
                  : selectedSignal.symbol !== id
                    ? <span>The selected signal belongs to another symbol; its lines show on that symbol's chart.</span>
                    : (
                      <span>
                        <span className={`dir ${selectedSignal.direction}`}>{selectedSignal.direction === 'long' ? '▲ Long' : '▼ Short'}</span>
                        {' '}{selectedSignal.tf} · {triggerLabel(selectedSignal.trigger)} · <span className="num">{formatTR(selectedSignal.ts)}</span> TRT
                        <span className="sel-note">{selInRange ? ' · entry, SL and TP lines are on the chart' : ' · signal is outside the chart\'s loaded range; entry, SL and TP lines are on the chart'}</span>
                      </span>
                    )}
              <button type="button" className="btn btn-ghost" onClick={() => onSig(null)}>Clear selection</button>
            </div>
          )}
          <div className="families" role="group" aria-labelledby="fam-title">
            <span className="families-title" id="fam-title">Level families</span>
            {FAMILIES.map(f => (
              <button key={f.id} type="button" className="fam" aria-pressed={enabled[f.id]}
                style={{ '--fc': `var(--fam-${f.id})` } as React.CSSProperties}
                onClick={() => setEnabled(e => ({ ...e, [f.id]: !e[f.id] }))}>
                <span className="sw" aria-hidden="true" />
                <span className="lbl">{f.name}</span>
                <span className="cnt num">{counts[f.id]}</span>
              </button>
            ))}
          </div>
        </div>
      </Chart>
      <NearbyLevels payload={payload} error={levelsErr} enabled={enabled} price={price} tickSz={tickSz} onAdd={add} onDelete={del} />
    </section>
  )
}
