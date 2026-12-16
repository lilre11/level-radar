import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import {
  getAlert, hasRecentAlert, insertAlert, listAlerts, listOpenPlans, markAlertSent, saveAlertOutcome, setAlertTelegramMsgId, zoneTouchHistory,
} from '../../../src/server/db/alerts.ts'
import type { AlertPlan, LevelAlert } from '../../../src/shared/alerts.ts'
import type { Level } from '../../../src/shared/types.ts'

const lvl = (id: string, price: number): Level => ({ id, symbol: 'BTC-USDT-SWAP', kind: 'PDL', family: 'daily', price, label: id })

function mk(over: Partial<Omit<LevelAlert, 'id'>> = {}): Omit<LevelAlert, 'id'> {
  return {
    ts: 1_000, symbol: 'BTC-USDT-SWAP', side: 'from_below', price: 100.4, zoneLow: 100, zoneHigh: 100.5,
    members: [lvl('b', 100.5), lvl('a', 100)], nextAbove: 110, nextBelow: null, sent: false, touchNo: 1, retest: false, plan: null, outcome: null, telegramMsgId: null,
    ...over,
  }
}

describe('level_alerts store', () => {
  it('insert-read round trip (including null neighbours and members)', () => {
    const db = openDb(':memory:')
    const a = mk()
    const id = insertAlert(db, a)
    expect(getAlert(db, id)).toEqual({ id, ...a })
    expect(getAlert(db, id + 99)).toBeNull()
  })

  it('listAlerts: newest first, symbol/from/to filter (to excluded) and limit', () => {
    const db = openDb(':memory:')
    const a = insertAlert(db, mk({ ts: 100 }))
    const b = insertAlert(db, mk({ ts: 200, symbol: 'ETH-USDT-SWAP' }))
    const c = insertAlert(db, mk({ ts: 300 }))
    const ids = (q: Partial<Parameters<typeof listAlerts>[1]>) => listAlerts(db, { limit: 10, ...q }).map(x => x.id)
    expect(ids({})).toEqual([c, b, a])
    expect(ids({ symbol: 'ETH-USDT-SWAP' })).toEqual([b])
    expect(ids({ fromTs: 200, toTs: 300 })).toEqual([b])
    expect(ids({ limit: 2 })).toEqual([c, b])
  })

  it('markAlertSent turns on the sent flag', () => {
    const db = openDb(':memory:')
    const id = insertAlert(db, mk())
    expect(getAlert(db, id)!.sent).toBe(false)
    markAlertSent(db, id)
    expect(getAlert(db, id)!.sent).toBe(true)
  })

  it('hasRecentAlert: same symbol + direction + overlapping range (ends included); since not inclusive; member set equality not required', () => {
    const db = openDb(':memory:')
    insertAlert(db, mk({ ts: 5_000 })) // zone [100, 100.5], members a, b
    const s = 'BTC-USDT-SWAP'
    const has = (side: 'from_below' | 'from_above', lo: number, hi: number, since: number, ids: string[] = ['x'], sym = s) =>
      hasRecentAlert(db, sym, side, lo, hi, ids, since)
    expect(has('from_below', 100, 100.5, 4_999)).toBe(true)
    expect(has('from_below', 100, 100.5, 5_000)).toBe(false) // exact boundary: a new alert is allowed
    expect(has('from_above', 100, 100.5, 0)).toBe(false) // opposite direction is separate
    expect(has('from_below', 100, 100.5, 0, ['x'], 'ETH-USDT-SWAP')).toBe(false)
    // even if the member set changes, the same alert if the range overlaps
    expect(has('from_below', 100, 100, 0)).toBe(true) // a member dropped out
    expect(has('from_below', 100.2, 100.8, 0)).toBe(true) // overlap from inside
    expect(has('from_below', 99, 101, 0)).toBe(true) // covers
    // end points included, beyond is not
    expect(has('from_below', 100.5, 101, 0)).toBe(true) // new low = old high
    expect(has('from_below', 99, 100, 0)).toBe(true) // new high = old low
    expect(has('from_below', 100.6, 101, 0)).toBe(false)
    expect(has('from_below', 99, 99.9, 0)).toBe(false)
  })

  it('hasRecentAlert: even without a range overlap, a shared member (moving VWAP) is the same alert; no shared member is not', () => {
    const db = openDb(':memory:')
    insertAlert(db, mk({ ts: 5_000, zoneLow: 100, zoneHigh: 100, members: [lvl('vwap', 100)] }))
    const s = 'BTC-USDT-SWAP'
    expect(hasRecentAlert(db, s, 'from_below', 103, 103, ['vwap'], 0)).toBe(true) // VWAP record, no overlap
    expect(hasRecentAlert(db, s, 'from_below', 103, 103.5, ['x', 'vwap'], 0)).toBe(true)
    expect(hasRecentAlert(db, s, 'from_below', 103, 103, ['pdl'], 0)).toBe(false)
    expect(hasRecentAlert(db, s, 'from_above', 103, 103, ['vwap'], 0)).toBe(false) // opposite direction
    expect(hasRecentAlert(db, s, 'from_below', 103, 103, ['vwap'], 5_000)).toBe(false) // since not inclusive
  })

  it('touchNo and retest are stored', () => {
    const db = openDb(':memory:')
    const id = insertAlert(db, mk({ touchNo: 3, retest: true }))
    expect(getAlert(db, id)).toMatchObject({ touchNo: 3, retest: true })
  })

  describe('trade plan', () => {
    const open: AlertPlan = { dir: 'long', entry: 99, tp: 110, sl: 77, feeR: 0.05, skip: null }
    const skip: AlertPlan = { dir: 'short', entry: 99, skip: 'fee_over_cap', feeR: 0.12 }

    it('open plan, no-trade plan and planless (old) row round trip', () => {
      const db = openDb(':memory:')
      const a = mk({ plan: open })
      const b = mk({ plan: skip })
      const ia = insertAlert(db, a)
      const ib = insertAlert(db, b)
      const ic = insertAlert(db, mk())
      expect(getAlert(db, ia)).toEqual({ id: ia, ...a })
      expect(getAlert(db, ib)).toEqual({ id: ib, ...b })
      expect(getAlert(db, ic)).toMatchObject({ plan: null, outcome: null, telegramMsgId: null })
      // in a no-trade plan the tp/sl columns are empty: not counted as an open plan
      const row = db.prepare('SELECT plan_dir, plan_entry, plan_tp, plan_sl, plan_fee_r, plan_skip FROM level_alerts WHERE id = ?').get(ib)
      expect(row).toEqual({ plan_dir: 'short', plan_entry: 99, plan_tp: null, plan_sl: null, plan_fee_r: 0.12, plan_skip: 'fee_over_cap' })
    })

    it('listOpenPlans: only open plans, ts < beforeTs, symbol filter, oldest first', () => {
      const db = openDb(':memory:')
      const late = insertAlert(db, mk({ ts: 300, plan: open }))
      const early = insertAlert(db, mk({ ts: 100, plan: open }))
      insertAlert(db, mk({ ts: 150, plan: skip }))
      insertAlert(db, mk({ ts: 160 }))
      insertAlert(db, mk({ ts: 170, plan: open, outcome: { result: 'sl', ts: 180, rNet: -1.05 } }))
      const eth = insertAlert(db, mk({ ts: 200, plan: open, symbol: 'ETH-USDT-SWAP' }))
      const ids = (sym: string | null, before: number) => listOpenPlans(db, sym, before).map(x => x.id)
      expect(ids('BTC-USDT-SWAP', 1_000)).toEqual([early, late])
      expect(ids('BTC-USDT-SWAP', 300)).toEqual([early]) // ts < beforeTs: touching candle excluded
      expect(ids('BTC-USDT-SWAP', 100)).toEqual([])
      expect(ids(null, 1_000)).toEqual([early, eth, late])
    })

    it('saveAlertOutcome: writes once; the second call returns false and changes nothing', () => {
      const db = openDb(':memory:')
      const id = insertAlert(db, mk({ plan: open }))
      expect(saveAlertOutcome(db, id, { result: 'tp', ts: 500, rNet: 0.45 })).toBe(true)
      expect(getAlert(db, id)!.outcome).toEqual({ result: 'tp', ts: 500, rNet: 0.45 })
      expect(saveAlertOutcome(db, id, { result: 'sl', ts: 600, rNet: -1.05 })).toBe(false)
      expect(getAlert(db, id)!.outcome).toEqual({ result: 'tp', ts: 500, rNet: 0.45 })
      expect(listOpenPlans(db, null, 1_000)).toEqual([])
    })

    it('setAlertTelegramMsgId', () => {
      const db = openDb(':memory:')
      const id = insertAlert(db, mk())
      setAlertTelegramMsgId(db, id, 4242)
      expect(getAlert(db, id)!.telegramMsgId).toBe(4242)
    })
  })

  it('zoneTouchHistory: direction does not matter; count + direction of the newest; since excluded; symbol and zone filter; member sharing', () => {
    const db = openDb(':memory:')
    const s = 'BTC-USDT-SWAP'
    expect(zoneTouchHistory(db, s, 100, 100.5, ['a'], 0)).toEqual({ count: 0, lastSide: null })
    insertAlert(db, mk({ ts: 1_000, side: 'from_below' }))
    insertAlert(db, mk({ ts: 2_000, side: 'from_above' }))
    insertAlert(db, mk({ ts: 3_000, side: 'from_below', zoneLow: 200, zoneHigh: 200, members: [lvl('far', 200)] })) // another zone
    insertAlert(db, mk({ ts: 4_000, side: 'from_below', symbol: 'ETH-USDT-SWAP' })) // another symbol
    expect(zoneTouchHistory(db, s, 100, 100.5, ['x'], 0)).toEqual({ count: 2, lastSide: 'from_above' })
    expect(zoneTouchHistory(db, s, 100, 100.5, ['x'], 1_000)).toEqual({ count: 1, lastSide: 'from_above' }) // since excluded
    expect(zoneTouchHistory(db, s, 100, 100.5, ['x'], 2_000)).toEqual({ count: 0, lastSide: null })
    expect(zoneTouchHistory(db, s, 100.5, 101, ['x'], 0).count).toBe(2) // meeting at the end is included
    expect(zoneTouchHistory(db, s, 150, 150, ['b'], 0).count).toBe(2) // shared member (b), no overlap
    expect(zoneTouchHistory(db, s, 150, 150, ['x'], 0).count).toBe(0)
  })
})
