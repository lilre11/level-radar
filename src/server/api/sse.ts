import type { Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { Ticker } from '../../shared/types.ts'
import type { Bus } from '../bus.ts'

const PRICE_WINDOW_MS = 250
const HEARTBEAT_MS = 15_000

/** Bus olaylarını SSE olarak akıtır; istemci kapanınca tüm abonelikler ve zamanlayıcılar bırakılır. */
export function sseHandler(bus: Bus) {
  // Hono HEAD'i GET yoluyla çalıştırıp gövdeyi iptal etmeden atar: onAbort hiç gelmez, abonelikler sızardı.
  return (c: Context) => c.req.method === 'HEAD'
    ? c.body(null, 200, { 'Content-Type': 'text/event-stream' })
    : open(bus, c)
}

function open(bus: Bus, c: Context) {
  return streamSSE(c, async stream => {
    const send = (event: string, data: unknown) => { void stream.writeSSE({ event, data: JSON.stringify(data) }) }

    // price: sembol başına pencere başına en çok 1; aradaki tickerlar atılır, pencere sonunda en yenisi gider.
    const price = new Map<string, { lastSent: number; pending: Ticker | null; timer: ReturnType<typeof setTimeout> | null }>()
    const onTicker = (t: Ticker) => {
      let s = price.get(t.symbol)
      if (!s) price.set(t.symbol, (s = { lastSent: 0, pending: null, timer: null }))
      const wait = s.lastSent + PRICE_WINDOW_MS - Date.now()
      if (wait <= 0) {
        s.lastSent = Date.now()
        send('price', t)
        return
      }
      s.pending = t
      if (s.timer) return
      const st = s
      s.timer = setTimeout(() => {
        st.timer = null
        st.lastSent = Date.now()
        const p = st.pending
        st.pending = null
        if (p) send('price', p)
      }, wait)
    }

    const unsubs = [
      bus.on('ticker', onTicker),
      bus.on('candle1m:forming', p => send('candle', { symbol: p.symbol, candle: p.candle, closed: false })),
      bus.on('candle1m:stored', p => send('candle', { symbol: p.symbol, candle: p.candle, closed: true })),
      bus.on('levels:update', p => send('levels', p)),
      bus.on('stream:status', p => send('system', p)),
      bus.on('catchup:done', p => send('catchup', p)),
      bus.on('backfill:progress', p => send('backfill', p)),
      bus.on('signal:new', p => send('signal', p)),
      bus.on('signal:update', p => send('signalUpdate', p)),
    ]
    const heartbeat = setInterval(() => { void stream.writeSSE({ event: 'ping', data: '{}' }) }, HEARTBEAT_MS)

    await new Promise<void>(resolve => {
      stream.onAbort(() => {
        for (const u of unsubs) u()
        clearInterval(heartbeat)
        for (const s of price.values()) if (s.timer) clearTimeout(s.timer)
        resolve()
      })
    })
  })
}
