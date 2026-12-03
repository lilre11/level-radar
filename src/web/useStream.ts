import { useSyncExternalStore } from 'react'
import type { Candle, LevelsPayload, StreamStatus, Ticker } from '../shared/types.ts'
import { getSystem } from './api.ts'
import type { BackfillProgress } from './topStatus.ts'

export interface StreamState {
  prices: Record<string, Ticker>
  /** Sembol başına son fiyatın alındığı an (istemci saati). */
  priceAt: Record<string, number>
  lastCandle: Record<string, { candle: Candle; closed: boolean }>
  levels: Record<string, LevelsPayload>
  streams: Record<string, StreamStatus>
  backfill: Record<string, BackfillProgress>
  /** Sunucudaki her başarılı yakalamada artar; grafik mumları yeniden yükler. */
  catchupSeq: number
  connected: boolean
}

// Uygulama başına tek EventSource: modül düzeyinde, React StrictMode çift bağlanmasından bağımsız.
let state: StreamState = { prices: {}, priceAt: {}, lastCandle: {}, levels: {}, streams: {}, backfill: {}, catchupSeq: 0, connected: true }
const listeners = new Set<() => void>()
let source: EventSource | null = null
const RETRY_MS = 3000
const SILENCE_MS = 35_000

function set(patch: Partial<StreamState>): void {
  state = { ...state, ...patch }
  for (const l of listeners) l()
}

function parse<T>(e: MessageEvent): T { return JSON.parse(e.data as string) as T }

/** Anlık görüntü önceki yerel durumu ezer; istek sürerken olayla gelen girdiler korunur. */
function overlay<T>(seeded: Record<string, T>, before: Record<string, T>, now: Record<string, T>): Record<string, T> {
  return { ...seeded, ...Object.fromEntries(Object.entries(now).filter(([k, v]) => before[k] !== v)) }
}

/** Akış durumları ve geri doldurma yalnızca değişimde yayınlanır; açılışta ve yeniden bağlanınca anlık görüntüyü /api/system'den al. */
function seedFromSystem(): void {
  const before = { streams: state.streams, backfill: state.backfill }
  getSystem()
    .then(sys => {
      set({
        streams: overlay(Object.fromEntries(sys.streams.map(s => [s.name, s])), before.streams, state.streams),
        backfill: overlay(Object.fromEntries(sys.backfill.map(b => [b.symbol, b])), before.backfill, state.backfill),
      })
    })
    .catch(() => { /* sunucu yoksa banner zaten gösterilir */ })
}

function connect(): void {
  const es = new EventSource('/api/stream')
  source = es
  // Vekil/ağ arkadan kopsa bile akışı açık tutabilir; sunucu 15 sn'de bir `ping` olayı yollar, 35 sn sessizlik = ölü bağlantı.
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
  // Kopukken kaçan bir `catchup` olayı olabilir: yeniden bağlanınca mumlar da yenilenir. O an süren bir yakalama varsa
  // bitişindeki `catchup` olayı bir kez daha yeniler.
  es.addEventListener('open', () => {
    arm()
    if (!state.connected) { seedFromSystem(); set({ catchupSeq: state.catchupSeq + 1 }) }
    set({ connected: true })
  })
  es.addEventListener('error', () => {
    set({ connected: false })
    // Tarayıcı yalnızca ağ kopmasında kendiliğinden yeniden bağlanır; sunucu/vekil HTTP hatası verirse akış kapanır.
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
  seedFromSystem()
}

function subscribe(listener: () => void): () => void {
  if (!source) connect()
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useStream(): StreamState {
  return useSyncExternalStore(subscribe, () => state)
}
