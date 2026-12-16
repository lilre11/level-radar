import type { DatabaseSync } from 'node:sqlite'
import type { InstrumentInfo } from '../../shared/types.ts'
import { HOUR, MIN, tfStart } from '../../shared/time.ts'
import type { Bus } from '../bus.ts'
import { kvGet } from '../db/kv.ts'
import { syncHourly } from '../feeds/okx/hourly.ts'
import type { OkxRest } from '../feeds/okx/rest.ts'
import { deepReadyKey } from './deep.ts'
import type { LevelEngine } from './engine.ts'

/** The hourly round starts this long after the top of the hour (so OKX confirms the closed hour). */
export const HOURLY_DELAY_MIN = 2
/** If a not-yet-ready symbol's round failed or ended incomplete, a one-off new round after this many min. */
export const RETRY_MIN = 5
/** Fewer candles than this added to a ready store (an ordinary hourly round) are not logged. */
const QUIET_ADDED = 24

interface Deps {
  db: DatabaseSync
  bus: Bus
  /** The instance in startApp: the history-candles rate-limit bucket is shared with other services. */
  rest: OkxRest
  engine: LevelEngine
  instruments: InstrumentInfo[]
  now?: () => number
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * Syncs the 1H candle store with OKX and refreshes the deep levels: on every `catchup:done` and
 * HOURLY_DELAY_MIN min after every top of the hour. A trigger that arrives while a round is running is dropped (left to the next one). If the sync of a symbol that is not ready
 * fails or does not complete, one more one-off round is opened after RETRY_MIN min.
 */
export class HourlySync {
  private readonly d: Deps
  private readonly now: () => number
  private unsub: (() => void) | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private current: Promise<void> | null = null
  private stopped = false

  constructor(d: Deps) {
    this.d = d
    this.now = d.now ?? Date.now
  }

  start(): void {
    this.unsub = this.d.bus.on('catchup:done', () => { this.trigger() })
    this.schedule()
  }

  stop(): void {
    this.stopped = true
    this.unsub?.()
    this.unsub = null
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  /** Sets a timer for the next top of the hour + HOURLY_DELAY_MIN min. */
  private schedule(): void {
    const now = this.now()
    let at = tfStart(now, '1h') + HOURLY_DELAY_MIN * MIN
    if (at <= now) at += HOUR
    this.timer = setTimeout(() => {
      this.timer = null
      this.trigger()
      this.schedule()
    }, at - now)
  }

  private trigger(): void {
    if (this.stopped || this.current !== null) return
    this.current = this.round().finally(() => { this.current = null })
  }

  /** Syncs the symbols in order, then refreshes the deep levels. One symbol's error does not stop the next. */
  private async round(): Promise<void> {
    let retry = false
    for (const { instId } of this.d.instruments) {
      if (this.stopped) return
      let r: { added: number; complete: boolean } | null = null
      try {
        r = await syncHourly(this.d.rest, this.d.db, instId, this.now(), () => this.stopped)
      } catch (err) {
        if (this.stopped) return
        console.error(`[deep] ${instId} 1H sync failed, will retry on the next trigger: ${errText(err)}`)
      }
      if (this.stopped) return // startApp.stop() closes the DB
      if (r?.complete !== true && kvGet<boolean>(this.d.db, deepReadyKey(instId)) !== true) retry = true
      if (r === null) continue
      if (r.added > 0 && (!r.complete || r.added > QUIET_ADDED)) {
        console.log(`[deep] ${instId} 1H: ${r.added} candles added${r.complete ? '' : ' (history not complete yet)'}`)
      }
      try {
        this.d.engine.refreshDeep(instId)
      } catch (err) {
        console.error(`[deep] ${instId} deep levels could not be refreshed: ${errText(err)}`)
      }
    }
    if (retry && !this.stopped && this.retryTimer === null) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null
        this.trigger()
      }, RETRY_MIN * MIN)
    }
  }
}
