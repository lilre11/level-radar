import { describe, expect, it } from 'vitest'
import { Bus } from '../../../src/server/bus.ts'
import { openDb } from '../../../src/server/db/db.ts'
import { getCandles } from '../../../src/server/db/candles.ts'
import { CandleIngest } from '../../../src/server/market/ingest.ts'
import { Recorder } from '../../../src/server/market/recorder.ts'
import { MIN } from '../../../src/shared/time.ts'
import type { Candle, StreamStatus } from '../../../src/shared/types.ts'
import { makeCandles } from '../../helpers/candles.ts'

const S = 'BTC-USDT-SWAP'
const T0 = Date.UTC(2026, 0, 5, 10, 0, 0)

function setup(clock = { t: T0 }) {
  const bus = new Bus()
  const db = openDb(':memory:')
  const recorder = new Recorder({ bus, db, now: () => clock.t })
  recorder.start()
  const ingest = new CandleIngest({ bus, db, recorder, now: () => clock.t })
  ingest.start()
  const stored: Array<{ candle: Candle; live: boolean }> = []
  bus.on('candle1m:stored', e => stored.push({ candle: e.candle, live: e.live }))
  const close = (c: Candle) => bus.emit('candle1m:closed', { symbol: S, candle: c, receivedAt: clock.t })
  return { bus, db, recorder, ingest, stored, close, clock }
}

describe('CandleIngest', () => {
  it('hold: 3 closes -> no stored; release -> 3 stored (live:false) and 3 rows in the DB, in ts order', () => {
    const { db, ingest, stored, close } = setup()
    const [a, b, c] = makeCandles(T0, 3)
    ingest.hold()
    close(c); close(a); close(b)
    expect(stored).toEqual([])
    expect(getCandles(db, S, 0, Infinity)).toEqual([])
    ingest.release()
    expect(stored.map(s => s.candle.ts)).toEqual([a.ts, b.ts, c.ts])
    expect(stored.every(s => !s.live)).toBe(true)
    expect(getCandles(db, S, 0, Infinity).length).toBe(3)
  })

  it('when not held: 61 s after the end -> live:false; 5 s after -> live:true', () => {
    const { ingest, stored, close, clock } = setup()
    void ingest
    const [a, b] = makeCandles(T0, 2)
    clock.t = a.ts + MIN + 61_000
    close(a)
    clock.t = b.ts + MIN + 5_000
    close(b)
    expect(stored.map(s => s.live)).toEqual([false, true])
  })

  it('the taker data of a close arriving while held is taken at arrival', () => {
    const { bus, db, ingest, close, clock } = setup()
    const status: StreamStatus = { name: 'okx:public', connected: true, connectedSince: T0 - MIN, lastMessageAt: null, reconnects: 0 }
    bus.emit('stream:status', status)
    const [a] = makeCandles(T0, 1)
    ingest.hold()
    bus.emit('trade', { symbol: S, ts: T0 + 1000, side: 'buy', qtyCoin: 2.5, price: 1 })
    clock.t = T0 + MIN + 1000
    close(a)
    // a trade arriving after arrival (new minute) must not affect the merge; the recorder keeps 10 min,
    // so the value must stay the same at release time too
    bus.emit('trade', { symbol: S, ts: T0 + 2000, side: 'buy', qtyCoin: 100, price: 1 })
    ingest.release()
    const [row] = getCandles(db, S, 0, Infinity)
    expect(row.takerBuyCoin).toBe(2.5)
    expect(row.takerCoverage).toBe(1)
  })

  it('a second release call does not write again', () => {
    const { ingest, stored, close } = setup()
    ingest.hold()
    close(makeCandles(T0, 1)[0])
    ingest.release()
    ingest.release()
    expect(stored.length).toBe(1)
  })
})
