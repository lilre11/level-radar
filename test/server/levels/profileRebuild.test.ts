import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MockInstance } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { Bus } from '../../../src/server/bus.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { openDb } from '../../../src/server/db/db.ts'
import { kvSet } from '../../../src/server/db/kv.ts'
import { upsertProfile } from '../../../src/server/db/levels.ts'
import { OkxRest } from '../../../src/server/feeds/okx/rest.ts'
import { DEFAULT_LEVEL_SETTINGS, LevelEngine } from '../../../src/server/levels/engine.ts'
import { ProfileRebuilder, RETENTION_1S_DAYS } from '../../../src/server/levels/profileRebuild.ts'
import { profileFromSeconds } from '../../../src/server/market/profile.ts'
import { DAY, HOUR, MIN, tfStart } from '../../../src/shared/time.ts'
import type { Candle, InstrumentInfo } from '../../../src/shared/types.ts'
import { fakeOkxFetch } from '../../helpers/fakeOkx.ts'
import type { FakeOkxOpts } from '../../helpers/fakeOkx.ts'

const BTC = 'BTC-USDT-SWAP'
const ETH = 'ETH-USDT-SWAP'
const BTC_INST: InstrumentInfo = { instId: BTC, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const ETH_INST: InstrumentInfo = { instId: ETH, ctVal: 0.1, tickSz: 0.1, lotSz: 1 }
const D = Date.UTC(2026, 11, 2) // Wednesday: its week and month have not ended at NOW
const NOW = D + DAY + 10 * HOUR
const ROW = 0.1 // rowSizeFor(100, 0.1)
const OLD_POC = 101.05
const NEW_POC = 102.05

const candle = (ts: number, o: number, h: number, l: number, c: number, volCoin: number): Candle =>
  ({ ts, o, h, l, c, volCoin, volQuote: volCoin * c, takerBuyCoin: null, takerCoverage: null })
const sec = (ts: number, price: number, vol: number): Candle => candle(ts, price, price, price, price, vol)

/**
 * Sparse day: the wide 1m candle at 12:00 (100–102) spreads its volume over 21 rows, 12:01 is at 101 → 1m POC 101.05.
 * In 1 s the same 12:00 volume concentrates at 102 → 1 s POC 102.05. Total volume is 15 on both sides.
 */
const dayMinutes = (day: number): Candle[] => [
  candle(day, 100, 100, 100, 100, 1),
  candle(day + 12 * HOUR, 100, 102, 100, 102, 10),
  candle(day + 12 * HOUR + MIN, 101, 101, 101, 101, 3),
  candle(day + DAY - MIN, 100, 100, 100, 100, 1),
]
const daySeconds = (day: number, first = day): Candle[] => [
  sec(first, 100, 1),
  sec(day + 12 * HOUR, 102, 5),
  sec(day + 12 * HOUR + 1000, 102, 5),
  sec(day + 12 * HOUR + MIN, 101, 3),
  sec(day + DAY - MIN, 100, 0.5),
  sec(day + DAY - MIN + 30_000, 100, 0.5),
]

interface DbRow { poc: number; vah: number; val: number; row_size: number; touched_at: number | null; source: string }
const rowOf = (db: DatabaseSync, symbol: string, session: string, start: number) =>
  db.prepare('SELECT poc, vah, val, row_size, touched_at, source FROM profiles WHERE symbol = ? AND session = ? AND session_start = ?')
    .get(symbol, session, start) as unknown as DbRow | undefined

let warn: MockInstance<typeof console.warn>
let error: MockInstance<typeof console.error>
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  error = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

function setup(o: {
  days?: number[]
  seconds?: Map<string, Candle[]>
  instruments?: InstrumentInfo[]
  fakeOpts?: FakeOkxOpts
  wrap?: (f: typeof fetch) => typeof fetch
  /** Before engine.init() (e.g. the next day's candles, kv settings). */
  before?: (db: DatabaseSync) => void
} = {}) {
  const instruments = o.instruments ?? [BTC_INST]
  const days = o.days ?? [D]
  const db = openDb(':memory:')
  for (const inst of instruments) for (const day of days) upsertCandles(db, inst.instId, dayMinutes(day))
  o.before?.(db)
  const clock = { now: NOW }
  const bus = new Bus()
  const engine = new LevelEngine({ db, bus, instruments, now: () => clock.now })
  engine.init() // 1m profiles of the finished days
  const requests: URL[] = []
  const seconds = o.seconds ?? new Map([[BTC, days.flatMap(d => daySeconds(d))]])
  const base = fakeOkxFetch(new Map(), { seconds, requests, ...o.fakeOpts })
  // Separate fake clock for the rate-limit bucket: waits advance instantly.
  let t = 0
  const rest = new OkxRest({ fetchFn: o.wrap ? o.wrap(base) : base, now: () => t, sleep: async ms => { t += ms } })
  const r = new ProfileRebuilder({ db, bus, rest, engine, instruments, now: () => clock.now })
  const secReqs = () => requests.filter(u => u.searchParams.get('bar') === '1s')
  const reqsFor = (symbol: string, day: number) =>
    secReqs().filter(u => u.searchParams.get('instId') === symbol && Number(u.searchParams.get('after')) <= day + DAY &&
      Number(u.searchParams.get('after')) > day)
  return { db, bus, engine, clock, r, requests, secReqs, reqsFor }
}

describe('ProfileRebuilder', () => {
  it('replaces the 1m daily row with the 1 s profile; row_size is the same, levels:update is published', async () => {
    const s = setup()
    const before = rowOf(s.db, BTC, 'D', D)!
    expect(before).toMatchObject({ source: '1m', poc: OLD_POC })
    expect(s.r.status()).toEqual({ done: 0, pending: 1, running: false, lastError: null })
    const updates: string[] = []
    s.bus.on('levels:update', p => updates.push(p.symbol))

    await s.r.trigger()

    const want = profileFromSeconds(daySeconds(D), ROW)!
    expect(want.poc).toBe(NEW_POC)
    expect(rowOf(s.db, BTC, 'D', D)).toEqual({
      poc: want.poc, vah: want.vah, val: want.val, row_size: before.row_size, touched_at: null, source: '1s',
    })
    expect(updates).toContain(BTC)
    expect(s.r.status()).toEqual({ done: 1, pending: 0, running: false, lastError: null })
    expect(s.secReqs()).toHaveLength(1)
    expect(error).not.toHaveBeenCalled()
  })

  it('touched_at from scratch for the new POC: old touched + new untouched → null', async () => {
    const s = setup({ before: db => upsertCandles(db, BTC, [candle(D + DAY, 101, 101.1, 100.9, 101, 1)]) })
    expect(rowOf(s.db, BTC, 'D', D)!.touched_at).toBe(D + DAY)
    await s.r.trigger()
    expect(rowOf(s.db, BTC, 'D', D)).toMatchObject({ poc: NEW_POC, touched_at: null, source: '1s' })
  })

  it('touched_at from scratch for the new POC: old untouched + new touched at minute t → t', async () => {
    const t = D + DAY + 3 * HOUR
    const s = setup({ before: db => upsertCandles(db, BTC, [candle(t, 102, 102.2, 101.9, 102, 1)]) })
    expect(rowOf(s.db, BTC, 'D', D)!.touched_at).toBeNull()
    await s.r.trigger()
    expect(rowOf(s.db, BTC, 'D', D)).toMatchObject({ poc: NEW_POC, touched_at: t, source: '1s' })
  })

  it('the second trigger makes no 1 s request (idempotent)', async () => {
    const s = setup()
    await s.r.trigger()
    expect(s.secReqs()).toHaveLength(1)
    await s.r.trigger()
    expect(s.secReqs()).toHaveLength(1)
  })

  it('if the fetch fails midway the row is unchanged and lastError is set; the next trigger completes the day and lastError is cleared', async () => {
    // The first second is not at the start of the day: 2 pages (data, then empty); page 2 is rejected with a code that is not retried.
    const s = setup({
      seconds: new Map([[BTC, daySeconds(D, D + 5000)]]),
      fakeOpts: { failOnce: { path: '/api/v5/market/history-candles', page: 2, code: '50000' } },
    })
    await s.r.trigger()
    expect(rowOf(s.db, BTC, 'D', D)).toMatchObject({ source: '1m', poc: OLD_POC })
    expect(s.r.status().lastError).toMatch(/50000/)
    expect(s.r.status().pending).toBe(1)
    expect(error).toHaveBeenCalled()

    await s.r.trigger()
    expect(rowOf(s.db, BTC, 'D', D)).toMatchObject({ source: '1s', poc: NEW_POC })
    expect(s.r.status()).toEqual({ done: 1, pending: 0, running: false, lastError: null })
  })

  it('if coverage is incomplete the row stays 1m and is not retried for 1 hour; 5% extra 1 s volume is accepted', async () => {
    const d1 = D - 2 * DAY // the seconds of the last minute are missing
    const d2 = D - DAY // 1 s volume is less than 99% of 1m's
    const d3 = D // 1 s volume is 5% more
    const noLast = daySeconds(d1).map(k => (k.ts >= d1 + DAY - MIN ? sec(k.ts - MIN, 100, 0.5) : k))
    const less = daySeconds(d2).map(k => (k.ts === d2 + 12 * HOUR ? sec(k.ts, 102, 4.5) : k)) // 14.5 / 15
    const more = daySeconds(d3).map(k => (k.ts === d3 + 12 * HOUR ? sec(k.ts, 102, 5.75) : k)) // 15.75 / 15
    const s = setup({ days: [d1, d2, d3], seconds: new Map([[BTC, [...noLast, ...less, ...more]]]) })

    await s.r.trigger()
    expect(rowOf(s.db, BTC, 'D', d1)!.source).toBe('1m')
    expect(rowOf(s.db, BTC, 'D', d2)!.source).toBe('1m')
    expect(rowOf(s.db, BTC, 'D', d3)!.source).toBe('1s')
    expect(warn).toHaveBeenCalledTimes(2)
    expect(s.r.status()).toMatchObject({ done: 1, pending: 2, lastError: null })
    const n = s.secReqs().length

    s.clock.now += HOUR - 1
    await s.r.trigger()
    expect(s.secReqs()).toHaveLength(n)

    s.clock.now += 1
    await s.r.trigger()
    expect(s.reqsFor(BTC, d1)).toHaveLength(2)
    expect(s.reqsFor(BTC, d2)).toHaveLength(2)
    expect(s.reqsFor(BTC, d3)).toHaveLength(1)
  })

  it(`a day older than ${RETENTION_1S_DAYS} days is not requested, stays 1m and does not enter pending`, async () => {
    const old = tfStart(NOW - (RETENTION_1S_DAYS + 5) * DAY, '1d')
    const s = setup({
      days: [old],
      seconds: new Map([[BTC, daySeconds(old)]]),
      before: db => kvSet(db, 'levelSettings', {
        ...DEFAULT_LEVEL_SETTINGS,
        npoc: { ...DEFAULT_LEVEL_SETTINGS.npoc, maxAgeDays: { ...DEFAULT_LEVEL_SETTINGS.npoc.maxAgeDays, D: 120 } },
      }),
    })
    expect(rowOf(s.db, BTC, 'D', old)!.source).toBe('1m') // ensureProfiles built it in the 120-day window
    await s.r.trigger()
    expect(s.secReqs()).toHaveLength(0)
    expect(rowOf(s.db, BTC, 'D', old)!.source).toBe('1m')
    expect(s.r.status()).toEqual({ done: 0, pending: 0, running: false, lastError: null })
  })

  it('weekly/monthly rows and today are not requested, unchanged', async () => {
    const today = tfStart(NOW, '1d')
    const w = tfStart(D - 7 * DAY, '1w')
    const m = Date.UTC(2026, 10, 1)
    const s = setup({ days: [] })
    const mk = (session: 'D' | 'W' | 'M', sessionStart: number) =>
      upsertProfile(s.db, { symbol: BTC, session, sessionStart, rowSize: ROW, poc: 100.05, vah: 101, val: 99, touchedAt: null })
    mk('D', today)
    mk('W', w)
    mk('M', m)
    await s.r.trigger()
    expect(s.secReqs()).toHaveLength(0)
    for (const [session, start] of [['D', today], ['W', w], ['M', m]] as const) {
      expect(rowOf(s.db, BTC, session, start)).toMatchObject({ source: '1m', poc: 100.05 })
    }
    expect(s.r.status().pending).toBe(0)
  })

  it('order: newest day first, instruments order within a day', async () => {
    const s = setup({ days: [D - DAY, D], instruments: [BTC_INST, ETH_INST] })
    await s.r.trigger()
    expect(s.secReqs().map(u => [u.searchParams.get('instId'), Number(u.searchParams.get('after'))])).toEqual([
      [BTC, D + DAY], [ETH, D + DAY], [BTC, D], [ETH, D],
    ])
    expect(rowOf(s.db, ETH, 'D', D)!.source).toBe('1m') // ETH has no 1 s data → coverage fails
    expect(rowOf(s.db, BTC, 'D', D)!.source).toBe('1s')
  })

  it('a day less than 5 min past its close is not requested; it is requested once +5 min is reached', async () => {
    const s = setup()
    s.clock.now = D + DAY + 4 * MIN
    await s.r.trigger()
    expect(s.secReqs()).toHaveLength(0)
    expect(rowOf(s.db, BTC, 'D', D)!.source).toBe('1m')
    expect(s.r.status().pending).toBe(0)

    s.clock.now = D + DAY + 5 * MIN
    expect(s.r.status().pending).toBe(1)
    await s.r.trigger()
    expect(s.secReqs()).toHaveLength(1)
    expect(rowOf(s.db, BTC, 'D', D)!.source).toBe('1s')
  })

  it('a new day closing during a long round (close + 5 min) becomes the next day', async () => {
    const today = D + DAY
    let first = true
    const s = setup({
      days: [D - DAY, D],
      seconds: new Map([[BTC, [D - DAY, D, today].flatMap(d => daySeconds(d))]]),
      wrap: f => (async (input: string | URL | Request) => {
        if (first) {
          // While D is being fetched the clock passes today's close + 5 min; today's 1m row is built like the engine's 00:00 listener.
          first = false
          upsertCandles(s.db, BTC, dayMinutes(today))
          s.clock.now = today + DAY + 5 * MIN
          s.engine.init()
          expect(rowOf(s.db, BTC, 'D', today)!.source).toBe('1m')
        }
        return f(input)
      }) as typeof fetch,
    })
    await s.r.trigger()
    expect(s.secReqs().map(u => Number(u.searchParams.get('after')))).toEqual([D + DAY, today + DAY, D])
    for (const d of [D - DAY, D, today]) expect(rowOf(s.db, BTC, 'D', d)!.source).toBe('1s')
  })

  it('single flight: two back-to-back triggers fetch each day once', async () => {
    const s = setup({ days: [D - DAY, D] })
    const a = s.r.trigger()
    const b = s.r.trigger()
    await Promise.all([a, b])
    expect(s.reqsFor(BTC, D)).toHaveLength(1)
    expect(s.reqsFor(BTC, D - DAY)).toHaveLength(1)
    expect(rowOf(s.db, BTC, 'D', D - DAY)!.source).toBe('1s')
  })

  it('stop() while a fetch is running: does not write to the DB, no error log, the promise resolves', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    let started!: () => void
    const inFlight = new Promise<void>(r => { started = r })
    const s = setup({
      wrap: f => (async (input: string | URL | Request) => {
        started()
        await gate
        return f(input)
      }) as typeof fetch,
    })
    const updates: string[] = []
    s.bus.on('levels:update', p => updates.push(p.symbol))
    const p = s.r.trigger()
    await inFlight
    expect(s.r.status().running).toBe(true)
    s.r.stop()
    release()
    await p
    expect(rowOf(s.db, BTC, 'D', D)).toMatchObject({ source: '1m', poc: OLD_POC })
    expect(updates).toEqual([])
    expect(error).not.toHaveBeenCalled()
    expect(s.r.status().lastError).toBeNull()
    await s.r.trigger() // no round while stopped
    expect(s.secReqs()).toHaveLength(1)
  })

  it('triggers: catchup:done and the live close of day + 5 min start a round; others do not', async () => {
    const s = setup()
    const spy = vi.spyOn(s.r, 'trigger')
    s.r.start()
    const at = (ts: number, live: boolean) =>
      s.bus.emit('candle1m:stored', { symbol: BTC, candle: candle(ts, 100, 100, 100, 100, 1), live })
    const day = tfStart(NOW, '1d')

    s.bus.emit('catchup:done', { reason: 'startup', candlesOnly: false, at: NOW })
    expect(spy).toHaveBeenCalledTimes(1)
    await spy.mock.results[0]!.value
    expect(rowOf(s.db, BTC, 'D', D)!.source).toBe('1s')

    at(day + 5 * MIN, true)
    expect(spy).toHaveBeenCalledTimes(2)
    at(day + 5 * MIN, false)
    at(day + 4 * MIN, true)
    at(day + 6 * MIN, true)
    expect(spy).toHaveBeenCalledTimes(2)

    s.r.stop()
    s.bus.emit('catchup:done', { reason: 'wake', candlesOnly: false, at: NOW })
    at(day + 5 * MIN, true)
    expect(spy).toHaveBeenCalledTimes(2)
  })
})
