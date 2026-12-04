import { describe, expect, it } from 'vitest'
import { checkDay, compareProfiles } from '../../scripts/check-profile-1s.ts'
import { openDb } from '../../src/server/db/db.ts'
import { upsertCandles } from '../../src/server/db/candles.ts'
import { OkxRest } from '../../src/server/feeds/okx/rest.ts'
import { fetchSeconds } from '../../src/server/feeds/okx/seconds.ts'
import { profileFromSeconds } from '../../src/server/market/profile.ts'
import type { Candle } from '../../src/shared/types.ts'
import { makeCandles } from '../helpers/candles.ts'
import { fakeOkxFetch } from '../helpers/fakeOkx.ts'

const SYM = 'BTC-USDT-SWAP'
const DAY0 = Date.UTC(2026, 11, 1)
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const noSleep = async () => {}

/** Saniyelik mum: tek fiyat, hacim 1 (volQuote = fiyat → VWAP = fiyat). */
const sec = (ts: number, price: number, vol = 1): Candle => ({
  ts, o: price, h: price, l: price, c: price, volCoin: vol, volQuote: price * vol, takerBuyCoin: null, takerCoverage: null,
})

describe('compareProfiles', () => {
  const pts = [100, 100, 100, 101, 102].map((p, i) => sec(DAY0 + i * 1000, p))

  it('aynı profiller → 0 satır fark', () => {
    const p = profileFromSeconds(pts, 1)!
    expect(compareProfiles(p, p)).toEqual({ poc: 0, vah: 0, val: 0 })
  })

  it('bilinen kayma → satır sayısı', () => {
    const a = profileFromSeconds(pts, 1)!
    const b = profileFromSeconds(pts.map(k => sec(k.ts, k.o + 3)), 1)!
    expect(compareProfiles(a, b)).toEqual({ poc: 3, vah: 3, val: 3 })
  })
})

describe('profileFromSeconds', () => {
  it('hacmi VWAP fiyatındaki tek satıra koyar; hacimsiz saniyeleri atlar', () => {
    const p = profileFromSeconds([sec(DAY0, 105, 5), sec(DAY0 + 1000, 100, 1), sec(DAY0 + 2000, 999, 0)], 1)!
    expect(p.totalVol).toBe(6)
    expect(p.poc).toBe(105.5)
  })
})

describe('checkDay', () => {
  it('1m ve 1 sn aynı hacmi aynı fiyatlarda verirse fark 0; sayfalama tüm günü toplar', async () => {
    const db = openDb(':memory:')
    // Her dakika sabit fiyat, 4 saniyelik mum; 1m mumu = saniyelerin toplamı.
    const minutes = makeCandles(DAY0, 6, i => ({ o: 100 + i, h: 100 + i, l: 100 + i, c: 100 + i, volCoin: 4 * (i + 1), volQuote: 4 * (i + 1) * (100 + i) }))
    upsertCandles(db, SYM, minutes)
    const seconds = minutes.flatMap((m, i) => [0, 1, 2, 3].map(j => sec(m.ts + j * 1000, 100 + i, i + 1)))
    const rest = new OkxRest({ fetchFn: fakeOkxFetch(new Map(), { seconds: new Map([[SYM, seconds]]) }), sleep: noSleep })
    const row = await checkDay(db, rest, inst, DAY0)
    expect(row).not.toBeNull()
    expect(row!.seconds).toBe(24)
    expect(row!.volRatio).toBeCloseTo(1)
    expect(row!.diff).toEqual({ poc: 0, vah: 0, val: 0 })
  })

  it('fetchSeconds 300 satırlık sayfaları birleştirir ve aralık dışını atar', async () => {
    const seconds = Array.from({ length: 700 }, (_, i) => sec(DAY0 + i * 1000, 100))
    const rest = new OkxRest({ fetchFn: fakeOkxFetch(new Map(), { seconds: new Map([[SYM, seconds]]) }), sleep: noSleep })
    const got = await fetchSeconds(rest, SYM, DAY0 + 100_000, DAY0 + 600_000)
    expect(got.length).toBe(500)
    expect(got[0]!.ts).toBe(DAY0 + 100_000)
    expect(got.at(-1)!.ts).toBe(DAY0 + 599_000)
  })
})
