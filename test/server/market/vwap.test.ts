import { describe, it, expect } from 'vitest'
import { vwap, vwapSince } from '../../../src/server/market/vwap.ts'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { MIN } from '../../../src/shared/time.ts'

const t0 = Date.UTC(2026, 11, 1)
const two = makeCandles(t0, 2, i => (i === 0 ? { h: 100, l: 100, c: 100, volCoin: 1 } : { h: 110, l: 110, c: 110, volCoin: 3 }))

describe('vwap', () => {
  it('hacim ağırlıklı ortalama', () => {
    expect(vwap(two)).toBe(107.5)
  })
  it('hacim yoksa null', () => {
    expect(vwap([])).toBeNull()
    expect(vwap(makeCandles(t0, 2, () => ({ volCoin: 0 })))).toBeNull()
  })
})

describe('vwapSince', () => {
  it('DB üzerinde [anchor, to) hesaplar', () => {
    const db = openDb(':memory:')
    upsertCandles(db, 'BTC-USDT-SWAP', two)
    expect(vwapSince(db, 'BTC-USDT-SWAP', t0, t0 + 2 * MIN)).toBe(107.5)
    expect(vwapSince(db, 'BTC-USDT-SWAP', t0 + MIN, t0 + 2 * MIN)).toBe(110)
    expect(vwapSince(db, 'BTC-USDT-SWAP', t0 + 5 * MIN, t0 + 9 * MIN)).toBeNull()
  })
  it('hacimsiz aralık null', () => {
    const db = openDb(':memory:')
    upsertCandles(db, 'BTC-USDT-SWAP', makeCandles(t0, 2, () => ({ volCoin: 0 })))
    expect(vwapSince(db, 'BTC-USDT-SWAP', t0, t0 + 2 * MIN)).toBeNull()
  })
})
