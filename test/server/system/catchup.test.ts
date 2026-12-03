import { describe, expect, it, vi } from 'vitest'
import { Bus } from '../../../src/server/bus.ts'
import { openDb } from '../../../src/server/db/db.ts'
import { findMissingMinutes, getCandles, upsertCandles } from '../../../src/server/db/candles.ts'
import { listGaps } from '../../../src/server/db/gaps.ts'
import { kvGet, kvSet } from '../../../src/server/db/kv.ts'
import { getFunding, getOi } from '../../../src/server/db/series.ts'
import { OkxRest } from '../../../src/server/feeds/okx/rest.ts'
import { CandleIngest } from '../../../src/server/market/ingest.ts'
import { Recorder } from '../../../src/server/market/recorder.ts'
import { catchUp, startHeartbeat } from '../../../src/server/system/catchup.ts'
import { DAY, HOUR, MIN, tfStart } from '../../../src/shared/time.ts'
import type { Candle, InstrumentInfo } from '../../../src/shared/types.ts'
import { fakeOkxFetch } from '../../helpers/fakeOkx.ts'
import { makeCandles } from '../../helpers/candles.ts'

const I = 'BTC-USDT-SWAP'
const inst: InstrumentInfo = { instId: I, ctVal: 0.01, tickSz: 0.1, lotSz: 0.01 }
const NOW0 = Date.UTC(2026, 0, 10, 12, 0, 30)
const HISTORY = '/api/v5/market/history-candles'

function setup(opts: { fakeOpts?: Parameters<typeof fakeOkxFetch>[1]; wrap?: (f: typeof fetch) => typeof fetch; storeFrom?: number; storeMinutes?: number } = {}) {
  const clock = { t: NOW0 }
  const dayStart = tfStart(NOW0 - 2 * DAY, '1d')
  const toMin = tfStart(NOW0, '1m')
  const store = new Map<string, Candle[]>([[I, makeCandles(opts.storeFrom ?? dayStart, opts.storeMinutes ?? (toMin - dayStart) / MIN)]])
  const base = fakeOkxFetch(store, opts.fakeOpts)
  let rt = 0
  const rest = new OkxRest({ fetchFn: opts.wrap ? opts.wrap(base) : base, sleep: async () => {}, now: () => (rt += 500) })
  const bus = new Bus()
  const db = openDb(':memory:')
  const recorder = new Recorder({ bus, db, now: () => clock.t })
  recorder.start()
  const ingest = new CandleIngest({ bus, db, recorder, now: () => clock.t })
  ingest.start()
  const run = (extra: { candlesOnly?: boolean; offlineFrom?: number } = {}) =>
    catchUp({ rest, db, bus, ingest, instruments: [inst], now: () => clock.t, initialDays: 2, ...extra })
  return { clock, dayStart, toMin, store, rest, bus, db, ingest, run }
}

describe('catchUp', () => {
  it('boş DB, initialDays 2 -> aralıkta delik yok; ilerleme yayılır', async () => {
    const { db, bus, run, dayStart, toMin } = setup()
    const progress: number[] = []
    bus.on('backfill:progress', p => progress.push(p.doneMs / p.totalMs))
    await run({ candlesOnly: true })
    expect(findMissingMinutes(db, I, dayStart, toMin)).toEqual([])
    expect(getCandles(db, I, 0, Infinity)[0].ts).toBe(dayStart)
    expect(progress.length).toBeGreaterThan(1)
    expect(progress.at(-1)).toBe(1)
  })

  it('mevcut veri t-3sa’e kadar -> yalnızca ~180 dakika istenir', async () => {
    const requests: URL[] = []
    const { db, run, dayStart, toMin } = setup({ fakeOpts: { requests } })
    upsertCandles(db, I, makeCandles(dayStart, (toMin - 3 * HOUR - dayStart) / MIN))
    await run({ candlesOnly: true })
    const hist = requests.filter(r => r.pathname === HISTORY)
    expect(hist.length).toBe(1)
    expect(hist[0].searchParams.get('after')).toBe(String(toMin))
    expect(findMissingMinutes(db, I, dayStart, toMin)).toEqual([])
  })

  it('yarış penceresi sembolün kendi to değerinden başlar: uzun geri doldurmada saat ilerlese de eksik kalmaz', async () => {
    const { db, clock, run, dayStart, toMin } = setup({
      storeMinutes: (tfStart(NOW0, '1m') - tfStart(NOW0 - 2 * DAY, '1d')) / MIN + 40,
      wrap: base => (async (input, init) => {
        clock.t = NOW0 + 25 * MIN // geri doldurma sırasında 25 dk geçti; canlı kapanış gelmiyor
        return base(input, init)
      }) as typeof fetch,
    })
    await run({ candlesOnly: true })
    const end = tfStart(clock.t, '1m')
    expect(end - toMin).toBeGreaterThan(10 * MIN)
    expect(findMissingMinutes(db, I, dayStart, end)).toEqual([])
  })

  it('lastCandleTs gerisindeki delik doldurulur; en eski mumdan öteye istek gitmez', async () => {
    const requests: URL[] = []
    const { db, run, dayStart, toMin } = setup({ fakeOpts: { requests } })
    const hole = { from: toMin - 5 * HOUR, to: toMin - 5 * HOUR + 15 * MIN }
    upsertCandles(db, I, makeCandles(dayStart, (toMin - 3 * HOUR - dayStart) / MIN)
      .filter(c => c.ts < hole.from || c.ts >= hole.to))
    expect(findMissingMinutes(db, I, dayStart, toMin - 3 * HOUR)).toEqual([hole])
    await run({ candlesOnly: true })
    expect(findMissingMinutes(db, I, dayStart, toMin)).toEqual([])
    const afters = requests.filter(r => r.pathname === HISTORY).map(r => Number(r.searchParams.get('after')))
    expect(Math.min(...afters)).toBeGreaterThan(dayStart)
    expect(afters).toContain(hole.to)
  })

  it('geri doldurma sırasında gelen kapanış sonunda DB’dedir, delik yok', async () => {
    let live: (() => void) | null = null
    const { db, bus, clock, run, dayStart, toMin } = setup({
      storeMinutes: undefined,
      wrap: base => (async (input, init) => {
        if (live) { const f = live; live = null; f() }
        return base(input, init)
      }) as typeof fetch,
    })
    // mağaza yalnızca toMin'den önceki dakikaları içerir; toMin mumu canlı gelir
    const stored: boolean[] = []
    bus.on('candle1m:stored', e => stored.push(e.live))
    live = () => {
      clock.t = toMin + MIN + 2_000
      bus.emit('candle1m:closed', { symbol: I, candle: makeCandles(toMin, 1)[0], receivedAt: clock.t })
    }
    await run({ candlesOnly: true })
    expect(findMissingMinutes(db, I, dayStart, toMin + MIN)).toEqual([])
    expect(getCandles(db, I, toMin, toMin + MIN).length).toBe(1)
    expect(stored.at(-1)).toBe(false)
    expect(stored.length).toBe(1)
  })

  it('kalıcı REST hatasıyla düşen çağrı ikinci çağrıda tamamlanır; tutulan mum kaybolmaz', async () => {
    let broken = true
    let n = 0
    const { db, bus, run, dayStart, toMin } = setup({
      wrap: base => (async (input, init) => {
        if (broken && ++n > 3) throw new Error('network down')
        return base(input, init)
      }) as typeof fetch,
    })
    await expect(run({ candlesOnly: true })).rejects.toThrow('network down')
    bus.emit('candle1m:closed', { symbol: I, candle: makeCandles(toMin, 1)[0], receivedAt: NOW0 })
    broken = false
    await run({ candlesOnly: true })
    expect(findMissingMinutes(db, I, dayStart, toMin + MIN)).toEqual([])
  })

  it('eşzamanlı çağrılar sıraya girer', async () => {
    const order: string[] = []
    let inFlight = 0
    let maxInFlight = 0
    const { run } = setup({
      wrap: base => (async (input, init) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(r => setTimeout(r, 0))
        const res = await base(input, init)
        inFlight--
        return res
      }) as typeof fetch,
    })
    const a = run({ candlesOnly: true }).then(() => order.push('a'))
    const b = run({ candlesOnly: true }).then(() => order.push('b'))
    await Promise.all([a, b])
    expect(order).toEqual(['a', 'b'])
    expect(maxInFlight).toBe(1)
  })

  it('bir çağrı hata verse de sıradaki çağrı çalışır', async () => {
    let broken = true
    const { db, run, dayStart, toMin } = setup({
      wrap: base => (async (input, init) => {
        if (broken) throw new Error('down')
        return base(input, init)
      }) as typeof fetch,
    })
    const a = run({ candlesOnly: true })
    const aSettled = a.catch(() => 'failed')
    const b = (async () => { await aSettled; broken = false; return run({ candlesOnly: true }) })()
    expect(await aSettled).toBe('failed')
    await b
    expect(findMissingMinutes(db, I, dayStart, toMin)).toEqual([])
  })

  it('lastAlive 10 dk önce -> 4 akış için gap; 30 sn önce -> 0; candlesOnly -> 0', async () => {
    const a = setup()
    kvSet(a.db, 'lastAlive', NOW0 - 10 * MIN)
    await a.run({ candlesOnly: true })
    expect(listGaps(a.db, 10)).toEqual([])
    await a.run()
    const gaps = listGaps(a.db, 10)
    expect(gaps.map(g => g.stream).sort()).toEqual(['okx:funding-predicted', 'okx:liquidations', 'okx:oi-1m', 'okx:trades-taker'])
    expect(gaps.every(g => g.fromTs === NOW0 - 10 * MIN && g.toTs === NOW0 && g.reason === 'offline')).toBe(true)

    const b = setup()
    kvSet(b.db, 'lastAlive', NOW0 - 30_000)
    await b.run()
    expect(listGaps(b.db, 10)).toEqual([])
  })

  it('REST hatası gap satırlarını silmez', async () => {
    const { db, run } = setup({ wrap: () => (async () => { throw new Error('down') }) as typeof fetch })
    kvSet(db, 'lastAlive', NOW0 - 10 * MIN)
    await expect(run()).rejects.toThrow('down')
    expect(listGaps(db, 10).length).toBe(4)
  })

  it('çağrıdan hemen sonra lastAlive ezilse de özgün çevrimdışı süre kaydedilir', async () => {
    const { db, run } = setup()
    kvSet(db, 'lastAlive', NOW0 - 10 * MIN)
    const p = run()
    kvSet(db, 'lastAlive', NOW0)
    await p
    const gaps = listGaps(db, 10)
    expect(gaps.length).toBe(4)
    expect(gaps.every(g => g.fromTs === NOW0 - 10 * MIN)).toBe(true)
  })

  it('offlineFrom lastAlive’ı geçersiz kılar', async () => {
    const { db, run } = setup()
    kvSet(db, 'lastAlive', NOW0 - 10 * MIN)
    await run({ offlineFrom: NOW0 - 20 * MIN })
    expect(listGaps(db, 10).every(g => g.fromTs === NOW0 - 20 * MIN)).toBe(true)
    const b = setup()
    await b.run({ offlineFrom: NOW0 - 20 * MIN })
    expect(listGaps(b.db, 10).length).toBe(4)
  })

  it('lastAlive yoksa (ilk çalışma) gap yazılmaz', async () => {
    const { db, run } = setup()
    await run()
    expect(listGaps(db, 10)).toEqual([])
  })

  it('tam akış: OI ve funding geçmişi de yazılır', async () => {
    const t = tfStart(NOW0, '1h')
    const { db, run } = setup({
      fakeOpts: {
        oiHistory: new Map([[I, [{ ts: t, period: '1H', oiCoin: 42 }, { ts: tfStart(NOW0, '1m') - 5 * MIN, period: '5m', oiCoin: 43 }]]]),
        funding: new Map([[I, [{ fundingTime: t - 8 * HOUR, rate: 0.0001 }]]]),
      },
    })
    await run()
    expect(getOi(db, I, '1h', 0, Infinity).map(o => o.oiCoin)).toEqual([42])
    expect(getOi(db, I, '5m', 0, Infinity).map(o => o.oiCoin)).toEqual([43])
    expect(getFunding(db, I, 'settled', 0, Infinity).length).toBe(1)
  })

  it('OI geçmişi ucu hata verirse çağrı yine çözülür, mumlar tamamdır, hata günlüğe yazılır', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, run, dayStart, toMin } = setup({
      fakeOpts: { failOnce: { path: '/api/v5/rubik/stat/contracts/open-interest-history', page: 1, code: '50000' } },
    })
    await expect(run()).resolves.toBeUndefined()
    expect(findMissingMinutes(db, I, dayStart, toMin)).toEqual([])
    expect(errors).toHaveBeenCalledWith('[yakalama] OI/funding geçmişi alınamadı', expect.any(Error))
    errors.mockRestore()
  })
})

describe('startHeartbeat', () => {
  it('hemen bir kez yazar, sonra her dakika; stop durdurur', () => {
    const db = openDb(':memory:')
    let t = 1000
    let tick: () => void = () => {}
    let period = 0
    let cleared = false
    const fakeSet = ((fn: () => void, ms: number) => { tick = fn; period = ms; return 7 }) as unknown as typeof setInterval
    const orig = globalThis.clearInterval
    globalThis.clearInterval = (() => { cleared = true }) as typeof clearInterval
    try {
      const stop = startHeartbeat(db, () => t, fakeSet)
      expect(kvGet<number>(db, 'lastAlive')).toBe(1000)
      expect(period).toBe(60_000)
      t = 61_000
      tick()
      expect(kvGet<number>(db, 'lastAlive')).toBe(61_000)
      stop()
      expect(cleared).toBe(true)
    } finally {
      globalThis.clearInterval = orig
    }
  })
})
