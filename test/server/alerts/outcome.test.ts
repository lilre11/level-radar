import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { getAlert, insertAlert } from '../../../src/server/db/alerts.ts'
import { Bus } from '../../../src/server/bus.ts'
import { AlertOutcomeTracker, planHit } from '../../../src/server/alerts/outcome.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { MIN } from '../../../src/shared/time.ts'
import type { AlertPlan, LevelAlert } from '../../../src/shared/alerts.ts'
import type { Candle } from '../../../src/shared/types.ts'

const SYM = 'BTC-USDT-SWAP'
const T0 = Date.UTC(2026, 11, 7)

const LONG: Extract<AlertPlan, { skip: null }> = { dir: 'long', entry: 99, tp: 110, sl: 77, feeR: 0.05, skip: null }
const SHORT: Extract<AlertPlan, { skip: null }> = { dir: 'short', entry: 101, tp: 91, sl: 121, feeR: 0.05, skip: null }

function setup() {
  const db = openDb(':memory:')
  const bus = new Bus()
  const tracker = new AlertOutcomeTracker({ db, bus })
  const resolved: LevelAlert[] = []
  bus.on('alert:resolved', a => resolved.push(a))
  tracker.start()
  const alert = (plan: AlertPlan | null, over: Partial<LevelAlert> = {}): number => insertAlert(db, {
    ts: T0, symbol: SYM, side: 'from_below', price: 100, zoneLow: 100, zoneHigh: 100, members: [], nextAbove: null, nextBelow: null,
    sent: false, touchNo: 1, retest: false, plan, outcome: null, telegramMsgId: null, ...over,
  })
  const put = (ts: number, p: Partial<Candle>): Candle => {
    const c = makeCandles(ts, 1, () => ({ o: 100, h: 100, l: 100, c: 100, ...p }))[0]!
    upsertCandles(db, SYM, [c])
    return c
  }
  /** Writes the candle and emits candle1m:stored. */
  const store = (ts: number, p: Partial<Candle>, live = true) => bus.emit('candle1m:stored', { symbol: SYM, candle: put(ts, p), live })
  return { db, bus, tracker, resolved, alert, put, store }
}

describe('planHit', () => {
  it('long: TP high ≥ tp, SL low ≤ sl; both at once → sl; edges included', () => {
    expect(planHit(LONG, { h: 109.9, l: 77.1 })).toBeNull()
    expect(planHit(LONG, { h: 110, l: 90 })).toBe('tp')
    expect(planHit(LONG, { h: 105, l: 77 })).toBe('sl')
    expect(planHit(LONG, { h: 120, l: 70 })).toBe('sl')
  })
  it('short: mirrored', () => {
    expect(planHit(SHORT, { h: 120.9, l: 91.1 })).toBeNull()
    expect(planHit(SHORT, { h: 110, l: 91 })).toBe('tp')
    expect(planHit(SHORT, { h: 121, l: 95 })).toBe('sl')
    expect(planHit(SHORT, { h: 125, l: 90 })).toBe('sl')
  })
})

describe('AlertOutcomeTracker', () => {
  it('TP: when the next candle reaches the target, tp, net R = +0.5 − fee R; alert:resolved is emitted', () => {
    const { db, resolved, alert, store } = setup()
    const id = alert(LONG)
    store(T0 + MIN, { h: 105, l: 95 }) // touches neither
    expect(getAlert(db, id)!.outcome).toBeNull()
    store(T0 + 2 * MIN, { h: 110.5, l: 100 })
    const a = getAlert(db, id)!
    expect(a.outcome).toEqual({ result: 'tp', ts: T0 + 2 * MIN, rNet: 0.5 - 0.05 })
    expect(resolved).toEqual([a])
  })

  it('SL: net R = −1 − fee R; the same candle is TP for the short', () => {
    const { db, resolved, alert, store } = setup()
    const l = alert(LONG)
    const s = alert(SHORT, { side: 'from_above' })
    store(T0 + MIN, { h: 100, l: 76 }) // long SL; TP for the short (low 76 ≤ 91) and no SL below → short TP
    expect(getAlert(db, l)!.outcome).toEqual({ result: 'sl', ts: T0 + MIN, rNet: -1.05 })
    expect(getAlert(db, s)!.outcome).toEqual({ result: 'tp', ts: T0 + MIN, rNet: 0.45 })
    expect(resolved.map(a => a.id).sort()).toEqual([l, s].sort())
  })

  it('short SL: high ≥ sl', () => {
    const { db, alert, store } = setup()
    const id = alert(SHORT, { side: 'from_above' })
    store(T0 + MIN, { h: 121.5, l: 100 })
    expect(getAlert(db, id)!.outcome).toEqual({ result: 'sl', ts: T0 + MIN, rNet: -1.05 })
  })

  it('both TP and SL on the same candle → sl', () => {
    const { db, alert, store } = setup()
    const id = alert(LONG)
    store(T0 + MIN, { h: 111, l: 70 })
    expect(getAlert(db, id)!.outcome).toMatchObject({ result: 'sl', rNet: -1.05 })
  })

  it('does not resolve on the touching candle; resolves on the candle after it', () => {
    const { db, resolved, alert, store } = setup()
    const id = alert(LONG)
    store(T0, { h: 120, l: 60 }) // the alert's own candle: within both the TP and SL range but not counted
    expect(getAlert(db, id)!.outcome).toBeNull()
    expect(resolved).toHaveLength(0)
    store(T0 + MIN, { h: 111, l: 100 })
    expect(getAlert(db, id)!.outcome).toMatchObject({ result: 'tp', ts: T0 + MIN })
  })

  it('only that symbol\'s plans; alerts with no plan, no trade and already resolved are skipped', () => {
    const { db, resolved, alert, store } = setup()
    const other = alert(LONG, { symbol: 'ETH-USDT-SWAP' })
    const none = alert(null)
    const skipped = alert({ dir: 'long', entry: 99, skip: 'no_key_level', feeR: null })
    const done = alert(LONG, { outcome: { result: 'sl', ts: T0 + MIN, rNet: -1.05 } })
    store(T0 + 2 * MIN, { h: 200, l: 1 })
    expect(getAlert(db, other)!.outcome).toBeNull()
    expect(getAlert(db, none)!.outcome).toBeNull()
    expect(getAlert(db, skipped)!.outcome).toBeNull()
    expect(getAlert(db, done)!.outcome).toEqual({ result: 'sl', ts: T0 + MIN, rNet: -1.05 })
    expect(resolved).toHaveLength(0)
  })

  it('a backfilled (non-live) candle resolves too; a resolved plan is not emitted a second time', () => {
    const { db, resolved, alert, store } = setup()
    const id = alert(LONG)
    store(T0 + MIN, { h: 111, l: 100 }, false)
    expect(getAlert(db, id)!.outcome).toMatchObject({ result: 'tp' })
    store(T0 + MIN, { h: 111, l: 100 }, false)
    store(T0 + 2 * MIN, { h: 200, l: 1 }, false)
    expect(getAlert(db, id)!.outcome).toMatchObject({ result: 'tp', ts: T0 + MIN })
    expect(resolved).toHaveLength(1)
  })

  it('at startup and on catchup:done the stored candles are scanned in order (including those written without an event)', () => {
    const { db, bus, tracker, resolved, alert, put } = setup()
    const id = alert(LONG)
    put(T0, { h: 200, l: 1 }) // the alert's own candle
    put(T0 + MIN, { h: 105, l: 95 })
    put(T0 + 2 * MIN, { h: 111, l: 100 }) // TP first
    put(T0 + 3 * MIN, { h: 100, l: 70 }) // then SL: the first event wins
    bus.emit('catchup:done', { reason: 'test', candlesOnly: false, at: 0 })
    expect(getAlert(db, id)!.outcome).toEqual({ result: 'tp', ts: T0 + 2 * MIN, rNet: 0.45 })
    expect(resolved).toHaveLength(1)
    // restart: candles formed while closed are scanned by start()
    const id2 = alert(SHORT, { ts: T0 + 4 * MIN, side: 'from_above' })
    put(T0 + 5 * MIN, { h: 125, l: 100 })
    tracker.start()
    expect(getAlert(db, id2)!.outcome).toMatchObject({ result: 'sl', ts: T0 + 5 * MIN })
  })

  it('events after stop() are not processed', () => {
    const { db, tracker, alert, store } = setup()
    const id = alert(LONG)
    tracker.stop()
    store(T0 + MIN, { h: 111, l: 100 })
    expect(getAlert(db, id)!.outcome).toBeNull()
  })
})
