import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { addManualLevel } from '../../../src/server/db/levels.ts'
import { listExtremes } from '../../../src/server/db/deep.ts'
import { Bus } from '../../../src/server/bus.ts'
import { NpocTracker } from '../../../src/server/levels/npoc.ts'
import { DeepTracker } from '../../../src/server/levels/deep.ts'
import { DEFAULT_LEVEL_SETTINGS, LevelEngine } from '../../../src/server/levels/engine.ts'
import { snapshotAt } from '../../../src/server/signals/snapshot.ts'
import { vwap } from '../../../src/server/market/vwap.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { seedDeep } from '../../helpers/deep.ts'
import { DAY, MIN } from '../../../src/shared/time.ts'
import type { Candle } from '../../../src/shared/types.ts'

const SYM = 'BTC-USDT-SWAP'
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }

function deps(db: ReturnType<typeof openDb>, settings = DEFAULT_LEVEL_SETTINGS) {
  return { db, symbol: SYM, inst, tracker: new NpocTracker(db, inst), deep: new DeepTracker(db, inst), settings }
}
/** Sparse single candles: ts → partial fields. */
function put(db: ReturnType<typeof openDb>, rows: Array<[number, Partial<Candle>]>): void {
  for (const [ts, p] of rows) upsertCandles(db, SYM, makeCandles(ts, 1, () => p))
}
const price = (levels: Array<{ id: string; price: number }>, id: string) => levels.find(l => l.id === id)?.price

describe('snapshotAt: no lookahead', () => {
  it('day boundary: for the 23:45 candle PDH = the previous day\'s high', () => {
    const db = openDb(':memory:')
    const d1 = Date.UTC(2026, 11, 1)
    const d2 = d1 + DAY
    const openTs = d2 + 23 * 60 * MIN + 45 * MIN
    put(db, [[d1 + 12 * 60 * MIN, { h: 110 }], [openTs, {}], [openTs + 5 * MIN, { h: 130 }], [d2 + DAY, {}]])
    const s = snapshotAt(deps(db), openTs, openTs + 15 * MIN)
    expect(price(s.levels, `PDH:${d1}`)).toBe(110)
    expect(s.levels.some(l => l.kind === 'PDH' && l.price === 130)).toBe(false)
  })

  it('Monday 00:00 boundary: PWH = the previous week\'s high', () => {
    const db = openDb(':memory:')
    const w0 = Date.UTC(2026, 10, 23) // Monday
    const w1 = w0 + 7 * DAY
    const openTs = w1 + 7 * DAY - 15 * MIN // Sunday 23:45
    put(db, [[w0 + 2 * DAY, { h: 120 }], [w1 + 2 * DAY, { h: 140 }], [openTs, {}], [openTs + 5 * MIN, { h: 170 }]])
    const s = snapshotAt(deps(db), openTs, openTs + 15 * MIN)
    expect(price(s.levels, `PWH:${w0}`)).toBe(120)
    expect(s.levels.some(l => l.kind === 'PWH' && l.price !== 120)).toBe(false)
  })

  it('1st of the month 00:00 boundary: PMH = the previous month\'s high', () => {
    const db = openDb(':memory:')
    const oct = Date.UTC(2026, 9, 1)
    const openTs = Date.UTC(2026, 11, 1) - 15 * MIN // 30 Nov 23:45
    put(db, [[oct + 14 * DAY, { h: 150 }], [Date.UTC(2026, 10, 10), { h: 140 }], [openTs, {}], [openTs + 5 * MIN, { h: 160 }]])
    const s = snapshotAt(deps(db), openTs, openTs + 15 * MIN)
    expect(price(s.levels, `PMH:${oct}`)).toBe(150)
    expect(s.levels.some(l => l.kind === 'PMH' && l.price !== 150)).toBe(false)
  })
})

describe('snapshotAt: nPOC', () => {
  const d1 = Date.UTC(2026, 11, 1)
  const d3 = d1 + 2 * DAY
  const openTs = d3 + 10 * 60 * MIN
  function seed() {
    const db = openDb(':memory:')
    upsertCandles(db, SYM, makeCandles(d1, 1440))
    upsertCandles(db, SYM, makeCandles(d1 + DAY, 1440))
    // day 3: at 101; the 10:05 candle touches the day-1 POC (100.05)
    upsertCandles(db, SYM, makeCandles(d3, 700, i => ({ o: 101, h: 101, l: 101, c: 101, ...(i === 605 ? { l: 99 } : {}) })))
    const d = deps(db)
    d.tracker.ensureProfiles(d3 + 700 * MIN, DEFAULT_LEVEL_SETTINGS.npoc)
    return { db, d }
  }

  it('an nPOC touched within the trigger candle still counts as untouched at the open', () => {
    const { d } = seed()
    const s = snapshotAt(d, openTs, openTs + 15 * MIN)
    expect(s.levels.some(l => l.id === `NPOC_D:${d1}`)).toBe(true)
  })

  it('for a candle opening after the trigger candle that nPOC no longer exists', () => {
    const { d } = seed()
    const s = snapshotAt(d, openTs + 15 * MIN, openTs + 30 * MIN)
    expect(s.levels.some(l => l.id === `NPOC_D:${d1}`)).toBe(false)
  })
})

describe('snapshotAt: VWAP, zones, settings', () => {
  const d3 = Date.UTC(2026, 11, 3)
  const openTs = d3 + 10 * 60 * MIN
  const closeTs = openTs + 15 * MIN
  function seed() {
    const db = openDb(':memory:')
    upsertCandles(db, SYM, makeCandles(d3, 700, i => ({
      o: 100, h: 100 + (i % 7), l: 99, c: 100 + (i % 3), volCoin: 1 + (i % 5),
    })))
    // extreme volume in the closing minute (must not be included)
    upsertCandles(db, SYM, makeCandles(closeTs, 1, () => ({ h: 500, l: 500, c: 500, volCoin: 1000 })))
    return db
  }

  it('VWAP_D = from the start of the day to closeTs (closeTs excluded), anchored id', () => {
    const db = seed()
    const s = snapshotAt(deps(db), openTs, closeTs)
    const expected = vwap(db.prepare(
      'SELECT ts, o, h, l, c, vol_coin AS volCoin FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ?',
    ).all(SYM, d3, closeTs) as unknown as Candle[])!
    expect(price(s.levels, `VWAP_D:${d3}`)).toBeCloseTo(expected, 9)
    expect(s.levels.some(l => l.id === `VWAP_W:${Date.UTC(2026, 11, 3) - 3 * DAY}`)).toBe(true) // Mon 30 Nov
  })

  it('staticZones contains no VWAP member, zones does', () => {
    const db = openDb(':memory:')
    upsertCandles(db, SYM, makeCandles(d3, 700)) // everything is 100: DO ≈ VWAP
    const s = snapshotAt(deps(db), openTs, closeTs)
    expect(s.zones.some(z => z.members.some(m => m.family === 'vwap'))).toBe(true)
    expect(s.staticZones.length).toBeGreaterThan(0)
    expect(s.staticZones.every(z => z.members.every(m => m.family !== 'vwap'))).toBe(true)
  })

  it('the source switch and the manual level are applied', () => {
    const db = seed()
    const id = addManualLevel(db, SYM, 101, 'm')
    const off = { ...DEFAULT_LEVEL_SETTINGS, sources: { ...DEFAULT_LEVEL_SETTINGS.sources, vwap: false } }
    const s = snapshotAt(deps(db, off), openTs, closeTs)
    expect(s.levels.some(l => l.family === 'vwap')).toBe(false)
    expect(s.levels.some(l => l.id === `MANUAL:${id}`)).toBe(true)
  })

  it('tol1h: based on the open price, pct·price if there is no ATR', () => {
    const db = openDb(':memory:')
    upsertCandles(db, SYM, makeCandles(d3, 700, () => ({ o: 200, h: 200, l: 200, c: 200 })))
    const s = snapshotAt(deps(db), openTs, closeTs)
    expect(s.tol1h).toBeCloseTo(0.0015 * 200, 9)
  })

  it('an empty result if there is no candle at the open', () => {
    const db = openDb(':memory:')
    const s = snapshotAt(deps(db), openTs, closeTs)
    expect(s).toEqual({ levels: [], zones: [], staticZones: [], tol1h: 0 })
  })
})

describe('snapshotAt: deep levels', () => {
  it('a deep level touched within the trigger candle (via stored) exists at the open; one touched earlier is not visible', () => {
    const db = openDb(':memory:')
    const { asOf } = seedDeep(db, SYM)
    const bus = new Bus()
    const openTs = asOf + 15 * MIN
    const touchTs = openTs + 5 * MIN
    let now = asOf
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => now })
    engine.init()
    engine.start()
    // Live path: 1m candles are stored and candle1m:stored is emitted; the 51,400 wick cuts the October low (51,500).
    for (const c of makeCandles(asOf, 45, i => (asOf + i * MIN === touchTs
      ? { o: 55000, h: 55000, l: 51400, c: 55000 } : { o: 55000, h: 55000, l: 55000, c: 55000 }))) {
      upsertCandles(db, SYM, [c])
      now = c.ts + MIN
      bus.emit('candle1m:stored', { symbol: SYM, candle: c, live: true })
    }
    engine.stop()
    const oct = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === Date.UTC(2026, 9, 1) && e.side === 'L')!
    expect(oct.touchedAt).toBe(touchTs)
    const d = deps(db)
    const nmlOct = `NML:${Date.UTC(2026, 9, 1)}`
    const nmlAug = `NML:${Date.UTC(2026, 7, 1)}`
    const s = snapshotAt(d, openTs, openTs + 15 * MIN)
    expect(price(s.levels, nmlOct)).toBe(51500)
    expect(price(s.levels, nmlAug)).toBe(49000)
    const later = snapshotAt(d, openTs + 15 * MIN, openTs + 30 * MIN)
    expect(later.levels.some(l => l.id === nmlOct)).toBe(false)
    expect(price(later.levels, nmlAug)).toBe(49000)
  })
})

describe('snapshotAt: levelShift (control run)', () => {
  const d3 = Date.UTC(2026, 11, 3)
  const openTs = d3 + 10 * 60 * MIN
  const closeTs = openTs + 15 * MIN
  function seed() {
    const db = openDb(':memory:')
    upsertCandles(db, SYM, makeCandles(d3 - DAY, 1440, i => ({ o: 100, h: 100 + (i % 11), l: 95, c: 100, volCoin: 1 + (i % 4) })))
    upsertCandles(db, SYM, makeCandles(d3, 700, i => ({ o: 100, h: 100 + (i % 7), l: 99, c: 100 + (i % 3), volCoin: 1 + (i % 5) })))
    addManualLevel(db, SYM, 101, 'm')
    return db
  }

  it('0 and omitted: same result; f: every level\'s price is multiplied by (1 + f), IDs and families stay the same', () => {
    const db = seed()
    const plain = snapshotAt(deps(db), openTs, closeTs)
    expect(snapshotAt({ ...deps(db), levelShift: 0 }, openTs, closeTs)).toEqual(plain)
    expect(plain.levels.length).toBeGreaterThan(5)
    expect(new Set(plain.levels.map(l => l.family)).size).toBeGreaterThan(2) // daily/weekly/vwap/manual...
    const up = snapshotAt({ ...deps(db), levelShift: 0.02 }, openTs, closeTs)
    expect(up.levels.map(l => l.id)).toEqual(plain.levels.map(l => l.id))
    for (const [i, l] of plain.levels.entries()) expect(up.levels[i]!.price).toBeCloseTo(l.price * 1.02, 9)
    const down = snapshotAt({ ...deps(db), levelShift: -0.05 }, openTs, closeTs)
    for (const [i, l] of plain.levels.entries()) expect(down.levels[i]!.price).toBeCloseTo(l.price * 0.95, 9)
  })

  it('zones are built from the shifted levels; tol1h is based on the open and does not shift', () => {
    const db = seed()
    const plain = snapshotAt(deps(db), openTs, closeTs)
    const up = snapshotAt({ ...deps(db), levelShift: 0.02 }, openTs, closeTs)
    expect(up.tol1h).toBe(plain.tol1h)
    expect(up.zones.length).toBe(plain.zones.length)
    expect(up.staticZones.length).toBe(plain.staticZones.length)
    for (const [i, z] of plain.zones.entries()) {
      expect(up.zones[i]!.low).toBeCloseTo(z.low * 1.02, 9)
      expect(up.zones[i]!.high).toBeCloseTo(z.high * 1.02, 9)
      expect(up.zones[i]!.members.map(m => m.id)).toEqual(z.members.map(m => m.id))
      for (const [j, m] of z.members.entries()) expect(up.zones[i]!.members[j]!.price).toBeCloseTo(m.price * 1.02, 9)
    }
  })
})
