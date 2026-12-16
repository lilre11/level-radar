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
const T0 = Date.UTC(2026, 11, 1, 10, 0) // close of the trigger candle (15m); scanning starts from this minute
const at = (i: number) => T0 + i * MIN
const DEADLINE = T0 + 48 * 15 * MIN

type P = Partial<Candle>

/** LONG: entry 100, SL 95 (risk 5), TP1 110 (R1 = 2), TP2 120 (R2 = 4). */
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
/** SHORT mirror: entry 100, SL 105, TP1 90, TP2 80. */
const mkShort = (over: Partial<Omit<Signal, 'id'>> = {}) =>
  mk({ direction: 'short', sl: 105, tp1: 90, tp2: 80, ...over })

/** Default fee 0.05%: cost = 2 × 0.0005 × 100 / 5 = 0.02R. */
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
  /** A single 1m candle at the i-th minute (ts = T0 + i min); default o=h=l=c=100. */
  const put = (i: number, p: P = {}) => upsertCandles(db, SYM, makeCandles(at(i), 1, () => p))
  const flat = (from: number, n: number, price: number) =>
    upsertCandles(db, SYM, makeCandles(at(from), n, () => ({ o: price, h: price, l: price, c: price })))
  const secReqs = () => requests.filter(u => u.searchParams.get('bar') === '1s')
  return { db, bus, rest, tracker, emitted, put, flat, secReqs, add: (s: Omit<Signal, 'id'>) => insertSignal(db, s) }
}

/**
 * The 60 1 s candles of the i-th minute; `marks` second → partial OHLC. The other seconds sit at the flat `base` price
 * (above the entry for LONG, below for SHORT: so the entry is not counted as touched after TP1).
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
  it('SL → −1R, net with the fee deducted; update record and event', async () => {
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

  it('scanning starts from the first 1m candle after the trigger close', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(-1, { l: 90 }) // the last minute of the trigger candle: not scanned
    t.put(0)
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'open', lastCheckedTs: at(0) })
  })

  it('TP1 then TP2 → 0.5·R1 + 0.5·R2; two updates in order', async () => {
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

  it('TP1 then a return to the entry → BE = 0.5·R1', async () => {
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

  it('touching the entry on the TP1 candle does not count as BE; the BE check starts from the next candle', async () => {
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

  it('after TP1, TP2 and the entry in the same candle → BE', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 110 })
    t.put(1, { h: 121, l: 99 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'be', rGross: 1 })
  })

  it('on the 1m TP1 candle (no 1 s data) TP2 and the entry are not counted; the following candles decide', async () => {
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

  it('if only TP2 is touched on the 1m TP1 candle it is not resolved; TP2 on the next candle → tp2', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 125, l: 101 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp1', resolvedAt: null })
    t.put(1, { h: 120, l: 105 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp2', rGross: 3, resolvedAt: at(1) })
  })

  it('single-target signal: TP1 → resolved, R = R1', async () => {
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

  it('ambiguous minute: a single 1 s request, SL first → sl', async () => {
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

  it('ambiguous minute: 1 s data shows TP1 first, no touch in the rest of the minute → tp1, continue from the next 1m candle', async () => {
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

  it('ambiguous minute: 1 s data shows TP1 first, a drop to the entry in the same minute → be (at that second)', async () => {
    const t = setup({ seconds: seconds(0, { 5: { h: 110 }, 30: { l: 94 }, 40: { h: 120 } }) })
    const id = t.add(mk())
    t.put(0, { h: 120, l: 94 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'be', tp1Hit: true, rGross: 1, resolvedAt: at(0) + 30_000 })
    expect(listSignalUpdates(t.db, id).map(u => [u.state, u.ts])).toEqual([['tp1', at(0) + 5000], ['be', at(0) + 30_000]])
  })

  it('ambiguous minute: 1 s data shows TP1 first, TP2 in the same minute → tp2; be if the entry is also in the same second', async () => {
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

  it('no 1 s data → ambiguous (rGross −1, the fee is deducted from net too)', async () => {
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

  it('if the 1 s request fails, or both are in the same second → ambiguous', async () => {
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

  it('timeout before TP1: the R at the close when 48 × 15m are up', async () => {
    const t = setup()
    const id = t.add(mk())
    t.flat(0, 719, 101)
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'open', lastCheckedTs: at(718) })
    t.put(719, { o: 101, h: 103, l: 101, c: 102 })
    t.put(720, { l: 90 }) // outside the period: not scanned
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'timeout', tp1Hit: false, resolvedAt: DEADLINE, lastCheckedTs: at(719) })
    expect(s.rGross).toBeCloseTo(0.4, 12)
    expect(s.rNet).toBeCloseTo(net(0.4), 12)
    expect(listSignalUpdates(t.db, id).at(-1)).toMatchObject({ ts: DEADLINE, state: 'timeout', price: 102 })
  })

  it('1m signal: timeout when 48 one-minute candles are up', async () => {
    const t = setup()
    const id = t.add(mk({ tf: '1m' }))
    t.flat(0, 47, 101)
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'open', lastCheckedTs: at(46) })
    t.put(47, { o: 101, h: 103, l: 101, c: 102 })
    t.put(48, { l: 90 }) // outside the period: not scanned
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'timeout', tp1Hit: false, resolvedAt: T0 + 48 * MIN, lastCheckedTs: at(47) })
    expect(s.rGross).toBeCloseTo(0.4, 12)
  })

  it('timeout after TP1: 0.5·R1 + 0.5·R(close)', async () => {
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

  it('MFE/MAE (R) is updated on every candle', async () => {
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

  it('netR uses the fee from the settings (0.1% → 0.04R)', async () => {
    const t = setup()
    kvSet(t.db, 'positionSettings', { feePct: 0.1 })
    const id = t.add(mk())
    t.put(0, { h: 110 })
    t.put(1, { h: 125, l: 101 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)!.rNet).toBeCloseTo(3 - 0.04, 12)
  })

  it('a young 1m hole (≤ 2 h) stops the scan; when the minute is filled in later it resumes where it left off', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0)
    t.put(2, { l: 94 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'open', lastCheckedTs: at(0) })
    t.put(1, { h: 111 })
    await t.tracker.resolveAll()
    // TP1 in the 1st minute, below the entry in the 2nd → BE (not SL)
    expect(getSignal(t.db, id)).toMatchObject({ state: 'be', tp1Hit: true, rGross: 1, resolvedAt: at(2) })
    expect(t.emitted.map(e => e.update.state)).toEqual(['tp1', 'be'])
  })

  it('young hole: the newest candle exactly 2 h after the hole → stays open; resolved once the minute arrives', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0)
    t.put(121) // newest − hole(1) = 120 min: not counted as permanent
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'open', resolvedAt: null, lastCheckedTs: at(0) })
    t.put(1, { l: 94 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'sl', rGross: -1, resolvedAt: at(1) })
  })

  it('permanent hole (older than 2 h) → ambiguous, resolvedAt = the hole minute', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { h: 104, l: 99 })
    t.put(122) // newest − hole(1) = 121 min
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

  it('a state change is atomic: if the update row cannot be written the signal row does not change either, and there is no event', async () => {
    const t = setup()
    const id = t.add(mk())
    t.put(0, { l: 94 })
    t.db.exec('DROP TABLE signal_updates')
    await expect(t.tracker.resolveAll()).rejects.toThrow()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'open', rGross: null, resolvedAt: null, lastCheckedTs: T0 - MIN })
    expect(t.emitted).toEqual([])
  })
})

describe('OutcomeTracker — SHORT mirrors', () => {
  it('SL → −1R', async () => {
    const t = setup()
    const id = t.add(mkShort())
    t.put(0, { h: 105 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'sl', rGross: -1, resolvedAt: at(0) })
  })

  it('TP1 then TP2 → 3R', async () => {
    const t = setup()
    const id = t.add(mkShort())
    t.put(0, { l: 89 })
    t.put(1, { l: 80, h: 95 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp2', tp1Hit: true, rGross: 3 })
  })

  it('touching the entry on the TP1 candle is not BE; a return to the entry on the next candle → BE', async () => {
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

  it('single target → R1; MFE/MAE mirrored', async () => {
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

  it('ambiguous minute, 1 s: SL first → sl; TP1 first then a return to the entry → be', async () => {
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

  it('timeout before TP1', async () => {
    const t = setup()
    const id = t.add(mkShort())
    t.flat(0, 720, 101)
    await t.tracker.resolveAll()
    const s = getSignal(t.db, id)!
    expect(s).toMatchObject({ state: 'timeout', resolvedAt: DEADLINE })
    expect(s.rGross).toBeCloseTo(-0.2, 12)
  })
})

describe('OutcomeTracker — candidates and skipped', () => {
  it('an unsent sl_too_wide candidate is resolved too', async () => {
    const t = setup()
    const id = t.add(mk({ sent: false, reasons: ['sl_too_wide'], primaryState: 'sl_too_wide' }))
    t.put(0, { l: 95 })
    await t.tracker.resolveAll()
    expect(getSignal(t.db, id)).toMatchObject({ state: 'sl', rGross: -1 })
  })

  it('data_gap / no_target: not resolved like a trade; resolvedAt = ts, no update, not listed again', async () => {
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

describe('OutcomeTracker — triggering and ordering', () => {
  it("candles filled in later by REST: 'catchup:done' triggers resolution", async () => {
    const t = setup()
    t.tracker.start()
    const id = t.add(mk())
    t.put(0, { l: 94 }) // written without an event being emitted (REST backfill)
    t.bus.emit('catchup:done', { reason: 'test', candlesOnly: true, at: 0 })
    await vi.waitFor(() => expect(getSignal(t.db, id)!.state).toBe('sl'))
    t.tracker.stop()
  })

  it("'candle1m:stored' (live or not) triggers resolution; after stop() it does not", async () => {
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

  it('two simultaneous resolveAll calls make a single scan', async () => {
    const t = setup({ seconds: seconds(0, { 10: { l: 94 }, 20: { h: 111 } }) }, f => async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      await new Promise(r => setTimeout(r, 10)) // let the second call arrive while the request is in flight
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

  it('a call arriving during a run also scans the new candles', async () => {
    const t = setup({ seconds: seconds(0, { 10: { h: 111 } }) }, f => async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      await new Promise(r => setTimeout(r, 10))
      return f(input, init)
    })
    const id = t.add(mk())
    t.put(0, { h: 111, l: 94 })
    const first = t.tracker.resolveAll()
    t.put(1, { h: 121, l: 101 }) // arrived after the first scan read minute 0
    const second = t.tracker.resolveAll()
    await Promise.all([first, second])
    expect(getSignal(t.db, id)).toMatchObject({ state: 'tp2', rGross: 3 })
  })

  it('a rejected run is logged, there is no unhandled rejection', async () => {
    const t = setup()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    t.tracker.start()
    t.db.close()
    t.bus.emit('catchup:done', { reason: 'test', candlesOnly: false, at: 0 })
    await vi.waitFor(() => expect(spy).toHaveBeenCalled())
    t.tracker.stop()
  })
})
