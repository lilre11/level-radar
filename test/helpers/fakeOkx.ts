import type { Candle, InstrumentInfo } from '../../src/shared/types.ts'
import { MIN } from '../../src/shared/time.ts'

export interface FakeOkxOpts {
  /** The `page`-th (starting from 1) request for `path` is rejected once with `code`. */
  failOnce?: { path: string; page: number; code: string }
  /** Rows with ts >= this value return confirm='0'. */
  unconfirmedFrom?: number
  /** The URLs of incoming requests are appended here. */
  requests?: URL[]
  /** open-interest-history rows (instId -> ts, period '5m'|'1H', OI in coin terms). */
  oiHistory?: Map<string, Array<{ ts: number; period: '5m' | '1H'; oiCoin: number }>>
  /** funding-rate-history rows (instId -> fundingTime, fundingRate). */
  funding?: Map<string, Array<{ fundingTime: number; rate: number }>>
  /** /public/instruments response (filtered by instId). */
  instruments?: InstrumentInfo[]
  /** 1 s candles for `bar=1s` requests (instId -> candles); an empty response if absent. */
  seconds?: Map<string, Candle[]>
  /** 1 hour candles for `bar=1H` requests (instId -> candles); an empty response if absent. Not counted in the page counter or failOnce. */
  hourly?: Map<string, Candle[]>
}

/**
 * OKX history-candles / candles format (verified):
 * `after` = records STRICTLY older than ts, `before` = records STRICTLY newer than ts,
 * rows newest to oldest, limit defaults to 100 / at most 300, fields are strings.
 * `candles` only returns the last 1440 minutes.
 */
export function fakeOkxFetch(store: Map<string, Candle[]>, opts: FakeOkxOpts = {}): typeof fetch {
  const counts = new Map<string, number>()
  let failed = false
  const reply = (code: string, data: string[][], msg = '') =>
    new Response(JSON.stringify({ code, msg, data }), { status: 200 })

  return (async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    opts.requests?.push(url)
    const path = url.pathname
    const is1H = url.searchParams.get('bar') === '1H' // hourly sync (HourlySync) does not disturb the order of the 1m pages
    const page = (counts.get(path) ?? 0) + 1
    if (!is1H) counts.set(path, page)
    if (!is1H && opts.failOnce && !failed && opts.failOnce.path === path && opts.failOnce.page === page) {
      failed = true
      return reply(opts.failOnce.code, [], 'fake error')
    }
    if (path.endsWith('/public/instruments')) {
      // Object rows, fields are strings.
      const instId = url.searchParams.get('instId')
      return new Response(JSON.stringify({
        code: '0', msg: '', data: (opts.instruments ?? []).filter(i => !instId || i.instId === instId).map(i => ({
          instType: 'SWAP', instId: i.instId, ctVal: String(i.ctVal), tickSz: String(i.tickSz), lotSz: String(i.lotSz),
        })),
      }), { status: 200 })
    }
    if (path.endsWith('/rubik/stat/contracts/open-interest-history')) {
      // Verified (live): row = [ts, oi(contracts), oiCcy(coin), oiUsd]; end = STRICTLY older than ts;
      // newest to oldest; limit at most 100.
      const q = url.searchParams
      let rows = (opts.oiHistory?.get(q.get('instId') ?? '') ?? [])
        .filter(r => r.period === q.get('period')).sort((a, b) => b.ts - a.ts)
      const end = q.get('end')
      if (end) rows = rows.filter(r => r.ts < Number(end))
      const limit = Math.min(Number(q.get('limit') ?? 100), 100)
      return reply('0', rows.slice(0, limit).map(r => [
        String(r.ts), String(r.oiCoin / 0.01), String(r.oiCoin), String(r.oiCoin * 100),
      ]))
    }
    if (path.endsWith('/public/funding-rate-history')) {
      // Verified (live): object rows; after = STRICTLY older than fundingTime; newest to oldest; limit at most 400.
      const q = url.searchParams
      let rows = [...(opts.funding?.get(q.get('instId') ?? '') ?? [])].sort((a, b) => b.fundingTime - a.fundingTime)
      const after = q.get('after')
      if (after) rows = rows.filter(r => r.fundingTime < Number(after))
      const limit = Math.min(Number(q.get('limit') ?? 100), 400)
      return new Response(JSON.stringify({
        code: '0', msg: '', data: rows.slice(0, limit).map(r => ({
          instId: q.get('instId'), fundingTime: String(r.fundingTime),
          fundingRate: String(r.rate), realizedRate: String(r.rate), method: 'current_period',
        })),
      }), { status: 200 })
    }
    if (!path.endsWith('/market/history-candles') && !path.endsWith('/market/candles')) {
      return reply('51000', [], 'Parameter path error')
    }
    const q = url.searchParams
    const bar = q.get('bar')
    const src = bar === '1s' ? opts.seconds ?? new Map<string, Candle[]>()
      : bar === '1H' ? opts.hourly ?? new Map<string, Candle[]>() : store
    let rows = [...(src.get(q.get('instId') ?? '') ?? [])].sort((a, b) => b.ts - a.ts)
    if (path.endsWith('/market/candles') && rows.length > 0) {
      const newest = rows[0].ts
      rows = rows.filter(r => r.ts > newest - 1440 * MIN)
    }
    const after = q.get('after')
    const before = q.get('before')
    if (after) rows = rows.filter(r => r.ts < Number(after))
    if (before) rows = rows.filter(r => r.ts > Number(before))
    const limit = Math.min(Number(q.get('limit') ?? 100), 300)
    return reply('0', rows.slice(0, limit).map(r => [
      String(r.ts), String(r.o), String(r.h), String(r.l), String(r.c),
      String(r.volCoin / 0.01), String(r.volCoin), String(r.volQuote),
      opts.unconfirmedFrom !== undefined && r.ts >= opts.unconfirmedFrom ? '0' : '1',
    ]))
  }) as typeof fetch
}
