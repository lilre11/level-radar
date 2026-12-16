import { describe, expect, it } from 'vitest'
import { openDb } from '../../../../src/server/db/db.ts'
import { findMissingMinutes, getCandles } from '../../../../src/server/db/candles.ts'
import { OkxRest } from '../../../../src/server/feeds/okx/rest.ts'
import { backfillCandles, fillMissing } from '../../../../src/server/feeds/okx/backfill.ts'
import { MIN } from '../../../../src/shared/time.ts'
import type { Candle } from '../../../../src/shared/types.ts'
import { fakeOkxFetch } from '../../../helpers/fakeOkx.ts'
import { makeCandles } from '../../../helpers/candles.ts'

const I = 'BTC-USDT-SWAP'
const t0 = Date.UTC(2026, 0, 1)
const HISTORY = '/api/v5/market/history-candles'

function setup(n: number, opts: Parameters<typeof fakeOkxFetch>[1] = {}, wrap?: (f: typeof fetch) => typeof fetch) {
  const store = new Map<string, Candle[]>([[I, makeCandles(t0, n)]])
  const base = fakeOkxFetch(store, opts)
  const rest = new OkxRest({ fetchFn: wrap ? wrap(base) : base, sleep: async () => {}, now: () => 0 })
  return { rest, db: openDb(':memory:'), store }
}

describe('backfillCandles', () => {
  it('writes 1000 minutes in 4 pages, nothing is missing', async () => {
    const requests: URL[] = []
    const { rest, db } = setup(1000, { requests })
    const n = await backfillCandles(rest, db, I, t0, t0 + 1000 * MIN)
    expect(n).toBe(1000)
    expect(findMissingMinutes(db, I, t0, t0 + 1000 * MIN)).toEqual([])
    const hist = requests.filter(r => r.pathname === HISTORY)
    expect(hist.length).toBeGreaterThanOrEqual(4)
    expect(hist[0].searchParams.get('after')).toBe(String(t0 + 1000 * MIN))
    expect(hist[0].searchParams.get('limit')).toBe('300')
    expect(hist[0].searchParams.get('bar')).toBe('1m')
    expect(hist[1].searchParams.get('after')).toBe(String(t0 + 700 * MIN))
  })

  it('50011 once on page 2 -> retries, the result is complete', async () => {
    const { rest, db } = setup(1000, { failOnce: { path: HISTORY, page: 2, code: '50011' } })
    expect(await backfillCandles(rest, db, I, t0, t0 + 1000 * MIN)).toBe(1000)
    expect(findMissingMinutes(db, I, t0, t0 + 1000 * MIN)).toEqual([])
  })

  it('the last row with confirm=0 is not written', async () => {
    const { rest, db } = setup(10, { unconfirmedFrom: t0 + 9 * MIN })
    expect(await backfillCandles(rest, db, I, t0, t0 + 10 * MIN)).toBe(9)
    expect(getCandles(db, I, t0, t0 + 10 * MIN).at(-1)?.ts).toBe(t0 + 8 * MIN)
  })

  it('does not write rows outside [fromTs, toTs) and stops below fromTs', async () => {
    const { rest, db } = setup(1000)
    expect(await backfillCandles(rest, db, I, t0 + 100 * MIN, t0 + 400 * MIN)).toBe(300)
    expect(getCandles(db, I, 0, Infinity).length).toBe(300)
  })

  it('does not loop forever on an empty page', async () => {
    const { rest, db } = setup(0)
    expect(await backfillCandles(rest, db, I, t0, t0 + 1000 * MIN)).toBe(0)
  })

  it('stops on a page that does not advance the cursor', async () => {
    const requests: URL[] = []
    const stuck = (async (input: string) => {
      requests.push(new URL(input))
      return new Response(JSON.stringify({ code: '0', msg: '', data: [[String(t0 + 999 * MIN), '1', '1', '1', '1', '1', '1', '1', '1']] }))
    }) as unknown as typeof fetch
    const rest = new OkxRest({ fetchFn: stuck, sleep: async () => {} })
    const db = openDb(':memory:')
    await backfillCandles(rest, db, I, t0, t0 + 1000 * MIN)
    expect(requests.length).toBeLessThanOrEqual(2)
  })

  it('onProgress is called', async () => {
    const { rest, db } = setup(600)
    const calls: Array<[number, number]> = []
    await backfillCandles(rest, db, I, t0, t0 + 600 * MIN, (d, t) => calls.push([d, t]))
    expect(calls.at(-1)).toEqual([600 * MIN, 600 * MIN])
  })
})

describe('re-run', () => {
  it('permanent error on page 3 -> earlier pages stay; fillMissing completes the missing ones', async () => {
    let page = 0
    let broken = true
    const { rest, db } = setup(1000, {}, base => (async (input, init) => {
      if (broken && new URL(String(input)).pathname === HISTORY && ++page === 3) {
        return new Response(JSON.stringify({ code: '51000', msg: 'boom', data: [] }))
      }
      return base(input, init)
    }) as typeof fetch)
    await expect(backfillCandles(rest, db, I, t0, t0 + 1000 * MIN)).rejects.toMatchObject({ code: '51000' })
    expect(getCandles(db, I, 0, Infinity).length).toBe(600)
    broken = false
    expect(await fillMissing(rest, db, I, t0, t0 + 1000 * MIN)).toBe(400)
    expect(findMissingMinutes(db, I, t0, t0 + 1000 * MIN)).toEqual([])
  })
})
