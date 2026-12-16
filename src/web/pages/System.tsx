import { useEffect, useRef, useState } from 'react'
import type { StreamStatus } from '../../shared/types.ts'
import { getSystem, type SystemStatus } from '../api.ts'
import {
  agoLabel, formatBytes, formatDuration, formatGapRange, formatInt, gapReasonLabel, profiles1sLabel, streamLabel, telegramStatusLabel,
} from '../systemFormat.ts'
import type { StreamState } from '../useStream.ts'

const REFRESH_MS = 10_000
const STREAM_ORDER = ['okx:public', 'okx:business']

interface Snapshot { data: SystemStatus; live: Record<string, StreamStatus> }

/** /api/system every 10 s; does not poll while the tab is hidden, refreshes immediately when it becomes visible. On error it keeps the last good data. */
function useSystemSnapshot(liveRef: { current: Record<string, StreamStatus> }) {
  const [snap, setSnap] = useState<Snapshot | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    const load = () => {
      const live = liveRef.current
      getSystem()
        .then(data => { if (!cancelled) { setSnap({ data, live }); setFailed(false) } })
        .catch(() => { if (!cancelled) setFailed(true) })
    }
    const tick = () => { if (document.visibilityState === 'visible') load() }
    const onVisible = () => { if (document.visibilityState === 'visible') load() }
    load()
    const timer = setInterval(tick, REFRESH_MS)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [liveRef])

  return { snap, failed }
}

/** A live event that arrives after the snapshot time is newer; since events are published only on change, the snapshot is used otherwise. */
function mergeStreams(snap: Snapshot, live: Record<string, StreamStatus>): StreamStatus[] {
  const byName = new Map(snap.data.streams.map(s => [s.name, s]))
  for (const [name, s] of Object.entries(live)) {
    if (s !== snap.live[name]) byName.set(name, s)
  }
  const rank = (n: string) => { const i = STREAM_ORDER.indexOf(n); return i < 0 ? STREAM_ORDER.length : i }
  return [...byName.values()].sort((a, b) => rank(a.name) - rank(b.name))
}

function pct(done: number, total: number): number {
  return total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 100
}

export function System({ stream }: { stream: StreamState }) {
  const liveRef = useRef(stream.streams)
  liveRef.current = stream.streams
  const { snap, failed } = useSystemSnapshot(liveRef)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  const data = snap?.data
  const streams = snap ? mergeStreams(snap, stream.streams) : []
  const backfill = new Map((data?.backfill ?? []).map(b => [b.symbol, b]))
  const symbols = data ? [...new Set([...Object.keys(data.missingMinutes7d), ...backfill.keys()])] : []
  const tg = data ? telegramStatusLabel(data.telegram) : null
  const p1s = data ? profiles1sLabel(data.profiles1s) : null

  return (
    <section className="page sys" role="tabpanel" id="page-system" aria-labelledby="tab-system">
      <div className="sys-inner">
        <div className="sys-title">
          <h1>System</h1>
          <p>Streams, data integrity and licences. Times are Turkey time (TRT).</p>
        </div>

        {failed && (
          <p className="sys-note" role="status">
            {data ? 'Could not refresh the system status; showing the last data received.' : 'Could not load the system status. Is the server running?'}
          </p>
        )}
        {!data && !failed && <p className="sys-note" role="status">Loading…</p>}

        {data && (
          <>
            <div className="sys-col">
              <section className="sec" aria-labelledby="h-streams">
                <h2 id="h-streams">Streams</h2>
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>Stream</th><th>State</th><th>Last message</th><th>Connected for</th><th className="r">Reconnects</th></tr></thead>
                    <tbody>
                      {streams.length === 0 && <tr><td colSpan={5} className="wrap muted">No stream info</td></tr>}
                      {streams.map(s => (
                        <tr key={s.name}>
                          <td><b>{streamLabel(s.name)}</b></td>
                          <td>
                            <span className="state">
                              <span className={`dot ${s.connected ? 'ok' : 'bad'}`} aria-hidden="true" />
                              <span className={`conn-state ${s.connected ? 'ok' : 'bad'}`}>{s.connected ? 'connected' : 'disconnected'}</span>
                            </span>
                          </td>
                          <td className="num">{agoLabel(now, s.lastMessageAt)}</td>
                          <td className="num">{s.connected && s.connectedSince !== null ? formatDuration(now - s.connectedSince) : '—'}</td>
                          <td className="r num">{s.reconnects}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="sec" aria-labelledby="h-gaps">
                <h2 id="h-gaps">Gap log</h2>
                <p>Intervals where a stream was interrupted. Candle gaps are filled via OKX REST when the connection returns; gaps in other streams are permanent.</p>
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>Stream</th><th>Start – end</th><th className="r">Duration</th><th>Reason</th></tr></thead>
                    <tbody>
                      {data.gaps.length === 0 && <tr><td colSpan={4} className="wrap muted">No recorded gaps</td></tr>}
                      {data.gaps.map((g, i) => (
                        <tr key={`${g.stream}-${g.fromTs}-${i}`}>
                          <td>{streamLabel(g.stream)}</td>
                          <td className="num">{formatGapRange(g.fromTs, g.toTs)}</td>
                          <td className="r num">{formatDuration(g.toTs - g.fromTs)}</td>
                          <td className="wrap">{gapReasonLabel(g.reason)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>

            <div className="sys-col">
              <section className="sec" aria-labelledby="h-backfill">
                <h2 id="h-backfill">Backfill</h2>
                <dl className="kv">
                  {symbols.length === 0 && <dd className="muted kv-wide">No backfill</dd>}
                  {symbols.map(sym => {
                    const b = backfill.get(sym)
                    if (!b) return (<div className="kv-row" key={sym}><dt>{sym}</dt><dd className="muted">No backfill</dd></div>)
                    const p = pct(b.doneMs, b.totalMs)
                    const done = p >= 100
                    return (
                      <div className="kv-row" key={sym}>
                        <dt>{sym}</dt>
                        <div className={`meter ${done ? 'done' : 'busy'}`} role="progressbar" aria-label={`${sym} backfill`} aria-valuenow={p} aria-valuemin={0} aria-valuemax={100}>
                          <span style={{ width: `${p}%` }} />
                        </div>
                        <dd className={`num${done ? ' ok-text' : ''}`}>{done ? 'done' : `${p}%`}</dd>
                      </div>
                    )
                  })}
                  {p1s && (
                    <div className="kv-row"><dt>1 s profile</dt><span /><dd className={`num${p1s.cls ? ` ${p1s.cls}` : ''}`}>{p1s.text}</dd></div>
                  )}
                </dl>
              </section>

              <section className="sec" aria-labelledby="h-missing">
                <h2 id="h-missing">Missing minutes in the last 7 days</h2>
                <dl className="kv">
                  {Object.entries(data.missingMinutes7d).map(([sym, n]) => (
                    <div className="kv-row" key={sym}>
                      <dt>{sym}</dt>
                      <span />
                      <dd className={`num ${n === 0 ? 'ok-text' : 'warn-text'}`}>{n === 0 ? '0 min · complete' : `${formatInt(n)} min missing`}</dd>
                    </div>
                  ))}
                </dl>
              </section>

              {tg && (
              <section className="sec" aria-labelledby="h-telegram">
                <h2 id="h-telegram">Telegram</h2>
                <dl className="kv">
                  <div className="kv-row">
                    <dt>Notifications</dt>
                    <span />
                    <dd>
                      <span className="state">
                        <span className={`dot ${tg.cls}`} aria-hidden="true" />
                        <span className={`conn-state ${tg.cls}`}>{tg.text}</span>
                      </span>
                    </dd>
                  </div>
                </dl>
              </section>
              )}

              <section className="sec" aria-labelledby="h-db">
                <h2 id="h-db">Database</h2>
                <dl className="kv">
                  <div className="kv-row"><dt>File size</dt><span /><dd className="num">{formatBytes(data.dbSizeBytes)}</dd></div>
                </dl>
              </section>

              <section className="sec licence" aria-labelledby="h-lic">
                <h2 id="h-lic">Licences</h2>
                <p>Charts are drawn with TradingView Lightweight Charts™ (Apache 2.0); the TradingView attribution logo on the chart stays visible.</p>
                <pre>{data.licenceNotice}</pre>
                <a href="https://www.tradingview.com/" target="_blank" rel="noopener noreferrer">tradingview.com</a>
              </section>
            </div>
          </>
        )}
      </div>
    </section>
  )
}
