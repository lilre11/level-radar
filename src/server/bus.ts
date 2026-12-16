import type {
  Candle, FundingSample, Level, Liquidation, LevelsPayload, OiSample, StreamStatus, Ticker, TradeTick,
} from '../shared/types.ts'
import type { Signal, SignalUpdate } from '../shared/signals.ts'
import type { LevelAlert } from '../shared/alerts.ts'

export interface BusEvents {
  'candle1m:forming': { symbol: string; candle: Candle }
  'candle1m:closed': { symbol: string; candle: Candle; receivedAt: number }
  'candle1m:stored': { symbol: string; candle: Candle; live: boolean }
  'ticker': Ticker
  'oi': OiSample
  'funding': FundingSample
  'trade': TradeTick
  'liquidation': Liquidation
  'stream:status': StreamStatus
  'levels:update': LevelsPayload
  'level:touch': { symbol: string; level: Level; ts: number; price: number }
  'system:wake': { from: number; to: number }
  'backfill:progress': { symbol: string; doneMs: number; totalMs: number }
  /** After a successful catch-up and level recompute; the client reloads candles. */
  'catchup:done': { reason: string; candlesOnly: boolean; at: number }
  /** Every candidate (sent or not), after it is stored. */
  'signal:new': Signal
  'signal:update': { signal: Signal; update: SignalUpdate }
  /** Level touch alert, after it is stored (Telegram only sends new ones). */
  'alert:new': LevelAlert
  /** The alert's trade plan resolved (TP or SL), after it is stored; alert.outcome is set. */
  'alert:resolved': LevelAlert
}

type Listener<K extends keyof BusEvents> = (p: BusEvents[K]) => void

export class Bus {
  #listeners = new Map<keyof BusEvents, Set<Listener<never>>>()

  on<K extends keyof BusEvents>(k: K, fn: (p: BusEvents[K]) => void): () => void {
    let set = this.#listeners.get(k)
    if (!set) this.#listeners.set(k, (set = new Set()))
    set.add(fn as Listener<never>)
    return () => { set.delete(fn as Listener<never>) }
  }

  emit<K extends keyof BusEvents>(k: K, p: BusEvents[K]): void {
    for (const fn of [...(this.#listeners.get(k) ?? [])]) {
      try {
        (fn as Listener<K>)(p)
      } catch (err) {
        console.error('[bus] listener error', k, err)
      }
    }
  }
}
