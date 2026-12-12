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

  // Sembol değişince / SSE yeniden bağlanınca yüklenir; alarmlar için canlı olay yok, 30 sn'de bir yenilenir.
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
    <section className="page sg" role="tabpanel" id="page-alarmlar" aria-labelledby="tab-alarmlar">
      <div className="sg-main">
        <div className="sg-head">
          <div className="sg-title">
            <h1>Alarmlar</h1>
            <p>Fiyat bir seviye bölgesine dokununca üretilir; her alarma sabit kurallı bir işlem planı (ya da işlem yok nedeni) yazılır. Saatler Türkiye saati (TSİ).</p>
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
