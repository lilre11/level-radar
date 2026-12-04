import { useState, type CSSProperties } from 'react'
import { familyName } from '../chart/colors.ts'
import type { SignalStats as Stats, StatsTotals } from '../api.ts'
import {
  distSegments, formatCi, formatDecimalOne, formatPercent, formatR, hitCount, orderBreakdown, rClass, triggerLabel, type DistKey,
} from '../signalFormat.ts'

const DIST_LABEL: Record<DistKey, string> = {
  sl: 'SL', tp1be: 'TP1 · başa baş', tp2: 'TP2', timeout: 'Zaman aşımı', ambiguous: 'Belirsiz', open: 'Açık',
}
const DIST_COLOR: Record<DistKey, string> = {
  sl: 'var(--neg)', tp1be: 'oklch(0.66 0.09 165)', tp2: 'var(--pos)', timeout: 'var(--warn)', ambiguous: 'var(--border-strong)', open: 'var(--accent)',
}

interface StatCell { label: string; big: string; cls?: string; sub?: string }

function cells(t: StatsTotals): StatCell[] {
  const known = t.decided + t.timeout
  return [
    { label: 'Toplam sinyal', big: String(t.n), sub: `${t.decided} karar · ${t.open} açık` },
    { label: 'TP1 %', big: formatPercent(t.tp1Pct), sub: `${hitCount(t.tp1Pct, known)} / ${known}` },
    { label: 'TP2 %', big: formatPercent(t.tp2Pct), sub: `${hitCount(t.tp2Pct, t.decided)} / ${t.decided}` },
    { label: 'SL %', big: formatPercent(t.slPct), sub: `${hitCount(t.slPct, t.decided)} / ${t.decided}` },
  ]
}

/** Özet şeridi: tek yoğun şerit + sonuç dağılımı çubuğu. İstatistik yalnızca gönderilen sinyalleri sayar. */
export function SignalStatsStrip({ totals, failed }: { totals: StatsTotals | null; failed: boolean }) {
  const segs = totals ? distSegments(totals) : []
  const total = totals?.n || 1
  return (
    <section className="sg-stats" aria-label="Özet">
      {failed && <p className="sg-note" role="status">{totals ? 'İstatistik yenilenemedi; son alınan veri gösteriliyor.' : 'İstatistik alınamadı. Sunucu çalışıyor mu?'}</p>}
      {!totals && !failed && <p className="sg-note" role="status">Yükleniyor…</p>}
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
              <dt>Ortalama R</dt>
              <dd className="pair">
                <span><span className={`big num ${rClass(totals.avgRGross)}`}>{formatR(totals.avgRGross)}</span><small>brüt</small></span>
                <span><span className={`big num ${rClass(totals.avgRNet)}`}>{formatR(totals.avgRNet)}</span><small>net · ücret dahil</small></span>
              </dd>
            </div>
            <div className="sg-stat">
              <dt>Belirsiz · zaman aşımı</dt>
              <dd><span className="big num">{totals.ambiguous} · {totals.timeout}</span><span className="sub">isabete katılmaz</span></dd>
            </div>
          </dl>
          {segs.length > 0 && (
            <div className="sg-dist">
              <div className="sg-dist-bar" role="img"
                aria-label={`Durum dağılımı: ${segs.map(s => `${DIST_LABEL[s.key]} ${s.count}`).join(', ')}`}>
                {segs.map(s => <span key={s.key} style={{ width: `${(100 * s.count) / total}%`, background: DIST_COLOR[s.key] }} />)}
              </div>
              <div className="sg-dist-legend num">
                {segs.map(s => <span key={s.key}><i style={{ background: DIST_COLOR[s.key] }} />{DIST_LABEL[s.key]} {s.count}</span>)}
              </div>
            </div>
          )}
          <p className="sg-stats-note">
            TP1 % paydası: karar verilmiş + zaman aşımı. Özet yalnızca gönderilen sinyalleri sayar; gönderilmeyen adaylar listede ayrı gösterilir.
            Zaman aşımı ve belirsiz isabet oranına girmez; belirsiz ortalamada −1R sayılır.
          </p>
        </>
      )}
    </section>
  )
}

/** Tetik × zaman dilimi × seviye ailesi. n = karar verilmiş; 100'den azı soluk ve "örnek az". */
export function BreakdownTable({ stats }: { stats: Stats | null }) {
  const [showCi, setShowCi] = useState(true)
  const rows = stats ? orderBreakdown(stats.breakdown) : []
  let prev = ''
  return (
    <section className="sec" aria-labelledby="h-bd">
      <div className="sg-sec-head">
        <h2 id="h-bd">Dağılım</h2>
        <label className="switch">
          <input type="checkbox" checked={showCi} onChange={e => setShowCi(e.target.checked)} />
          <span className="track" aria-hidden="true" />%95 aralığı
        </label>
      </div>
      <p>Tetik × zaman dilimi × seviye ailesi. n = karar verilmiş sinyal (SL, başa baş, TP2, tek hedefli TP1). Çok aileli sinyal her ailesinin satırında sayılır. 100'den az karar olan satırlar soluk.</p>
      <div className="table-wrap">
        <table className="sg-table bd">
          <thead>
            <tr>
              <th>Tetik</th><th>ZD</th><th>Aile</th><th className="r">n</th><th className="r">Toplam</th><th className="r">Aile sayısı</th>
              <th className="r">İsabet (TP1)</th><th className="r">Ort. brüt R</th><th className="r">Ort. net R</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={9} className="wrap muted">{stats ? 'Dağılım için henüz sinyal yok' : 'Yükleniyor…'}</td></tr>}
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
                    {r.lowSample && <span className="lowtag">örnek az</span>}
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
