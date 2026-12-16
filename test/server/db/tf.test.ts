import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles, getCandles } from '../../../src/server/db/candles.ts'
import { queryTfCandles, ohlcRange, openAt } from '../../../src/server/db/tf.ts'
import { aggregate } from '../../../src/server/market/aggregate.ts'
import { makeCandles, seededCandles } from '../../helpers/candles.ts'
import { MIN, DAY } from '../../../src/shared/time.ts'

const S = 'BTC-USDT-SWAP'

describe('queryTfCandles', () => {
  const start = Date.UTC(2026, 9, 28)
  const days = 40
  const db = openDb(':memory:')
  upsertCandles(db, S, seededCandles(start, 60 * 24 * days, 7))
  const from = start
  const to = start + days * DAY

  for (const tf of ['5m', '15m', '1h', '4h', '6h', '1d', '1w', '1M'] as const) {
    it(`${tf}: identical to aggregate(getCandles)`, () => {
      expect(queryTfCandles(db, S, tf, from, to)).toEqual(aggregate(getCandles(db, S, from, to), tf))
    })
  }

  it('the same with candles that have taker fields', () => {
    const d = openDb(':memory:')
    upsertCandles(d, S, makeCandles(start, 120, i => ({ takerBuyCoin: i % 50 === 0 ? null : 0.5, takerCoverage: i % 70 === 0 ? 0 : 1 })))
    for (const tf of ['15m', '1h', '1d'] as const) {
      expect(queryTfCandles(d, S, tf, start, start + 120 * MIN)).toEqual(aggregate(getCandles(d, S, start, start + 120 * MIN), tf))
    }
  })
})

describe('ohlcRange', () => {
  const t0 = Date.UTC(2026, 11, 1)
  it('returns a single OHLC for [from,to)', () => {
    const db = openDb(':memory:')
    upsertCandles(db, S, makeCandles(t0, 4, i => [
      { o: 10, h: 12, l: 9, c: 11, volCoin: 1 },
      { o: 11, h: 15, l: 10, c: 14, volCoin: 2 },
      { o: 14, h: 14, l: 8, c: 9, volCoin: 3 },
      { o: 500, h: 500, l: 1, c: 500, volCoin: 100 },
    ][i]!))
    expect(ohlcRange(db, S, t0, t0 + 3 * MIN)).toEqual({ o: 10, h: 15, l: 8, c: 9, volCoin: 6 })
  })
  it('null if there is no data', () => {
    expect(ohlcRange(openDb(':memory:'), S, t0, t0 + MIN)).toBeNull()
  })
})

describe('openAt', () => {
  const t0 = Date.UTC(2026, 11, 1)
  const db = openDb(':memory:')
  upsertCandles(db, S, makeCandles(t0, 4, i => ({ o: 10 + i, h: 20, l: 1, c: 5 })))
  it('open of the first 1m candle in [from,to); same as ohlcRange(...).o', () => {
    expect(openAt(db, S, t0, t0 + 3 * MIN)).toBe(10)
    expect(openAt(db, S, t0 + MIN, t0 + 4 * MIN)).toBe(11)
    expect(openAt(db, S, t0 - DAY, t0 + 4 * MIN)).toBe(ohlcRange(db, S, t0 - DAY, t0 + 4 * MIN)!.o)
  })
  it('null if there is no candle in the range (upper bound excluded)', () => {
    expect(openAt(db, S, t0 + 4 * MIN, t0 + 9 * MIN)).toBeNull()
    expect(openAt(db, S, t0 - 5 * MIN, t0)).toBeNull()
    expect(openAt(db, 'NONE', t0, t0 + 4 * MIN)).toBeNull()
  })
})
