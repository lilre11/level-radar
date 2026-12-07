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

  /** Bu URL'lerdeki soketler kendiliğinden açılmaz; test `open()` ile açar. */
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

/** Başlatılan yakalamaların nedenleri, sırayla (startApp her yakalamada bir satır yazar). */
const reasons = () => logs.mock.calls.map(c => String(c[0]))
  .map(s => /Yakalama başlıyor \((.*)\)$/.exec(s)?.[1]).filter((r): r is string => r !== undefined)
const CANDLES_ONLY = 'bağlantı, yalnızca mumlar'

function setup(opts: {
  fakeOpts?: Parameters<typeof fakeOkxFetch>[1]; initialDays?: number; wrap?: (f: typeof fetch) => typeof fetch
  /** Borsa verisini başlamadan önce değiştirir. */
  mutate?: (store: Map<string, Candle[]>) => void
  cfg?: Partial<Config>
  botFactory?: (token: string) => BotLike
} = {}) {
  const clock = { t: NOW0 }
  const from = tfStart(NOW0 - 2 * DAY, '1d')
  const minutes = (NOW0 - from) / MIN + 30 // uyanmadan sonraki dakikalar da borsada var
  const store = new Map<string, Candle[]>([[BTC, seededCandles(from, minutes, 1)], [ETH, seededCandles(from, minutes, 2)]])
  opts.mutate?.(store)
  // Her yakalama aynı OI/funding geçmişini yeniden yazar (pencere dışındaki satır sayfalamayı tek istekte bitirir).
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
    sleep: ms => new Promise(r => realSetTimeout(r, ms)), // yalnızca REST hız sınırı beklemeleri
  })
  const count = (path: string) => requests.filter(u => u.pathname === path).length
  return { clock, dbPath, start, count, store, requests }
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

/** /api/stream'i açar; gelen olaylar arka planda toplanır. */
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
  it('başlar, seviye verir; uyanma tek tam yakalama yapar; WS kopması yakalar; stop zamanlayıcı bırakmaz', async () => {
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
    expect(reasons()).toEqual(['açılış'])
    expect(count(FUNDING)).toBe(2)

    // Uyku: duvar saati 6 dk atlar, 5 sn'lik kontrol çalışır → yeniden bağlanma + tek tam yakalama;
    // uyanmanın yeniden bağlanması bastırılır, ardından yalnızca mumlarla tamamlanır.
    clock.t += 6 * MIN
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeWs.count(PUBLIC_URL)).toBe(2)
    expect(FakeWs.count(BUSINESS_URL)).toBe(2)
    await vi.waitFor(() => expect(reasons()).toEqual(['açılış', 'uyanma', CANDLES_ONLY]))
    await vi.waitFor(async () => {
      const sys = (await get<SystemStatus>(app, '/api/system')).body
      expect(sys.missingMinutes7d).toEqual({ [BTC]: 0, [ETH]: 0 })
      const gaps = offlineGaps(sys)
      expect(gaps).toHaveLength(4)
      expect(gaps.every(g => g.fromTs === NOW0 && g.toTs === NOW0 + 6 * MIN)).toBe(true)
    })
    expect(count(FUNDING)).toBe(4)

    // 60 sn'den uzun süre uyanık; sonra business akışı kopar ve geri gelir → bir tam yakalama daha.
    await advanceAwake(clock, 65_000)
    expect(reasons()).toHaveLength(3)
    expect(FakeWs.count(BUSINESS_URL)).toBe(2)
    FakeWs.latest(BUSINESS_URL).serverClose()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(FakeWs.count(BUSINESS_URL)).toBe(3)
    expect(reasons()).toEqual(['açılış', 'uyanma', CANDLES_ONLY, 'bağlantı'])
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

  it('ilk yakalamadan sonra 1H geçmişi iner, derin seviyeler hazır olur ve seviye yükünde görünür', async () => {
    // Seyrek 1H geçmişi (sayfa sayısı ve gerçek zamanlı hız sınırı beklemesi küçük kalsın): OKX listelemesi
    // DEEP_START + 21 sa, sonra haftada bir mum, son kapanmış saat; arası sentetik dolar. Fiyat 900.
    // 2024: şubatta 700 (yıl dibi), haziranda 770 (ay dibi, sonra hiç inilmedi; 1m yürüyüşünün dibi ~785).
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

  it('her başarılı yakalamadan sonra SSE catchup olayı gider (neden ve yalnızca-mumlar bilgisiyle)', async () => {
    const { clock, start } = setup()
    const app = await start()
    await app.ready
    const s = await sse(app)

    clock.t += 6 * MIN
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.waitFor(() => expect(reasons()).toEqual(['açılış', 'uyanma', CANDLES_ONLY]))
    await vi.waitFor(() => expect(s.catchups()).toHaveLength(2))
    expect(s.catchups()).toEqual([
      { reason: 'uyanma', candlesOnly: false, at: clock.t },
      { reason: CANDLES_ONLY, candlesOnly: true, at: clock.t },
    ])

    await s.close()
    await app.stop()
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('biten yakalamadan 60 sn içinde WS kopması → pencere dolunca bir kez yalnızca mumlar; eksik dakika dolar', async () => {
    const { clock, start, count } = setup({ initialDays: 1 })
    const app = await start()
    await app.ready
    const missing = async () => (await get<SystemStatus>(app, '/api/system')).body.missingMinutes7d

    FakeWs.latest(BUSINESS_URL).serverClose()
    clock.t += 1_000
    await vi.advanceTimersByTimeAsync(1_000)
    expect(FakeWs.count(BUSINESS_URL)).toBe(2)
    expect(reasons()).toEqual(['açılış'])

    // Kopukluk sırasında 00:40 dakikası kapandı; pencere henüz dolmadı.
    await advanceAwake(clock, 35_000)
    expect(reasons()).toEqual(['açılış'])
    expect(await missing()).toEqual({ [BTC]: 1, [ETH]: 1 })

    await advanceAwake(clock, 30_000)
    expect(reasons()).toEqual(['açılış', CANDLES_ONLY])
    await vi.waitFor(async () => expect(await missing()).toEqual({ [BTC]: 0, [ETH]: 0 }))
    expect(count(FUNDING)).toBe(2) // yalnızca mumlar: OI/funding geçmişi yok
    expect(offlineGaps((await get<SystemStatus>(app, '/api/system')).body)).toEqual([])

    await app.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('süren yakalama sırasında WS kopması → o yakalama bitince bir kez yalnızca mumlar', async () => {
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
    await vi.waitFor(() => expect(blocked).toBe(true)) // açılış yakalaması funding adımında bekliyor

    FakeWs.latest(BUSINESS_URL).serverClose()
    clock.t += 1_000
    await vi.advanceTimersByTimeAsync(1_000)
    expect(FakeWs.count(BUSINESS_URL)).toBe(2)
    await advanceAwake(clock, 35_000) // 00:40 kopuklukta kapandı; yakalama hâlâ sürüyor
    expect(reasons()).toEqual(['açılış'])
    expect(await missing()).toEqual({ [BTC]: 1, [ETH]: 1 })

    release()
    await app.ready
    await vi.waitFor(() => expect(reasons()).toEqual(['açılış', CANDLES_ONLY]))
    await vi.waitFor(async () => expect(await missing()).toEqual({ [BTC]: 0, [ETH]: 0 }))

    await app.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('açılıştaki 10 sn beklemede business kopup gelirse açılış yakalamasından önce yakalama çalışmaz', async () => {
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
    expect(reasons()).toEqual(['açılış'])

    await app.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ilk yakalama başarısızsa yeniden denenir; gap satırları çoğalmaz, bayat heartbeat sahte gap yazmaz', async () => {
    withDb(join(dir, 'radar.db'), db => kvSet(db, 'lastAlive', NOW0 - 10 * MIN))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { clock, dbPath, start, count } = setup({ initialDays: 1, fakeOpts: { failOnce: { path: HISTORY, page: 1, code: '50000' } } })
    let ready = false
    const app = await start()
    void app.ready.then(() => { ready = true })

    await vi.waitFor(() => expect(errors).toHaveBeenCalled())
    expect(ready).toBe(false)
    const s = await sse(app)
    // Init öncesi de seviye ucu yanıt verir (boş).
    const early = await get<LevelsPayload>(app, `/api/levels?symbol=${BTC}`)
    expect(early.status).toBe(200)
    expect(early.body.levels).toEqual([])
    const gaps = offlineGaps((await get<SystemStatus>(app, '/api/system')).body)
    expect(gaps).toHaveLength(4)
    expect(gaps.every(g => g.fromTs === NOW0 - 10 * MIN && g.toTs === NOW0)).toBe(true)

    // Yeniden deneme anında heartbeat 61 sn bayat (ör. geç kalan zamanlayıcı).
    clock.t += 5_000
    withDb(dbPath, db => kvSet(db, 'lastAlive', clock.t - 61_000))
    await vi.advanceTimersByTimeAsync(5_000)
    await app.ready
    expect(reasons()).toEqual(['açılış', 'yeniden deneme'])
    expect(count(HISTORY)).toBeGreaterThan(1)
    await vi.waitFor(() => expect(s.catchups()).toEqual([{ reason: 'yeniden deneme', candlesOnly: false, at: clock.t }]))
    await s.close()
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

// --- Aşama 2: sinyal motoru, sonuç takibi ve Telegram bağlantısı ---

const BAR_OPEN = tfStart(NOW0, '15m') // 00:30; 15m tetik mumu 00:30–00:45
const BAR_END = BAR_OPEN + 15 * MIN
const WICK_TS = BAR_END - MIN // 00:44

/**
 * BTC 00:44 mumu, tüm geçmişin altındaki manuel seviyeye fitil atıp üstünde kapanır: 00:30–00:45 15m mumu
 * seviyede LONG tepki adayı olur. Seviye en düşük fiyatın altında: başka bölgeyle birleşmez, başka bölge tetiklenmez.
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

/** Sahte Telegram botu (ağ yok): start/stop davranışı testten verilir. */
function fakeBot(o: { start: () => Promise<void>; stop: () => Promise<void> }): BotLike {
  return {
    api: { config: { use: () => {} } }, command: () => {}, on: () => {}, catch: () => {}, start: o.start, stop: o.stop,
  } as unknown as BotLike
}

describe('startApp: sinyaller ve Telegram', () => {
  it('canlı 15m kapanışında sinyal adayı kaydedilir ve SSE signal olayı gider', async () => {
    let level = 0
    const { clock, dbPath, start, store } = setup({ mutate: s => { level = wickToLevel(s) } })
    const manualId = withDb(dbPath, db => {
      kvSet(db, 'signalSettings', { triggers: ['reaction'] }) // varsayılan tetik listesi boş
      return addManualLevel(db, BTC, level, 'test')
    })
    const app = await start()
    await app.ready
    const s = await sse(app)

    // 00:40–00:44 mumları business akışından, her biri kapanıştan 5 sn sonra (canlı).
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

  it('uyanmada REST ile dolan tetik mumu sinyal üretmez; açık sinyal o mumlarla sonuçlanır', async () => {
    let level = 0
    const { clock, dbPath, start, store } = setup({ mutate: s => { level = wickToLevel(s) } })
    const first = store.get(BTC)!.find(c => c.ts === tfStart(NOW0, '1m'))! // 00:40: henüz kayıtlı değil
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

    clock.t += 6 * MIN // 00:44 fitili ve 00:45 kapanışı uykuda kalır
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.waitFor(() => expect(reasons()).toEqual(['açılış', 'uyanma', CANDLES_ONLY]))
    await vi.waitFor(async () => {
      const sig = (await get<{ signal: Signal }>(app, `/api/signals/${openId}`)).body.signal
      expect(sig).toMatchObject({ state: 'tp1', tp1Hit: true, resolvedAt: first.ts })
    })
    expect(s.events.some(e => e.event === 'signalUpdate')).toBe(true)
    expect(s.events.some(e => e.event === 'signal')).toBe(false)
    const rows = (await get<Signal[]>(app, '/api/signals?sent=all')).body
    expect(rows.map(r => r.id)).toEqual([openId])
    // Tetikleyen 00:44 fitili kayıtlı: aday yalnızca REST ile geldiği için yok.
    await s.close()
    await app.stop()
    expect(withDb(dbPath, db => getCandles(db, BTC, WICK_TS, WICK_TS + MIN))[0]?.l).toBe(level - 0.1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('token yokken Telegram kapalıdır, bot kurulmaz ve uygulama normal çalışır', async () => {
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

  it('token ve sohbet varken Telegram çalışır; stop botu durdurur ve zamanlayıcı bırakmaz', async () => {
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

  it('Telegram hatası uygulamayı durdurmaz; takılan bot.stop() kapanışı en çok birkaç sn geciktirir', async () => {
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
    expect(errors.mock.calls.some(c => String(c[0]).includes('[telegram] bot durdu'))).toBe(true)

    let stopped = false
    const stopping = app.stop().then(() => { stopped = true })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(5_000)
    await stopping
    expect(vi.getTimerCount()).toBe(0)
  })
})
