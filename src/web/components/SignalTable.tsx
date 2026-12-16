import type { CSSProperties, KeyboardEvent } from 'react'
import type { Signal, SignalState, SignalTf, Trigger } from '../../shared/signals.ts'
import { formatTR } from '../../shared/format.ts'
import type { LevelFamily } from '../../shared/types.ts'
import { FAMILIES, familyName } from '../chart/colors.ts'
import {
  dateToTs, formatR, rClass, reasonLabel, STATE_LABEL, symbolShort, TRIGGER_LABEL, zoneTags, type SignalFilter,
} from '../signalFormat.ts'

const TFS: SignalTf[] = ['1m', '5m', '15m', '1h', '4h']
const SYMBOL_OPTIONS = [{ v: '', label: 'All' }, { v: 'BTC-USDT-SWAP', label: 'BTC' }, { v: 'ETH-USDT-SWAP', label: 'ETH' }]
const STATES = Object.keys(STATE_LABEL) as SignalState[]

interface FiltersProps {
  filter: SignalFilter
  onFilter: (patch: Partial<SignalFilter>) => void
  nSent: number
  nCandidates: number
  hasMore: boolean
}

function Filters({ filter, onFilter, nSent, nCandidates, hasMore }: FiltersProps) {
  const arrow = (e: KeyboardEvent) => {
    const i = SYMBOL_OPTIONS.findIndex(o => o.v === filter.symbol)
    const t = e.key === 'ArrowRight' ? (i + 1) % SYMBOL_OPTIONS.length : e.key === 'ArrowLeft' ? (i - 1 + SYMBOL_OPTIONS.length) % SYMBOL_OPTIONS.length : -1
    if (t < 0) return
    e.preventDefault()
    const group = e.currentTarget as HTMLElement
    onFilter({ symbol: SYMBOL_OPTIONS[t]!.v })
    queueMicrotask(() => group.querySelector<HTMLElement>('[tabindex="0"]')?.focus())
  }
  return (
    <div className="sg-filters" role="group" aria-label="Filters">
      <div className="field"><span id="f-sym" className="lbl">Symbol</span>
        <div className="seg" role="radiogroup" aria-labelledby="f-sym" onKeyDown={arrow}>
          {SYMBOL_OPTIONS.map(o => (
            <button key={o.v} type="button" role="radio" aria-checked={filter.symbol === o.v} tabIndex={filter.symbol === o.v ? 0 : -1}
              onClick={() => onFilter({ symbol: o.v })}>{o.label}</button>
          ))}
        </div>
      </div>
      <div className="field"><label htmlFor="f-trig">Trigger</label>
        <select id="f-trig" className="input" value={filter.trigger} onChange={e => onFilter({ trigger: e.target.value as '' | Trigger })}>
          <option value="">All</option>
          {(Object.keys(TRIGGER_LABEL) as Trigger[]).map(t => <option key={t} value={t}>{TRIGGER_LABEL[t]}</option>)}
        </select></div>
      <div className="field"><label htmlFor="f-tf">Timeframe</label>
        <select id="f-tf" className="input" value={filter.tf} onChange={e => onFilter({ tf: e.target.value as '' | SignalTf })}>
          <option value="">All</option>
          {TFS.map(t => <option key={t} value={t}>{t}</option>)}
        </select></div>
      <div className="field"><label htmlFor="f-fam">Family</label>
        <select id="f-fam" className="input" value={filter.family} onChange={e => onFilter({ family: e.target.value as '' | LevelFamily })}>
          <option value="">All</option>
          {FAMILIES.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
        </select></div>
      <div className="field"><label htmlFor="f-st">State</label>
        <select id="f-st" className="input" value={filter.state} onChange={e => onFilter({ state: e.target.value as '' | SignalState })}>
          <option value="">All</option>
          {STATES.map(s => <option key={s} value={s}>{STATE_LABEL[s]}</option>)}
        </select></div>
      <div className="field"><span id="f-date" className="lbl">Date range</span>
        <div className="sg-dates" role="group" aria-labelledby="f-date">
          <input type="date" className="input date num" aria-label="From"
            onChange={e => onFilter({ from: dateToTs(e.target.value, false) })} />
          <span aria-hidden="true">–</span>
          <input type="date" className="input date num" aria-label="To"
            onChange={e => onFilter({ to: dateToTs(e.target.value, true) })} />
        </div>
      </div>
      <span className="count num" role="status">
        {nSent} {nSent === 1 ? 'signal' : 'signals'}{nCandidates > 0 ? ` · ${nCandidates} ${nCandidates === 1 ? 'candidate' : 'candidates'}` : ''}{hasMore ? ' · more available' : ''}
      </span>
    </div>
  )
}

function Row({ s, selected, onSelect }: { s: Signal; selected: boolean; onSelect: (id: number) => void }) {
  const [primary, ...rest] = s.primaryState ? [s.primaryState, ...s.reasons.filter(r => r !== s.primaryState)] : s.reasons
  const mark = !s.sent
    ? <span className="reason" title={`Not sent: ${s.reasons.map(reasonLabel).join(', ')}`}>
        candidate{primary ? ` · ${reasonLabel(primary)}` : ''}{rest.length > 0 ? ` +${rest.length}` : ''}
      </span>
    : s.userAction === 'taken' ? <span className="mk in">Took it</span>
    : s.userAction === 'skipped' ? <span className="mk">Skipped</span>
    : <span className="mk">—</span>
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(s.id) }
  }
  return (
    <tr className={s.sent ? '' : 'unsent'} tabIndex={0} aria-current={selected ? 'true' : undefined}
      onClick={() => onSelect(s.id)} onKeyDown={onKey}>
      <td className="num">{formatTR(s.ts)}</td>
      <td>{symbolShort(s.symbol)}</td>
      <td><span className={`dir ${s.direction}`}>{s.direction === 'long' ? '▲ Long' : '▼ Short'}</span></td>
      <td>{TRIGGER_LABEL[s.trigger]}<span className="tfm num">{s.tf}</span></td>
      <td>
        <span className="zone-tags">
          {zoneTags(s).map((z, i) => (
            <span key={i} className="fam-tag" style={{ '--fc': `var(--fam-${z.family})` } as CSSProperties} title={familyName(z.family)}>
              <span className="sw" />{z.label}
            </span>
          ))}
        </span>
      </td>
      <td className="r num">{s.score}</td>
      <td>{s.state === 'open' && s.resolvedAt !== null
        ? <span className="mk">—</span>
        : <span className={`st ${s.state}`}>{STATE_LABEL[s.state]}</span>}</td>
      <td className={`r num rv ${rClass(s.rGross)}`}>{formatR(s.rGross)}</td>
      <td className={`r num rv ${rClass(s.rNet)}`}>{formatR(s.rNet)}</td>
      <td>{mark}</td>
    </tr>
  )
}

interface Props extends FiltersProps {
  rows: Signal[]
  selectedId: number | null
  onSelect: (id: number) => void
  loading: boolean
  failed: boolean
  onMore: () => void
}

/** Filtered signal list. Candidates that were not sent are faded; row selection goes to `onSelect` for the Task 15 drawer. */
export function SignalTable({ rows, selectedId, onSelect, loading, failed, onMore, ...f }: Props) {
  const mine = f.filter.scope === 'mine'
  return (
    <section className="sec" aria-labelledby="h-list">
      <h2 id="h-list">List</h2>
      <Filters {...f} />
      {failed && <p className="sg-note" role="status">Could not load the list. Is the server running?</p>}
      <div className="table-wrap">
        <table className="sg-table list" aria-label="Signal list">
          <thead>
            <tr>
              <th>Date</th><th>Symbol</th><th>Direction</th><th>Trigger · TF</th><th>Zone</th><th className="r">Confidence</th><th>State</th>
              <th className="r">Gross R</th><th className="r">Net R</th><th>Took it / Skipped</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr><td colSpan={10} className="empty">
                {loading
                  ? 'Loading…'
                  : <><strong>{mine ? 'No signals you took' : 'No signals match the filters'}</strong>
                      {mine ? 'Signals marked with the “Took it” button in Telegram appear here.' : 'Loosen the filters or widen the date range.'}</>}
              </td></tr>
            )}
            {rows.map(s => <Row key={s.id} s={s} selected={s.id === selectedId} onSelect={onSelect} />)}
          </tbody>
        </table>
        {f.hasMore && (
          <div className="sg-more">
            <button type="button" className="btn" disabled={loading} onClick={onMore}>{loading ? 'Loading…' : 'Load more'}</button>
          </div>
        )}
      </div>
    </section>
  )
}
