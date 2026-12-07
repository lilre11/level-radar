import { useEffect, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { formatPct, formatPrice, formatTR } from '../../shared/format.ts'
import { instId, SYMBOLS, type Sym, type TabId } from '../route.ts'
import { telegramView, topStatus } from '../topStatus.ts'
import type { StreamState } from '../useStream.ts'

interface Props {
  sym: Sym
  tab: TabId
  tickSz: number | null
  stream: StreamState
  onSym: (s: Sym) => void
  onTab: (t: TabId) => void
}

const TABS: Array<{ id: TabId; label: string }> = [{ id: 'panel', label: 'Panel' }, { id: 'alarmlar', label: 'Alarmlar' }, { id: 'sinyaller', label: 'Sinyaller' }, { id: 'sistem', label: 'Sistem' }]
const STREAMS = [{ key: 'okx:public', label: 'OKX · genel' }, { key: 'okx:business', label: 'OKX · mum' }]

/** Ok tuşlarıyla grup içinde dolaş (tek tabindex'li radyo / sekme grubu). */
function arrowNav<T>(items: readonly T[], current: T, pick: (v: T) => void) {
  return (e: KeyboardEvent) => {
    const i = items.indexOf(current)
    const target = e.key === 'ArrowRight' ? (i + 1) % items.length
      : e.key === 'ArrowLeft' ? (i - 1 + items.length) % items.length
      : e.key === 'Home' ? 0
      : e.key === 'End' ? items.length - 1
      : -1
    if (target < 0) return
    e.preventDefault()
    const group = e.currentTarget as HTMLElement // React olay sonrası currentTarget'ı null'lar
    pick(items[target]!)
    queueMicrotask(() => group.querySelector<HTMLElement>('[tabindex="0"]')?.focus())
  }
}

function connView(connected: boolean | undefined, sseUp: boolean): { cls: 'ok' | 'warn' | 'bad'; txt: string } {
  if (!sseUp || connected === undefined) return { cls: 'warn', txt: 'bilinmiyor' }
  return connected ? { cls: 'ok', txt: 'bağlı' } : { cls: 'bad', txt: 'kopuk' }
}

export function TopBar({ sym, tab, tickSz, stream, onSym, onTab }: Props) {
  const id = instId(sym)
  const t = stream.prices[id]
  // Fiyat akışı dururken olay gelmez; bayatlık saniyede bir yeniden değerlendirilir.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const status = topStatus(stream, id, now)
  const stale = status.kind === 'sse' || status.kind === 'offline'
  const chg = t ? (t.last - t.open24h) / t.open24h : null
  const lastAt = t ? formatTR(t.ts).slice(6) : null
  const toSystem = (e: MouseEvent) => { e.preventDefault(); onTab('sistem') }

  return (
    <>
      <header className="topbar">
        <div className="brand">
          <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
            <path d="M9 1.5V4.5M9 12.5v4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <rect x="6.25" y="4.5" width="5.5" height="8" rx="1" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M1 7.5h16" stroke="var(--fam-npoc)" strokeWidth="1.5" strokeDasharray="2.5 1.75" />
          </svg>
          Seviye Radar
        </div>

        <div className="seg" role="radiogroup" aria-label="Sembol" onKeyDown={arrowNav(SYMBOLS, sym, onSym)}>
          {SYMBOLS.map(s => (
            <button key={s} type="button" role="radio" aria-checked={s === sym} tabIndex={s === sym ? 0 : -1} onClick={() => onSym(s)}>{s}</button>
          ))}
        </div>

        <div className="quote" aria-live="polite">
          <span className={`quote-price tabular-nums${stale ? ' is-stale' : ''}`}>
            {t && tickSz ? formatPrice(t.last, tickSz) : '—'}
          </span>
          {chg !== null && (
            <span className={`chg tabular-nums ${chg >= 0 ? 'up' : 'down'}`}>
              {chg >= 0 ? '▲' : '▼'} {formatPct(chg)}
            </span>
          )}
          <span className="quote-meta">
            {stale && lastAt ? `son veri ${lastAt} · eski` : `24 sa · ${sym}-USDT sürekli`}
          </span>
        </div>

        <div className="topbar-right">
          <ul className="conns" aria-label="Bağlantılar">
            {[
              ...STREAMS.map(s => ({ key: s.key, label: s.label, v: connView(stream.streams[s.key]?.connected, stream.connected) })),
              { key: 'telegram', label: 'Telegram', v: telegramView(stream.telegram, stream.connected) },
            ].map(c => (
              <li key={c.key} className="conn">
                <span className={`dot ${c.v.cls}`} aria-hidden="true" />
                <span className="conn-name">{c.label}</span>
                <span className={`conn-state ${c.v.cls}`}>{c.v.txt}</span>
              </li>
            ))}
          </ul>
          <nav className="tabs" role="tablist" aria-label="Sayfalar" onKeyDown={arrowNav(TABS.map(x => x.id), tab, onTab)}>
            {TABS.map(x => (
              <button key={x.id} type="button" className="tab" role="tab" id={`tab-${x.id}`} aria-controls={`page-${x.id}`}
                aria-selected={x.id === tab} tabIndex={x.id === tab ? 0 : -1} onClick={() => onTab(x.id)}>{x.label}</button>
            ))}
          </nav>
        </div>
      </header>

      {status.kind !== 'live' && (
        <div className="banner" role="status" aria-live="polite">
          <svg className="banner-icon" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M8 4.6v4.2M8 10.9v.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
          {status.kind === 'sse' && (
            <span><strong>SSE bağlantısı yok.</strong> Sunucuyla canlı bağlantı kesildi; fiyatlar son bilinen değerde kalıyor. Bağlantı gelince kendiliğinden yenilenecek.</span>
          )}
          {status.kind === 'offline' && (
            <span><strong>Çevrimdışı.</strong> OKX'e ulaşılamıyor{lastAt ? `; son veri ${lastAt}` : ''}. Grafik son bilinen veriyi gösteriyor; bağlantı gelince eksik dakikalar kendiliğinden doldurulacak.</span>
          )}
          {status.kind === 'backfill' && (
            <>
              {/* Yüzde canlı bölgede her adımda yeniden okunmasın: değer ilerleme çubuğunda. */}
              <span><strong>Geri dolduruluyor.</strong> {status.symbol.split('-')[0]} için eksik dakikalar OKX'ten alınıyor<span aria-hidden="true"> (%{status.pct})</span>. Seviyeler bitince güncellenecek.</span>
              <div className="meter busy" role="progressbar" aria-label={`${status.symbol} geri doldurma`}
                aria-valuenow={status.pct} aria-valuemin={0} aria-valuemax={100}>
                <span style={{ width: `${status.pct}%` }} />
              </div>
            </>
          )}
          <a href="?t=sistem" className="banner-link" onClick={toSystem}>Ayrıntılar: Sistem</a>
        </div>
      )}
    </>
  )
}
