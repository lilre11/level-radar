import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MockInstance } from 'vitest'
import { getCandles1h, newestCandle1hTs, oldestCandle1hTs, upsertCandles1h } from '../../../../src/server/db/candles1h.ts'
import { openDb } from '../../../../src/server/db/db.ts'
import { kvGet } from '../../../../src/server/db/kv.ts'
import { syncHourly } from '../../../../src/server/feeds/okx/hourly.ts'
import type { OkxRest } from '../../../../src/server/feeds/okx/rest.ts'
import { DEEP_START, deepReadyKey } from '../../../../src/server/levels/deep.ts'
import { HOUR } from '../../../../src/shared/time.ts'
import type { Candle } from '../../../../src/shared/types.ts'

const I = 'BTC-USDT-SWAP'
const NOW = DEEP_START + 1000 * HOUR
const HISTORY = '/api/v5/market/history-candles'

const row = (ts: number, confirm = '1') =>
  [String(ts), '100', '101', '99', '100.5', '1', '2', '3', confirm]
const k = (ts: number): Candle =>
  ({ ts, o: 100, h: 101, l: 99, c: 100.5, volCoin: 2, volQuote: 3, takerBuyCoin: null, takerCoverage: null })

interface Fake { rest: OkxRest; calls: Array<Record<string, string | number>> }

/** STRICTLY older than `after`, newest to oldest, at most 300 rows; the `has` hours define the fake history. */
function fakeRest(has: (ts: number) => boolean, o: { throwOnCall?: number; unconfirmedFrom?: number } = {}): Fake {
  const calls: Array<Record<string, string | number>> = []
  const rest = {
    async get(path: string, params: Record<string, string | number>) {
      expect(path).toBe(HISTORY)
      calls.push(params)
      if (calls.length === o.throwOnCall) throw new Error('OKX down')
      const after = Number(params.after)
      const rows: string[][] = []
      for (let ts = after - HOUR; rows.length < Number(params.limit) && ts >= DEEP_START - 5 * HOUR; ts -= HOUR) {
        if (has(ts)) rows.push(row(ts, o.unconfirmedFrom !== undefined && ts >= o.unconfirmedFrom ? '0' : '1'))
      }
      return rows
    },
  } as unknown as OkxRest
  return { rest, calls }
}

const ready = (db: ReturnType<typeof openDb>) => kvGet<boolean>(db, deepReadyKey(I))
const inHistory = (ts: number) => ts >= DEEP_START && ts < NOW

let log: MockInstance<typeof console.log>
let warn: MockInstance<typeof console.warn>
beforeEach(() => {
  log = vi.spyOn(console, 'log').mockImplementation(() => {})
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })
const deepLogs = (spy: MockInstance<typeof console.log>) => spy.mock.calls.map(c => String(c[0])).filter(m => m.startsWith('[deep]'))
/** Returns `after` itself on every request: the cursor does not advance (stall). */
const stalledRest = { async get(_p: string, params: Record<string, string | number>) { return [row(Number(params.after))] } } as unknown as OkxRest

describe('syncHourly', () => {
  it('backfills an empty store to DEEP_START and marks it ready', async () => {
    const db = openDb(':memory:')
    const { rest, calls } = fakeRest(inHistory)
    const r = await syncHourly(rest, db, I, NOW)
    expect(r).toEqual({ added: 1000, complete: true })
    expect(getCandles1h(db, I, 0, NOW + HOUR)).toHaveLength(1000)
    expect(oldestCandle1hTs(db, I)).toBe(DEEP_START)
    expect(newestCandle1hTs(db, I)).toBe(NOW - HOUR)
    expect(ready(db)).toBe(true)
    expect(calls.length).toBeGreaterThanOrEqual(4)
    for (const c of calls) expect(c).toMatchObject({ instId: I, bar: '1H', limit: 300 })
    expect(calls[0]!.after).toBe(NOW)
  })

  it('no flag when interrupted midway, the second call resumes where it left off', async () => {
    const db = openDb(':memory:')
    await expect(syncHourly(fakeRest(inHistory, { throwOnCall: 2 }).rest, db, I, NOW)).rejects.toThrow('OKX down')
    expect(ready(db)).toBeUndefined()
    const oldest = oldestCandle1hTs(db, I)!
    expect(oldest).toBe(NOW - 300 * HOUR)

    const second = fakeRest(inHistory)
    const r = await syncHourly(second.rest, db, I, NOW)
    expect(second.calls[0]!.after).toBe(oldest)
    expect(r.complete).toBe(true)
    expect(ready(db)).toBe(true)
    expect(oldestCandle1hTs(db, I)).toBe(DEEP_START)
  })

  it('a missing hour at the boundary becomes synthetic', async () => {
    const db = openDb(':memory:')
    const missing = NOW - 301 * HOUR // just below the oldest of the first call
    const has = (ts: number) => inHistory(ts) && ts !== missing
    await expect(syncHourly(fakeRest(has, { throwOnCall: 2 }).rest, db, I, NOW)).rejects.toThrow()
    expect(oldestCandle1hTs(db, I)).toBe(NOW - 300 * HOUR)
    await syncHourly(fakeRest(has).rest, db, I, NOW)
    const synth = db.prepare('SELECT synthetic FROM candles_1h WHERE symbol = ? AND ts = ?').get(I, missing) as { synthetic: number }
    expect(synth.synthetic).toBe(1)
    expect(ready(db)).toBe(true)
  })

  it('shouldStop sets no flag', async () => {
    const db = openDb(':memory:')
    const { rest, calls } = fakeRest(inHistory)
    const r = await syncHourly(rest, db, I, NOW, () => calls.length >= 1)
    expect(calls).toHaveLength(1)
    expect(r.complete).toBe(false)
    expect(ready(db)).toBeUndefined()
  })

  it("if stopped in the forward step it does not touch the DB (it may be closed)", async () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, I, [k(NOW - 10 * HOUR)])
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(deepReadyKey(I), 'true')
    const { rest, calls } = fakeRest(inHistory)
    let closed = false
    const stop = () => { if (!closed) { db.close(); closed = true } return true }
    await expect(syncHourly(rest, db, I, NOW, stop)).resolves.toEqual({ added: 0, complete: false })
    expect(calls).toHaveLength(0)
  })

  it('if the forward step fails it is logged and the backward step continues in the same round', async () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, I, [k(NOW - 10 * HOUR)])
    const r = await syncHourly(fakeRest(inHistory, { throwOnCall: 1 }).rest, db, I, NOW)
    expect(r.complete).toBe(true)
    expect(ready(db)).toBe(true)
    expect(oldestCandle1hTs(db, I)).toBe(DEEP_START)
    expect(newestCandle1hTs(db, I)).toBe(NOW - 10 * HOUR) // the forward step happens in the next round
    expect(deepLogs(warn)).toEqual([expect.stringMatching(/forward.*OKX down/)])
  })

  it('the start of the backward step and becoming ready are logged once; a routine round on a ready store is silent', async () => {
    const db = openDb(':memory:')
    await syncHourly(fakeRest(inHistory).rest, db, I, NOW)
    expect(deepLogs(log)).toEqual([
      expect.stringMatching(/1H history downloading.*2020-01-01/),
      expect.stringMatching(/1H history complete.*ready/),
    ])
    log.mockClear()
    await syncHourly(fakeRest(inHistory).rest, db, I, NOW + 3 * HOUR)
    expect(deepLogs(log)).toEqual([])
    expect(deepLogs(warn)).toEqual([])
  })

  it('a forward empty page and stall, and a backward stall, are warned about', async () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, I, [k(NOW - 10 * HOUR)])
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(deepReadyKey(I), 'true')
    await syncHourly(fakeRest(() => false).rest, db, I, NOW)
    expect(deepLogs(warn)).toEqual([expect.stringMatching(/forward.*emptyPage/)])
    warn.mockClear()
    await syncHourly(stalledRest, db, I, NOW)
    expect(deepLogs(warn)).toEqual([expect.stringMatching(/forward.*stalled/)])
    warn.mockClear()
    const fresh = openDb(':memory:')
    const r = await syncHourly(stalledRest, fresh, I, NOW)
    expect(r.complete).toBe(false)
    expect(deepLogs(warn)).toEqual([expect.stringMatching(/backfill stalled/)])
  })

  it('if the forward step is interrupted midway it writes nothing', async () => {
    const db = openDb(':memory:')
    const t0 = NOW - 700 * HOUR
    upsertCandles1h(db, I, [k(t0)])
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(deepReadyKey(I), 'true')
    const before = getCandles1h(db, I, 0, NOW + HOUR)
    // 699 hours between newest + 1h .. NOW = 3 pages; throws on page 2: the error is logged, the round continues.
    await expect(syncHourly(fakeRest(inHistory, { throwOnCall: 2 }).rest, db, I, NOW)).resolves.toEqual({ added: 0, complete: true })
    expect(getCandles1h(db, I, 0, NOW + HOUR)).toEqual(before)
    expect(deepLogs(warn)).toEqual([expect.stringContaining('OKX down')])

    const r = await syncHourly(fakeRest(inHistory).rest, db, I, NOW)
    expect(r.added).toBe(699)
    expect(getCandles1h(db, I, 0, NOW + HOUR)).toHaveLength(700)
    expect(newestCandle1hTs(db, I)).toBe(NOW - HOUR)
  })

  it('forward sync adds only closed and confirmed hours', async () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, I, [k(NOW - 10 * HOUR)])
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(deepReadyKey(I), 'true')
    // The forming hour at NOW (ts = NOW) and the unconfirmed last closed hour are not written.
    const { rest } = fakeRest(ts => ts >= DEEP_START && ts <= NOW, { unconfirmedFrom: NOW - HOUR })
    const r = await syncHourly(rest, db, I, NOW)
    expect(r.added).toBe(8) // NOW-9h .. NOW-2h
    expect(newestCandle1hTs(db, I)).toBe(NOW - 2 * HOUR)
  })

  it('an empty page at an oldest candle far from DEEP_START sets no flag; the next call sets it once it gets the rest', async () => {
    const db = openDb(':memory:')
    const cut = DEEP_START + 500 * HOUR
    const r1 = await syncHourly(fakeRest(ts => inHistory(ts) && ts >= cut).rest, db, I, NOW)
    expect(r1.complete).toBe(false)
    expect(ready(db)).toBeUndefined()
    expect(oldestCandle1hTs(db, I)).toBe(cut)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[deep]'))

    const second = fakeRest(inHistory)
    const r2 = await syncHourly(second.rest, db, I, NOW)
    expect(second.calls[0]!.after).toBe(cut)
    expect(r2.complete).toBe(true)
    expect(ready(db)).toBe(true)
    expect(oldestCandle1hTs(db, I)).toBe(DEEP_START)
  })

  it('an empty page after an oldest candle within the first days sets the flag (real listing time)', async () => {
    const db = openDb(':memory:')
    const listed = DEEP_START + 21 * HOUR
    const r = await syncHourly(fakeRest(ts => inHistory(ts) && ts >= listed).rest, db, I, NOW)
    expect(oldestCandle1hTs(db, I)).toBe(listed)
    expect(r.complete).toBe(true)
    expect(ready(db)).toBe(true)
  })
})
