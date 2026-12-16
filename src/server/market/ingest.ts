import type { DatabaseSync } from 'node:sqlite'
import type { Bus } from '../bus.ts'
import { upsertCandles } from '../db/candles.ts'
import { MIN, tfEnd } from '../../shared/time.ts'
import type { Candle } from '../../shared/types.ts'
import type { Recorder } from './recorder.ts'

const LIVE_MAX_AGE_MS = 60_000

/**
 * Writes live candle closes to the DB. While a backfill runs under `hold()`, closes are buffered
 * and `release()` writes them in ts order. Taker data is merged on arrival (the recorder keeps 10 min).
 */
export class CandleIngest {
  private readonly bus: Bus
  private readonly db: DatabaseSync
  private readonly recorder: Recorder
  private readonly now: () => number
  private held = false
  private buffer: Array<{ symbol: string; candle: Candle }> = []

  constructor(d: { bus: Bus; db: DatabaseSync; recorder: Recorder; now?: () => number }) {
    this.bus = d.bus
    this.db = d.db
    this.recorder = d.recorder
    this.now = d.now ?? Date.now
  }

  start(): void {
    this.bus.on('candle1m:closed', ({ symbol, candle }) => {
      const candleWithTaker = { ...candle, ...this.recorder.takerFor(symbol, candle.ts) }
      if (this.held) {
        this.buffer.push({ symbol, candle: candleWithTaker })
        return
      }
      this.store(symbol, candleWithTaker, this.now() - tfEnd(candle.ts, '1m') <= LIVE_MAX_AGE_MS)
    })
  }

  hold(): void {
    this.held = true
  }

  release(): void {
    this.held = false
    const pending = this.buffer.sort((a, b) => a.candle.ts - b.candle.ts)
    this.buffer = []
    for (const { symbol, candle } of pending) this.store(symbol, candle, false)
  }

  private store(symbol: string, candle: Candle, live: boolean): void {
    upsertCandles(this.db, symbol, [candle])
    this.bus.emit('candle1m:stored', { symbol, candle, live })
  }
}
