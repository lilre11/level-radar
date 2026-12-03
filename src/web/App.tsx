import { useCallback, useEffect, useState } from 'react'
import { getInstruments } from './api.ts'
import { TopBar } from './components/TopBar.tsx'
import type { InstrumentInfo } from '../shared/types.ts'
import { useStream } from './useStream.ts'

export const SYMBOLS = ['BTC', 'ETH'] as const
export type Sym = (typeof SYMBOLS)[number]
export type TabId = 'panel' | 'sistem'
export const instId = (s: Sym) => `${s}-USDT-SWAP`

function readUrl(): { sym: Sym; tab: TabId } {
  const q = new URLSearchParams(window.location.search)
  const s = q.get('s')
  return { sym: SYMBOLS.find(x => x === s) ?? 'BTC', tab: q.get('t') === 'sistem' ? 'sistem' : 'panel' }
}

export function App() {
  const [route, setRoute] = useState(readUrl)
  const [instruments, setInstruments] = useState<InstrumentInfo[]>([])
  const stream = useStream()

  useEffect(() => {
    const onPop = () => setRoute(readUrl())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  useEffect(() => {
    getInstruments().then(setInstruments).catch(() => { /* sunucu yoksa banner gösterilir */ })
  }, [stream.connected])

  const navigate = useCallback((next: Partial<{ sym: Sym; tab: TabId }>) => {
    const r = { ...route, ...next }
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
        {route.tab === 'panel'
          ? <section className="page" role="tabpanel" id="page-panel" aria-labelledby="tab-panel"><h1>Panel</h1></section>
          : <section className="page" role="tabpanel" id="page-sistem" aria-labelledby="tab-sistem"><h1>Sistem</h1></section>}
      </main>
    </>
  )
}
