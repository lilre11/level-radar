import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles, getCandles, firstCandleTs, lastCandleTs, findMissingMinutes } from '../../../src/server/db/candles.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { MIN } from '../../../src/shared/time.ts'

const t0 = Date.UTC(2026, 11, 1)

describe('candles', () => {
  it('writes, reads and returns the last ts', () => {
    const db = openDb(':memory:')
    upsertCandles(db, 'BTC-USDT-SWAP', makeCandles(t0, 3, i => ({ c: 100 + i })))
    expect(getCandles(db, 'BTC-USDT-SWAP', t0, t0 + 3 * MIN).map(c => c.c)).toEqual([100, 101, 102])
    expect(getCandles(db, 'BTC-USDT-SWAP', t0, t0 + 2 * MIN).length).toBe(2)
    expect(lastCandleTs(db, 'BTC-USDT-SWAP')).toBe(t0 + 2 * MIN)
    expect(lastCandleTs(db, 'NONE')).toBeNull()
    expect(firstCandleTs(db, 'BTC-USDT-SWAP')).toBe(t0)
    expect(firstCandleTs(db, 'NONE')).toBeNull()
  })

  it('live taker data is not erased by a REST backfill', () => {
    const db = openDb(':memory:')
    upsertCandles(db, 'X', [{ ...makeCandles(t0, 1)[0], takerBuyCoin: 5, takerCoverage: 1 }])
    upsertCandles(db, 'X', [{ ...makeCandles(t0, 1)[0], c: 101, takerBuyCoin: null, takerCoverage: null }])
    expect(getCandles(db, 'X', t0, t0 + MIN)[0]).toMatchObject({ c: 101, takerBuyCoin: 5, takerCoverage: 1 })
  })

  it('finds the missing minute ranges', () => {
    const db = openDb(':memory:')
    upsertCandles(db, 'Y', [t0, t0 + MIN, t0 + 3 * MIN].map(ts => ({ ...makeCandles(ts, 1)[0] })))
    expect(findMissingMinutes(db, 'Y', t0, t0 + 5 * MIN)).toEqual([
      { from: t0 + 2 * MIN, to: t0 + 3 * MIN },
      { from: t0 + 4 * MIN, to: t0 + 5 * MIN },
    ])
  })

  it('with no rows the whole range is missing; a leading gap is found too', () => {
    const db = openDb(':memory:')
    expect(findMissingMinutes(db, 'Z', t0, t0 + 4 * MIN)).toEqual([{ from: t0, to: t0 + 4 * MIN }])
    upsertCandles(db, 'Z', makeCandles(t0 + 2 * MIN, 2))
    expect(findMissingMinutes(db, 'Z', t0, t0 + 4 * MIN)).toEqual([{ from: t0, to: t0 + 2 * MIN }])
    expect(findMissingMinutes(db, 'Z', t0 + 2 * MIN, t0 + 4 * MIN)).toEqual([])
  })
})
