import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MockInstance } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../../src/server/config.ts'
import type { Config } from '../../src/server/config.ts'
import { openDb } from '../../src/server/db/db.ts'
import { kvGet, kvSet } from '../../src/server/db/kv.ts'
import { addManualLevel } from '../../src/server/db/levels.ts'
import { getCandles } from '../../src/server/db/candles.ts'
import { insertSignal } from '../../src/server/db/signals.ts'
import type { BotLike } from '../../src/server/notify/telegram.ts'
import { startApp } from '../../src/server/startup.ts'
import { DAY, HOUR, MIN, tfStart } from '../../src/shared/time.ts'
import type { Candle, GapRow, InstrumentInfo, LevelsPayload } from '../../src/shared/types.ts'
import type { Signal } from '../../src/shared/signals.ts'
import type { SystemStatus } from '../../src/server/system/health.ts'
import { fakeOkxFetch } from '../helpers/fakeOkx.ts'
import { deepReadyKey } from '../../src/server/levels/deep.ts'
import { seededCandles } from '../helpers/candles.ts'

const BTC = 'BTC-USDT-SWAP'
const ETH = 'ETH-USDT-SWAP'
const INSTRUMENTS: InstrumentInfo[] = [
  { instId: BTC, ctVal: 0.01, tickSz: 0.1, lotSz: 0.01 },
  { instId: ETH, ctVal: 0.1, tickSz: 0.01, lotSz: 0.01 },
]
const NOW0 = Date.UTC(2026, 0, 12, 0, 40, 30)
const PUBLIC_URL = 'wss://ws.okx.com/ws/v5/public'
const BUSINESS_URL = 'wss://ws.okx.com/ws/v5/business'
const HISTORY = '/api/v5/market/history-candles'
const FUNDING = '/api/v5/public/funding-rate-history'
const INSTRUMENTS_PATH = '/api/v5/public/instruments'
const realSetTimeout = globalThis.setTimeout

/** A fake WebSocket that connects immediately; answers ping with pong; the test can drive messages and closes. */
class FakeWs {
  static all: FakeWs[] = []
  readonly url: string
  readyState = 0
  sent: string[] = []
  onopen: ((e: unknown) => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e: unknown) => void) | null = null
  onerror: ((e: unknown) => void) | null = null

  /** Sockets on these URLs do not open on their own; the test opens them with `open()`. */
  static held = new Set<string>()

  constructor(url: string) {
    this.url = url
    FakeWs.all.push(this)
    if (!FakeWs.held.has(url)) queueMicrotask(() => this.open())
  }

  open() {
    if (this.readyState !== 0) return
    this.readyState = 1
    this.onopen?.({})
  }

  send(text: string) {
    this.sent.push(text)
    if (text === 'ping') queueMicrotask(() => this.onmessage?.({ data: 'pong' }))
  }
  close() { this.readyState = 3 }
  serverMessage(data: string) { this.onmessage?.({ data }) }
  serverClose() { this.readyState = 3; this.onclose?.({}) }

  static count(url: string) { return FakeWs.all.filter(w => w.url === url).length }
  static latest(url: string) { return FakeWs.all.filter(w => w.url === url).at(-1)! }
}

let dir: string
let logs: MockInstance<typeof console.log>

beforeEach(() => {
  FakeWs.all = []
  FakeWs.held.clear()
  dir = mkdtempSync(join(tmpdir(), 'radar-startup-'))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  logs = vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

/** The reasons of the catch-ups that were started, in order (startApp writes one line per catch-up). */
const reasons = () => logs.mock.calls.map(c => String(c[0]))
  .map(s => /Catch-up starting \((.*)\)$/.exec(s)?.[1]).filter((r): r is string => r !== undefined)
const CANDLES_ONLY = 'connection, candles only'

function setup(opts: {
  fakeOpts?: Parameters<typeof fakeOkxFetch>[1]; initialDays?: number; wrap?: (f: typeof fetch) => typeof fetch
  /** Modifies the exchange data before startup. */
  mutate?: (store: Map<string, Candle[]>) => void
  cfg?: Partial<Config>
  botFactory?: (token: string) => BotLike
} = {}) {
  const clock = { t: NOW0 }
  const from = tfStart(NOW0 - 2 * DAY, '1d')
  const minutes = (NOW0 - from) / MIN + 30 // the minutes after the wake are on the exchange too
  const store = new Map<string, Candle[]>([[BTC, seededCandles(from, minutes, 1)], [ETH, seededCandles(from, minutes, 2)]])
  opts.mutate?.(store)
  // Every catch-up rewrites the same OI/funding history (the row outside the window ends the pagination in a single request).
  const oi = (oiCoin: number) => [
    { ts: tfStart(NOW0, '1h') - HOUR, period: '1H' as const, oiCoin }, { ts: NOW0 - 61 * DAY, period: '1H' as const, oiCoin },
    { ts: tfStart(NOW0, '15m') - 5 * MIN, period: '5m' as const, oiCoin }, { ts: NOW0 - 6 * DAY, period: '5m' as const, oiCoin },
  ]
  const funding = [{ fundingTime: tfStart(NOW0, '1d'), rate: 0.0001 }, { fundingTime: NOW0 - 91 * DAY, rate: 0.0001 }]
  const requests: URL[] = []
  const base = fakeOkxFetch(store, {
    instruments: INSTRUMENTS, requests,
    oiHistory: new Map([[BTC, oi(1000)], [ETH, oi(20000)]]),
    funding: new Map([[BTC, funding], [ETH, funding]]),
    ...opts.fakeOpts,
  })
  const fetchFn = opts.wrap ? opts.wrap(base) : base
  const dbPath = join(dir, 'radar.db')
  const cfg = { ...loadConfig({}), dbPath, ...opts.cfg }
  const start = () => startApp(cfg, {
    fetchFn,
    botFactory: opts.botFactory,
    WebSocketImpl: FakeWs as unknown as typeof WebSocket,
    now: () => clock.t,
    initialDays: opts.initialDays ?? 2,
    sleep: ms => new Promise(r => realSetTimeout(r, ms)), // REST rate-limit waits only
  })
  const count = (path: string) => requests.filter(u => u.pathname === path).length
  return { clock, dbPath, start, count, store, requests }
}

/** The clock and the timers advance together, in steps below the wake threshold. */
async function advanceAwake(clock: { t: number }, ms: number) {
  for (let done = 0; done < ms; done += 5_000) {
    clock.t += 5_000
    await vi.advanceTimersByTimeAsync(5_000)
  }
}

function withDb<T>(path: string, f: (db: ReturnType<typeof openDb>) => T): T {
  const db = openDb(path)
  try { return f(db) } finally { db.close() }
}

async function get<T>(app: { api: { request: (p: string, i?: RequestInit) => Response | Promise<Response> } }, path: string) {
  const res = await app.api.request(path, { headers: { host: '127.0.0.1:8787' } })
  return { status: res.status, body: (await res.json()) as T }
}
const offlineGaps = (s: SystemStatus) => s.gaps.filter((g: GapRow) => g.reason === 'offline')

/** Opens /api/stream; incoming events are collected in the background. */
async function sse(app: { api: { request: (p: string, i?: RequestInit) => Response | Promise<Response> } }) {
  const res = await app.api.request('/api/stream', { headers: { host: '127.0.0.1:8787' } })
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  const events: Array<{ event: string; data: unknown }> = []
  let buf = ''
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true as const }))
      if (done) return
      buf += dec.decode(value, { stream: true })
      for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
        const chunk = buf.slice(0, i)
        buf = buf.slice(i + 2)
        events.push({ event: /^event: (.*)$/m.exec(chunk)?.[1] ?? '', data: JSON.parse(/^data: (.*)$/m.exec(chunk)?.[1] ?? 'null') })
      }
    }
  })()
  const catchups = () => events.filter(e => e.event === 'catchup').map(e => e.data)
  return { events, catchups, close: () => reader.cancel() }
}

describe('startApp', () => {
  it('starts and serves levels; a wake does a single full catch-up; a WS drop catches up; stop leaves no timers', async () => {
    const errors = vi.spyOn(console, 'error')
    const { clock, start, count } = setup()
    const app = await start()
    expect(FakeWs.count(PUBLIC_URL)).toBe(1)
    expect(FakeWs.count(BUSINESS_URL)).toBe(1)
    expect(FakeWs.latest(BUSINESS_URL).sent.some(t => t.includes('candle1m'))).toBe(true)

    await app.ready
    const levels = await get<LevelsPayload>(app, `/api/levels?symbol=${BTC}`)
    expect(levels.status).toBe(200)
    expect(levels.body.levels.length).toBeGreaterThan(0)
    // The progress of the first backfill is in the System status (Health listens before the first catch-up).
    const backfill = (await get<SystemStatus>(app, '/api/system')).body.backfill
    expect(backfill.map(b => b.symbol).sort()).toEqual([BTC, ETH])
    expect(backfill.every(b => b.totalMs > 0 && b.doneMs === b.totalMs)).toBe(true)
    expect(reasons()).toEqual(['startup'])
    expect(count(FUNDING)).toBe(2)

    // Sleep: the wall clock jumps 6 min, the 5 s check runs → reconnect + a single full catch-up;
    // the wake's reconnect is suppressed, then it is completed with candles only.
    clock.t += 6 * MIN
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeWs.count(PUBLIC_URL)).toBe(2)
    expect(FakeWs.count(BUSINESS_URL)).toBe(2)
    await vi.waitFor(() => expect(reasons()).toEqual(['startup', 'wake', CANDLES_ONLY]))
    await vi.waitFor(async () => {
      const sys = (await get<SystemStatus>(app, '/api/system')).body
      expect(sys.missingMinutes7d).toEqual({ [BTC]: 0, [ETH]: 0 })
      const gaps = offlineGaps(sys)
      expect(gaps).toHaveLength(4)
      expect(gaps.every(g => g.fromTs === NOW0 && g.toTs === NOW0 + 6 * MIN)).toBe(true)
    })
    expect(count(FUNDING)).toBe(4)

    // Awake for more than 60 s; then the business feed drops and comes back → one more full catch-up.
    await advanceAwake(clock, 65_000)
    expect(reasons()).toHaveLength(3)
    expect(FakeWs.count(BUSINESS_URL)).toBe(2)
    FakeWs.latest(BUSINESS_URL).serverClose()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(FakeWs.count(BUSINESS_URL)).toBe(3)
    expect(reasons()).toEqual(['startup', 'wake', CANDLES_ONLY, 'connection'])
    await vi.waitFor(() => expect(count(FUNDING)).toBe(6))
    await vi.waitFor(async () => {
      const sys = (await get<SystemStatus>(app, '/api/system')).body
      expect(sys.missingMinutes7d).toEqual({ [BTC]: 0, [ETH]: 0 })
      expect(offlineGaps(sys)).toHaveLength(4)
    })
    expect(errors).not.toHaveBeenCalled() // repeated catch-ups (including the OI/funding rewrite) without errors

    await expect(app.stop()).resolves.toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('after the first catch-up the 1H history is fetched, the deep levels become ready and show up in the levels payload', async () => {
    // Sparse 1H history (to keep the page count and the real-time rate-limit wait small): the OKX listing is
    // DEEP_START + 21 h, then one candle a week, the last closed hour; the gaps are filled synthetically. Price 900.
    // 2024: 700 in February (year low), 770 in June (month low, never visited again; the 1m walk's low is ~785).
    const at = (ts: number, l = 900): Candle =>
      ({ ts, o: 900, h: 900, l, c: 900, volCoin: 1, volQuote: 900, takerBuyCoin: null, takerCoverage: null })
    const last = tfStart(NOW0, '1h') - HOUR
    const hourly: Candle[] = [at(Date.UTC(2024, 1, 10, 5), 700), at(Date.UTC(2024, 5, 10, 5), 770), at(last)]
    for (let ts = Date.UTC(2020, 0, 1, 21); ts < last; ts += 7 * DAY) hourly.push(at(ts))
    const JUN24 = `NML:${Date.UTC(2024, 5, 1)}`
    const { start, requests, dbPath } = setup({ fakeOpts: { hourly: new Map([[BTC, hourly], [ETH, hourly]]) } })
    const app = await start()
    await app.ready
    await vi.waitFor(() => expect(requests.some(u => u.searchParams.get('bar') === '1H')).toBe(true), { timeout: 10_000 })
    await vi.waitFor(async () => {
      const levels = await get<LevelsPayload>(app, `/api/levels?symbol=${BTC}`)
      expect(levels.body.levels.find(l => l.id === JUN24)).toMatchObject({ kind: 'NML', price: 770 })
    }, { timeout: 30_000, interval: 50 })
    expect(withDb(dbPath, db => kvGet(db, deepReadyKey(BTC)))).toBe(true)
    await app.stop()
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
  }, 60_000)

  it('after every successful catch-up an SSE catchup event is sent (with the reason and the candles-only flag)', async () => {
    const { clock, start } = setup()
    const app = await start()
    await app.ready
    const s = await sse(app)

    clock.t += 6 * MIN
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.waitFor(() => expect(reasons()).toEqual(['startup', 'wake', CANDLES_ONLY]))
    await vi.waitFor(() => expect(s.catchups()).toHaveLength(2))
    expect(s.catchups()).toEqual([
      { reason: 'wake', candlesOnly: false, at: clock.t },
      { reason: CANDLES_ONLY, candlesOnly: true, at: clock.t },
    ])

    await s.close()
    await app.stop()
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a WS drop within 60 s of a finished catch-up → candles only once the window is up; the missing minute is filled', async () => {
    const { clock, start, count } = setup({ initialDays: 1 })
    const app = await start()
    await app.ready
    const missing = async () => (await get<SystemStatus>(app, '/api/system')).body.missingMinutes7d

    FakeWs.latest(BUSINESS_URL).serverClose()
    clock.t += 1_000
    await vi.advanceTimersByTimeAsync(1_000)
    expect(FakeWs.count(BUSINESS_URL)).toBe(2)
    expect(reasons()).toEqual(['startup'])

    // The 00:40 minute closed during the drop; the window is not up yet.
    await advanceAwake(clock, 35_000)
    expect(reasons()).toEqual(['startup'])
    expect(await missing()).toEqual({ [BTC]: 1, [ETH]: 1 })

    await advanceAwake(clock, 30_000)
    expect(reasons()).toEqual(['startup', CANDLES_ONLY])
    await vi.waitFor(async () => expect(await missing()).toEqual({ [BTC]: 0, [ETH]: 0 }))
    expect(count(FUNDING)).toBe(2) // candles only: no OI/funding history
    expect(offlineGaps((await get<SystemStatus>(app, '/api/system')).body)).toEqual([])

    await app.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a WS drop during a running catch-up → candles only once when that catch-up finishes', async () => {
    let blocked = false
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const { clock, start } = setup({
      initialDays: 1,
      wrap: f => (async (input, init) => {
        if (String(input).includes('funding-rate-history')) {
          blocked = true
          await gate
        }
        return f(input, init)
      }) as typeof fetch,
    })
    const app = await start()
    const missing = async () => (await get<SystemStatus>(app, '/api/system')).body.missingMinutes7d
    await vi.waitFor(() => expect(blocked).toBe(true)) // the startup catch-up is waiting at the funding step

    FakeWs.latest(BUSINESS_URL).serverClose()
    clock.t += 1_000
    await vi.advanceTimersByTimeAsync(1_000)
    expect(FakeWs.count(BUSINESS_URL)).toBe(2)
    await advanceAwake(clock, 35_000) // 00:40 closed during the drop; the catch-up is still running
    expect(reasons()).toEqual(['startup'])
    expect(await missing()).toEqual({ [BTC]: 1, [ETH]: 1 })

    release()
    await app.ready
    await vi.waitFor(() => expect(reasons()).toEqual(['startup', CANDLES_ONLY]))
    await vi.waitFor(async () => expect(await missing()).toEqual({ [BTC]: 0, [ETH]: 0 }))

    await app.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('if business drops and returns during the 10 s wait at startup, no catch-up runs before the startup catch-up', async () => {
    FakeWs.held.add(PUBLIC_URL)
    const { start } = setup({ initialDays: 1 })
    const starting = start()
    await vi.waitFor(() => expect(FakeWs.all.find(w => w.url === BUSINESS_URL)?.readyState).toBe(1))
    FakeWs.latest(BUSINESS_URL).serverClose()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(FakeWs.latest(BUSINESS_URL).readyState).toBe(1)
    expect(reasons()).toEqual([])

    FakeWs.latest(PUBLIC_URL).open()
    const app = await starting
    await app.ready
    expect(reasons()).toEqual(['startup'])

    await app.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('if the first catch-up fails it is retried; gap rows do not multiply, a stale heartbeat writes no spurious gap', async () => {
    withDb(join(dir, 'radar.db'), db => kvSet(db, 'lastAlive', NOW0 - 10 * MIN))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { clock, dbPath, start, count } = setup({ initialDays: 1, fakeOpts: { failOnce: { path: HISTORY, page: 1, code: '50000' } } })
    let ready = false
    const app = await start()
    void app.ready.then(() => { ready = true })

    await vi.waitFor(() => expect(errors).toHaveBeenCalled())
    expect(ready).toBe(false)
    const s = await sse(app)
    // The levels endpoint responds before init too (empty).
    const early = await get<LevelsPayload>(app, `/api/levels?symbol=${BTC}`)
    expect(early.status).toBe(200)
    expect(early.body.levels).toEqual([])
    const gaps = offlineGaps((await get<SystemStatus>(app, '/api/system')).body)
    expect(gaps).toHaveLength(4)
    expect(gaps.every(g => g.fromTs === NOW0 - 10 * MIN && g.toTs === NOW0)).toBe(true)

    // At retry time the heartbeat is 61 s stale (e.g. a delayed timer).
    clock.t += 5_000
    withDb(dbPath, db => kvSet(db, 'lastAlive', clock.t - 61_000))
    await vi.advanceTimersByTimeAsync(5_000)
    await app.ready
    expect(reasons()).toEqual(['startup', 'retry'])
    expect(count(HISTORY)).toBeGreaterThan(1)
    await vi.waitFor(() => expect(s.catchups()).toEqual([{ reason: 'retry', candlesOnly: false, at: clock.t }]))
    await s.close()
    const levels = await get<LevelsPayload>(app, `/api/levels?symbol=${BTC}`)
    expect(levels.body.levels.length).toBeGreaterThan(0)
    expect(offlineGaps((await get<SystemStatus>(app, '/api/system')).body)).toHaveLength(4)

    await app.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('OKX unreachable, cache present → starts immediately with the stored instruments; the live info refreshes the cache in the background', async () => {
    const stale = INSTRUMENTS.map(i => ({ ...i, tickSz: i.tickSz * 5 }))
    withDb(join(dir, 'radar.db'), db => kvSet(db, 'instruments', stale))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { dbPath, start, count } = setup({ initialDays: 1, fakeOpts: { failOnce: { path: INSTRUMENTS_PATH, page: 1, code: '50001' } } })

    const app = await start() // without advancing the timers
    expect(errors.mock.calls.some(c => String(c[0]).includes("OKX is unreachable, retrying in 5 s"))).toBe(true)
    expect((await get<InstrumentInfo[]>(app, '/api/instruments')).body).toEqual(stale)
    await app.ready
    expect((await get<LevelsPayload>(app, `/api/levels?symbol=${BTC}`)).body.levels.length).toBeGreaterThan(0)

    expect(count(INSTRUMENTS_PATH)).toBe(1)
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.waitFor(() => expect(withDb(dbPath, db => kvGet(db, 'instruments'))).toEqual(INSTRUMENTS))
    expect(count(INSTRUMENTS_PATH)).toBe(3)

    await app.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('OKX unreachable, no cache → retries after 5 s, then starts and writes the cache', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { dbPath, start } = setup({ initialDays: 1, fakeOpts: { failOnce: { path: INSTRUMENTS_PATH, page: 1, code: '50001' } } })
    let started = false
    const starting = start()
    void starting.then(() => { started = true })

    await vi.waitFor(() => expect(errors.mock.calls.some(c => String(c[0]).includes("OKX is unreachable, retrying in 5 s"))).toBe(true))
    expect(started).toBe(false)
    expect(FakeWs.count(BUSINESS_URL)).toBe(0)

    await vi.advanceTimersByTimeAsync(5_000)
    const app = await starting
    expect((await get<InstrumentInfo[]>(app, '/api/instruments')).body).toEqual(INSTRUMENTS)
    await app.ready
    expect((await get<LevelsPayload>(app, `/api/levels?symbol=${BTC}`)).body.levels.length).toBeGreaterThan(0)

    await app.stop()
    expect(vi.getTimerCount()).toBe(0)
    expect(withDb(dbPath, db => kvGet(db, 'instruments'))).toEqual(INSTRUMENTS)
  })
})

// --- Phase 2: signal engine, outcome tracking and the Telegram connection ---

const BAR_OPEN = tfStart(NOW0, '15m') // 00:30; 15m trigger candle 00:30–00:45
const BAR_END = BAR_OPEN + 15 * MIN
const WICK_TS = BAR_END - MIN // 00:44

/**
 * The BTC 00:44 candle wicks to a manual level below the entire history and closes above it: the 00:30–00:45 15m candle
 * becomes a LONG reaction candidate at the level. The level is below the lowest price: it does not merge with another zone, no other zone triggers.
 */
function wickToLevel(store: Map<string, Candle[]>): number {
  const btc = store.get(BTC)!
  const level = Math.min(...btc.map(c => c.l)) - 5
  const i = btc.findIndex(c => c.ts === WICK_TS)
  btc[i] = { ...btc[i]!, l: level - 0.1 }
  return level
}

const candleMsg = (instId: string, c: Candle) => JSON.stringify({
  arg: { channel: 'candle1m', instId },
  data: [[String(c.ts), String(c.o), String(c.h), String(c.l), String(c.c), String(c.volCoin / 0.01), String(c.volCoin), String(c.volQuote), '1']],
})

/** A fake Telegram bot (no network): the start/stop behaviour is supplied by the test. */
function fakeBot(o: { start: () => Promise<void>; stop: () => Promise<void> }): BotLike {
  return {
    api: { config: { use: () => {} } }, command: () => {}, on: () => {}, catch: () => {}, start: o.start, stop: o.stop,
  } as unknown as BotLike
}

describe('startApp: signals and Telegram', () => {
  it('at a live 15m close a signal candidate is stored and an SSE signal event is sent', async () => {
    let level = 0
    const { clock, dbPath, start, store } = setup({ mutate: s => { level = wickToLevel(s) } })
    const manualId = withDb(dbPath, db => {
      kvSet(db, 'signalSettings', { triggers: ['reaction'] }) // the default trigger list is empty
      return addManualLevel(db, BTC, level, 'test')
    })
    const app = await start()
    await app.ready
    const s = await sse(app)

    // The 00:40–00:44 candles from the business feed, each 5 s after its close (live).
    for (const c of store.get(BTC)!.filter(k => k.ts >= tfStart(NOW0, '1m') && k.ts <= WICK_TS)) {
      await advanceAwake(clock, c.ts + MIN + 5_000 - clock.t)
      FakeWs.latest(BUSINESS_URL).serverMessage(candleMsg(BTC, c))
    }
    await vi.waitFor(() => expect(s.events.some(e => e.event === 'signal')).toBe(true))

    const rows = (await get<Signal[]>(app, '/api/signals?sent=all')).body
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every(r => r.symbol === BTC && r.tf === '15m' && r.ts === BAR_END)).toBe(true)
    const hit = rows.find(r => r.trigger === 'reaction')!
    expect(hit).toMatchObject({ direction: 'long', state: 'open' })
    expect(hit.zoneMembers).toContain(`MANUAL:${manualId}`)
    const pushed = s.events.filter(e => e.event === 'signal').map(e => (e.data as Signal).id).sort()
    expect(pushed).toEqual(rows.map(r => r.id).sort())

    await s.close()
    await app.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a trigger candle filled by REST on wake produces no signal; an open signal is resolved with those candles', async () => {
    let level = 0
    const { clock, dbPath, start, store } = setup({ mutate: s => { level = wickToLevel(s) } })
    const first = store.get(BTC)!.find(c => c.ts === tfStart(NOW0, '1m'))! // 00:40: not stored yet
    const openId = withDb(dbPath, db => {
      addManualLevel(db, BTC, level, 'test')
      return insertSignal(db, {
        ts: BAR_OPEN, symbol: BTC, tf: '15m', trigger: 'reaction', direction: 'long',
        entry: first.h - 20, sl: first.h - 500, tp1: first.h, tp2: null, score: 60,
        scoreParts: [], zoneMembers: [], families: [], levelsSnapshot: [], notes: [],
        paramVersion: 1, sent: true, reasons: [], primaryState: null,
        state: 'open', tp1Hit: false, rGross: null, rNet: null, mfeR: 0, maeR: 0, resolvedAt: null,
        lastCheckedTs: tfStart(NOW0, '1m') - MIN, userAction: null, telegramMsgId: null,
      })
    })
    const app = await start()
    await app.ready
    const s = await sse(app)
    expect((await get<{ signal: Signal }>(app, `/api/signals/${openId}`)).body.signal.state).toBe('open')

    clock.t += 6 * MIN // the 00:44 wick and the 00:45 close happen during sleep
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.waitFor(() => expect(reasons()).toEqual(['startup', 'wake', CANDLES_ONLY]))
    await vi.waitFor(async () => {
      const sig = (await get<{ signal: Signal }>(app, `/api/signals/${openId}`)).body.signal
      expect(sig).toMatchObject({ state: 'tp1', tp1Hit: true, resolvedAt: first.ts })
    })
    expect(s.events.some(e => e.event === 'signalUpdate')).toBe(true)
    expect(s.events.some(e => e.event === 'signal')).toBe(false)
    const rows = (await get<Signal[]>(app, '/api/signals?sent=all')).body
    expect(rows.map(r => r.id)).toEqual([openId])
    // The triggering 00:44 wick is stored: there is no candidate because it only arrived via REST.
    await s.close()
    await app.stop()
    expect(withDb(dbPath, db => getCandles(db, BTC, WICK_TS, WICK_TS + MIN))[0]?.l).toBe(level - 0.1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('without a token Telegram is off, no bot is created and the app runs normally', async () => {
    const botFactory = vi.fn(() => fakeBot({ start: () => new Promise(() => {}), stop: async () => {} }))
    const { start } = setup({ initialDays: 1, botFactory })
    const app = await start()
    await app.ready
    expect((await get<LevelsPayload>(app, `/api/levels?symbol=${BTC}`)).body.levels.length).toBeGreaterThan(0)
    expect((await get<SystemStatus>(app, '/api/system')).body.telegram).toBe('disabled')
    expect(botFactory).not.toHaveBeenCalled()

    await app.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('with a token and a chat Telegram runs; stop stops the bot and leaves no timers', async () => {
    let release!: () => void
    const stop = vi.fn(async () => { release() })
    const { start } = setup({
      initialDays: 1,
      cfg: { telegramToken: 'fake-token', telegramChatId: 42 },
      botFactory: () => fakeBot({ start: () => new Promise<void>(r => { release = r }), stop }),
    })
    const app = await start()
    await app.ready
    expect((await get<SystemStatus>(app, '/api/system')).body.telegram).toBe('running')

    await app.stop()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a Telegram error does not stop the app; a hung bot.stop() delays shutdown by a few seconds at most', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { start } = setup({
      initialDays: 1,
      cfg: { telegramToken: 'fake-token', telegramChatId: 42 },
      botFactory: () => fakeBot({ start: () => Promise.reject(new Error('401')), stop: () => new Promise(() => {}) }),
    })
    const app = await start()
    await app.ready
    expect((await get<LevelsPayload>(app, `/api/levels?symbol=${BTC}`)).body.levels.length).toBeGreaterThan(0)
    expect((await get<SystemStatus>(app, '/api/system')).body.telegram).toBe('error')
    expect(errors.mock.calls.some(c => String(c[0]).includes('[telegram] bot stopped'))).toBe(true)

    let stopped = false
    const stopping = app.stop().then(() => { stopped = true })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(5_000)
    await stopping
    expect(vi.getTimerCount()).toBe(0)
  })
})
