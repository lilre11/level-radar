import type { CSSProperties, KeyboardEvent } from 'react'
import type { LevelAlert } from '../../shared/alerts.ts'
import { formatPrice, formatTR } from '../../shared/format.ts'
import { familyName } from '../chart/colors.ts'
import {
  FALLBACK_TICK, formatFeeR, formatNextZone, formatZoneRange, isTradePlan, memberTags, PLAN_SKIP_LABEL, planStatus, SIDE_LABEL,
  summarizeAlerts,
} from '../alertFormat.ts'
import { formatPercent, formatR, rClass, symbolShort } from '../signalFormat.ts'

export const ALERT_SYMBOLS = [{ v: '', label: 'All' }, { v: 'BTC-USDT-SWAP', label: 'BTC' }, { v: 'ETH-USDT-SWAP', label: 'ETH' }]

interface Props {
  rows: LevelAlert[]
  tickSzOf: (symbol: string) => number | null
  symbol: string
  onSymbol: (instId: string) => void
  loading: boolean
  failed: boolean
}

/** Summary strip: computed from the loaded alerts (the symbol filter applies). Forward test: the edge is unproven. */
export function AlertSummaryStrip({ rows }: { rows: LevelAlert[] }) {
  const t = summarizeAlerts(rows)
  const cells = [
    { label: 'Planned trades', big: String(t.planned), sub: `${t.closed} closed · ${t.open} open` },
    { label: 'Win rate', big: formatPercent(t.winPct), sub: `${t.wins} / ${t.closed}` },
    { label: 'Total net R', big: formatR(t.totalR), cls: rClass(t.totalR), sub: 'closed trades' },
    { label: 'Average net R', big: formatR(t.avgR), cls: rClass(t.avgR), sub: 'per trade' },
    { label: 'No trade', big: String(t.skipped), sub: 'no plan produced' },
  ]
  return (
    <section className="sg-stats" aria-label="Summary">
      <dl className="sg-stats-row">
        {cells.map(c => (
          <div className="sg-stat" key={c.label}>
            <dt>{c.label}</dt>
            <dd><span className={`big num ${c.cls ?? ''}`}>{c.big}</span><span className="sub num">{c.sub}</span></dd>
          </div>
        ))}
      </dl>
      <p className="sg-stats-note">
        Forward test — no proven edge. Only alerts with a plan are counted; real fills, slippage and funding are not accounted for.
      </p>
    </section>
  )
}

/** List of level touch alerts: newest first; the symbol filter is the same as on the Signals page. */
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
      <h2 id="h-alerts">List</h2>
      <div className="sg-filters" role="group" aria-label="Filters">
        <div className="field"><span id="a-sym" className="lbl">Symbol</span>
          <div className="seg" role="radiogroup" aria-labelledby="a-sym" onKeyDown={arrow}>
            {ALERT_SYMBOLS.map(o => (
              <button key={o.v} type="button" role="radio" aria-checked={symbol === o.v} tabIndex={symbol === o.v ? 0 : -1}
                onClick={() => onSymbol(o.v)}>{o.label}</button>
            ))}
          </div>
        </div>
        <span className="count num" role="status">{rows.length} {rows.length === 1 ? 'alert' : 'alerts'}</span>
      </div>
      {failed && <p className="sg-note" role="status">Could not load the list. Is the server running?</p>}
      <div className="table-wrap">
        <table className="sg-table list" aria-label="Alert list">
          <thead>
            <tr>
              <th>Date</th><th>Symbol</th><th>Touch</th><th className="r">Zone</th><th>Members</th>
              <th className="r">Zone above</th><th className="r">Zone below</th>
              <th>Direction</th><th className="r">Entry</th><th className="r">TP</th><th className="r">SL</th><th className="r">Fee R</th>
              <th>Outcome</th><th className="r">Net R</th><th>Telegram</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && !failed && (
              <tr><td colSpan={15} className="empty">
                {loading
                  ? 'Loading…'
                  : <><strong>No alerts</strong>An alert appears here when price touches a level zone.</>}
              </td></tr>
            )}
            {rows.map(a => {
              const tick = tickSzOf(a.symbol) ?? FALLBACK_TICK
              const plan = a.plan ?? null
              const trade = isTradePlan(plan) ? plan : null
              const st = planStatus(a)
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
                  <td>
                    {plan === null ? '—'
                      : trade
                        ? <span className={`dir ${trade.dir}`}>{trade.dir === 'long' ? 'Long' : 'Short'}</span>
                        : plan.skip !== null && (
                          <span className="mk" title={`${PLAN_SKIP_LABEL[plan.skip]}${plan.feeR !== null ? ` (fee ${formatFeeR(plan.feeR)}R)` : ''}`}>
                            No trade · {PLAN_SKIP_LABEL[plan.skip]}
                          </span>
                        )}
                  </td>
                  <td className="r num">{plan === null ? '—' : formatPrice(plan.entry, tick)}</td>
                  <td className="r num">{trade ? formatPrice(trade.tp, tick) : '—'}</td>
                  <td className="r num">{trade ? formatPrice(trade.sl, tick) : '—'}</td>
                  <td className="r num">{trade ? formatFeeR(trade.feeR) : '—'}</td>
                  <td>{st === 'tp' ? 'TP' : st === 'sl' ? 'Stop' : st === 'open' ? 'Open' : '—'}</td>
                  <td className={`r num rv ${rClass(a.outcome?.rNet ?? null)}`}>{formatR(a.outcome?.rNet ?? null)}</td>
                  <td>{a.sent ? <span className="mk in">Sent</span> : <span className="mk">—</span>}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}
