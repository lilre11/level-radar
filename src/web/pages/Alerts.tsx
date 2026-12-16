import { useEffect, useState } from 'react'
import type { LevelAlert } from '../../shared/alerts.ts'
import type { InstrumentInfo } from '../../shared/types.ts'
import { alertQuery } from '../alertFormat.ts'
import { getAlerts } from '../api.ts'
import { AlertSummaryStrip, AlertTable } from '../components/AlertTable.tsx'
import type { StreamState } from '../useStream.ts'

const LIMIT = 200
const REFRESH_MS = 30_000

interface Props {
  stream: StreamState
  instruments: InstrumentInfo[]
}

export function Alerts({ stream, instruments }: Props) {
  const [symbol, setSymbol] = useState('')
  const [rows, setRows] = useState<LevelAlert[]>([])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)

  // Loaded when the symbol changes / SSE reconnects; there is no live event for alerts, so it is refreshed every 30 s.
  useEffect(() => {
    let off = false
    setLoading(true)
    const load = () => getAlerts(alertQuery(symbol, LIMIT))
      .then(r => { if (!off) { setRows(r); setFailed(false); setLoading(false) } })
      .catch(() => { if (!off) { setFailed(true); setLoading(false) } })
    load()
    const timer = setInterval(load, REFRESH_MS)
    return () => { off = true; clearInterval(timer) }
  }, [symbol, stream.catchupSeq])

  return (
    <section className="page sg" role="tabpanel" id="page-alerts" aria-labelledby="tab-alerts">
      <div className="sg-main">
        <div className="sg-head">
          <div className="sg-title">
            <h1>Alerts</h1>
            <p>Generated when price touches a level zone; every alert gets a fixed-rule trade plan (or a no-trade reason). Times are Turkey time (TRT).</p>
          </div>
        </div>
        <AlertSummaryStrip rows={rows} />
        <AlertTable
          rows={rows} symbol={symbol} onSymbol={setSymbol} loading={loading} failed={failed}
          tickSzOf={s => instruments.find(i => i.instId === s)?.tickSz ?? null}
        />
      </div>
    </section>
  )
}
