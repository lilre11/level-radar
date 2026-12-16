import { afterEach, describe, it, expect, vi } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { upsertCandles1h } from '../../../src/server/db/candles1h.ts'
import { kvSet } from '../../../src/server/db/kv.ts'
import { addManualLevel, listProfiles, upsertProfile } from '../../../src/server/db/levels.ts'
import { Bus } from '../../../src/server/bus.ts'
import { LevelEngine, DEFAULT_LEVEL_SETTINGS } from '../../../src/server/levels/engine.ts'
import { deepReadyKey } from '../../../src/server/levels/deep.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { hourlyFlat, seedDeep } from '../../helpers/deep.ts'
import { DAY, HOUR, MIN } from '../../../src/shared/time.ts'
import type { Candle, LevelsPayload } from '../../../src/shared/types.ts'

const SYM = 'BTC-USDT-SWAP'
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const d1 = Date.UTC(2026, 11, 1) // Tuesday
const d2 = d1 + DAY
const d3 = d2 + DAY
const NOW = d3 + 10 * HOUR

function setup(opts: { upto?: number } = {}) {
  const db = openDb(':memory:')
  const bus = new Bus()
  let now = NOW
  upsertCandles(db, SYM, makeCandles(d1, 1440, i => (i === 10 ? { h: 101.5, l: 99 } : {})))
  upsertCandles(db, SYM, makeCandles(d2, 1440, i => (i === 20 ? { h: 105, l: 95 } : {})))
  upsertCandles(db, SYM, makeCandles(d3, opts.upto ?? 600))
  const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => now })
  return { db, bus, engine, setNow: (t: number) => { now = t } }
}
const tick = (bus: Bus, last: number) => bus.emit('ticker', { symbol: SYM, last, open24h: last, ts: NOW })
const kinds = (p: LevelsPayload) => p.levels.map(l => l.kind)
afterEach(() => { vi.restoreAllMocks() })

describe('LevelEngine', () => {
  it('init + ticker: static, VWAP and zones', () => {
    const { bus, engine } = setup()
    engine.start()
    engine.init()
    tick(bus, 100)
    engine.recompute(SYM)
    const p = engine.get(SYM)
    expect(kinds(p)).toEqual(expect.arrayContaining(['PDH', 'PDL', 'DO', 'VWAP_D', 'VWAP_W']))
    expect(p.levels.find(l => l.id === `VWAP_D:${d3}`)).toBeDefined()
    expect(p.zones.length).toBeGreaterThan(0)
    expect(p.price).toBe(100)
    expect(p.tol).toBeCloseTo(0.15, 9) // 1h candle exists but ATR=0 → pct·price
  })

  it('candle1m:stored → levels:update once', () => {
    const { bus, engine } = setup()
    engine.init()
    engine.start()
    const got: LevelsPayload[] = []
    bus.on('levels:update', p => got.push(p))
    const candle: Candle = makeCandles(d3 + 600 * MIN, 1)[0]!
    bus.emit('candle1m:stored', { symbol: SYM, candle, live: true })
    expect(got).toHaveLength(1)
    expect(got[0]!.symbol).toBe(SYM)
  })

  it('ticker does not recompute but updates the price', () => {
    const { bus, engine } = setup()
    engine.init()
    engine.start()
    let n = 0
    bus.on('levels:update', () => { n++ })
    tick(bus, 123)
    expect(n).toBe(0)
    engine.recompute(SYM)
    expect(engine.get(SYM).price).toBe(123)
    expect(n).toBe(1)
  })

  it('without a ticker the price = last 1m close', () => {
    const { engine } = setup()
    engine.recompute(SYM)
    expect(engine.get(SYM).price).toBe(100)
  })

  it('a disabled family is filtered out', () => {
    const { db, bus, engine } = setup()
    tick(bus, 100)
    engine.start()
    kvSet(db, 'levelSettings', { ...DEFAULT_LEVEL_SETTINGS, sources: { ...DEFAULT_LEVEL_SETTINGS.sources, vwap: false } })
    engine.recompute(SYM)
    expect(kinds(engine.get(SYM)).some(k => k.startsWith('VWAP'))).toBe(false)
    expect(kinds(engine.get(SYM))).toContain('PDH')
  })

  it('manual level MANUAL:id', () => {
    const { db, engine } = setup()
    const id = addManualLevel(db, SYM, 110, 'mine')
    engine.recompute(SYM)
    const l = engine.get(SYM).levels.find(x => x.id === `MANUAL:${id}`)
    expect(l).toMatchObject({ kind: 'MANUAL', family: 'manual', price: 110, label: 'mine' })
  })

  it('a forming candle crossing PDH twice in the same minute → one touch; again in a new minute', () => {
    const { bus, engine } = setup()
    engine.init()
    engine.start()
    tick(bus, 100)
    engine.recompute(SYM)
    const pdh = engine.get(SYM).levels.find(l => l.kind === 'PDH')!
    expect(pdh.price).toBe(105)
    const touches: Array<{ id: string; ts: number; price: number }> = []
    bus.on('level:touch', t => touches.push({ id: t.level.id, ts: t.ts, price: t.price }))
    const ts = NOW
    const c = { ...makeCandles(ts, 1)[0]!, h: 106, l: 99, c: 104 }
    bus.emit('candle1m:forming', { symbol: SYM, candle: c })
    bus.emit('candle1m:forming', { symbol: SYM, candle: { ...c, c: 105.5 } })
    expect(touches.filter(t => t.id === pdh.id)).toEqual([{ id: pdh.id, ts, price: 104 }])
    bus.emit('candle1m:forming', { symbol: SYM, candle: { ...c, ts: ts + MIN } })
    expect(touches.filter(t => t.id === pdh.id)).toHaveLength(2)
  })

  it('an nPOC touch is published as level:touch', () => {
    const db = openDb(':memory:')
    const bus = new Bus()
    upsertCandles(db, SYM, makeCandles(d1, 1440))
    upsertCandles(db, SYM, makeCandles(d2, 1440, () => ({ o: 120, h: 120, l: 120, c: 120 })))
    upsertCandles(db, SYM, makeCandles(d3, 600, () => ({ o: 120, h: 120, l: 120, c: 120 })))
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => NOW })
    engine.init()
    engine.start()
    tick(bus, 101)
    engine.recompute(SYM)
    const npoc = engine.get(SYM).levels.find(l => l.id === `NPOC_D:${d1}`)!
    expect(npoc).toBeDefined()
    const ids: string[] = []
    bus.on('level:touch', t => ids.push(t.level.id))
    bus.emit('candle1m:forming', { symbol: SYM, candle: { ...makeCandles(NOW, 1)[0]!, h: 101, l: 99 } })
    expect(ids).toContain(npoc.id)
    engine.recompute(SYM)
    expect(engine.get(SYM).levels.some(l => l.id === npoc.id)).toBe(false)
  })

  it('with no 1h candle (ATR null) tol = 0.0015·price, no crash', () => {
    const db = openDb(':memory:')
    const bus = new Bus()
    upsertCandles(db, SYM, makeCandles(d3, 30))
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => d3 + 30 * MIN })
    tick(bus, 100)
    engine.start()
    engine.recompute(SYM)
    expect(engine.get(SYM).tol).toBeCloseTo(0.15, 9)
  })

  it('no candles → empty payload, no crash', () => {
    const db = openDb(':memory:')
    const bus = new Bus()
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => NOW })
    engine.init()
    expect(engine.get(SYM)).toEqual({ symbol: SYM, levels: [], zones: [], tol: 0, price: null })
  })

  it("ensureProfiles at the day boundary: the new day's previous-day VA levels appear without a restart", () => {
    const db = openDb(':memory:')
    const bus = new Bus()
    upsertCandles(db, SYM, makeCandles(d1, 1440))
    upsertCandles(db, SYM, makeCandles(d2, 1440))
    let now = d2 - MIN // day-1 counts as not yet complete... no profile at init
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => now })
    engine.init()
    expect(kinds(engine.get(SYM))).not.toContain('VAH')
    engine.start()
    // Day-2 starts: day-1's last candle was stored
    now = d2 + MIN
    bus.emit('candle1m:stored', { symbol: SYM, candle: makeCandles(d2 - MIN, 1)[0]!, live: true })
    const p = engine.get(SYM)
    expect(kinds(p)).toEqual(expect.arrayContaining(['VAH', 'VAL']))
    expect(p.levels.find(l => l.kind === 'VAH')!.id).toBe(`VAH:${d1}`)
  })

  it("candle1m:stored: an nPOC touched by the stored candle's H/L is marked (without forming)", () => {
    const db = openDb(':memory:')
    const bus = new Bus()
    upsertCandles(db, SYM, makeCandles(d1, 1440))
    upsertCandles(db, SYM, makeCandles(d2, 1440, () => ({ o: 120, h: 120, l: 120, c: 120 })))
    upsertCandles(db, SYM, makeCandles(d3, 600, () => ({ o: 120, h: 120, l: 120, c: 120 })))
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => NOW })
    engine.init()
    engine.start()
    tick(bus, 101)
    engine.recompute(SYM)
    expect(engine.get(SYM).levels.some(l => l.id === `NPOC_D:${d1}`)).toBe(true)
    const candle = { ...makeCandles(NOW, 1)[0]!, h: 101, l: 99 }
    bus.emit('candle1m:stored', { symbol: SYM, candle, live: true })
    expect(listProfiles(db, SYM, 'D', 0).find(p => p.sessionStart === d1)!.touchedAt).toBe(NOW)
    expect(engine.get(SYM).levels.some(l => l.id === `NPOC_D:${d1}`)).toBe(false)
  })

  it('trackerFor and settings are public; unknown symbol throws', () => {
    const { engine } = setup()
    expect(engine.trackerFor(SYM)).toBeDefined()
    expect(engine.settings()).toEqual(DEFAULT_LEVEL_SETTINGS)
    expect(() => engine.trackerFor('XYZ')).toThrow(/XYZ/)
  })

  it('events are not processed after stop()', () => {
    const { bus, engine } = setup()
    engine.start()
    engine.stop()
    let n = 0
    bus.on('levels:update', () => { n++ })
    bus.emit('candle1m:stored', { symbol: SYM, candle: makeCandles(NOW, 1)[0]!, live: true })
    expect(n).toBe(0)
  })
})

describe('LevelEngine: deep levels', () => {
  const NML_OCT = `NML:${Date.UTC(2026, 9, 1)}`
  const NML_AUG = `NML:${Date.UTC(2026, 7, 1)}`
  /** seedDeep + a single 1m candle at 55,000 at asOf (price; does not cut the deep lows). */
  function deepSetup() {
    const db = openDb(':memory:')
    const bus = new Bus()
    const { asOf } = seedDeep(db, SYM)
    upsertCandles(db, SYM, makeCandles(asOf, 1, () => ({ o: 55000, h: 55000, l: 55000, c: 55000 })))
    let now = asOf + MIN
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => now })
    engine.start()
    return { db, bus, engine, asOf, setNow: (t: number) => { now = t } }
  }
  const ids = (p: LevelsPayload) => p.levels.map(l => l.id)

  it('a deep level is in the payload and in a zone', () => {
    const { engine } = deepSetup()
    engine.init()
    const p = engine.get(SYM)
    expect(p.price).toBe(55000)
    expect(p.levels.find(l => l.id === NML_OCT)).toMatchObject({ kind: 'NML', family: 'monthly', price: 51500 })
    expect(ids(p)).toContain(NML_AUG)
    expect(p.zones.some(z => z.members.some(m => m.id === NML_OCT))).toBe(true)
  })

  it('a touch on a deep level emits level:touch once', () => {
    const { bus, engine, asOf } = deepSetup()
    engine.init()
    const touches: Array<{ id: string; label: string }> = []
    bus.on('level:touch', t => touches.push({ id: t.level.id, label: t.level.label }))
    const c = { ...makeCandles(asOf + MIN, 1)[0]!, o: 55000, h: 55000, l: 51400, c: 51600 }
    bus.emit('candle1m:forming', { symbol: SYM, candle: c })
    bus.emit('candle1m:forming', { symbol: SYM, candle: { ...c, c: 51450 } })
    expect(touches.filter(t => t.id === NML_OCT)).toEqual([{ id: NML_OCT, label: 'Month L 2026-10' }])
    engine.recompute(SYM) // now is the same
    expect(ids(engine.get(SYM))).not.toContain(NML_OCT)
    expect(ids(engine.get(SYM))).toContain(NML_AUG)
  })

  it('an aged 1m W session retires when touched live', () => {
    const { db, bus, engine, asOf } = deepSetup()
    const start = Date.UTC(2026, 2, 2) // Monday; older than 182 days
    upsertProfile(db, { symbol: SYM, session: 'W', sessionStart: start, rowSize: 10, poc: 48000, vah: 48100, val: 47900, touchedAt: null }, '1m')
    engine.init()
    const id = `NPOC_W:${start}`
    expect(engine.get(SYM).levels.find(l => l.id === id)).toMatchObject({ kind: 'NPOC_W', family: 'npoc', price: 48000 })
    const touched: string[] = []
    bus.on('level:touch', t => touched.push(t.level.id))
    const c = { ...makeCandles(asOf + MIN, 1)[0]!, o: 55000, h: 55000, l: 47900, c: 48500 }
    bus.emit('candle1m:forming', { symbol: SYM, candle: c })
    bus.emit('candle1m:forming', { symbol: SYM, candle: { ...c, c: 48200 } })
    expect(touched.filter(x => x === id)).toHaveLength(1)
    expect(listProfiles(db, SYM, 'W', start).find(p => p.sessionStart === start)!.touchedAt).toBe(asOf + MIN)
    engine.recompute(SYM)
    expect(ids(engine.get(SYM))).not.toContain(id)
  })

  it("a touch that arrived while closed is processed at init", () => {
    const { db, engine, asOf, setNow } = deepSetup()
    engine.init()
    expect(ids(engine.get(SYM))).toContain(NML_OCT)
    upsertCandles(db, SYM, makeCandles(asOf + 5 * MIN, 1, () => ({ o: 55000, h: 55000, l: 51400, c: 55000 })))
    setNow(asOf + 10 * MIN)
    engine.init()
    expect(ids(engine.get(SYM))).not.toContain(NML_OCT)
    expect(ids(engine.get(SYM))).toContain(NML_AUG)
  })

  it("a deep setup error does not stop init: it recomputes and the error is logged", () => {
    const { bus, engine } = deepSetup()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(engine.deepFor(SYM), 'ensure').mockImplementation(() => { throw new Error('disk full') })
    let n = 0
    bus.on('levels:update', () => { n++ })
    expect(() => engine.init()).not.toThrow()
    expect(n).toBe(1)
    expect(engine.get(SYM).price).toBe(55000)
    expect(err).toHaveBeenCalledWith(`[deep] ${SYM} deep levels could not be built: disk full`)
  })

  it('the watch list is refreshed after ensure: a newly built yearly POC is touched once and drops from the payload', () => {
    const db = openDb(':memory:')
    const bus = new Bus()
    const Y25 = Date.UTC(2025, 0, 1)
    const Y26 = Date.UTC(2026, 0, 1)
    // The 1H store ends before the last hour of 2025: the year period cannot be built yet.
    upsertCandles1h(db, SYM, hourlyFlat(Y25, Y26 - HOUR, 100))
    kvSet(db, deepReadyKey(SYM), true)
    upsertCandles(db, SYM, makeCandles(Y26, 7, () => ({ o: 110, h: 110, l: 110, c: 110 })))
    let now = Y26 + 7 * MIN
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => now })
    engine.init()
    engine.start()
    const id = `NPOC_Y:${Y25}`
    const touches: string[] = []
    bus.on('level:touch', t => touches.push(t.level.id))
    // A forming candle arriving while the year is open loads the watch list (no Y row).
    bus.emit('candle1m:forming', { symbol: SYM, candle: makeCandles(Y26 + 6 * MIN, 1, () => ({ o: 110, h: 110, l: 110, c: 110 }))[0]! })
    expect(engine.get(SYM).levels.map(l => l.id)).not.toContain(id)
    // The closing hour arrives, the deep levels are refreshed: the 2025 yearly POC is built.
    upsertCandles1h(db, SYM, hourlyFlat(Y26 - HOUR, Y26, 100))
    engine.refreshDeep(SYM)
    expect(engine.get(SYM).levels.map(l => l.id)).toContain(id)
    // Candles crossing the POC in two separate minutes: one touch, then gone from the payload.
    const cross = (ts: number) => makeCandles(ts, 1, () => ({ o: 110, h: 111, l: 99, c: 105 }))[0]!
    bus.emit('candle1m:forming', { symbol: SYM, candle: cross(Y26 + 7 * MIN) })
    upsertCandles(db, SYM, [cross(Y26 + 7 * MIN)])
    now = Y26 + 8 * MIN
    bus.emit('candle1m:stored', { symbol: SYM, candle: cross(Y26 + 7 * MIN), live: true })
    bus.emit('candle1m:forming', { symbol: SYM, candle: cross(Y26 + 8 * MIN) })
    expect(touches.filter(x => x === id)).toHaveLength(1)
    expect(listProfiles(db, SYM, 'Y', 0)[0]!.touchedAt).toBe(Y26 + 7 * MIN)
    expect(engine.get(SYM).levels.map(l => l.id)).not.toContain(id)
  })

  it("a touch that arrived while closed on a W session that crossed the age limit while closed is processed at init", () => {
    const { db, engine, asOf, setNow } = deepSetup()
    const start = Date.UTC(2026, 5, 8) // Monday; just within 182 days at asOf + 1 min
    expect(start).toBeGreaterThanOrEqual(asOf + MIN - DEFAULT_LEVEL_SETTINGS.npoc.maxAgeDays.W * DAY)
    upsertProfile(db, { symbol: SYM, session: 'W', sessionStart: start, rowSize: 10, poc: 48000, vah: 48100, val: 47900, touchedAt: null }, '1m')
    engine.init()
    const id = `NPOC_W:${start}`
    // While closed: the limit is crossed and the 1m candle crossing the POC is written without an event.
    const ts = asOf + 2 * DAY
    upsertCandles(db, SYM, makeCandles(ts, 1, () => ({ o: 55000, h: 55000, l: 47900, c: 55000 })))
    const later = start + DEFAULT_LEVEL_SETTINGS.npoc.maxAgeDays.W * DAY + HOUR
    expect(later).toBeGreaterThan(ts)
    setNow(later)
    engine.init()
    expect(listProfiles(db, SYM, 'W', start).find(p => p.sessionStart === start)!.touchedAt).toBe(ts)
    expect(ids(engine.get(SYM))).not.toContain(id)
  })

  it('stored settings without deep merge with the defaults', () => {
    const { db, engine } = deepSetup()
    kvSet(db, 'levelSettings', { ...DEFAULT_LEVEL_SETTINGS, deep: undefined })
    expect(engine.settings().deep.maxDistancePct).toBe(15)
    engine.init()
    expect(ids(engine.get(SYM))).toContain(NML_OCT)
  })

  it('no NML when sources.monthly is off', () => {
    const { db, engine } = deepSetup()
    kvSet(db, 'levelSettings', { ...DEFAULT_LEVEL_SETTINGS, sources: { ...DEFAULT_LEVEL_SETTINGS.sources, monthly: false } })
    engine.init()
    expect(engine.get(SYM).levels.some(l => l.kind === 'NML')).toBe(false)
  })

  it('refreshDeep: builds and recomputes once ready; deepFor throws on an unknown symbol', () => {
    const { db, bus, engine } = deepSetup()
    kvSet(db, deepReadyKey(SYM), false)
    engine.init()
    expect(ids(engine.get(SYM))).not.toContain(NML_OCT)
    kvSet(db, deepReadyKey(SYM), true)
    let n = 0
    bus.on('levels:update', () => { n++ })
    engine.refreshDeep(SYM)
    expect(n).toBe(1)
    expect(ids(engine.get(SYM))).toContain(NML_OCT)
    expect(engine.deepFor(SYM)).toBeDefined()
    expect(engine.deepFor(SYM)).toBe(engine.deepFor(SYM)) // single instance: the watch list is kept across calls
    expect(() => engine.deepFor('XYZ')).toThrow(/XYZ/)
  })
})
