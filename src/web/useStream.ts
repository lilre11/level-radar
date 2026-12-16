import { useSyncExternalStore } from 'react'
import type { Signal, SignalUpdate } from '../shared/signals.ts'
import type { Candle, LevelsPayload, StreamStatus, Ticker } from '../shared/types.ts'
import { getSystem } from './api.ts'
import type { SignalEvent } from './signalFormat.ts'
import type { BackfillProgress } from './topStatus.ts'

export interface StreamState {
  prices: Record<string, Ticker>
  /** Per symbol, when the last price was received (client clock). */
  priceAt: Record<string, number>
  lastCandle: Record<string, { candle: Candle; closed: boolean }>
  levels: Record<string, LevelsPayload>
  streams: Record<string, StreamStatus>
  backfill: Record<string, BackfillProgress>
  /** Telegram layer status (/api/system); null if not read yet. */
  telegram: string | null
  /** Increments on every successful catch-up on the server; the chart reloads candles. */
  catchupSeq: number
  connected: boolean
}

// One EventSource per app: at module level, independent of React StrictMode's double connect.
let state: StreamState = { prices: {}, priceAt: {}, lastCandle: {}, levels: {}, streams: {}, backfill: {}, telegram: null, catchupSeq: 0, connected: true }
const listeners = new Set<() => void>()
let source: EventSource | null = null
const RETRY_MS = 3000
const SILENCE_MS = 35_000
/** There is no event for the Telegram status: /api/system is re-read at this interval. */
const TELEGRAM_POLL_MS = 30_000

// Signal events must be delivered losslessly (held as state, only the last of consecutive ones would remain): a listener set.
const signalListeners = new Set<(e: SignalEvent) => void>()

/** Subscribe to the `signal` and `signalUpdate` SSE events; the returned function unsubscribes. */
export function onSignalEvent(fn: (e: SignalEvent) => void): () => void {
  signalListeners.add(fn)
  return () => { signalListeners.delete(fn) }
}

function emitSignal(e: SignalEvent): void {
  for (const l of signalListeners) l(e)
}

function set(patch: Partial<StreamState>): void {
  state = { ...state, ...patch }
  for (const l of listeners) l()
}

function parse<T>(e: MessageEvent): T { return JSON.parse(e.data as string) as T }

/** The snapshot overrides the previous local state; entries that arrived by event while the request was in flight are kept. */
function overlay<T>(seeded: Record<string, T>, before: Record<string, T>, now: Record<string, T>): Record<string, T> {
  return { ...seeded, ...Object.fromEntries(Object.entries(now).filter(([k, v]) => before[k] !== v)) }
}

/** Stream statuses and backfill are published only on change; on startup and on reconnect take the snapshot from /api/system. */
function seedFromSystem(): void {
  const before = { streams: state.streams, backfill: state.backfill }
  getSystem()
    .then(sys => {
      set({
        streams: overlay(Object.fromEntries(sys.streams.map(s => [s.name, s])), before.streams, state.streams),
        backfill: overlay(Object.fromEntries(sys.backfill.map(b => [b.symbol, b])), before.backfill, state.backfill),
        telegram: sys.telegram,
      })
    })
    .catch(() => { /* if there is no server, the banner is already shown */ })
}

function connect(): void {
  const es = new EventSource('/api/stream')
  source = es
  // A proxy/network can keep the stream open even if the back end drops; the server sends a `ping` event every 15 s, 35 s of silence = dead connection.
  let watchdog: ReturnType<typeof setTimeout>
  const arm = () => {
    clearTimeout(watchdog)
    watchdog = setTimeout(() => { es.close(); set({ connected: false }); connect() }, SILENCE_MS)
  }
  const on = (type: string, fn: (e: MessageEvent) => void) => es.addEventListener(type, e => {
    arm()
    set({ connected: true })
    fn(e as MessageEvent)
  })
  // A `catchup` event may have been missed while disconnected: on reconnect the candles are refreshed too. If a catch-up is
  // running at that moment, its `catchup` event at the end refreshes once more.
  es.addEventListener('open', () => {
    arm()
    if (!state.connected) { seedFromSystem(); set({ catchupSeq: state.catchupSeq + 1 }) }
    set({ connected: true })
  })
  es.addEventListener('error', () => {
    set({ connected: false })
    // The browser reconnects by itself only on a network drop; if the server/proxy returns an HTTP error the stream closes.
    if (es.readyState === EventSource.CLOSED) {
      clearTimeout(watchdog)
      setTimeout(connect, RETRY_MS)
    }
  })
  es.addEventListener('ping', arm)
  on('price', e => {
    const t = parse<Ticker>(e)
    set({ prices: { ...state.prices, [t.symbol]: t }, priceAt: { ...state.priceAt, [t.symbol]: Date.now() } })
  })
  on('candle', e => {
    const p = parse<{ symbol: string; candle: Candle; closed: boolean }>(e)
    set({ lastCandle: { ...state.lastCandle, [p.symbol]: { candle: p.candle, closed: p.closed } } })
  })
  on('levels', e => {
    const p = parse<LevelsPayload>(e)
    set({ levels: { ...state.levels, [p.symbol]: p } })
  })
  on('system', e => {
    const s = parse<StreamStatus>(e)
    set({ streams: { ...state.streams, [s.name]: s } })
  })
  on('backfill', e => {
    const b = parse<BackfillProgress>(e)
    set({ backfill: { ...state.backfill, [b.symbol]: b } })
  })
  on('catchup', () => set({ catchupSeq: state.catchupSeq + 1 }))
  on('signal', e => emitSignal({ kind: 'new', signal: parse<Signal>(e) }))
  on('signalUpdate', e => {
    const p = parse<{ signal: Signal; update: SignalUpdate }>(e)
    emitSignal({ kind: 'update', signal: p.signal, update: p.update })
  })
  seedFromSystem()
}

function subscribe(listener: () => void): () => void {
  if (!source) {
    connect()
    setInterval(() => { if (document.visibilityState === 'visible') seedFromSystem() }, TELEGRAM_POLL_MS)
  }
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useStream(): StreamState {
  return useSyncExternalStore(subscribe, () => state)
}
