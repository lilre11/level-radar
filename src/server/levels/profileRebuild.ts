import type { DatabaseSync } from 'node:sqlite'
import type { Candle, InstrumentInfo } from '../../shared/types.ts'
import { DAY, HOUR, MIN, tfStart } from '../../shared/time.ts'
import type { Bus } from '../bus.ts'
import { getCandles } from '../db/candles.ts'
import { countDailyProfilesBySource, listDaily1mProfiles } from '../db/levels.ts'
import type { OkxRest } from '../feeds/okx/rest.ts'
import { fetchSeconds } from '../feeds/okx/seconds.ts'
import { profileFromSeconds } from '../market/profile.ts'
import type { LevelEngine } from './engine.ts'

/** OKX keeps 1 s candles for ~3 months (spec §6.1); older days are never requested and stay 1m. */
export const RETENTION_1S_DAYS = 80
/** Wait this many minutes after the live day close: time for the last seconds to be confirmed at OKX. */
export const DAY_CLOSE_DELAY_MIN = 5
/** A symbol-day whose coverage check failed is not retried for this long. */
const RETRY_AFTER_MS = HOUR
/** The 1 s total volume must be at least this ratio of the day's 1m total volume (more is accepted). */
const MIN_VOL_RATIO = 0.99

export interface ProfileRebuildStatus { done: number; pending: number; running: boolean; lastError: string | null }

interface Deps {
  db: DatabaseSync
  bus: Bus
  /** The instance in startApp: the history-candles rate-limit bucket is shared with the catch-up. */
  rest: OkxRest
  engine: LevelEngine
  instruments: InstrumentInfo[]
  now?: () => number
}

class Stopped extends Error {}

const day = (ts: number) => new Date(ts).toISOString().slice(0, 10)
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))
const sumVol = (cs: Candle[]) => cs.reduce((s, k) => s + k.volCoin, 0)

/**
 * Rebuilds the daily profile of closed UTC days from OKX 1 s candles (user decision 2026-12-04).
 * In the background, sequentially, newest day first; after all seconds of a symbol-day are fetched it is written in a single synchronous block.
 */
export class ProfileRebuilder {
  private readonly d: Deps
  private readonly now: () => number
  private readonly retryAfter = new Map<string, number>()
  private unsubs: Array<() => void> = []
  private current: Promise<void> | null = null
  private again = false
  private stopped = false
  private lastError: string | null = null

  constructor(d: Deps) {
    this.d = d
    this.now = d.now ?? Date.now
  }

  start(): void {
    this.unsubs = [
      this.d.bus.on('catchup:done', () => { void this.trigger() }),
      this.d.bus.on('candle1m:stored', ({ candle, live }) => {
        if (live && candle.ts === tfStart(candle.ts, '1d') + DAY_CLOSE_DELAY_MIN * MIN) void this.trigger()
      }),
    ]
  }

  stop(): void {
    this.stopped = true
    for (const u of this.unsubs) u()
    this.unsubs = []
  }

  /** Single flight: if a round is running, one more round is flagged and the running promise is returned. The promise never rejects. */
  trigger(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    this.again = true
    this.current ??= this.loop()
    return this.current
  }

  status(): ProfileRebuildStatus {
    const { since, until } = this.window()
    const n = countDailyProfilesBySource(this.d.db, since, until)
    return { done: n['1s'] ?? 0, pending: n['1m'] ?? 0, running: this.current !== null, lastError: this.lastError }
  }

  /**
   * Candidate days: [oldest, newest] session start. A day becomes eligible DAY_CLOSE_DELAY_MIN minutes after its close:
   * a catchup:done right after midnight does not try the day early (before the last seconds are confirmed); if it did, coverage
   * would fail and the 1-hour wait would also waste the 00:05 trigger.
   */
  private window(): { since: number; until: number } {
    const now = this.now()
    const maxAge = this.d.engine.settings().npoc.maxAgeDays.D
    return {
      since: Math.max(now - maxAge * DAY, now - RETENTION_1S_DAYS * DAY),
      until: now - DAY - DAY_CLOSE_DELAY_MIN * MIN,
    }
  }

  /** Next symbol-day: newest day, instruments order within a day; those in the 1 h wait are skipped. */
  private next(): { symbol: string; sessionStart: number; rowSize: number; poc: number } | undefined {
    const { since, until } = this.window()
    const now = this.now()
    const order = new Map(this.d.instruments.map((inst, i) => [inst.instId, i]))
    return listDaily1mProfiles(this.d.db, since, until)
      .filter(r => order.has(r.symbol) && now >= (this.retryAfter.get(`${r.symbol}:${r.sessionStart}`) ?? 0))
      .sort((a, b) => b.sessionStart - a.sessionStart || order.get(a.symbol)! - order.get(b.symbol)!)[0]
  }

  private async loop(): Promise<void> {
    try {
      while (this.again && !this.stopped) {
        this.again = false
        await this.round()
      }
    } catch (err) {
      if (this.stopped) return // the error of a stopped round is not logged
      this.lastError = errText(err)
      console.error(`[profile] 1 s profile rebuild stopped: ${this.lastError}`)
      // OKX is most likely unreachable: the round ends, rows stay unchanged; the next trigger retries.
    } finally {
      this.current = null // in the same step as the last `again` check: an interleaving trigger starts a new round
    }
  }

  /**
   * After every symbol-day the list is re-read: while a long round (e.g. the first 30-day setup) runs, a newly closed day
   * moves to the front of the queue. A finished day becomes '1s', one whose coverage fails enters the 1 h wait → the loop ends.
   */
  private async round(): Promise<void> {
    for (;;) {
      if (this.stopped) return
      const row = this.next()
      if (row === undefined) return
      const key = `${row.symbol}:${row.sessionStart}`
      const start = row.sessionStart
      const end = start + DAY
      let seconds: Candle[]
      try {
        seconds = await fetchSeconds(this.d.rest, row.symbol, start, end, () => { if (this.stopped) throw new Stopped() })
      } catch (err) {
        if (this.stopped) return
        throw err
      }
      if (this.stopped) return // startApp.stop() closes the DB

      // Everything after this is a single synchronous block: live onForming cannot interleave.
      const minuteVol = sumVol(getCandles(this.d.db, row.symbol, start, end))
      const prof = profileFromSeconds(seconds, row.rowSize)
      const miss = seconds.length === 0 ? 'no seconds'
        : seconds[0]!.ts >= start + MIN ? 'first minute missing'
          : seconds.at(-1)!.ts < end - MIN ? 'last minute missing'
            : sumVol(seconds) < MIN_VOL_RATIO * minuteVol ? `volume ${(sumVol(seconds) / minuteVol).toFixed(4)} × 1m`
              : prof === null ? 'profile could not be built'
                : null
      if (miss !== null || prof === null) {
        console.warn(`[profile] ${row.symbol} ${day(start)} 1 s coverage incomplete (${miss}); staying 1m, will retry in 1 h`)
        this.retryAfter.set(key, this.now() + RETRY_AFTER_MS)
        continue
      }
      this.d.engine.trackerFor(row.symbol).applySecondsProfile(start, prof)
      this.d.engine.recompute(row.symbol)
      this.retryAfter.delete(key)
      this.lastError = null
      console.log(`[profile] ${row.symbol} ${day(start)} 1 s: POC ${row.poc} → ${prof.poc} (${Math.round(Math.abs(prof.poc - row.poc) / row.rowSize)} rows)`)
    }
  }
}
