import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Hono } from 'hono'
import { createApi } from './api/app.ts'
import { AlertEngine } from './alerts/engine.ts'
import { AlertOutcomeTracker } from './alerts/outcome.ts'
import { Bus } from './bus.ts'
import type { Config } from './config.ts'
import { openDb } from './db/db.ts'
import { kvGet, kvSet } from './db/kv.ts'
import { OkxFeed } from './feeds/okx/feed.ts'
import { OkxRest, fetchInstrument } from './feeds/okx/rest.ts'
import { ReconnectingSocket } from './feeds/socket.ts'
import { LevelEngine } from './levels/engine.ts'
import { HourlySync } from './levels/hourlySync.ts'
import { ProfileRebuilder } from './levels/profileRebuild.ts'
import { CandleIngest } from './market/ingest.ts'
import { Recorder } from './market/recorder.ts'
import { TelegramNotifier } from './notify/telegram.ts'
import type { BotLike } from './notify/telegram.ts'
import { SignalEngine } from './signals/engine.ts'
import { OutcomeTracker } from './signals/outcome.ts'
import { catchUp, startHeartbeat } from './system/catchup.ts'
import { Health } from './system/health.ts'
import { WakeDetector } from './system/wake.ts'
import type { InstrumentInfo } from '../shared/types.ts'

const ROOT = join(import.meta.dirname, '..', '..')
export const WEB_DIR = join(ROOT, 'dist', 'web')
const NOTICE_PATH = join(ROOT, 'licenses', 'lightweight-charts-NOTICE.txt')
const CONNECT_WAIT_MS = 10_000
const RETRY_START_MS = 5_000
const RETRY_MAX_MS = 60_000
/** While a catch-up that started within this time (or is running/queued) exists, a WS reconnect does not start a catch-up. */
const BLIP_QUIET_MS = 60_000
/** grammy's bot.stop() waits for the last getUpdates with no timeout (it can hang while offline): shutdown waits at most this long. */
const TELEGRAM_STOP_MS = 5_000

const nextRetryMs = (ms: number) => Math.min(ms * 2, RETRY_MAX_MS)
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))

export interface StartDeps {
  fetchFn?: typeof fetch
  WebSocketImpl?: typeof WebSocket
  now?: () => number
  initialDays?: number
  setIntervalFn?: typeof setInterval
  /** REST rate-limit / retry waits only. */
  sleep?: (ms: number) => Promise<void>
  /** A fake Telegram bot in tests (no network). */
  botFactory?: (token: string) => BotLike
}

export interface RunningApp {
  api: Hono
  /** Resolves after the first successful catch-up and level computation. */
  ready: Promise<void>
  stop: () => Promise<void>
}

function readLicenceNotice(): string {
  try {
    return readFileSync(NOTICE_PATH, 'utf8')
  } catch (err) {
    console.warn('[startup] Could not read the licence notice:', err)
    return ''
  }
}

/** The latest instrument info in kv; null if any symbol has no record. */
function cachedInstruments(db: DatabaseSync, symbols: string[]): InstrumentInfo[] | null {
  const cached = kvGet<InstrumentInfo[]>(db, 'instruments') ?? []
  const list = symbols.map(s => cached.find(i => i.instId === s))
  return list.every((i): i is InstrumentInfo => i !== undefined) ? list : null
}

/** Waits until both OKX sockets are connected or `ms` elapses. */
function waitForConnections(bus: Bus, feed: OkxFeed, ms: number): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer)
      off()
      resolve()
    }
    const off = bus.on('stream:status', () => { if (feed.statuses().every(s => s.connected)) done() })
    const timer = setTimeout(done, ms)
  })
}

/**
 * Wires up all modules (spec §8). Backfill continues in the background; on return the API can be served immediately
 * (on first start the System page shows the progress). A failed catch-up is retried with a 5 s → 60 s backoff.
 */
export async function startApp(cfg: Config, deps: StartDeps = {}): Promise<RunningApp> {
  const now = deps.now ?? Date.now
  if (cfg.dbPath !== ':memory:') mkdirSync(dirname(cfg.dbPath), { recursive: true })
  const db = openDb(cfg.dbPath)

  let stopped = false

  // The REST clock is the real clock: the rate-limit bucket refills in real time.
  const rest = new OkxRest({ fetchFn: deps.fetchFn, sleep: deps.sleep })

  /** Live instrument info; on success it is written to the kv 'instruments' cache. */
  const fetchInstruments = async (): Promise<InstrumentInfo[]> => {
    const list: InstrumentInfo[] = []
    for (const symbol of cfg.symbols) list.push(await fetchInstrument(rest, symbol))
    kvSet(db, 'instruments', list)
    return list
  }
  const unreachable = (err: unknown, ms: number) =>
    console.error(`[startup] OKX is unreachable, retrying in ${ms / 1000} s: ${errText(err)}`)

  let instrumentsTimer: ReturnType<typeof setTimeout> | null = null
  /** Waits `ms` and retries; the wait doubles on every failure (at most 60 s). stop() clears the pending timer. */
  const retryInstruments = async (ms: number): Promise<InstrumentInfo[]> => {
    for (;;) {
      await new Promise<void>(r => { instrumentsTimer = setTimeout(r, ms) })
      instrumentsTimer = null
      try {
        return await fetchInstruments()
      } catch (err) {
        if (stopped) throw err
        ms = nextRetryMs(ms)
        unreachable(err, ms)
      }
    }
  }

  let instruments: InstrumentInfo[]
  try {
    instruments = await fetchInstruments()
  } catch (err) {
    unreachable(err, RETRY_START_MS)
    const cached = cachedInstruments(db, cfg.symbols)
    if (cached) {
      // Offline start: begin immediately with the stored info; the live info only refreshes the cache in the background.
      console.warn('[startup] Starting with the stored instrument info')
      instruments = cached
      retryInstruments(RETRY_START_MS).catch(() => {})
    } else {
      instruments = await retryInstruments(RETRY_START_MS)
    }
  }

  const bus = new Bus()
  const recorder = new Recorder({ bus, db, now })
  recorder.start()
  const ingest = new CandleIngest({ bus, db, recorder, now })
  ingest.start()
  ingest.hold() // live closes stay buffered until the catch-up finishes
  const feed = new OkxFeed({
    bus, instruments, now,
    socketFactory: o => new ReconnectingSocket({ ...o, WebSocketImpl: deps.WebSocketImpl }),
  })
  const engine = new LevelEngine({ db, bus, instruments, now })
  // Profiles of closed days from 1 s candles, in the background; same `rest`: the history-candles bucket is shared with the catch-up.
  const profiles = new ProfileRebuilder({ db, bus, rest, engine, instruments, now })
  // 1H candles (from 2020) and deep levels: in the background; same `rest` instance.
  const hourly = new HourlySync({ db, bus, rest, engine, instruments, now })
  const signals = new SignalEngine({ db, bus, instruments, levels: engine, now })
  const alerts = new AlertEngine({ db, bus, instruments, levels: engine })
  const alertOutcomes = new AlertOutcomeTracker({ db, bus })
  const outcomes = new OutcomeTracker({ db, bus, rest, now })
  const telegram = new TelegramNotifier({
    db, bus, instruments, token: cfg.telegramToken, chatId: cfg.telegramChatId, botFactory: deps.botFactory, now,
  })
  const health = new Health({
    bus, db, dbPath: cfg.dbPath, feedStatuses: () => feed.statuses(), symbols: cfg.symbols,
    licenceNotice: readLicenceNotice(), telegramStatus: () => telegram.status, profileStatus: () => profiles.status(), now,
  })
  // Silently off if there is no token; a bot error (e.g. 401) does not stop the app, "Error" shows on the System page.
  telegram.start().catch(err => console.error(`[telegram] failed to start: ${err instanceof Error ? err.name : 'unknown error'}`))

  let engineStarted = false
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryMs = RETRY_START_MS
  let pendingCatchUps = 0 // running or waiting in the queue
  let lastCatchUpAt: number | null = null
  let markReady!: () => void
  const ready = new Promise<void>(r => { markReady = r })

  /** Turns a synchronous throw into a rejected promise; gap rows are written at call time. */
  const callCatchUp = (reason: string, offlineFrom?: number, candlesOnly = false): Promise<void> => {
    console.log(`[startup] Catch-up starting (${reason})`)
    lastCatchUpAt = now()
    pendingCatchUps++
    let p: Promise<void>
    try {
      p = catchUp({ rest, db, bus, ingest, instruments, now, initialDays: deps.initialDays, offlineFrom, candlesOnly })
    } catch (err) {
      p = Promise.reject(err)
    }
    const settled = () => { pendingCatchUps-- }
    p.then(settled, settled)
    return p
  }

  const scheduleRetry = () => {
    if (retryTimer !== null) return
    console.error(`[startup] retrying in ${retryMs / 1000} s`)
    retryTimer = setTimeout(() => {
      retryTimer = null
      sync('retry', now()) // zero length: gaps are written only at startup and on wake
    }, retryMs)
    retryMs = nextRetryMs(retryMs)
  }

  const follow = (p: Promise<void>, reason: string, candlesOnly: boolean) => {
    p.then(() => {
      if (stopped) return
      engine.init() // profiles (new ones if the day boundary passed) + recompute for every symbol
      if (!engineStarted) {
        engine.start()
        // Signals start after the first successful catch-up and level computation: the CRT mother candles are built from stored candles.
        signals.warmUp()
        signals.start()
        alerts.start() // level touch alerts: after the catch-up and level computation
        alertOutcomes.start() // outcomes of the alert plans; also scans candles that formed while the app was off at startup
        // The tracker subscribes to catchup:done itself (resolveAll); it starts before the first event below so that open
        // signals left over from the previous run get resolved at startup.
        outcomes.start()
        // catchup:done and the day close (the live 00:05 candle) start a pass; the first event below opens the first pass. It waits for nothing.
        profiles.start()
        hourly.start() // 1H sync on catchup:done and at +2 min past every hour; the first event below opens the first pass
        engineStarted = true
      }
      bus.emit('catchup:done', { reason, candlesOnly, at: now() }) // minutes filled by REST: the chart reloads candles
      retryMs = RETRY_START_MS
      markReady()
      flushMissedBlip()
    }).catch(err => {
      if (stopped) return
      console.error('[startup] Catch-up failed:', err)
      scheduleRetry()
    })
  }

  /** Later catch-ups (retry, wake, WS drop): lastAlive is refreshed right after the call. */
  const sync = (reason: string, offlineFrom?: number, candlesOnly = false) => {
    if (stopped) return
    const p = callCatchUp(reason, offlineFrom, candlesOnly)
    kvSet(db, 'lastAlive', now())
    follow(p, reason, candlesOnly)
  }

  // okx:business dropped while connected and came back → catch up the missed minutes. If a catch-up is running/pending or
  // started within the last 60 s (e.g. feed.reconnect on wake), no full catch-up is started; the missed minutes are filled
  // once, with candles only, when that catch-up finishes successfully or when 60 s have elapsed.
  const busy = () => pendingCatchUps > 0 || retryTimer !== null
  let blipArmed = false // off until the startup catch-up is called: that catch-up covers any pending drops
  let blipMissed = false
  let blipTimer: ReturnType<typeof setTimeout> | null = null

  function flushMissedBlip(): void {
    if (!blipMissed || stopped || busy()) return // if busy, the finish (success) calls it again
    blipMissed = false
    if (blipTimer !== null) clearTimeout(blipTimer)
    blipTimer = null
    sync('connection, candles only', now(), true)
  }

  const onBusinessReconnect = () => {
    const quietLeft = lastCatchUpAt === null ? 0 : lastCatchUpAt + BLIP_QUIET_MS - now()
    if (!busy() && quietLeft <= 0) {
      sync('connection', now())
      return
    }
    blipMissed = true
    if (!busy() && blipTimer === null) {
      blipTimer = setTimeout(() => {
        blipTimer = null
        flushMissedBlip()
      }, quietLeft)
    }
  }

  let bizSeen = false
  let bizUp = false
  const offStatus = bus.on('stream:status', s => {
    if (s.name !== 'okx:business') return
    if (s.connected && !bizUp && bizSeen && blipArmed) onBusinessReconnect()
    if (s.connected) bizSeen = true
    bizUp = s.connected
  })

  feed.start()
  await waitForConnections(bus, feed, CONNECT_WAIT_MS)

  health.start() // so backfill progress is visible from the first catch-up
  const first = callCatchUp('startup')
  const stopHeartbeat = startHeartbeat(db, now, deps.setIntervalFn) // immediately: the next start sees an up-to-date lastAlive
  blipArmed = true
  follow(first, 'startup', false)

  const wake = new WakeDetector({ now, setIntervalFn: deps.setIntervalFn })
  wake.start((from, to) => {
    console.log(`[startup] Wake detected: ${Math.round((to - from) / 1000)} s`)
    bus.emit('system:wake', { from, to })
    feed.reconnect()
    sync('wake', from)
  })

  const api = createApi({
    db, bus, engine, health, instruments, allowedHosts: cfg.allowedHosts,
    staticDir: existsSync(WEB_DIR) ? WEB_DIR : undefined,
  })

  /** Stops the bot; if it hangs, gives up after TELEGRAM_STOP_MS (main.ts then exits the process explicitly). */
  const stopTelegram = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<void>(r => { timer = setTimeout(r, TELEGRAM_STOP_MS) })
    const done = telegram.stop().catch(err => {
      console.error(`[telegram] failed to stop: ${err instanceof Error ? err.name : 'unknown error'}`)
    })
    try {
      await Promise.race([done, timeout])
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  return {
    api,
    ready,
    stop: async () => {
      if (stopped) return
      stopped = true
      wake.stop()
      stopHeartbeat()
      if (retryTimer !== null) clearTimeout(retryTimer)
      retryTimer = null
      if (instrumentsTimer !== null) clearTimeout(instrumentsTimer)
      instrumentsTimer = null
      if (blipTimer !== null) clearTimeout(blipTimer)
      blipTimer = null
      offStatus()
      signals.stop()
      alerts.stop()
      alertOutcomes.stop()
      outcomes.stop()
      feed.stop()
      engine.stop()
      profiles.stop() // an ongoing fetch is cut off at the next page; does not touch the DB
      hourly.stop() // an ongoing pagination is cut off at the next page; no flag is set
      await stopTelegram()
      db.close()
    },
  }
}
