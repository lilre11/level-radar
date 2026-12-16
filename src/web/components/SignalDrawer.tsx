import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { Signal, SignalUpdate } from '../../shared/signals.ts'
import { formatPrice, formatTR } from '../../shared/format.ts'
import { getSignal, setSignalAction } from '../api.ts'
import {
  formatPoints, formatR, priceToR, rClass, REASON_LONG, scorePartLabel, STATE_LABEL, symbolShort, TRIGGER_LABEL,
} from '../signalFormat.ts'
import { onSignalEvent } from '../useStream.ts'
import { SignalChart } from './SignalChart.tsx'

/** Send threshold (spec §10.5). */
const SCORE_THRESHOLD = 50

type Mark = 'taken' | 'skipped' | null
const MARKS: Array<{ v: Mark; label: string }> = [{ v: 'taken', label: 'Took it' }, { v: 'skipped', label: 'Skipped' }, { v: null, label: 'Unmarked' }]

interface Props {
  id: number
  /** The symbol's tick size (price format); null if unknown. */
  tickSzOf: (symbol: string) => number | null
  onClose: () => void
  /** Move to the neighbouring signal in the list; undefined if there is none. */
  onPrev?: () => void
  onNext?: () => void
  onShowOnPanel: (s: Signal) => void
  /** The updated signal when Took it/Skipped changes (to refresh the list and the statistics). */
  onChange: (s: Signal) => void
}

type Load = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ok'; signal: Signal; updates: SignalUpdate[] }

export function SignalDrawer({ id, tickSzOf, onClose, onPrev, onNext, onShowOnPanel, onChange }: Props) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const rootRef = useRef<HTMLElement>(null)

  // On open, focus moves to the drawer; on close it returns to the previous element.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    rootRef.current?.focus({ preventScroll: true })
    return () => { if (before && document.contains(before)) before.focus({ preventScroll: true }) }
  }, [])

  const fetchDetail = useCallback((keep: boolean) => {
    let off = false
    if (!keep) setLoad({ kind: 'loading' })
    getSignal(id)
      .then(r => { if (!off) setLoad({ kind: 'ok', signal: r.signal, updates: r.updates }) })
      .catch(e => { if (!off && !keep) setLoad({ kind: 'error', message: e instanceof Error ? e.message : 'Could not load the signal.' }) })
    return () => { off = true }
  }, [id])
  useEffect(() => fetchDetail(false), [fetchDetail])
  // When this signal's state changes live, the detail is refreshed (timeline included).
  useEffect(() => onSignalEvent(ev => { if (ev.signal.id === id) fetchDetail(true) }), [id, fetchDetail])

  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }

  const signal = load.kind === 'ok' ? load.signal : null
  return (
    <aside className="sg-drawer" ref={rootRef} tabIndex={-1} aria-labelledby="dr-title" onKeyDown={onKey}>
      <div className="dr-head">
        <div className="dr-title" id="dr-title">
          {signal
            ? <>
                <span className={`dir ${signal.direction}`}>{signal.direction === 'long' ? '▲ Long' : '▼ Short'}</span>
                {symbolShort(signal.symbol)} · {signal.tf} · {TRIGGER_LABEL[signal.trigger]} · Confidence {signal.score}
              </>
            : 'Signal detail'}
        </div>
        {signal && (
          <div className="dr-sub num">
            {formatTR(signal.ts)} TRT · {signal.sent ? 'sent to Telegram' : 'not sent'} ·{' '}
            {signal.sent ? <span className={`st ${signal.state}`}>{STATE_LABEL[signal.state]}</span> : 'candidate'}
          </div>
        )}
        <div className="dr-close">
          <button type="button" className="btn btn-ghost btn-icon" aria-label="Previous signal" disabled={!onPrev} onClick={onPrev}>↑</button>
          <button type="button" className="btn btn-ghost btn-icon" aria-label="Next signal" disabled={!onNext} onClick={onNext}>↓</button>
          <button type="button" className="btn btn-ghost btn-icon" aria-label="Close" onClick={onClose}>✕</button>
        </div>
      </div>

      {load.kind === 'loading' && <p className="dr-note" role="status">Loading…</p>}
      {load.kind === 'error' && <p className="dr-note" role="alert">{load.message}</p>}
      {load.kind === 'ok' && (
        <Detail signal={load.signal} updates={load.updates} tickSz={tickSzOf(load.signal.symbol) ?? 0.1} onShowOnPanel={onShowOnPanel} onChange={s => {
          setLoad(l => (l.kind === 'ok' ? { ...l, signal: s } : l))
          onChange(s)
        }} />
      )}
    </aside>
  )
}

function Detail({ signal: s, updates, tickSz, onShowOnPanel, onChange }: {
  signal: Signal; updates: SignalUpdate[]; tickSz: number
  onShowOnPanel: (s: Signal) => void; onChange: (s: Signal) => void
}) {
  const px = (p: number) => formatPrice(p, tickSz)
  const risk = Math.abs(s.entry - s.sl)
  const levels: Array<{ k: string; price: number; r: string; src: string }> = [
    ...(s.tp2 === null ? [] : [{ k: 'TP2', price: s.tp2, r: formatR(priceToR(s, s.tp2)), src: '' }]),
    { k: 'TP1', price: s.tp1, r: formatR(priceToR(s, s.tp1)), src: '' },
    { k: 'Entry', price: s.entry, r: '', src: 'trigger close' },
    { k: 'SL', price: s.sl, r: formatR(-1), src: `−${(100 * risk / s.entry).toFixed(2)}%` },
  ]
  const known = s.scoreParts.filter(p => p.points !== null)
  const unknown = s.scoreParts.filter(p => p.points === null)
  const reasons = s.primaryState ? [s.primaryState, ...s.reasons.filter(r => r !== s.primaryState)] : s.reasons

  return (
    <>
      <section className="dr-sec" aria-labelledby="dr-h-chart">
        <h3 id="dr-h-chart">Signal time <span className="meta">{s.tf} · with level snapshot</span></h3>
        <div className="dr-chart-box">
          <SignalChart signal={s} tickSz={tickSz} />
        </div>
        <dl className="dr-lvls num">
          {levels.map(l => (
            <div key={l.k} className="dr-lvl">
              <dt>{l.k}</dt><dd className="src">{l.src}</dd><dd className="px">{px(l.price)}</dd><dd className="rr">{l.r}</dd>
            </div>
          ))}
        </dl>
        <button type="button" className="btn dr-panel-btn" onClick={() => onShowOnPanel(s)}>Show on Panel</button>
      </section>

      {s.sent && (
        <section className="dr-sec" aria-labelledby="dr-h-res">
          <h3 id="dr-h-res">Outcome <span className="meta num">gross {formatR(s.rGross)} · net {formatR(s.rNet)}</span></h3>
          <Excursion s={s} />
        </section>
      )}

      <section className="dr-sec" aria-labelledby="dr-h-score">
        <h3 id="dr-h-score">Confidence score <span className="meta num">{s.score} / threshold {SCORE_THRESHOLD}</span></h3>
        <div className="dr-meter" aria-hidden="true"><span style={{ width: `${Math.max(0, Math.min(100, s.score))}%` }} /><i style={{ left: `${SCORE_THRESHOLD}%` }} /></div>
        <div className="dr-scale num" aria-hidden="true"><span>0</span><span>threshold {SCORE_THRESHOLD}</span><span>100</span></div>
        <dl className="dr-parts num">
          {known.map(p => (
            <div key={p.key} className={p.points === 0 ? 'zero' : ''}>
              <dt>{scorePartLabel(p.key, s.trigger)}</dt><dd>{formatPoints(p.points!)}</dd>
            </div>
          ))}
          <div className="total"><dt>Total</dt><dd>{s.score}</dd></div>
        </dl>
        {unknown.length > 0 && (
          <>
            <h4 className="dr-sub-h">Unknown <span>(not counted in the score)</span></h4>
            <dl className="dr-parts num">
              {unknown.map(p => (
                <div key={p.key} className="zero"><dt>{scorePartLabel(p.key, s.trigger)}</dt><dd>unknown</dd></div>
              ))}
            </dl>
          </>
        )}
      </section>

      <section className="dr-sec" aria-labelledby="dr-h-why">
        <h3 id="dr-h-why">Reasons not sent</h3>
        {s.sent
          ? <p className="dr-ok">Sent; no reason.</p>
          : reasons.length === 0
            ? <p className="dr-ok">Not sent; no recorded reason.</p>
            : (
              <ul className="dr-reasons">
                {reasons.map((r, i) => (
                  <li key={r}><span className={`rk${i === 0 ? ' main' : ''}`}>{i === 0 ? 'main' : 'extra'}</span><span>{REASON_LONG[r]}</span></li>
                ))}
              </ul>
            )}
        {s.notes.length > 0 && (
          <ul className="dr-notes">{s.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
        )}
      </section>

      <section className="dr-sec" aria-labelledby="dr-h-tl">
        <h3 id="dr-h-tl">State timeline <span className="meta">TRT</span></h3>
        <ol className="dr-timeline num">
          <li>
            <span className="pin on" aria-hidden="true" /><time>{formatTR(s.ts)}</time>
            <span className="what">Created · entry {px(s.entry)}<small>{s.tf} close · {s.sent ? 'sent to Telegram' : 'not sent'}</small></span>
          </li>
          {updates.map(u => (
            <li key={`${u.ts}-${u.state}`}>
              <span className={`pin${u.state === 'tp1' || u.state === 'tp2' ? ' pos' : ' on'}`} aria-hidden="true" /><time>{formatTR(u.ts)}</time>
              <span className="what">
                {STATE_LABEL[u.state]} · {px(u.price)}
                {u.rGross !== null && <small>result {formatR(u.rGross)} gross / {formatR(u.rNet)} net</small>}
              </span>
            </li>
          ))}
          {s.sent && s.resolvedAt === null && (
            <li><span className="pin" aria-hidden="true" /><time /><span className="what">Tracking<small>open signal</small></span></li>
          )}
        </ol>
      </section>

      {s.sent && <Marking s={s} onChange={onChange} />}
    </>
  )
}

/** MAE–MFE range, with −1R / 0 / TP1 / TP2 marks. */
function Excursion({ s }: { s: Signal }) {
  const tp1 = priceToR(s, s.tp1)
  const tp2 = s.tp2 === null ? null : priceToR(s, s.tp2)
  const lo = Math.min(-1, s.maeR) - 0.3
  const hi = Math.max(tp1, tp2 ?? 0, s.mfeR) + 0.3
  const x = (r: number) => `${(100 * (r - lo)) / (hi - lo)}%`
  const ticks: Array<[number, string]> = [[-1, 'SL −1'], [0, '0'], [tp1, 'TP1'], ...(tp2 === null ? [] : [[tp2, 'TP2'] as [number, string]])]
  const span = s.mfeR - s.maeR
  const negShare = span > 0 ? (100 * -s.maeR) / span : 0
  return (
    <div className="dr-excursion">
      <div className="dr-ex-axis num" aria-hidden="true">
        <div className="base" />
        {span > 0 && (
          <div className="range" style={{
            left: x(s.maeR), width: `calc(${x(s.mfeR)} - ${x(s.maeR)})`,
            background: `linear-gradient(90deg, var(--neg) 0 ${negShare.toFixed(1)}%, var(--pos) ${negShare.toFixed(1)}% 100%)`,
          }} />
        )}
        {ticks.map(([r, t]) => <div key={t} className="tick" style={{ left: x(r) }}><b>{t}</b></div>)}
      </div>
      <div className="dr-ex-vals num">
        <div><span>MAE</span> <b className={rClass(s.maeR, 1)}>{formatR(s.maeR, 1)}</b></div>
        <div><span>MFE</span> <b className={rClass(s.mfeR, 1)}>{formatR(s.mfeR, 1)}</b></div>
      </div>
    </div>
  )
}

function Marking({ s, onChange }: { s: Signal; onChange: (s: Signal) => void }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  async function set(v: Mark) {
    if (busy || v === s.userAction) return
    setBusy(true)
    setErr('')
    try { onChange(await setSignalAction(s.id, v)) }
    catch (e) { setErr(e instanceof Error ? e.message : 'Could not save the mark.') }
    finally { setBusy(false) }
  }
  const keys = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
    e.preventDefault()
    const group = e.currentTarget as HTMLElement
    const i = MARKS.findIndex(m => m.v === s.userAction)
    const next = MARKS[(i + (e.key === 'ArrowRight' ? 1 : MARKS.length - 1)) % MARKS.length]!
    void set(next.v).then(() => group.querySelector<HTMLElement>('[tabindex="0"]')?.focus())
  }
  return (
    <section className="dr-sec last" aria-labelledby="dr-h-mk">
      <h3 id="dr-h-mk">Took it / Skipped</h3>
      <div className="dr-marking">
        <div className="seg" role="radiogroup" aria-labelledby="dr-h-mk" onKeyDown={keys}>
          {MARKS.map(m => (
            <button key={m.label} type="button" role="radio" aria-checked={s.userAction === m.v} tabIndex={s.userAction === m.v ? 0 : -1}
              disabled={busy} onClick={() => void set(m.v)}>{m.label}</button>
          ))}
        </div>
        <span className="dr-src">If you change it, the “My trades” statistics update immediately.</span>
        <div className="field-error" role="alert">{err}</div>
      </div>
    </section>
  )
}
