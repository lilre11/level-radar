import { useCallback, useEffect, useState } from 'react'
import { getInstruments } from './api.ts'
import { TopBar } from './components/TopBar.tsx'
import { Panel } from './pages/Panel.tsx'
import { Signals } from './pages/Signals.tsx'
import { System } from './pages/System.tsx'
import type { InstrumentInfo } from '../shared/types.ts'
import { parseRoute, instId, type Route, type Sym, type TabId } from './route.ts'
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
    getInstruments().then(setInstruments).catch(() => { /* sunucu yoksa banner gösterilir */ })
  }, [stream.connected])

  const navigate = useCallback((next: Partial<{ sym: Sym; tab: TabId }>) => {
    const r: Route = { ...route, ...next }
    if (r.sym === route.sym && r.tab === route.tab) return
    const q = new URLSearchParams()
    if (r.sym !== 'BTC') q.set('s', r.sym)
    if (r.tab !== 'panel') q.set('t', r.tab)
    const qs = q.toString()
    window.history.pushState(null, '', qs ? `?${qs}` : window.location.pathname)
    setRoute(r)
  }, [route])

  const inst = instruments.find(i => i.instId === instId(route.sym))

  return (
    <>
      <a className="skip" href="#main">İçeriğe geç</a>
      <TopBar
        sym={route.sym}
        tab={route.tab}
        tickSz={inst?.tickSz ?? null}
        stream={stream}
        onSym={sym => navigate({ sym })}
        onTab={tab => navigate({ tab })}
      />
      <main id="main">
        {route.tab === 'panel' && <Panel sym={route.sym} tickSz={inst?.tickSz ?? null} stream={stream} />}
        {route.tab === 'sinyaller' && <Signals stream={stream} />}
        {route.tab === 'sistem' && <System stream={stream} />}
      </main>
    </>
  )
}
