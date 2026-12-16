import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { insertOi, getOi, insertFunding, getFunding, insertLiquidation } from '../../../src/server/db/series.ts'
import { addGap, listGaps } from '../../../src/server/db/gaps.ts'
import { kvGet, kvSet } from '../../../src/server/db/kv.ts'
import type { Liquidation } from '../../../src/shared/types.ts'
import { MIN } from '../../../src/shared/time.ts'

const t0 = Date.UTC(2026, 11, 1)
const liq: Liquidation = { venue: 'okx', symbol: 'BTC-USDT-SWAP', ts: t0, receivedAt: t0 + 5, liqSide: 'long', qtyCoin: 2, price: 90000, notionalUsd: 180000, late: false }

describe('series', () => {
  it('same liquidation twice: true, false', () => {
    const db = openDb(':memory:')
    expect(insertLiquidation(db, liq)).toBe(true)
    expect(insertLiquidation(db, liq)).toBe(false)
    expect(db.prepare('SELECT late FROM liquidations').get()).toEqual({ late: 0 })
  })

  it('OI is updated on conflict', () => {
    const db = openDb(':memory:')
    insertOi(db, { symbol: 'S', ts: t0, period: '1m', oiCoin: 1 })
    insertOi(db, { symbol: 'S', ts: t0, period: '1m', oiCoin: 2 })
    insertOi(db, { symbol: 'S', ts: t0 + MIN, period: '5m', oiCoin: 9 })
    expect(getOi(db, 'S', '1m', t0, t0 + 10 * MIN)).toEqual([{ symbol: 'S', ts: t0, period: '1m', oiCoin: 2 }])
  })

  it('funding round trip, premium null is preserved', () => {
    const db = openDb(':memory:')
    const f = { symbol: 'S', ts: t0, kind: 'predicted' as const, rate: 0.0001, premium: null, intervalH: 8, fundingTime: t0 + 1000 }
    insertFunding(db, f)
    insertFunding(db, { ...f, rate: 0.0002 })
    insertFunding(db, { ...f, kind: 'settled' })
    expect(getFunding(db, 'S', 'predicted', t0, t0 + MIN)).toEqual([{ ...f, rate: 0.0002 }])
  })

  it('gaps newest to oldest', () => {
    const db = openDb(':memory:')
    addGap(db, { stream: 'liq', fromTs: t0, toTs: t0 + MIN, reason: 'a' })
    addGap(db, { stream: 'liq', fromTs: t0 + 5 * MIN, toTs: t0 + 6 * MIN, reason: 'b' })
    expect(listGaps(db, 10).map(g => g.reason)).toEqual(['b', 'a'])
    expect(listGaps(db, 1).length).toBe(1)
  })

  it('kv object round trip', () => {
    const db = openDb(':memory:')
    expect(kvGet(db, 'k')).toBeUndefined()
    kvSet(db, 'k', { a: [1, 2], b: 'x' })
    kvSet(db, 'k2', 1)
    expect(kvGet<{ a: number[]; b: string }>(db, 'k')).toEqual({ a: [1, 2], b: 'x' })
    kvSet(db, 'k', { a: [] })
    expect(kvGet(db, 'k')).toEqual({ a: [] })
  })
})
