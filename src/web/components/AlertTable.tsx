import type { CSSProperties, KeyboardEvent } from 'react'
import type { LevelAlert } from '../../shared/alerts.ts'
import { formatTR } from '../../shared/format.ts'
import { familyName } from '../chart/colors.ts'
import { FALLBACK_TICK, formatNextZone, formatZoneRange, memberTags, SIDE_LABEL } from '../alertFormat.ts'
import { symbolShort } from '../signalFormat.ts'

export const ALERT_SYMBOLS = [{ v: '', label: 'Hepsi' }, { v: 'BTC-USDT-SWAP', label: 'BTC' }, { v: 'ETH-USDT-SWAP', label: 'ETH' }]

interface Props {
  rows: LevelAlert[]
  tickSzOf: (symbol: string) => number | null
  symbol: string
  onSymbol: (instId: string) => void
  loading: boolean
  failed: boolean
}

/** Seviye dokunma alarmları listesi: en yeni başta; sembol süzgeci Sinyaller sayfasındakiyle aynı. */
export function AlertTable({ rows, tickSzOf, symbol, onSymbol, loading, failed }: Props) {
  const arrow = (e: KeyboardEvent) => {
    const i = ALERT_SYMBOLS.findIndex(o => o.v === symbol)
    const t = e.key === 'ArrowRight' ? (i + 1) % ALERT_SYMBOLS.length : e.key === 'ArrowLeft' ? (i - 1 + ALERT_SYMBOLS.length) % ALERT_SYMBOLS.length : -1
    if (t < 0) return
    e.preventDefault()
    const group = e.currentTarget as HTMLElement
    onSymbol(ALERT_SYMBOLS[t]!.v)
    queueMicrotask(() => group.querySelector<HTMLElement>('[tabindex="0"]')?.focus())
  }
  return (
    <section className="sec" aria-labelledby="h-alerts">
      <h2 id="h-alerts">Liste</h2>
      <div className="sg-filters" role="group" aria-label="Süzgeçler">
        <div className="field"><span id="a-sym" className="lbl">Sembol</span>
          <div className="seg" role="radiogroup" aria-labelledby="a-sym" onKeyDown={arrow}>
            {ALERT_SYMBOLS.map(o => (
              <button key={o.v} type="button" role="radio" aria-checked={symbol === o.v} tabIndex={symbol === o.v ? 0 : -1}
                onClick={() => onSymbol(o.v)}>{o.label}</button>
            ))}
          </div>
        </div>
        <span className="count num" role="status">{rows.length} alarm</span>
      </div>
      {failed && <p className="sg-note" role="status">Liste alınamadı. Sunucu çalışıyor mu?</p>}
      <div className="table-wrap">
        <table className="sg-table list" aria-label="Alarm listesi">
          <thead>
            <tr>
              <th>Tarih</th><th>Sembol</th><th>Dokunuş</th><th className="r">Bölge</th><th>Üyeler</th>
              <th className="r">Üstteki bölge</th><th className="r">Alttaki bölge</th><th>Telegram</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && !failed && (
              <tr><td colSpan={8} className="empty">
                {loading
                  ? 'Yükleniyor…'
                  : <><strong>Alarm yok</strong>Fiyat bir seviye bölgesine dokununca alarm burada görünür.</>}
              </td></tr>
            )}
            {rows.map(a => {
              const tick = tickSzOf(a.symbol) ?? FALLBACK_TICK
              return (
                <tr key={a.id}>
                  <td className="num">{formatTR(a.ts)}</td>
                  <td>{symbolShort(a.symbol)}</td>
                  <td><span className="dir">{SIDE_LABEL[a.side]}</span></td>
                  <td className="r num">{formatZoneRange(a.zoneLow, a.zoneHigh, tick)}</td>
                  <td>
                    <span className="zone-tags">
                      {memberTags(a).map((z, i) => (
                        <span key={i} className="fam-tag" style={{ '--fc': `var(--fam-${z.family})` } as CSSProperties} title={familyName(z.family)}>
                          <span className="sw" />{z.label}
                        </span>
                      ))}
                    </span>
                  </td>
                  <td className="r num">{formatNextZone(a.nextAbove, tick)}</td>
                  <td className="r num">{formatNextZone(a.nextBelow, tick)}</td>
                  <td>{a.sent ? <span className="mk in">Gönderildi</span> : <span className="mk">—</span>}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}
