import { useState, type CSSProperties } from 'react'
import { familyName } from '../chart/colors.ts'
import type { SignalStats as Stats, StatsTotals } from '../api.ts'
import {
  distSegments, formatCi, formatDecimalOne, formatPercent, formatR, hitCount, orderBreakdown, rClass, triggerLabel, type DistKey,
} from '../signalFormat.ts'

const DIST_LABEL: Record<DistKey, string> = {
  sl: 'SL', tp1be: 'TP1 · breakeven', tp2: 'TP2', timeout: 'Timeout', ambiguous: 'Ambiguous', open: 'Open',
}
const DIST_COLOR: Record<DistKey, string> = {
  sl: 'var(--neg)', tp1be: 'oklch(0.66 0.09 165)', tp2: 'var(--pos)', timeout: 'var(--warn)', ambiguous: 'var(--border-strong)', open: 'var(--accent)',
}

interface StatCell { label: string; big: string; cls?: string; sub?: string }

function cells(t: StatsTotals): StatCell[] {
  const known = t.decided + t.timeout
  return [
    { label: 'Total signals', big: String(t.n), sub: `${t.decided} decided · ${t.open} open` },
    { label: 'TP1 %', big: formatPercent(t.tp1Pct), sub: `${hitCount(t.tp1Pct, known)} / ${known}` },
    { label: 'TP2 %', big: formatPercent(t.tp2Pct), sub: `${hitCount(t.tp2Pct, t.decided)} / ${t.decided}` },
    { label: 'SL %', big: formatPercent(t.slPct), sub: `${hitCount(t.slPct, t.decided)} / ${t.decided}` },
  ]
}

/** Summary strip: a single dense strip + outcome distribution bar. The statistics only count sent signals. */
export function SignalStatsStrip({ totals, failed }: { totals: StatsTotals | null; failed: boolean }) {
  const segs = totals ? distSegments(totals) : []
  const total = totals?.n || 1
  return (
    <section className="sg-stats" aria-label="Summary">
      {failed && <p className="sg-note" role="status">{totals ? 'Could not refresh the statistics; showing the last data received.' : 'Could not load the statistics. Is the server running?'}</p>}
      {!totals && !failed && <p className="sg-note" role="status">Loading…</p>}
      {totals && (
        <>
          <dl className="sg-stats-row">
            {cells(totals).map(c => (
              <div className="sg-stat" key={c.label}>
                <dt>{c.label}</dt>
                <dd><span className="big num">{c.big}</span><span className="sub num">{c.sub}</span></dd>
              </div>
            ))}
            <div className="sg-stat">
              <dt>Average R</dt>
              <dd className="pair">
                <span><span className={`big num ${rClass(totals.avgRGross)}`}>{formatR(totals.avgRGross)}</span><small>gross</small></span>
                <span><span className={`big num ${rClass(totals.avgRNet)}`}>{formatR(totals.avgRNet)}</span><small>net · fee included</small></span>
              </dd>
            </div>
            <div className="sg-stat">
              <dt>Ambiguous · timeout</dt>
              <dd><span className="big num">{totals.ambiguous} · {totals.timeout}</span><span className="sub">not in hit rate</span></dd>
            </div>
          </dl>
          {segs.length > 0 && (
            <div className="sg-dist">
              <div className="sg-dist-bar" role="img"
                aria-label={`State distribution: ${segs.map(s => `${DIST_LABEL[s.key]} ${s.count}`).join(', ')}`}>
                {segs.map(s => <span key={s.key} style={{ width: `${(100 * s.count) / total}%`, background: DIST_COLOR[s.key] }} />)}
              </div>
              <div className="sg-dist-legend num">
                {segs.map(s => <span key={s.key}><i style={{ background: DIST_COLOR[s.key] }} />{DIST_LABEL[s.key]} {s.count}</span>)}
              </div>
            </div>
          )}
          <p className="sg-stats-note">
            TP1 % denominator: decided + timeout. The summary only counts sent signals; candidates that were not sent are shown separately in the list.
            Timeout and ambiguous are excluded from the hit rate; ambiguous counts as −1R in the average.
          </p>
        </>
      )}
    </section>
  )
}

/** Trigger × timeframe × level family. n = decided; fewer than 100 is faded and marked "low sample". */
export function BreakdownTable({ stats }: { stats: Stats | null }) {
  const [showCi, setShowCi] = useState(true)
  const rows = stats ? orderBreakdown(stats.breakdown) : []
  let prev = ''
  return (
    <section className="sec" aria-labelledby="h-bd">
      <div className="sg-sec-head">
        <h2 id="h-bd">Breakdown</h2>
        <label className="switch">
          <input type="checkbox" checked={showCi} onChange={e => setShowCi(e.target.checked)} />
          <span className="track" aria-hidden="true" />95% interval
        </label>
      </div>
      <p>Trigger × timeframe × level family. n = decided signals (SL, breakeven, TP2, single-target TP1). A multi-family signal is counted in each of its families' rows. Rows with fewer than 100 decisions are faded.</p>
      <div className="table-wrap">
        <table className="sg-table bd">
          <thead>
            <tr>
              <th>Trigger</th><th>TF</th><th>Family</th><th className="r">n</th><th className="r">Total</th><th className="r">Family count</th>
              <th className="r">Hit rate (TP1)</th><th className="r">Avg. gross R</th><th className="r">Avg. net R</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={9} className="wrap muted">{stats ? 'No signals for the breakdown yet' : 'Loading…'}</td></tr>}
            {rows.map(r => {
              const grp = `${r.trigger}/${r.tf}`
              const first = grp !== prev
              prev = grp
              const ci = showCi && r.hitRate !== null ? formatCi(hitCount(r.hitRate, r.decided), r.decided) : null
              return (
                <tr key={`${grp}/${r.family}`} className={`${r.lowSample ? 'low' : ''} ${first ? 'grp' : ''}`}>
                  <td>{first ? triggerLabel(r.trigger) : ''}</td>
                  <td className="num">{first ? r.tf : ''}</td>
                  <td>
                    <span className="fam-tag" style={{ '--fc': `var(--fam-${r.family})` } as CSSProperties}>
                      <span className="sw" />{familyName(r.family)}
                    </span>
                    {r.lowSample && <span className="lowtag">low sample</span>}
                  </td>
                  <td className="r num">{r.decided}</td>
                  <td className="r num">{r.n}</td>
                  <td className="r num">{formatDecimalOne(r.familyCountAvg)}</td>
                  <td className="r num">{formatPercent(r.hitRate)}{ci && <span className="ci">{ci}</span>}</td>
                  <td className={`r num rv ${r.lowSample ? '' : rClass(r.avgRGross)}`}>{formatR(r.avgRGross)}</td>
                  <td className={`r num rv ${r.lowSample ? '' : rClass(r.avgRNet)}`}>{formatR(r.avgRNet)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}
