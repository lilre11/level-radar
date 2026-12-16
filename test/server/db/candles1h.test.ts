import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import {
  upsertCandles1h, getCandles1h, oldestCandle1hTs, newestCandle1hTs, fillHourlyGaps, firstTouch,
} from '../../../src/server/db/candles1h.ts'
import { makeCandles, makeHourlyCandles } from '../../helpers/candles.ts'
import { HOUR, MIN } from '../../../src/shared/time.ts'

const t0 = Date.UTC(2026, 11, 1)
const SYM = 'BTC-USDT-SWAP'

describe('candles1h', () => {
  it('writes, reads; a real candle overwrites the synthetic one', () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, makeHourlyCandles(t0, 3, i => ({ c: 100 + i, volCoin: 5 })))
    const got = getCandles1h(db, SYM, t0, t0 + 3 * HOUR)
    expect(got.map(c => c.c)).toEqual([100, 101, 102])
    expect(got[0]).toMatchObject({ volQuote: 0, takerBuyCoin: null, takerCoverage: null, volCoin: 5 })
    expect(getCandles1h(db, SYM, t0, t0 + 2 * HOUR).length).toBe(2)
    expect(oldestCandle1hTs(db, SYM)).toBe(t0)
    expect(newestCandle1hTs(db, SYM)).toBe(t0 + 2 * HOUR)
    expect(oldestCandle1hTs(db, 'NONE')).toBeNull()
    expect(newestCandle1hTs(db, 'NONE')).toBeNull()

    // the synthetic one is later overwritten by the real one
    upsertCandles1h(db, SYM, makeHourlyCandles(t0, 1, () => ({ c: 100 })))
    upsertCandles1h(db, SYM, makeHourlyCandles(t0 + 3 * HOUR, 1))
    fillHourlyGaps(db, SYM)
    upsertCandles1h(db, SYM, makeHourlyCandles(t0 + HOUR, 1, () => ({ volCoin: 7 })))
    expect(getCandles1h(db, SYM, t0 + HOUR, t0 + 2 * HOUR)[0].volCoin).toBe(7)
    expect(fillHourlyGaps(db, SYM)).toBe(0)
  })

  it('fillHourlyGaps: writes a synthetic candle into the gap, a repeat call returns 0', () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, [
      ...makeHourlyCandles(t0, 1, () => ({ c: 100 })),
      ...makeHourlyCandles(t0 + 3 * HOUR, 1, () => ({ o: 90 })),
    ])
    expect(fillHourlyGaps(db, SYM)).toBe(2)
    const got = getCandles1h(db, SYM, t0 + HOUR, t0 + 3 * HOUR)
    expect(got.map(c => c.ts)).toEqual([t0 + HOUR, t0 + 2 * HOUR])
    for (const c of got) expect(c).toMatchObject({ o: 100, c: 100, h: 100, l: 90, volCoin: 0 })
    expect(fillHourlyGaps(db, SYM)).toBe(0)
  })

  it('fillHourlyGaps over the whole store: also fills the gap at the boundary of the previous write', () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, makeHourlyCandles(t0, 2))
    expect(fillHourlyGaps(db, SYM)).toBe(0)
    // a piece written later leaves a 2-hour gap between itself and the previous one
    upsertCandles1h(db, SYM, makeHourlyCandles(t0 + 4 * HOUR, 2))
    expect(fillHourlyGaps(db, SYM)).toBe(2)
    expect(getCandles1h(db, SYM, t0, t0 + 6 * HOUR).length).toBe(6)
  })

  it("fillHourlyGaps: a 1m wick in the gap hour enters the synthetic row's h/l; firstTouch finds it at the 1m moment", () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, [
      ...makeHourlyCandles(t0, 1, () => ({ c: 100 })),
      ...makeHourlyCandles(t0 + 3 * HOUR, 1, () => ({ o: 100 })),
    ])
    // The 1m candles of the 02:00 hour, missing on OKX, are in the store; a wick to 90 at minute 17, to 104 at minute 40.
    upsertCandles(db, SYM, makeCandles(t0 + 2 * HOUR, 60, i => (i === 17 ? { l: 90 } : i === 40 ? { h: 104 } : {})))
    expect(fillHourlyGaps(db, SYM)).toBe(2)
    const [g1, g2] = getCandles1h(db, SYM, t0 + HOUR, t0 + 3 * HOUR)
    expect(g1).toMatchObject({ o: 100, h: 100, l: 100, c: 100, volCoin: 0 }) // hour with no 1m candles
    expect(g2).toMatchObject({ o: 100, h: 104, l: 90, c: 100, volCoin: 0 })
    expect(db.prepare('SELECT synthetic FROM candles_1h WHERE symbol = ? AND ts = ?').get(SYM, t0 + 2 * HOUR)).toEqual({ synthetic: 1 })
    expect(firstTouch(db, SYM, t0, { kind: 'L', price: 95 })).toBe(t0 + 2 * HOUR + 17 * MIN)
  })

  it('firstTouch returns the 1H close time', () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, makeHourlyCandles(t0, 8, i => (i === 5 ? { l: 95 } : {})))
    expect(firstTouch(db, SYM, t0, { kind: 'L', price: 95 })).toBe(t0 + 6 * HOUR)
    expect(firstTouch(db, SYM, t0 + 6 * HOUR, { kind: 'L', price: 95 })).toBeNull()
    expect(firstTouch(db, SYM, t0, { kind: 'H', price: 101 })).toBeNull()
    expect(firstTouch(db, SYM, t0, { kind: 'H', price: 100 })).toBe(t0 + HOUR)
  })

  it('firstTouch union: if the 1m touch is before the 1H close, it is returned', () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, makeHourlyCandles(t0, 8, i => (i === 5 ? { l: 95 } : {})))
    upsertCandles(db, SYM, makeCandles(t0 + 5 * HOUR, 60, i => (i === 10 ? { l: 94 } : {})))
    expect(firstTouch(db, SYM, t0, { kind: 'L', price: 95 })).toBe(t0 + 5 * HOUR + 10 * MIN)
  })

  it("firstTouch also searches the 1m candles after the 1H data", () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, makeHourlyCandles(t0, 11)) // last: t0+10h
    upsertCandles(db, SYM, makeCandles(t0 + 12 * HOUR, 10, i => (i === 3 ? { l: 90 } : {})))
    expect(firstTouch(db, SYM, t0, { kind: 'L', price: 95 })).toBe(t0 + 12 * HOUR + 3 * MIN)
    // if the 1H store is empty, 1m is searched from fromTs
    expect(firstTouch(db, 'BOS', t0, { kind: 'L', price: 95 })).toBeNull()
  })

  it('firstTouch POC is caught only by the synthetic candle', () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, [
      ...makeHourlyCandles(t0, 1, () => ({ c: 100, l: 97 })),
      ...makeHourlyCandles(t0 + 3 * HOUR, 1, () => ({ o: 90, h: 93 })),
    ])
    const test = { kind: 'POC', price: 95 } as const
    expect(firstTouch(db, SYM, t0, test)).toBeNull()
    fillHourlyGaps(db, SYM)
    expect(firstTouch(db, SYM, t0, test)).toBe(t0 + 2 * HOUR)
  })
})
