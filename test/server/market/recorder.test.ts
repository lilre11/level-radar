import { describe, expect, it } from 'vitest'
import { Bus } from '../../../src/server/bus.ts'
import { openDb } from '../../../src/server/db/db.ts'
import { getFunding, getOi } from '../../../src/server/db/series.ts'
import { Recorder } from '../../../src/server/market/recorder.ts'
import type { StreamStatus } from '../../../src/shared/types.ts'
import { MIN } from '../../../src/shared/time.ts'
import { listGaps } from '../../../src/server/db/gaps.ts'

const S = 'BTC-USDT-SWAP'
const T0 = 1_800_000_000_000 - (1_800_000_000_000 % MIN) // start of the minute

function setup(now = () => T0) {
  const bus = new Bus()
  const db = openDb(':memory:')
  const rec = new Recorder({ bus, db, now })
  rec.start()
  const status = (connected: boolean, connectedSince: number | null) => {
    const s: StreamStatus = { name: 'okx:public', connected, connectedSince, lastMessageAt: null, reconnects: 0 }
    bus.emit('stream:status', s)
  }
  return { bus, db, rec, status }
}
const oi = (ts: number, oiCoin: number) => ({ symbol: S, ts, period: '1m' as const, oiCoin })
const fund = (ts: number) => ({ symbol: S, ts, kind: 'predicted' as const, rate: 0.0001, premium: null, intervalH: 8, fundingTime: ts + 1 })
const trade = (ts: number, side: 'buy' | 'sell', qtyCoin: number) => ({ symbol: S, ts, side, qtyCoin, price: 1 })

describe('Recorder', () => {
  it('3 oi in the same minute + 1 in the next → a single row, with the last value', () => {
    const { bus, db } = setup()
    bus.emit('oi', oi(T0 + 1000, 1))
    bus.emit('oi', oi(T0 + 20_000, 2))
    bus.emit('oi', oi(T0 + 50_000, 3))
    expect(getOi(db, S, '1m', 0, T0 + 10 * MIN)).toHaveLength(0)
    bus.emit('oi', oi(T0 + MIN + 1000, 9))
    expect(getOi(db, S, '1m', 0, T0 + 10 * MIN)).toEqual([{ symbol: S, ts: T0, period: '1m', oiCoin: 3 }])
  })

  it('funding t, t+2min, t+6min → 2 rows', () => {
    const { bus, db } = setup()
    bus.emit('funding', fund(T0))
    bus.emit('funding', fund(T0 + 2 * MIN))
    bus.emit('funding', fund(T0 + 6 * MIN))
    expect(getFunding(db, S, 'predicted', 0, T0 + 10 * MIN)).toHaveLength(2)
  })

  it('takerFor: connected before the minute → {0.6, 1}', () => {
    const { bus, rec, status } = setup()
    status(true, T0 - 5000)
    bus.emit('trade', trade(T0 + 1000, 'buy', 0.5))
    bus.emit('trade', trade(T0 + 2000, 'sell', 0.2))
    bus.emit('trade', trade(T0 + 3000, 'buy', 0.1))
    const r = rec.takerFor(S, T0)
    expect(r.takerBuyCoin).toBeCloseTo(0.6)
    expect(r.takerCoverage).toBe(1)
  })

  it('connected mid-minute → takerCoverage 0', () => {
    const { bus, rec, status } = setup()
    status(true, T0 + 30_000)
    bus.emit('trade', trade(T0 + 40_000, 'buy', 0.5))
    expect(rec.takerFor(S, T0).takerCoverage).toBe(0)
  })

  it('connected but no trades → 0 / 1; never connected → null', () => {
    const { rec, status } = setup()
    expect(rec.takerFor(S, T0)).toEqual({ takerBuyCoin: null, takerCoverage: null })
    status(true, T0 - 1)
    expect(rec.takerFor(S, T0)).toEqual({ takerBuyCoin: 0, takerCoverage: 1 })
  })

  it('disconnect within the minute → coverage 0', () => {
    const { bus, rec, status } = setup()
    status(true, T0 - 1)
    bus.emit('trade', trade(T0 + 1000, 'buy', 1))
    status(false, null)
    status(true, T0 + 40_000)
    expect(rec.takerFor(S, T0).takerCoverage).toBe(0)
  })

  it('buckets older than 10 minutes are deleted', () => {
    const { bus, rec, status } = setup()
    status(true, T0 - 1)
    bus.emit('trade', trade(T0 + 1000, 'buy', 1))
    bus.emit('trade', trade(T0 + 11 * MIN, 'buy', 1))
    expect(rec.takerFor(S, T0).takerBuyCoin).toBe(0)
  })

  it('liquidation is recorded (not written again)', () => {
    const { bus, db } = setup()
    const l = { venue: 'okx' as const, symbol: S, ts: T0, receivedAt: T0, liqSide: 'long' as const, qtyCoin: 1, price: 1, notionalUsd: 1, late: false }
    bus.emit('liquidation', l)
    bus.emit('liquidation', l)
    expect((db.prepare('SELECT COUNT(*) n FROM liquidations').get() as { n: number }).n).toBe(1)
  })

  describe('OKX outage (while awake)', () => {
    function outageSetup() {
      let t = T0
      const ctx = setup(() => t)
      return { ...ctx, at: (ms: number) => { t = ms } }
    }
    const outages = (db: ReturnType<typeof openDb>) => listGaps(db, 100).filter((g) => g.reason === 'outage')

    it('90 s disconnect → 4 outage rows, correct range', () => {
      const { db, status, at } = outageSetup()
      at(T0); status(true, T0 - 1000)
      at(T0 + 10_000); status(false, null)
      at(T0 + 100_000); status(true, T0 + 100_000)
      const rows = outages(db)
      expect(rows.map((g) => g.stream).sort()).toEqual(['okx:funding-predicted', 'okx:liquidations', 'okx:oi-1m', 'okx:trades-taker'])
      for (const g of rows) expect([g.fromTs, g.toTs]).toEqual([T0 + 10_000, T0 + 100_000])
    })

    it('30 s disconnect → no rows', () => {
      const { db, status, at } = outageSetup()
      at(T0); status(true, T0 - 1000)
      at(T0 + 10_000); status(false, null)
      at(T0 + 40_000); status(true, T0 + 40_000)
      expect(outages(db)).toHaveLength(0)
    })

    it('system:wake during the disconnect → no rows', () => {
      const { bus, db, status, at } = outageSetup()
      at(T0); status(true, T0 - 1000)
      at(T0 + 10_000); status(false, null)
      bus.emit('system:wake', { from: T0 + 10_000, to: T0 + 5 * MIN })
      at(T0 + 5 * MIN); status(true, T0 + 5 * MIN)
      expect(outages(db)).toHaveLength(0)
    })

    it('a repeated connected:false during the disconnect does not reset the start', () => {
      const { db, status, at } = outageSetup()
      at(T0); status(true, T0 - 1000)
      at(T0 + 10_000); status(false, null)
      at(T0 + 50_000); status(false, null)
      at(T0 + 100_000); status(true, T0 + 100_000)
      expect(outages(db).every((g) => g.fromTs === T0 + 10_000)).toBe(true)
      expect(outages(db)).toHaveLength(4)
    })

    it('two consecutive disconnects → two separate clusters', () => {
      const { db, status, at } = outageSetup()
      at(T0); status(true, T0 - 1000)
      at(T0 + 10_000); status(false, null)
      at(T0 + 100_000); status(true, T0 + 100_000)
      at(T0 + 200_000); status(false, null)
      at(T0 + 300_000); status(true, T0 + 300_000)
      const rows = outages(db)
      expect(rows).toHaveLength(8)
      expect(new Set(rows.map((g) => g.fromTs))).toEqual(new Set([T0 + 10_000, T0 + 200_000]))
    })

    it('the wake flag does not carry over to the next disconnect', () => {
      const { bus, db, status, at } = outageSetup()
      at(T0); status(true, T0 - 1000)
      at(T0 + 10_000); status(false, null)
      bus.emit('system:wake', { from: T0, to: T0 + 5 * MIN })
      at(T0 + 5 * MIN); status(true, T0 + 5 * MIN)
      at(T0 + 6 * MIN); status(false, null)
      at(T0 + 8 * MIN); status(true, T0 + 8 * MIN)
      expect(outages(db)).toHaveLength(4)
    })
  })
})
