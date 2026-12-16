import { useState, type FormEvent } from 'react'
import type { Level, LevelFamily, LevelsPayload, Zone } from '../../shared/types.ts'
import { formatPct, formatPrice } from '../../shared/format.ts'
import { familyName } from '../chart/colors.ts'
import { nearbyZones, type EnabledFamilies } from '../chart/levelsToLines.ts'
import { parsePrice } from '../chart/parsePrice.ts'

interface Props {
  payload: LevelsPayload | null
  /** The first levels fetch failed. */
  error?: boolean
  enabled: EnabledFamilies
  price: number | null
  tickSz: number
  onAdd: (price: number, label: string) => Promise<void>
  onDelete: (levelId: string) => Promise<void>
}

type Side = 'up' | 'down' | 'in'

function errText(e: unknown): string {
  return e instanceof Error ? e.message : 'Could not complete the operation.'
}

const DelIcon = () => (
  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 2l6 6M8 2l-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
)

function ZoneRow({ z, side, price, tickSz, onDelete }: { z: Zone; side: Side; price: number; tickSz: number; onDelete: (id: string) => void }) {
  const fmt = (p: number) => formatPrice(p, tickSz)
  const dist = side === 'in' ? 0 : ((side === 'up' ? z.low : z.high) - price) / price
  const near = side === 'down' ? z.high : z.low
  const far = side === 'down' ? z.low : z.high
  const isZone = z.score >= 2
  return (
    <li className={`lv${isZone ? ' is-zone' : ''}`}>
      <span className="lv-price num">
        {fmt(near)}{z.low !== z.high && <span className="rng"> – {fmt(far)}</span>}
      </span>
      <span className="lv-dist num">{side === 'in' ? 'inside' : formatPct(dist)}</span>
      <span className="lv-tags">
        {z.members.map(m => (
          <span key={m.id} className="tag" style={{ '--fc': `var(--fam-${m.family})` } as React.CSSProperties}>
            <span className="sw" aria-hidden="true" />
            {m.label}
            <span className="sr-only"> ({familyName(m.family as LevelFamily)})</span>
            {m.family === 'manual' && (
              <button type="button" className="tag-del" onClick={() => onDelete(m.id)}
                aria-label={`Delete manual level: ${m.label} (${fmt(m.price)})`}>
                <DelIcon />
              </button>
            )}
          </span>
        ))}
      </span>
      <span className="lv-score">{isZone ? `zone · ${z.score} families` : '1 family'}</span>
    </li>
  )
}

/** All manual levels of the symbol: so they can be deleted even outside the ±10% window and the 5-per-side limit. */
function ManualRows({ levels, price, tickSz, onDelete }: { levels: Level[]; price: number | null; tickSz: number; onDelete: (id: string) => void }) {
  const fmt = (p: number) => formatPrice(p, tickSz)
  return (
    <>
      <div className="lv-cap"><span>Manual levels</span><span>distance</span></div>
      <ol className="lv-group" aria-label="Manual levels">
        {levels.map(m => (
          <li key={m.id} className="lv">
            <span className="lv-price num">{fmt(m.price)}</span>
            <span className="lv-dist num">{price !== null ? formatPct((m.price - price) / price) : '—'}</span>
            <span className="lv-tags">
              <span className="tag" style={{ '--fc': 'var(--fam-manual)' } as React.CSSProperties}>
                <span className="sw" aria-hidden="true" />
                {m.label}
                <button type="button" className="tag-del" onClick={() => onDelete(m.id)}
                  aria-label={`Delete manual level: ${m.label} (${fmt(m.price)})`}>
                  <DelIcon />
                </button>
              </span>
            </span>
          </li>
        ))}
      </ol>
    </>
  )
}

export function NearbyLevels({ error, payload, enabled, price, tickSz, onAdd, onDelete }: Props) {
  const [err, setErr] = useState('')
  const [priceText, setPriceText] = useState('')
  const [label, setLabel] = useState('')
  const [addErr, setAddErr] = useState('')
  const [invalid, setInvalid] = useState(false)
  const [busy, setBusy] = useState(false)

  const near = payload && price !== null ? nearbyZones(payload, price, 0.10, 5, enabled) : null
  const manual = (payload?.levels ?? []).filter(l => l.family === 'manual').sort((a, b) => b.price - a.price)

  async function del(id: string) {
    setErr('')
    try { await onDelete(id) } catch (e) { setErr(errText(e)) }
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    const p = parsePrice(priceText)
    if (!(p > 0)) {
      setInvalid(true)
      setAddErr('Price must be a number greater than zero (e.g. 61,250 or 61,250.5).')
      return
    }
    setInvalid(false)
    setAddErr('')
    setBusy(true)
    try {
      await onAdd(Math.round(p / tickSz) * tickSz, label)
      setPriceText('')
      setLabel('')
    } catch (e2) {
      setAddErr(errText(e2))
    } finally { setBusy(false) }
  }

  const rows = (zs: Zone[], side: Side, empty: string, aria: string) => (
    <ol className="lv-group" aria-label={aria}>
      {zs.length === 0 && empty
        ? <li className="lv-empty">{empty}</li>
        : zs.map(z => <ZoneRow key={`${z.low}:${z.high}:${z.members[0]!.id}`} z={z} side={side} price={price!} tickSz={tickSz} onDelete={del} />)}
    </ol>
  )

  return (
    <aside className="side" aria-labelledby="side-title">
      <div className="side-head">
        <h2 id="side-title">Nearby levels</h2>
        <span className="meta num">{payload ? `tolerance ±${formatPrice(payload.tol, tickSz)}` : ''}</span>
      </div>
      <div className="levels">
        {!near || price === null ? (
          <p className="lv-empty">{payload ? 'Waiting for the current price…' : error ? 'Could not load levels. Will retry when the connection returns.' : 'Loading data…'}</p>
        ) : (
          <>
            <div className="lv-cap"><span>Above</span><span>distance</span></div>
            {rows([...near.above].reverse(), 'up', 'No active level within 10% above the price.', 'Levels above the price')}
            <div className="now-row"><span className="num">{formatPrice(price, tickSz)}</span>last price{near.inside.length ? ' · inside a zone' : ''}</div>
            {near.inside.length > 0 && rows(near.inside, 'in', '', 'Zone containing the price')}
            <div className="lv-cap"><span>Below</span><span>distance</span></div>
            {rows(near.below, 'down', 'No active level within 10% below the price.', 'Levels below the price')}
          </>
        )}
        {manual.length > 0 && <ManualRows levels={manual} price={price} tickSz={tickSz} onDelete={del} />}
        {err && <p className="field-error lv-err" role="alert">{err}</p>}
      </div>
      <form className="add-form" onSubmit={submit} noValidate autoComplete="off">
        <h3>Add level</h3>
        <div className="add-row">
          <div className="field">
            <label htmlFor="add-price">Price</label>
            <input className="input num" id="add-price" inputMode="decimal" value={priceText} aria-invalid={invalid ? true : undefined}
              placeholder={price !== null ? `e.g. ${formatPrice(Math.round(price / 50) * 50, tickSz)}` : 'e.g. 61,250'} aria-describedby="add-err"
              onChange={e => setPriceText(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="add-label">Label</label>
            <input className="input" id="add-label" maxLength={40} placeholder="e.g. Channel top" value={label} onChange={e => setLabel(e.target.value)} />
          </div>
          <button type="submit" className="btn btn-primary" disabled={busy}>Add</button>
        </div>
        <div className="field-error" id="add-err" role="alert">{addErr}</div>
      </form>
    </aside>
  )
}
