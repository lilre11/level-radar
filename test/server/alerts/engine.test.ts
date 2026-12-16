import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { getCandles, upsertCandles } from '../../../src/server/db/candles.ts'
import { kvSet } from '../../../src/server/db/kv.ts'
import { addManualLevel, deleteManualLevel } from '../../../src/server/db/levels.ts'
import { listAlerts } from '../../../src/server/db/alerts.ts'
import { Bus } from '../../../src/server/bus.ts'
import { AlertEngine } from '../../../src/server/alerts/engine.ts'
import { DEFAULT_LEVEL_SETTINGS, LevelEngine } from '../../../src/server/levels/engine.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { DAY, HOUR, MIN } from '../../../src/shared/time.ts'
import type { Candle } from '../../../src/shared/types.ts'
import type { LevelAlert } from '../../../src/shared/alerts.ts'

const SYM = 'BTC-USDT-SWAP'
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const T0 = Date.UTC(2026, 11, 7) // Monday 00:00

/** Manual levels only. */
const LEVELS = {
  ...DEFAULT_LEVEL_SETTINGS,
  sources: { daily: false, weekly: false, monthly: false, npoc: false, vwap: false, va: false, manual: true },
}

/** Flat candle: o=c=p, h/l ±0.25. */
const flat = (p: number): Partial<Candle> => ({ o: p, h: p + 0.25, l: p - 0.25, c: p })

function setup() {
  const db = openDb(':memory:')
  const bus = new Bus()
  kvSet(db, 'levelSettings', LEVELS)
  const levels = new LevelEngine({ db, bus, instruments: [inst], now: () => T0 + DAY })
  const engine = new AlertEngine({ db, bus, instruments: [inst], levels })
  const emitted: LevelAlert[] = []
  bus.on('alert:new', a => emitted.push(a))
  engine.start()
  const put = (ts: number, p: Partial<Candle>) => upsertCandles(db, SYM, makeCandles(ts, 1, () => ({ volCoin: 1, volQuote: 1, ...p })))
  /** Writes the candle opening at `ts` and emits the candle1m:stored event. */
  const store = (ts: number, p: Partial<Candle>, live = true) => {
    put(ts, p)
    bus.emit('candle1m:stored', { symbol: SYM, candle: getCandles(db, SYM, ts, ts + MIN)[0]!, live })
  }
  return { db, bus, engine, emitted, put, store }
}

describe('AlertEngine', () => {
  it('touch from below: a single alert, price = high, neighbouring zones, stored and emitted', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'support')
    addManualLevel(db, SYM, 110, 'resistance')
    put(T0, flat(98))
    store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      ts: T0 + MIN, symbol: SYM, side: 'from_below', price: 100.5, zoneLow: 100, zoneHigh: 100, nextAbove: 110, nextBelow: null, sent: false,
    })
    expect(emitted[0]!.members.map(m => m.label)).toEqual(['support'])
    expect(listAlerts(db, { limit: 10 })).toEqual(emitted)
  })

  it('touch from above: price = low; no alert if the previous close is inside the zone', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    addManualLevel(db, SYM, 100.1, 'b') // a single zone [100, 100.1]
    put(T0, { o: 100.05, h: 100.05, l: 100.05, c: 100.05 })
    store(T0 + MIN, flat(100.05)) // already inside
    expect(emitted).toHaveLength(0)
    put(T0 + MIN, flat(102))
    store(T0 + 2 * MIN, { o: 102, h: 102.1, l: 100.4, c: 100.6 }) // did not reach the zone (low 100.4 > 100.1)
    expect(emitted).toHaveLength(0)
    store(T0 + 3 * MIN, { o: 100.6, h: 100.7, l: 100.05, c: 100.2 }) // previous close 100.6: above
    expect(emitted.map(a => [a.side, a.price])).toEqual([['from_above', 100.05]])
  })

  it('dedup: the same zone + direction does not repeat within 4 hours; allowed again at the boundary; the opposite direction is a separate alert', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    put(T0, flat(98))
    store(T0 + MIN, { o: 98, h: 100, l: 97.9, c: 98 }) // 1st from below
    put(T0 + 2 * MIN, flat(98))
    store(T0 + 3 * MIN, { o: 98, h: 100.2, l: 97.9, c: 98 }) // same direction, 2 min later: dedup
    expect(emitted).toHaveLength(1)
    // move up, touch from above: the opposite direction is a new alert
    put(T0 + 4 * MIN, flat(102))
    store(T0 + 5 * MIN, { o: 102, h: 102.1, l: 99.9, c: 101 })
    expect(emitted.map(a => a.side)).toEqual(['from_below', 'from_above'])
    // from below 4 h - 1 min after the 1st alert: still dedup; exactly 4 h later: allowed again
    put(T0 + 4 * HOUR - MIN, flat(98))
    store(T0 + 4 * HOUR, { o: 98, h: 100, l: 97.9, c: 98 })
    expect(emitted).toHaveLength(2)
    store(T0 + 4 * HOUR + MIN, { o: 98, h: 100, l: 97.9, c: 98 })
    expect(emitted.map(a => a.side)).toEqual(['from_below', 'from_above', 'from_below'])
  })

  /** Touch: the close of the `ts - MIN` candle is below/above the price, the `ts` candle touches the zone. */
  const touchBelow = (put: (ts: number, p: Partial<Candle>) => void, store: (ts: number, p: Partial<Candle>) => void, ts: number) => {
    put(ts - MIN, flat(98))
    store(ts, { o: 98, h: 100.05, l: 97.9, c: 98 })
  }

  it('dedup: if a member joins the zone (VWAP) the ranges overlap → no new alert for the same direction within 4 hours', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    touchBelow(put, store, T0 + MIN) // zone [100, 100], member a
    expect(emitted).toHaveLength(1)
    addManualLevel(db, SYM, 100.1, 'vwap') // zone [100, 100.1], members changed
    touchBelow(put, store, T0 + 10 * MIN)
    expect(emitted).toHaveLength(1)
    expect(listAlerts(db, { limit: 10 })).toHaveLength(1)
  })

  it('dedup: if a member leaves the zone (nPOC) the ranges overlap → no new alert', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    const b = addManualLevel(db, SYM, 100.1, 'npoc') // zone [100, 100.1]
    touchBelow(put, store, T0 + MIN)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.members).toHaveLength(2)
    deleteManualLevel(db, b) // zone [100, 100]
    touchBelow(put, store, T0 + 10 * MIN)
    expect(emitted).toHaveLength(1)
  })

  it('dedup: if the ranges only meet at an edge (old high = new low) no new alert', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    touchBelow(put, store, T0 + MIN) // [100, 100]
    addManualLevel(db, SYM, 100.1, 'b') // [100, 100.1]: old high = new low = 100
    touchBelow(put, store, T0 + 5 * MIN)
    expect(emitted).toHaveLength(1)
  })

  it('dedup: a non-overlapping zone is a separate alert; after 4 hours an overlapping zone alerts again; the opposite direction is a separate alert', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    addManualLevel(db, SYM, 105, 'b')
    touchBelow(put, store, T0 + MIN) // touches only a (high 100.05)
    expect(emitted).toHaveLength(1)
    put(T0 + 2 * MIN, flat(98))
    store(T0 + 3 * MIN, { o: 98, h: 105.05, l: 97.9, c: 98 }) // a is dedup, b is new
    expect(emitted.map(a => a.zoneLow)).toEqual([100, 105])
    // opposite direction: touch a from above
    put(T0 + 4 * MIN, flat(102))
    store(T0 + 5 * MIN, { o: 102, h: 102.1, l: 99.9, c: 101 })
    expect(emitted.map(a => a.side)).toEqual(['from_below', 'from_below', 'from_above'])
    // a member joins: 4 h - 1 min after the first alert (T0+1min) still dedup, exactly 4 h later allowed again
    addManualLevel(db, SYM, 100.1, 'c')
    const first = (): number => emitted.filter(a => a.side === 'from_below' && a.zoneLow === 100).length
    put(T0 + 4 * HOUR - MIN, flat(98))
    store(T0 + 4 * HOUR, { o: 98, h: 100.05, l: 97.9, c: 98 })
    expect(first()).toBe(1)
    store(T0 + 4 * HOUR + MIN, { o: 98, h: 100.05, l: 97.9, c: 98 })
    expect(first()).toBe(2)
  })

  it('if a candle touches several zones, one alert per zone', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    addManualLevel(db, SYM, 105, 'b')
    addManualLevel(db, SYM, 120, 'c')
    put(T0, flat(98))
    store(T0 + MIN, { o: 98, h: 106, l: 97.9, c: 105.5 })
    expect(emitted.map(a => [a.zoneLow, a.side, a.nextAbove, a.nextBelow])).toEqual([
      [100, 'from_below', 105, null],
      [105, 'from_below', 120, 100],
    ])
  })

  it('no alert when there is no previous candle (gap); a non-live candle is still stored', () => {
    const { db, emitted, store, put } = setup()
    addManualLevel(db, SYM, 100, 'a')
    store(T0 + 5 * MIN, { o: 98, h: 100.5, l: 97.9, c: 99 }) // no T0+4min candle
    expect(emitted).toHaveLength(0)
    put(T0 + 9 * MIN, flat(98))
    store(T0 + 10 * MIN, { o: 98, h: 100.5, l: 97.9, c: 99 }, false)
    expect(emitted).toHaveLength(1)
    expect(listAlerts(db, { limit: 10 })).toHaveLength(1)
  })

  it('if the same candle is processed again no second record is created', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    put(T0, flat(98))
    store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
    store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
    expect(emitted).toHaveLength(1)
  })

  it('events after stop() are not processed', () => {
    const { db, engine, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    engine.stop()
    put(T0, flat(98))
    store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
    expect(emitted).toHaveLength(0)
  })

  describe('touch number and retest', () => {
    // Zone 100: a touch from below, then from above two minutes apart (same level, opposite direction).
    const above = (put: (ts: number, p: Partial<Candle>) => void, store: (ts: number, p: Partial<Candle>) => void, ts: number) => {
      put(ts - MIN, flat(102))
      store(ts, { o: 102, h: 102.1, l: 99.9, c: 101 })
    }

    it('first touch: touchNo 1, no retest', () => {
      const { db, emitted, put, store } = setup()
      addManualLevel(db, SYM, 100, 'a')
      touchBelow(put, store, T0 + MIN)
      expect(emitted.map(a => [a.touchNo, a.retest])).toEqual([[1, false]])
      expect(listAlerts(db, { limit: 10 })[0]).toMatchObject({ touchNo: 1, retest: false })
    })

    it('from the opposite direction 1 min later: 2nd touch and retest; both are sent; the next opposite direction is again a retest, the same direction is not', () => {
      const { db, emitted, put, store } = setup()
      addManualLevel(db, SYM, 100, 'a')
      touchBelow(put, store, T0 + MIN)
      above(put, store, T0 + 2 * MIN)
      expect(emitted.map(a => [a.side, a.touchNo, a.retest])).toEqual([['from_below', 1, false], ['from_above', 2, true]])
      // from below again 4 h later: dedup is over; 3rd touch, the last touch was in the opposite direction (from_above) → retest
      touchBelow(put, store, T0 + 4 * HOUR + 3 * MIN)
      expect(emitted.at(-1)).toMatchObject({ side: 'from_below', touchNo: 3, retest: true })
      // immediately after from the same direction (4 h dedup) it is blocked; from below 4 h later: the last touch was the same direction → not a retest, 4th touch
      touchBelow(put, store, T0 + 8 * HOUR + 3 * MIN)
      expect(emitted.at(-1)).toMatchObject({ side: 'from_below', touchNo: 4, retest: false })
      expect(listAlerts(db, { limit: 10 }).map(a => a.touchNo).sort()).toEqual([1, 2, 3, 4])
    })

    it('24-hour window: old touches are not counted (the boundary is not included)', () => {
      const { db, emitted, put, store } = setup()
      addManualLevel(db, SYM, 100, 'a')
      touchBelow(put, store, T0 + MIN)
      // exactly 24 h later (ts > since excluded): the first touch is not counted
      touchBelow(put, store, T0 + MIN + 24 * HOUR)
      expect(emitted.at(-1)).toMatchObject({ touchNo: 1, retest: false })
      // 24 h - 1 min later: the previous touch (not 24 h ago, 23 h 59 min ago) is counted
      above(put, store, T0 + MIN + 48 * HOUR - MIN)
      expect(emitted.at(-1)).toMatchObject({ side: 'from_above', touchNo: 2, retest: true })
    })
  })

  describe('trade plan', () => {
    it('touch from below → long: entry = candle close, TP = middle of the zone above, SL = entry − 2 × distance; stored with the alert', () => {
      const { db, emitted, put, store } = setup()
      addManualLevel(db, SYM, 100, 'support')
      addManualLevel(db, SYM, 110, 'resistance')
      put(T0, flat(98))
      store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
      const plan = emitted[0]!.plan!
      expect(plan).toMatchObject({ dir: 'long', entry: 99, tp: 110, sl: 77, skip: null })
      expect((plan as { feeR: number }).feeR).toBeCloseTo(2 * 0.0005 * 99 / 22, 12) // default feePct 0.05
      expect(listAlerts(db, { limit: 10 })[0]!.plan).toEqual(plan)
      expect(emitted[0]).toMatchObject({ outcome: null, telegramMsgId: null })
    })

    it('touch from above → short; a retest flips it to long', () => {
      const { db, emitted, put, store } = setup()
      addManualLevel(db, SYM, 90, 'lower')
      addManualLevel(db, SYM, 100, 'a')
      put(T0, flat(102))
      store(T0 + MIN, { o: 102, h: 102.1, l: 99.9, c: 101 }) // from above, first touch
      expect(emitted[0]!.plan).toMatchObject({ dir: 'short', entry: 101, tp: 90, sl: 123, skip: null })
      put(T0 + 2 * MIN, flat(98))
      store(T0 + 3 * MIN, { o: 98, h: 100.05, l: 97.9, c: 99 }) // from below, opposite direction = retest → short
      expect(emitted[1]).toMatchObject({ side: 'from_below', retest: true })
      expect(emitted[1]!.plan).toMatchObject({ dir: 'short', entry: 99, tp: 90 })
    })

    it('no trade if there is no zone in the trade direction (no_key_level)', () => {
      const { db, emitted, put, store } = setup()
      addManualLevel(db, SYM, 100, 'a')
      put(T0, flat(98))
      store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
      expect(emitted[0]!.plan).toEqual({ dir: 'long', entry: 99, skip: 'no_key_level', feeR: null })
    })

    it('the fee percentage is read from the stored position setting: fee_over_cap if high', () => {
      const { db, emitted, put, store } = setup()
      kvSet(db, 'positionSettings', { feePct: 5 })
      addManualLevel(db, SYM, 100, 'a')
      addManualLevel(db, SYM, 110, 'b')
      put(T0, flat(98))
      store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
      expect(emitted[0]!.plan).toMatchObject({ dir: 'long', skip: 'fee_over_cap' })
      expect(listAlerts(db, { limit: 1 })[0]!.plan).toEqual(emitted[0]!.plan)
    })
  })

  describe('levelShift (S12 control experiment)', () => {
    /** The same candle sequence: the alerts of an engine built with the given levelShift. */
    function run(levelShift?: number): LevelAlert[] {
      const db = openDb(':memory:')
      const bus = new Bus()
      kvSet(db, 'levelSettings', LEVELS)
      const levels = new LevelEngine({ db, bus, instruments: [inst], now: () => T0 + DAY })
      const engine = new AlertEngine({ db, bus, instruments: [inst], levels, ...(levelShift === undefined ? {} : { levelShift }) })
      engine.start()
      addManualLevel(db, SYM, 100, 'a')
      addManualLevel(db, SYM, 110, 'b')
      const store = (ts: number, p: Partial<Candle>) => {
        upsertCandles(db, SYM, makeCandles(ts, 1, () => ({ volCoin: 1, volQuote: 1, ...p })))
        bus.emit('candle1m:stored', { symbol: SYM, candle: getCandles(db, SYM, ts, ts + MIN)[0]!, live: true })
      }
      store(T0, flat(98))
      store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 }) // touches 100 from below; does not touch 101 (shifted)
      store(T0 + 2 * MIN, { o: 99, h: 101.05, l: 98.9, c: 99 }) // dedup for 100; touches 101 from below
      return listAlerts(db, { limit: 10 }).reverse()
    }

    it('behaviour is the same when omitted and when 0', () => {
      const a = run()
      expect(a.map(x => [x.ts, x.side, x.zoneLow, x.nextAbove])).toEqual([[T0 + MIN, 'from_below', 100, 110]])
      expect(run(0)).toEqual(a)
    })

    it('0.01: levels and the neighbouring zone mid are multiplied by (1 + f)', () => {
      const a = run(0.01)
      expect(a).toHaveLength(1)
      expect(a[0]!.ts).toBe(T0 + 2 * MIN)
      expect(a[0]!.zoneLow).toBeCloseTo(101, 9)
      expect(a[0]!.nextAbove).toBeCloseTo(111.1, 9)
      expect(a[0]!.members[0]!.price).toBeCloseTo(101, 9)
    })
  })
})
