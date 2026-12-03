import { useSyncExternalStore } from 'react'
import type { Candle, LevelsPayload, StreamStatus, Ticker } from '../shared/types.ts'
import { getSystem } from './api.ts'

export interface StreamState {
  prices: Record<string, Ticker>
  lastCandle: Record<string, { candle: Candle; closed: boolean }>
  levels: Record<string, LevelsPayload>
  streams: Record<string, StreamStatus>
  connected: boolean
}

// Uygulama başına tek EventSource: modül düzeyinde, React StrictMode çift bağlanmasından bağımsız.
let state: StreamState = { prices: {}, lastCandle: {}, levels: {}, streams: {}, connected: true }
const listeners = new Set<() => void>()
let source: EventSource | null = null
const RETRY_MS = 3000
const SILENCE_MS = 20_000

function set(patch: Partial<StreamState>): void {
  state = { ...state, ...patch }
  for (const l of listeners) l()
}

function parse<T>(e: MessageEvent): T { return JSON.parse(e.data as string) as T }

/** Akış durumları yalnızca değişimde yayınlanır; açılışta ve yeniden bağlanınca anlık görüntüyü /api/system'den al. */
function seedStreams(): void {
  getSystem()
    .then(sys => {
      const seeded = Object.fromEntries(sys.streams.map(s => [s.name, s]))
      set({ streams: { ...seeded, ...state.streams } })
    })
    .catch(() => { /* sunucu yoksa banner zaten gösterilir */ })
}

function connect(): void {
  const es = new EventSource('/api/stream')
  source = es
  // Vekil/ağ arkadan kopsa bile akışı açık tutabilir; fiyatlar sürekli aktığı için uzun sessizlik = ölü bağlantı.
  let watchdog: ReturnType<typeof setTimeout>
  const arm = () => {
    clearTimeout(watchdog)
    watchdog = setTimeout(() => { es.close(); connect() }, SILENCE_MS)
  }
  const on = (type: string, fn: (e: MessageEvent) => void) => es.addEventListener(type, e => {
    arm()
    set({ connected: true })
    fn(e as MessageEvent)
  })
  es.addEventListener('open', () => { arm(); if (!state.connected) seedStreams(); set({ connected: true }) })
  es.addEventListener('error', () => {
    set({ connected: false })
    // Tarayıcı yalnızca ağ kopmasında kendiliğinden yeniden bağlanır; sunucu/vekil HTTP hatası verirse akış kapanır.
    if (es.readyState === EventSource.CLOSED) {
      clearTimeout(watchdog)
      setTimeout(connect, RETRY_MS)
    }
  })
  on('price', e => {
    const t = parse<Ticker>(e)
    set({ prices: { ...state.prices, [t.symbol]: t } })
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
  seedStreams()
}

function subscribe(listener: () => void): () => void {
  if (!source) connect()
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useStream(): StreamState {
  return useSyncExternalStore(subscribe, () => state)
}
