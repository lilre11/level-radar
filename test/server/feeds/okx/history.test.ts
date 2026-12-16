import { describe, expect, it } from 'vitest'
import { openDb } from '../../../../src/server/db/db.ts'
import { getFunding, getOi } from '../../../../src/server/db/series.ts'
import { OkxRest } from '../../../../src/server/feeds/okx/rest.ts'
import { backfillFundingHistory, backfillOiHistory } from '../../../../src/server/feeds/okx/history.ts'
import { DAY, HOUR, MIN } from '../../../../src/shared/time.ts'
import type { InstrumentInfo } from '../../../../src/shared/types.ts'
import { fakeOkxFetch } from '../../../helpers/fakeOkx.ts'

const I = 'BTC-USDT-SWAP'
const inst: InstrumentInfo = { instId: I, ctVal: 0.01, tickSz: 0.1, lotSz: 0.01 }
const NOW = Date.UTC(2026, 5, 1, 12, 7, 0)

function rest(opts: Parameters<typeof fakeOkxFetch>[1]) {
  let t = 0
  return new OkxRest({ fetchFn: fakeOkxFetch(new Map(), opts), sleep: async () => {}, now: () => (t += 500) })
}

describe('backfillOiHistory', () => {
  it('1H last 60 days + 5m last 5 days; the coin column is written; out-of-range is not written', async () => {
    const oiHistory = new Map([[I, [
      ...Array.from({ length: 70 * 24 }, (_, i) => ({ ts: NOW - NOW % HOUR - i * HOUR, period: '1H' as const, oiCoin: 100 + i })),
      ...Array.from({ length: 6 * 288 }, (_, i) => ({ ts: NOW - NOW % (5 * MIN) - i * 5 * MIN, period: '5m' as const, oiCoin: 500 + i })),
    ]]])
    const requests: URL[] = []
    const db = openDb(':memory:')
    await backfillOiHistory(rest({ oiHistory, requests }), db, inst, NOW)
    const h = getOi(db, I, '1h', 0, Infinity)
    const m = getOi(db, I, '5m', 0, Infinity)
    expect(h.length).toBe(60 * 24)
    expect(h.at(-1)).toEqual({ symbol: I, ts: NOW - NOW % HOUR, period: '1h', oiCoin: 100 })
    expect(h[0].ts).toBeGreaterThanOrEqual(NOW - 60 * DAY)
    expect(m.length).toBe(5 * 288)
    expect(m.at(-1)?.oiCoin).toBe(500)
    expect(m[0].ts).toBeGreaterThanOrEqual(NOW - 5 * DAY)
    const first = requests.find(r => r.searchParams.get('period') === '5m')!
    expect(first.pathname).toBe('/api/v5/rubik/stat/contracts/open-interest-history')
    expect(first.searchParams.get('instId')).toBe(I)
    expect(first.searchParams.get('limit')).toBe('100')
  })

  it('running again does not duplicate; no error if there is no data', async () => {
    const oiHistory = new Map([[I, [{ ts: NOW - NOW % HOUR, period: '1H' as const, oiCoin: 7 }]]])
    const db = openDb(':memory:')
    const r = rest({ oiHistory })
    await backfillOiHistory(r, db, inst, NOW)
    await backfillOiHistory(r, db, inst, NOW)
    expect(getOi(db, I, '1h', 0, Infinity).length).toBe(1)
    expect(getOi(db, I, '5m', 0, Infinity).length).toBe(0)
  })
})

describe('backfillFundingHistory', () => {
  it('last 3 months settled are written; ts=fundingTime, intervalH from the consecutive difference, first row 8', async () => {
    const t = NOW - NOW % (8 * HOUR)
    const rows = [
      ...Array.from({ length: 5 }, (_, i) => ({ fundingTime: t - i * 8 * HOUR, rate: 0.0001 * (i + 1) })),
      { fundingTime: t - 4 * 8 * HOUR - 4 * HOUR, rate: 0.5 }, // 4 h apart -> next row 4
      { fundingTime: t - 120 * DAY, rate: 0.9 }, // out of range
    ]
    const db = openDb(':memory:')
    await backfillFundingHistory(rest({ funding: new Map([[I, rows]]) }), db, inst, NOW)
    const got = getFunding(db, I, 'settled', 0, Infinity)
    expect(got.length).toBe(6)
    expect(got[0]).toMatchObject({ ts: t - 4 * 8 * HOUR - 4 * HOUR, rate: 0.5, intervalH: 8, kind: 'settled', premium: null })
    expect(got[1]).toMatchObject({ ts: t - 4 * 8 * HOUR, intervalH: 4, fundingTime: t - 4 * 8 * HOUR })
    expect(got[2].intervalH).toBe(8)
    expect(got.at(-1)).toMatchObject({ ts: t, rate: 0.0001 })
  })

  it('pages backwards in pages of 100', async () => {
    const t = NOW - NOW % (8 * HOUR)
    const rows = Array.from({ length: 270 }, (_, i) => ({ fundingTime: t - i * 8 * HOUR, rate: 0.0001 }))
    const db = openDb(':memory:')
    const requests: URL[] = []
    await backfillFundingHistory(rest({ funding: new Map([[I, rows]]), requests }), db, inst, NOW)
    expect(getFunding(db, I, 'settled', 0, Infinity).length).toBe(270)
    expect(requests.length).toBeGreaterThanOrEqual(3)
    expect(requests[0].searchParams.get('limit')).toBe('100')
  })
})
