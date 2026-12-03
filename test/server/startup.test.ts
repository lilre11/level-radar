import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MockInstance } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../../src/server/config.ts'
import { openDb } from '../../src/server/db/db.ts'
import { kvGet, kvSet } from '../../src/server/db/kv.ts'
import { startApp } from '../../src/server/startup.ts'
import { DAY, HOUR, MIN, tfStart } from '../../src/shared/time.ts'
import type { Candle, GapRow, InstrumentInfo, LevelsPayload } from '../../src/shared/types.ts'
import type { SystemStatus } from '../../src/server/system/health.ts'
import { fakeOkxFetch } from '../helpers/fakeOkx.ts'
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

/** Hemen bağlanan sahte WebSocket; ping'e pong verir; testten mesaj ve kapanış sürülebilir. */
class FakeWs {
  static all: FakeWs[] = []
  readonly url: string
  readyState = 0
  sent: string[] = []
  onopen: ((e: unknown) => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e: unknown) => void) | null = null
  onerror: ((e: unknown) => void) | null = null

  constructor(url: string) {
    this.url = url
    FakeWs.all.push(this)
    queueMicrotask(() => {
      if (this.readyState !== 0) return
      this.readyState = 1
      this.onopen?.({})
    })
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

/** Başlatılan yakalama sayısı (startApp her yakalamada bir satır yazar). */
const catchUps = () => logs.mock.calls.filter(c => String(c[0]).includes('Yakalama başlıyor')).length

function setup(opts: { fakeOpts?: Parameters<typeof fakeOkxFetch>[1]; initialDays?: number } = {}) {
  const clock = { t: NOW0 }
  const from = tfStart(NOW0 - 2 * DAY, '1d')
  const minutes = (NOW0 - from) / MIN + 30 // uyanmadan sonraki dakikalar da borsada var
  const store = new Map<string, Candle[]>([[BTC, seededCandles(from, minutes, 1)], [ETH, seededCandles(from, minutes, 2)]])
  // Her yakalama aynı OI/funding geçmişini yeniden yazar (pencere dışındaki satır sayfalamayı tek istekte bitirir).
  const oi = (oiCoin: number) => [
    { ts: tfStart(NOW0, '1h') - HOUR, period: '1H' as const, oiCoin }, { ts: NOW0 - 61 * DAY, period: '1H' as const, oiCoin },
    { ts: tfStart(NOW0, '15m') - 5 * MIN, period: '5m' as const, oiCoin }, { ts: NOW0 - 6 * DAY, period: '5m' as const, oiCoin },
  ]
  const funding = [{ fundingTime: tfStart(NOW0, '1d'), rate: 0.0001 }, { fundingTime: NOW0 - 91 * DAY, rate: 0.0001 }]
  const requests: URL[] = []
  const fetchFn = fakeOkxFetch(store, {
    instruments: INSTRUMENTS, requests,
    oiHistory: new Map([[BTC, oi(1000)], [ETH, oi(20000)]]),
    funding: new Map([[BTC, funding], [ETH, funding]]),
    ...opts.fakeOpts,
  })
  const dbPath = join(dir, 'radar.db')
  const cfg = { ...loadConfig({}), dbPath }
  const start = () => startApp(cfg, {
    fetchFn,
    WebSocketImpl: FakeWs as unknown as typeof WebSocket,
    now: () => clock.t,
    initialDays: opts.initialDays ?? 2,
    sleep: ms => new Promise(r => realSetTimeout(r, ms)), // yalnızca REST hız sınırı beklemeleri
  })
  const count = (path: string) => requests.filter(u => u.pathname === path).length
  return { clock, dbPath, start, count }
}

/** Saat ve zamanlayıcılar birlikte, uyanma eşiğinin altında adımlarla ilerler. */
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

describe('startApp', () => {
  it('başlar, seviye verir; uyanma tek yakalama yapar; WS kopması yakalar; stop zamanlayıcı bırakmaz', async () => {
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
    // İlk geri doldurmanın ilerlemesi Sistem durumunda (Health ilk yakalamadan önce dinliyor).
    const backfill = (await get<SystemStatus>(app, '/api/system')).body.backfill
    expect(backfill.map(b => b.symbol).sort()).toEqual([BTC, ETH])
    expect(backfill.every(b => b.totalMs > 0 && b.doneMs === b.totalMs)).toBe(true)
    expect(catchUps()).toBe(1)
    expect(count(FUNDING)).toBe(2)

    // Uyku: duvar saati 6 dk atlar, 5 sn'lik kontrol çalışır → yeniden bağlanma + tam olarak bir yakalama.
    clock.t += 6 * MIN
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeWs.count(PUBLIC_URL)).toBe(2)
    expect(FakeWs.count(BUSINESS_URL)).toBe(2)
    await vi.waitFor(async () => {
      const sys = (await get<SystemStatus>(app, '/api/system')).body
      expect(sys.missingMinutes7d).toEqual({ [BTC]: 0, [ETH]: 0 })
      const gaps = offlineGaps(sys)
      expect(gaps).toHaveLength(4)
      expect(gaps.every(g => g.fromTs === NOW0 && g.toTs === NOW0 + 6 * MIN)).toBe(true)
    })
    await vi.waitFor(() => expect(count(FUNDING)).toBe(4))
    expect(catchUps()).toBe(2)

    // 60 sn'den uzun süre uyanık; sonra business akışı kopar ve geri gelir → bir yakalama daha.
    await advanceAwake(clock, 65_000)
    expect(catchUps()).toBe(2)
    expect(FakeWs.count(BUSINESS_URL)).toBe(2)
    FakeWs.latest(BUSINESS_URL).serverClose()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(FakeWs.count(BUSINESS_URL)).toBe(3)
    expect(catchUps()).toBe(3)
    await vi.waitFor(() => expect(count(FUNDING)).toBe(6))
    await vi.waitFor(async () => {
      const sys = (await get<SystemStatus>(app, '/api/system')).body
      expect(sys.missingMinutes7d).toEqual({ [BTC]: 0, [ETH]: 0 })
      expect(offlineGaps(sys)).toHaveLength(4)
    })
    expect(errors).not.toHaveBeenCalled() // tekrar eden yakalamalar (OI/funding yeniden yazımı dahil) hatasız

    await expect(app.stop()).resolves.toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('son yakalamadan 60 sn geçmeden gelen WS kopması yeni yakalama başlatmaz', async () => {
    const { start } = setup()
    const app = await start()
    await app.ready
    FakeWs.latest(BUSINESS_URL).serverClose()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(FakeWs.count(BUSINESS_URL)).toBe(2)
    expect(catchUps()).toBe(1)
    await app.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ilk yakalama başarısızsa yeniden denenir; çevrimdışı gap satırları çoğalmaz', async () => {
    withDb(join(dir, 'radar.db'), db => kvSet(db, 'lastAlive', NOW0 - 10 * MIN))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { clock, start, count } = setup({ fakeOpts: { failOnce: { path: HISTORY, page: 1, code: '50000' } } })
    let ready = false
    const app = await start()
    void app.ready.then(() => { ready = true })

    await vi.waitFor(() => expect(errors).toHaveBeenCalled())
    expect(ready).toBe(false)
    // Init öncesi de seviye ucu yanıt verir (boş).
    const early = await get<LevelsPayload>(app, `/api/levels?symbol=${BTC}`)
    expect(early.status).toBe(200)
    expect(early.body.levels).toEqual([])
    const gaps = offlineGaps((await get<SystemStatus>(app, '/api/system')).body)
    expect(gaps).toHaveLength(4)
    expect(gaps.every(g => g.fromTs === NOW0 - 10 * MIN && g.toTs === NOW0)).toBe(true)

    clock.t += 5_000
    await vi.advanceTimersByTimeAsync(5_000)
    await app.ready
    expect(count(HISTORY)).toBeGreaterThan(1)
    const levels = await get<LevelsPayload>(app, `/api/levels?symbol=${BTC}`)
    expect(levels.body.levels.length).toBeGreaterThan(0)
    expect(offlineGaps((await get<SystemStatus>(app, '/api/system')).body)).toHaveLength(4)

    await app.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('OKX ulaşılamaz, önbellek var → kayıtlı enstrümanlarla hemen başlar; canlı bilgi arka planda önbelleği tazeler', async () => {
    const stale = INSTRUMENTS.map(i => ({ ...i, tickSz: i.tickSz * 5 }))
    withDb(join(dir, 'radar.db'), db => kvSet(db, 'instruments', stale))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { dbPath, start, count } = setup({ initialDays: 1, fakeOpts: { failOnce: { path: INSTRUMENTS_PATH, page: 1, code: '50001' } } })

    const app = await start() // zamanlayıcı ilerletmeden
    expect(errors.mock.calls.some(c => String(c[0]).includes("OKX'e ulaşılamadı, 5 sn sonra yeniden denenecek"))).toBe(true)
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

  it('OKX ulaşılamaz, önbellek yok → 5 sn sonra yeniden dener, sonra başlar ve önbelleği yazar', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { dbPath, start } = setup({ initialDays: 1, fakeOpts: { failOnce: { path: INSTRUMENTS_PATH, page: 1, code: '50001' } } })
    let started = false
    const starting = start()
    void starting.then(() => { started = true })

    await vi.waitFor(() => expect(errors.mock.calls.some(c => String(c[0]).includes("OKX'e ulaşılamadı, 5 sn sonra"))).toBe(true))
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
