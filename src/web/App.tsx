import { useCallback, useEffect, useState } from 'react'
import { getInstruments } from './api.ts'
import { TopBar } from './components/TopBar.tsx'
import { Alerts } from './pages/Alerts.tsx'
import { Panel } from './pages/Panel.tsx'
import { Signals } from './pages/Signals.tsx'
import { System } from './pages/System.tsx'
import type { InstrumentInfo } from '../shared/types.ts'
import { parseRoute, instId, type Route } from './route.ts'
import { useStream } from './useStream.ts'

export function App() {
  const [route, setRoute] = useState(() => parseRoute(window.location.search))
  const [instruments, setInstruments] = useState<InstrumentInfo[]>([])
  const stream = useStream()

  useEffect(() => {
    const onPop = () => setRoute(parseRoute(window.location.search))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  useEffect(() => {
    getInstruments().then(setInstruments).catch(() => { /* if there is no server, the banner is shown */ })
  }, [stream.connected])

  const navigate = useCallback((next: Partial<Route>) => {
    const r: Route = { ...route, ...next }
    if (r.sym === route.sym && r.tab === route.tab && r.sig === route.sig) return
    const q = new URLSearchParams()
    if (r.sym !== 'BTC') q.set('s', r.sym)
    if (r.tab !== 'panel') q.set('t', r.tab)
    if (r.sig !== null) q.set('sig', String(r.sig))
    const qs = q.toString()
    window.history.pushState(null, '', qs ? `?${qs}` : window.location.pathname)
    setRoute(r)
  }, [route])

  const inst = instruments.find(i => i.instId === instId(route.sym))

  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <TopBar
        sym={route.sym}
        tab={route.tab}
        tickSz={inst?.tickSz ?? null}
        stream={stream}
        onSym={sym => navigate({ sym })}
        onTab={tab => navigate({ tab })}
      />
      <main id="main">
        {route.tab === 'panel' && (
          <Panel sym={route.sym} tickSz={inst?.tickSz ?? null} stream={stream} sig={route.sig} onSig={sig => navigate({ sig })} />
        )}
        {route.tab === 'alerts' && <Alerts stream={stream} instruments={instruments} />}
        {route.tab === 'signals' && (
          <Signals
            stream={stream} instruments={instruments} sig={route.sig}
            onSig={(sig, symbol) => navigate({ sig, ...(symbol ? { sym: symbol } : {}) })}
            onShowOnPanel={(sig, symbol) => navigate({ sig, sym: symbol, tab: 'panel' })}
          />
        )}
        {route.tab === 'system' && <System stream={stream} />}
      </main>
    </>
  )
}
