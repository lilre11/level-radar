import { useState, type FormEvent } from 'react'
import type { Level, LevelFamily, LevelsPayload, Zone } from '../../shared/types.ts'
import { formatPct, formatPrice } from '../../shared/format.ts'
import { familyName } from '../chart/colors.ts'
import { nearbyZones, type EnabledFamilies } from '../chart/levelsToLines.ts'
import { parsePrice } from '../chart/parsePrice.ts'

interface Props {
  payload: LevelsPayload | null
  /** İlk seviye getirme başarısız oldu. */
  error?: boolean
  enabled: EnabledFamilies
  price: number | null
  tickSz: number
  onAdd: (price: number, label: string) => Promise<void>
  onDelete: (levelId: string) => Promise<void>
}

type Side = 'up' | 'down' | 'in'

function errText(e: unknown): string {
  return e instanceof Error ? e.message : 'İşlem tamamlanamadı.'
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
      <span className="lv-dist num">{side === 'in' ? 'içinde' : formatPct(dist)}</span>
      <span className="lv-tags">
        {z.members.map(m => (
          <span key={m.id} className="tag" style={{ '--fc': `var(--fam-${m.family})` } as React.CSSProperties}>
            <span className="sw" aria-hidden="true" />
            {m.label}
            <span className="sr-only"> ({familyName(m.family as LevelFamily)})</span>
            {m.family === 'manual' && (
              <button type="button" className="tag-del" onClick={() => onDelete(m.id)}
                aria-label={`Manuel seviyeyi sil: ${m.label} (${fmt(m.price)})`}>
                <DelIcon />
              </button>
            )}
          </span>
        ))}
      </span>
      <span className="lv-score">{isZone ? `bölge · ${z.score} aile` : '1 aile'}</span>
    </li>
  )
}

/** Sembolün tüm manuel seviyeleri: ±%10 penceresi ve taraf başına 5 sınırı dışında da silinebilsinler. */
function ManualRows({ levels, price, tickSz, onDelete }: { levels: Level[]; price: number | null; tickSz: number; onDelete: (id: string) => void }) {
  const fmt = (p: number) => formatPrice(p, tickSz)
  return (
    <>
      <div className="lv-cap"><span>Manuel seviyeler</span><span>uzaklık</span></div>
      <ol className="lv-group" aria-label="Manuel seviyeler">
        {levels.map(m => (
          <li key={m.id} className="lv">
            <span className="lv-price num">{fmt(m.price)}</span>
            <span className="lv-dist num">{price !== null ? formatPct((m.price - price) / price) : '—'}</span>
            <span className="lv-tags">
              <span className="tag" style={{ '--fc': 'var(--fam-manual)' } as React.CSSProperties}>
                <span className="sw" aria-hidden="true" />
                {m.label}
                <button type="button" className="tag-del" onClick={() => onDelete(m.id)}
                  aria-label={`Manuel seviyeyi sil: ${m.label} (${fmt(m.price)})`}>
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
      setAddErr('Fiyat sıfırdan büyük bir sayı olmalı (ör. 61.250 ya da 61.250,5).')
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
        <h2 id="side-title">Yakındaki seviyeler</h2>
        <span className="meta num">{payload ? `tolerans ±${formatPrice(payload.tol, tickSz)}` : ''}</span>
      </div>
      <div className="levels">
        {!near || price === null ? (
          <p className="lv-empty">{payload ? 'Güncel fiyat bekleniyor…' : error ? 'Seviyeler alınamadı. Bağlantı gelince yeniden denenecek.' : 'Veri yükleniyor…'}</p>
        ) : (
          <>
            <div className="lv-cap"><span>Üstte</span><span>uzaklık</span></div>
            {rows([...near.above].reverse(), 'up', 'Fiyatın %10 üstünde etkin seviye yok.', 'Fiyatın üstündeki seviyeler')}
            <div className="now-row"><span className="num">{formatPrice(price, tickSz)}</span>son fiyat{near.inside.length ? ' · bölge içinde' : ''}</div>
            {near.inside.length > 0 && rows(near.inside, 'in', '', 'Fiyatı içeren bölge')}
            <div className="lv-cap"><span>Altta</span><span>uzaklık</span></div>
            {rows(near.below, 'down', 'Fiyatın %10 altında etkin seviye yok.', 'Fiyatın altındaki seviyeler')}
          </>
        )}
        {manual.length > 0 && <ManualRows levels={manual} price={price} tickSz={tickSz} onDelete={del} />}
        {err && <p className="field-error lv-err" role="alert">{err}</p>}
      </div>
      <form className="add-form" onSubmit={submit} noValidate autoComplete="off">
        <h3>Seviye ekle</h3>
        <div className="add-row">
          <div className="field">
            <label htmlFor="add-price">Fiyat</label>
            <input className="input num" id="add-price" inputMode="decimal" value={priceText} aria-invalid={invalid ? true : undefined}
              placeholder={price !== null ? `ör. ${formatPrice(Math.round(price / 50) * 50, tickSz)}` : 'ör. 61.250'} aria-describedby="add-err"
              onChange={e => setPriceText(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="add-label">Etiket</label>
            <input className="input" id="add-label" maxLength={40} placeholder="ör. Kanal üstü" value={label} onChange={e => setLabel(e.target.value)} />
          </div>
          <button type="submit" className="btn btn-primary" disabled={busy}>Ekle</button>
        </div>
        <div className="field-error" id="add-err" role="alert">{addErr}</div>
      </form>
    </aside>
  )
}
