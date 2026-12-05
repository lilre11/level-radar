import { describe, it, expect, vi, afterEach } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { kvSet } from '../../../src/server/db/kv.ts'
import { getSignal, insertSignal, listOpenSignals, listSignalUpdates } from '../../../src/server/db/signals.ts'
import { Bus } from '../../../src/server/bus.ts'
import type { BusEvents } from '../../../src/server/bus.ts'
import { OkxRest } from '../../../src/server/feeds/okx/rest.ts'
import { OutcomeTracker } from '../../../src/server/signals/outcome.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { fakeOkxFetch } from '../../helpers/fakeOkx.ts'
import type { FakeOkxOpts } from '../../helpers/fakeOkx.ts'
import { MIN } from '../../../src/shared/time.ts'
import type { Candle } from '../../../src/shared/types.ts'
import type { Signal } from '../../../src/shared/signals.ts'

const SYM = 'BTC-USDT-SWAP'
const T0 = Date.UTC(2026, 11, 1, 10, 0) // tetik mumunun (15m) kapanışı; tarama bu dakikadan başlar
const at = (i: number) => T0 + i * MIN
const DEADLINE = T0 + 48 * 15 * MIN

type P = Partial<Candle>

/** LONG: giriş 100, SL 95 (risk 5), TP1 110 (R1 = 2), TP2 120 (R2 = 4). */
function mk(over: Partial<Omit<Signal, 'id'>> = {}): Omit<Signal, 'id'> {
  return {
    ts: T0, symbol: SYM, tf: '15m', trigger: 'reaction', direction: 'long',
    entry: 100, sl: 95, tp1: 110, tp2: 120, score: 70, scoreParts: [],
    zoneMembers: ['a'], families: ['daily'], levelsSnapshot: [], notes: [],
    paramVersion: 1, sent: true, reasons: [], primaryState: null,
    state: 'open', tp1Hit: false, rGross: null, rNet: null, mfeR: 0, maeR: 0,
    resolvedAt: null, lastCheckedTs: T0 - MIN, userAction: null, telegramMsgId: null,
    ...over,
  }
}
/** SHORT aynası: giriş 100, SL 105, TP1 90, TP2 80. */
const mkShort = (over: Partial<Omit<Signal, 'id'>> = {}) =>
  mk({ direction: 'short', sl: 105, tp1: 90, tp2: 80, ...over })

/** Varsayılan ücret %0,05: maliyet = 2 × 0,0005 × 100 / 5 = 0,02R. */
const net = (r: number, fee = 0.02) => r - fee

function setup(fake: FakeOkxOpts = {}, fetchWrap?: (f: typeof fetch) => typeof fetch) {
  const db = openDb(':memory:')
  const bus = new Bus()
  const requests: URL[] = []
  const base = fakeOkxFetch(new Map(), { requests, ...fake })
  let t = 0
  const rest = new OkxRest({ fetchFn: fetchWrap ? fetchWrap(base) : base, sleep: async () => {}, now: () => (t += 500) })
  const tracker = new OutcomeTracker({ db, bus, rest })
  const emitted: Array<BusEvents['signal:update']> = []
  bus.on('signal:update', p => emitted.push(p))
  /** i'inci dakikaya (ts = T0 + i dk) tek 1m mum; varsayılan o=h=l=c=100. */
  const put = (i: number, p: P = {}) => upsertCandles(db, SYM, makeCandles(at(i), 1, () => p))
  const flat = (from: number, n: number, price: number) =>
    upsertCandles(db, SYM, makeCandles(at(from), n, () => ({ o: price, h: price, l: price, c: price })))
  const secReqs = () => requests.filter(u => u.searchParams.get('bar') === '1s')
  return { db, bus, rest, tracker, emitted, put, flat, secReqs, add: (s: Omit<Signal, 'id'>) => insertSignal(db, s) }
}

/**
 * i'inci dakikanın 60 adet 1 sn mumu; `marks` saniye → kısmi OHLC. Diğer saniyeler `base` düz fiyatında
 * (LONG için girişin üstü, SHORT için altı: TP1 sonrası girişe değmiş sayılmasın).
 */
function seconds(i: number, marks: Record<number, P>, base = 102): Map<string, Candle[]> {
  const rows = Array.from({ length: 60 }, (_, k) => ({
    ts: at(i) + k * 1000, o: base, h: base, l: base, c: base,
    volCoin: 1, volQuote: 1, takerBuyCoin: null, takerCoverage: null, ...marks[k],
  }))
  return new Map([[SYM, rows]])
}

afterEach(() => { vi.restoreAllMocks() })

describe('OutcomeTracker — LONG', () => {
  it('SL → −1R, net ücret düşülmüş; güncelleme kaydı ve olay', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 101, l: 99 })
    t.put(1, { l: 94.5 })
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'sl', tp1Hit: false, rGross: -1, resolvedAt: at(1), lastCheckedTs: at(1) })
    expect(s.rNet).toBeCloseTo(net(-1), 12)
    expect(listSignalUpdates(t.db, id)).toEqual([
      { signalId: id, ts: at(1), state: 'sl', price: 95, rGross: -1, rNet: s.rNet },
    ])
    expect(t.emitted).toHaveLength(1)
    expect(t.emitted[0]!.signal).toEqual(s)
    expect(t.emitted[0]!.update.state).toBe('sl')
    expect(listOpenSignals(t.db)).toEqual([])
  })

  it('tarama tetik kapanışından sonraki ilk 1m mumdan başlar', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(-1, { l: 90 }) // tetik mumunun son dakikası: taranmaz
    t.put(0)
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'open', lastCheckedTs: at(0) })
  })

  it('TP1 sonra TP2 → 0,5·R1 + 0,5·R2; iki güncelleme sırayla', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 110 })
    t.put(1, { h: 105, l: 101 })
    t.put(2, { h: 120.5, l: 104 })
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'tp2', tp1Hit: true, rGross: 3, resolvedAt: at(2) })
    expect(s.rNet).toBeCloseTo(net(3), 12)
    expect(listSignalUpdates(t.db, id)).toEqual([
      { signalId: id, ts: at(0), state: 'tp1', price: 110, rGross: null, rNet: null },
      { signalId: id, ts: at(2), state: 'tp2', price: 120, rGross: 3, rNet: s.rNet },
    ])
    expect(t.emitted.map(e => e.update.state)).toEqual(['tp1', 'tp2'])
    expect(t.emitted[0]!.signal).toMatchObject({ state: 'tp1', tp1Hit: true, resolvedAt: null })
  })

  it('TP1 sonra girişe dönüş → BE = 0,5·R1', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 111 })
    t.put(1, { h: 108, l: 100 })
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'be', tp1Hit: true, rGross: 1, resolvedAt: at(1) })
    expect(s.rNet).toBeCloseTo(net(1), 12)
    expect(listSignalUpdates(t.db, id).map(u => [u.state, u.price])).toEqual([['tp1', 110], ['be', 100]])
  })

  it('TP1 mumunda girişe değmek BE sayılmaz; BE kontrolü sonraki mumdan başlar', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 110, l: 99 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp1', tp1Hit: true, resolvedAt: null, rGross: null })
    expect(listOpenSignals(t.db).map(s => s.id)).toEqual([id])
    t.put(1, { h: 109, l: 100.5 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp1', resolvedAt: null })
    t.put(2, { l: 99.9 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'be', rGross: 1, resolvedAt: at(2) })
    expect(t.emitted.map(e => e.update.state)).toEqual(['tp1', 'be'])
  })

  it('TP1 sonrası aynı mumda TP2 ve giriş → BE', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 110 })
    t.put(1, { h: 121, l: 99 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'be', rGross: 1 })
  })

  it('1m TP1 mumunda (1 sn yok) TP2 ve giriş sayılmaz; sonraki mumlar karar verir', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 125, l: 99 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp1', tp1Hit: true, rGross: null, resolvedAt: null })
    t.put(1, { h: 109, l: 100 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'be', rGross: 1, resolvedAt: at(1) })
    expect(t.emitted.map(e => e.update.state)).toEqual(['tp1', 'be'])
  })

  it('1m TP1 mumunda yalnızca TP2 değerse çözülmez; sonraki mumda TP2 → tp2', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 125, l: 101 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp1', resolvedAt: null })
    t.put(1, { h: 120, l: 105 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp2', rGross: 3, resolvedAt: at(1) })
  })

  it('tek hedefli sinyalde TP1 → çözüldü, R = R1', async () => {
    const t = setup()
    const id = t.add(mk({ tp2: null }))
    t.put(0, { h: 110.2 })
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'tp1', tp1Hit: true, rGross: 2, resolvedAt: at(0) })
    expect(s.rNet).toBeCloseTo(net(2), 12)
    expect(listSignalUpdates(t.db, id)).toEqual([
      { signalId: id, ts: at(0), state: 'tp1', price: 110, rGross: 2, rNet: s.rNet },
    ])
    expect(listOpenSignals(t.db)).toEqual([])
  })

  it('belirsiz dakika: tek 1 sn isteği, önce SL → sl', async () => {
    const t = setup({ seconds: seconds(3, { 10: { l: 94 }, 20: { h: 111 } }) })
    const id = t.add(mk())
    t.flat(0, 3, 100)
    t.put(3, { h: 111, l: 94 })
    await t.tracker.resolveAll()
    expect(t.secReqs()).toHaveLength(1)
    const q = t.secReqs()[0]!
    expect(q.pathname).toBe('/api/v5/market/history-candles')
    expect(Object.fromEntries(q.searchParams)).toEqual({ instId: SYM, bar: '1s', limit: '60', after: String(at(4)) })
    expect(getSignal(t.db, id)).toMatchObject({ state: 'sl', rGross: -1, tp1Hit: false, resolvedAt: at(3) + 10_000 })
  })

  it('belirsiz dakika: 1 sn önce TP1, dakikanın kalanında dokunuş yok → tp1, sonraki 1m mumdan devam', async () => {
    const t = setup({ seconds: seconds(0, { 5: { h: 110 } }) })
    const id = t.add(mk())
    t.put(0, { h: 110, l: 94 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp1', tp1Hit: true, resolvedAt: null })
    expect(listSignalUpdates(t.db, id)).toEqual([
      { signalId: id, ts: at(0) + 5000, state: 'tp1', price: 110, rGross: null, rNet: null },
    ])
    t.put(1, { h: 120.5, l: 101 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp2', rGross: 3, resolvedAt: at(1) })
  })

  it('belirsiz dakika: 1 sn önce TP1, aynı dakikada girişe düşüş → be (o saniyede)', async () => {
    const t = setup({ seconds: seconds(0, { 5: { h: 110 }, 30: { l: 94 }, 40: { h: 120 } }) })
    const id = t.add(mk())
    t.put(0, { h: 120, l: 94 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'be', tp1Hit: true, rGross: 1, resolvedAt: at(0) + 30_000 })
    expect(listSignalUpdates(t.db, id).map(u => [u.state, u.ts])).toEqual([['tp1', at(0) + 5000], ['be', at(0) + 30_000]])
  })

  it('belirsiz dakika: 1 sn önce TP1, aynı dakikada TP2 → tp2; aynı saniyede giriş de varsa be', async () => {
    const a = setup({ seconds: seconds(0, { 5: { h: 110 }, 40: { h: 120 } }) })
    const ida = a.add(mk())
    a.put(0, { h: 120, l: 94 })
    await a.tracker.resolveAll()
    expect(getSignal(a.db, ida)).toMatchObject({ state: 'tp2', rGross: 3, resolvedAt: at(0) + 40_000 })

    const b = setup({ seconds: seconds(0, { 5: { h: 110 }, 40: { h: 120, l: 100 } }) })
    const idb = b.add(mk())
    b.put(0, { h: 120, l: 94 })
    await b.tracker.resolveAll()
    expect(getSignal(b.db, idb)).toMatchObject({ state: 'be', rGross: 1, resolvedAt: at(0) + 40_000 })
  })

  it('1 sn verisi yok → ambiguous (rGross −1, net de düşülür)', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 111, l: 94 })
    await t.tracker.resolveAll()
    expect(t.secReqs()).toHaveLength(1)
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'ambiguous', tp1Hit: false, rGross: -1, resolvedAt: at(0) })
    expect(s.rNet).toBeCloseTo(net(-1), 12)
    expect(t.emitted.map(e => e.update.state)).toEqual(['ambiguous'])
  })

  it('1 sn isteği hata verirse ya da aynı saniyede ikisi → ambiguous', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const err = setup({ failOnce: { path: '/api/v5/market/history-candles', page: 1, code: '51001' } })
    const a = err.add(mk())
    err.put(0, { h: 111, l: 94 })
    await err.tracker.resolveAll()
    expect(getSignal(err.db, a)).toMatchObject({ state: 'ambiguous', rGross: -1 })
    expect(warn).toHaveBeenCalledTimes(1)

    const same = setup({ seconds: seconds(0, { 7: { h: 111, l: 94 } }) })
    const b = same.add(mk())
    same.put(0, { h: 111, l: 94 })
    await same.tracker.resolveAll()
    expect(getSignal(same.db, b)).toMatchObject({ state: 'ambiguous', rGross: -1 })
  })

  it('zaman aşımı TP1 öncesi: 48 × 15m dolunca kapanıştaki R', async () => {
    const t = setup()
    const id = t.add(mk())
    t.flat(0, 719, 101)
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'open', lastCheckedTs: at(718) })
    t.put(719, { o: 101, h: 103, l: 101, c: 102 })
    t.put(720, { l: 90 }) // süre dışı: taranmaz
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'timeout', tp1Hit: false, resolvedAt: DEADLINE, lastCheckedTs: at(719) })
    expect(s.rGross).toBeCloseTo(0.4, 12)
    expect(s.rNet).toBeCloseTo(net(0.4), 12)
    expect(listSignalUpdates(t.db, id).at(-1)).toMatchObject({ ts: DEADLINE, state: 'timeout', price: 102 })
  })

  it('1m sinyal: 48 bir dakikalık mum dolunca zaman aşımı', async () => {
    const t = setup()
    const id = t.add(mk({ tf: '1m' }))
    t.flat(0, 47, 101)
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'open', lastCheckedTs: at(46) })
    t.put(47, { o: 101, h: 103, l: 101, c: 102 })
    t.put(48, { l: 90 }) // süre dışı: taranmaz
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'timeout', tp1Hit: false, resolvedAt: T0 + 48 * MIN, lastCheckedTs: at(47) })
    expect(s.rGross).toBeCloseTo(0.4, 12)
  })

  it('zaman aşımı TP1 sonrası: 0,5·R1 + 0,5·R(kapanış)', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 110 })
    t.flat(1, 719, 104)
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'timeout', tp1Hit: true, resolvedAt: DEADLINE })
    expect(s.rGross).toBeCloseTo(0.5 * 2 + 0.5 * 0.8, 12)
    expect(t.emitted.map(e => e.update.state)).toEqual(['tp1', 'timeout'])
  })

  it('MFE/MAE (R) her mumda güncellenir', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 104, l: 98 })
    t.put(1, { h: 106, l: 99 })
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s.state).toBe('open')
    expect(s.mfeR).toBeCloseTo(1.2, 12)
    expect(s.maeR).toBeCloseTo(-0.4, 12)
  })

  it('netR ayardaki ücretle (%0,1 → 0,04R)', async () => {
    const t = setup()
    kvSet(t.db, 'positionSettings', { feePct: 0.1 })
    const id = t.add(mk())
    t.put(0, { h: 110 })
    t.put(1, { h: 125, l: 101 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)!.rNet).toBeCloseTo(3 - 0.04, 12)
  })

  it('genç 1m deliği (≤ 2 sa) taramayı durdurur; dakika sonradan dolunca kaldığı yerden tarar', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0)
    t.put(2, { l: 94 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'open', lastCheckedTs: at(0) })
    t.put(1, { h: 111 })
    await t.tracker.resolveAll()
    // 1. dakikada TP1, 2. dakikada girişin altı → BE (SL değil)
    expect(getSignal(t.db, id)).toMatchObject({ state: 'be', tp1Hit: true, rGross: 1, resolvedAt: at(2) })
    expect(t.emitted.map(e => e.update.state)).toEqual(['tp1', 'be'])
  })

  it('genç delik: en yeni mum delikten tam 2 sa sonra → açık kalır; dakika gelince çözülür', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0)
    t.put(121) // en yeni − delik(1) = 120 dk: kalıcı sayılmaz
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'open', resolvedAt: null, lastCheckedTs: at(0) })
    t.put(1, { l: 94 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'sl', rGross: -1, resolvedAt: at(1) })
  })

  it('kalıcı delik (2 sa\'ten eski) → ambiguous, resolvedAt = delik dakikası', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 104, l: 99 })
    t.put(122) // en yeni − delik(1) = 121 dk
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'ambiguous', tp1Hit: false, rGross: -1, resolvedAt: at(1), lastCheckedTs: at(0) })
    expect(s.rNet).toBeCloseTo(net(-1), 12)
    expect(s.mfeR).toBeCloseTo(0.8, 12)
    expect(listSignalUpdates(t.db, id)).toEqual([
      { signalId: id, ts: at(1), state: 'ambiguous', price: 95, rGross: -1, rNet: s.rNet },
    ])
    expect(t.emitted.map(e => e.update.state)).toEqual(['ambiguous'])
    expect(listOpenSignals(t.db)).toEqual([])
  })

  it('durum değişimi atomik: güncelleme satırı yazılamazsa sinyal satırı da değişmez, olay yok', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { l: 94 })
    t.db.exec('DROP TABLE signal_updates')
    await expect(t.tracker.resolveAll()).rejects.toThrow()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'open', rGross: null, resolvedAt: null, lastCheckedTs: T0 - MIN })
    expect(t.emitted).toEqual([])
  })
})

describe('OutcomeTracker — SHORT aynaları', () => {
  it('SL → −1R', async () => {
    const t = setup()
    const id = t.add(mkShort())
    t.put(0, { h: 105 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'sl', rGross: -1, resolvedAt: at(0) })
  })

  it('TP1 sonra TP2 → 3R', async () => {
    const t = setup()
    const id = t.add(mkShort())
    t.put(0, { l: 89 })
    t.put(1, { l: 80, h: 95 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp2', tp1Hit: true, rGross: 3 })
  })

  it('TP1 mumunda girişe değmek BE değil; sonraki mumda girişe dönüş → BE', async () => {
    const t = setup()
    const id = t.add(mkShort())
    t.put(0, { l: 90, h: 100.5 })
    t.put(1, { l: 92, h: 99 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp1', resolvedAt: null })
    t.put(2, { l: 95, h: 100 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'be', rGross: 1 })
  })

  it('tek hedef → R1; MFE/MAE ayna', async () => {
    const t = setup()
    const id = t.add(mkShort({ tp2: null }))
    t.put(0, { l: 98, h: 102 })
    t.put(1, { l: 90 })
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'tp1', rGross: 2, resolvedAt: at(1) })
    expect(s.mfeR).toBeCloseTo(2, 12)
    expect(s.maeR).toBeCloseTo(-0.4, 12)
  })

  it('belirsiz dakika, 1 sn: önce SL → sl; önce TP1 sonra girişe dönüş → be', async () => {
    const a = setup({ seconds: seconds(0, { 3: { h: 106 }, 9: { l: 89 } }, 98) })
    const ida = a.add(mkShort())
    a.put(0, { h: 106, l: 89 })
    await a.tracker.resolveAll()
    expect(getSignal(a.db, ida)).toMatchObject({ state: 'sl', rGross: -1 })

    const b = setup({ seconds: seconds(0, { 3: { l: 89 }, 9: { h: 106 } }, 98) })
    const idb = b.add(mkShort())
    b.put(0, { h: 106, l: 89 })
    await b.tracker.resolveAll()
    expect(getSignal(b.db, idb)).toMatchObject({ state: 'be', tp1Hit: true, rGross: 1, resolvedAt: at(0) + 9000 })
  })

  it('zaman aşımı TP1 öncesi', async () => {
    const t = setup()
    const id = t.add(mkShort())
    t.flat(0, 720, 101)
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'timeout', resolvedAt: DEADLINE })
    expect(s.rGross).toBeCloseTo(-0.2, 12)
  })
})

describe('OutcomeTracker — adaylar ve atlananlar', () => {
  it('gönderilmemiş sl_too_wide adayı da sonuçlanır', async () => {
    const t = setup()
    const id = t.add(mk({ sent: false, reasons: ['sl_too_wide'], primaryState: 'sl_too_wide' }))
    t.put(0, { l: 95 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'sl', rGross: -1 })
  })

  it('data_gap / no_target: işlem gibi çözülmez; resolvedAt = ts, güncelleme yok, bir daha listelenmez', async () => {
    const t = setup()
    const gap = t.add(mk({ sent: false, reasons: ['data_gap'], primaryState: 'data_gap' }))
    const noTarget = t.add(mk({ sent: false, tp1: 100, tp2: null, reasons: ['no_target'], primaryState: 'no_target' }))
    t.put(0, { h: 101, l: 94 })
    await t.tracker.resolveAll()
    for (const id of [gap, noTarget]) {
      expect(getSignal(t.db, id)).toMatchObject({ state: 'open', resolvedAt: T0, rGross: null, rNet: null, tp1Hit: false })
      expect(listSignalUpdates(t.db, id)).toEqual([])
    }
    expect(t.emitted).toEqual([])
    expect(listOpenSignals(t.db)).toEqual([])
  })
})

describe('OutcomeTracker — tetikleme ve sıra', () => {
  it("REST ile sonradan dolan mumlar: 'catchup:done' çözümü tetikler", async () => {
    const t = setup()
    t.tracker.start()
    const id = t.add(mk())
    t.put(0, { l: 94 }) // olay yayınlanmadan yazıldı (REST geri doldurma)
    t.bus.emit('catchup:done', { reason: 'test', candlesOnly: true, at: 0 })
    await vi.waitFor(() => expect(getSignal(t.db, id)!.state).toBe('sl'))
    t.tracker.stop()
  })

  it("'candle1m:stored' (canlı ya da değil) çözümü tetikler; stop() sonrası tetiklemez", async () => {
    const t = setup()
    t.tracker.start()
    const id = t.add(mk())
    t.put(0, { h: 110 })
    t.bus.emit('candle1m:stored', { symbol: SYM, candle: makeCandles(at(0), 1)[0]!, live: false })
    await vi.waitFor(() => expect(getSignal(t.db, id)!.state).toBe('tp1'))
    t.tracker.stop()
    t.put(1, { h: 120 })
    t.bus.emit('candle1m:stored', { symbol: SYM, candle: makeCandles(at(1), 1)[0]!, live: true })
    await new Promise(r => setTimeout(r, 20))
    expect(getSignal(t.db, id)!.state).toBe('tp1')
  })

  it('aynı anda iki resolveAll çağrısı tek tarama yapar', async () => {
    const t = setup({ seconds: seconds(0, { 10: { l: 94 }, 20: { h: 111 } }) }, f => async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      await new Promise(r => setTimeout(r, 10)) // istek sürerken ikinci çağrı gelsin
      return f(input, init)
    })
    const id = t.add(mk())
    t.put(0, { h: 111, l: 94 })
    await Promise.all([t.tracker.resolveAll(), t.tracker.resolveAll()])
    expect(t.secReqs()).toHaveLength(1)
    expect(listSignalUpdates(t.db, id)).toHaveLength(1)
    expect(t.emitted).toHaveLength(1)
    expect(getSignal(t.db, id)!.state).toBe('sl')
  })

  it('çalışma sırasında gelen çağrı yeni mumları da tarar', async () => {
    const t = setup({ seconds: seconds(0, { 10: { h: 111 } }) }, f => async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      await new Promise(r => setTimeout(r, 10))
      return f(input, init)
    })
    const id = t.add(mk())
    t.put(0, { h: 111, l: 94 })
    const first = t.tracker.resolveAll()
    t.put(1, { h: 121, l: 101 }) // ilk tarama 0. dakikayı okuduktan sonra geldi
    const second = t.tracker.resolveAll()
    await Promise.all([first, second])
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp2', rGross: 3 })
  })

  it('reddedilen çalışma günlüğe yazılır, işlenmemiş ret olmaz', async () => {
    const t = setup()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    t.tracker.start()
    t.db.close()
    t.bus.emit('catchup:done', { reason: 'test', candlesOnly: false, at: 0 })
    await vi.waitFor(() => expect(spy).toHaveBeenCalled())
    t.tracker.stop()
  })
})
