import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  parseCandleRow, parseFunding, parseLiquidations, parseOi, parseTicker, parseTrade, routeOkxMessage,
} from '../../../../src/server/feeds/okx/normalize.ts'

function fixture(name: string): string[] {
  return readFileSync(new URL(`../../../fixtures/okx/${name}.jsonl`, import.meta.url), 'utf8').split('\n').filter(Boolean)
}
function dataRows(name: string) {
  return fixture(name).map((l) => routeOkxMessage(l)).filter((m) => m.kind === 'data')
}

describe('routeOkxMessage', () => {
  it('pong', () => { expect(routeOkxMessage('pong')).toEqual({ kind: 'pong' }) })
  it('notice 64008', () => {
    expect(routeOkxMessage('{"event":"notice","code":"64008","msg":"The connection will soon be closed"}'))
      .toEqual({ kind: 'event', event: 'notice', code: '64008', msg: 'The connection will soon be closed' })
  })
  it('invalid or non-object JSON never throws', () => {
    for (const t of ['null', '42', '"str"', '{broken', '', '[1]']) {
      expect(() => routeOkxMessage(t)).not.toThrow()
      expect(routeOkxMessage(t)).toMatchObject({ kind: 'event' })
    }
    expect(routeOkxMessage('null')).toEqual({ kind: 'event', event: 'unparseable' })
  })
  it('error event', () => {
    expect(routeOkxMessage('{"event":"error","code":"60012","msg":"bad"}')).toMatchObject({ kind: 'event', event: 'error', code: '60012' })
  })
  it('a subscribe confirmation counts as an event', () => {
    expect(routeOkxMessage('{"event":"subscribe","arg":{"channel":"tickers","instId":"BTC-USDT-SWAP"}}')).toMatchObject({ kind: 'event', event: 'subscribe' })
  })
  it('a data message carries channel and instId', () => {
    const m = routeOkxMessage(fixture('trades')[0]!)
    expect(m).toMatchObject({ kind: 'data', channel: 'trades', instId: 'BTC-USDT-SWAP' })
  })
  it('liquidation-orders carries no instId', () => {
    const m = routeOkxMessage(fixture('liquidation-orders')[0]!)
    expect(m).toMatchObject({ kind: 'data', channel: 'liquidation-orders' })
    expect((m as { instId?: string }).instId).toBeUndefined()
  })
})

describe('fixtures', () => {
  it('candle1m: minute-aligned, h/l consistent', () => {
    const rows = dataRows('candle1m')
    expect(rows.length).toBeGreaterThan(0)
    for (const m of rows) for (const r of m.data as string[][]) {
      const { candle } = parseCandleRow(r)
      expect(candle.ts % 60_000).toBe(0)
      expect(candle.h).toBeGreaterThanOrEqual(Math.max(candle.o, candle.c))
      expect(candle.l).toBeLessThanOrEqual(Math.min(candle.o, candle.c))
    }
  })
  it('trades: qtyCoin = sz × ctVal', () => {
    for (const m of dataRows('trades')) for (const d of m.data as Record<string, string>[]) {
      const t = parseTrade(d, 0.01)
      expect(t.qtyCoin).toBeCloseTo(Number(d.sz) * 0.01, 12)
      expect(t.price).toBe(Number(d.px))
      expect(t.symbol).toBe(d.instId)
      expect(['buy', 'sell']).toContain(t.side)
    }
  })
  it('tickers', () => {
    for (const m of dataRows('tickers')) for (const d of m.data as Record<string, string>[]) {
      const t = parseTicker(d)
      expect(t).toEqual({ symbol: d.instId, last: Number(d.last), open24h: Number(d.open24h), ts: Number(d.ts) })
    }
  })
  it('open-interest: oiCcy is used', () => {
    for (const m of dataRows('open-interest')) for (const d of m.data as Record<string, string>[]) {
      const o = parseOi(d, 0.01)
      expect(o).toMatchObject({ symbol: d.instId, ts: Number(d.ts), period: '1m' })
      expect(o.oiCoin).toBe(Number(d.oiCcy))
    }
  })
  it('funding-rate: predicted, 8-hour interval', () => {
    for (const m of dataRows('funding-rate')) for (const d of m.data as Record<string, string>[]) {
      const f = parseFunding(d)
      expect(f).toMatchObject({ symbol: d.instId, kind: 'predicted', rate: Number(d.fundingRate), ts: Number(d.ts), fundingTime: Number(d.fundingTime) })
      expect(f.intervalH).toBeGreaterThan(0)
    }
  })
  it('liquidation-orders: only BTC/ETH SWAP, consistent fields', () => {
    const ct = { 'BTC-USDT-SWAP': 0.01, 'ETH-USDT-SWAP': 0.1 }
    let n = 0
    for (const m of dataRows('liquidation-orders')) {
      for (const l of parseLiquidations(m.data, ct, Date.now())) {
        n++
        expect(Object.keys(ct)).toContain(l.symbol)
        expect(l.venue).toBe('okx')
        expect(l.notionalUsd).toBeCloseTo(l.qtyCoin * l.price, 6)
      }
    }
    expect(n).toBeGreaterThan(0)
  })
})

describe('parseOi', () => {
  it('oi × ctVal if there is no oiCcy', () => {
    expect(parseOi({ instId: 'X', oi: '100', oiCcy: '', ts: '5' }, 0.01).oiCoin).toBe(1)
    expect(parseOi({ instId: 'X', oi: '100', ts: '5' }, 0.01).oiCoin).toBe(1)
  })
})

describe('parseFunding', () => {
  const base = { instId: 'X', fundingRate: '0.0001', fundingTime: '1000', nextFundingTime: String(1000 + 4 * 3.6e6), premium: '0.0002', ts: '500' }
  it('intervalH and ts', () => {
    expect(parseFunding(base)).toMatchObject({ intervalH: 4, ts: 500, premium: 0.0002, rate: 0.0001 })
  })
  it('missing fields: 8 hours, premium null, ts = fundingTime', () => {
    const f = parseFunding({ instId: 'X', fundingRate: '0.0001', fundingTime: '1000', premium: '' })
    expect(f).toMatchObject({ intervalH: 8, premium: null, ts: 1000 })
  })
})

describe('parseLiquidations', () => {
  const mk = (instId: string, posSide: string, side = 'sell') =>
    [{ instId, details: [{ side, posSide, sz: '10', bkPx: '90000', ts: '1000' }] }]
  const ct = { 'BTC-USDT-SWAP': 0.01 }
  it('net + sell → long, late and notional', () => {
    expect(parseLiquidations(mk('BTC-USDT-SWAP', 'net'), ct, 1000 + 121_000)).toEqual([{
      venue: 'okx', symbol: 'BTC-USDT-SWAP', ts: 1000, receivedAt: 122_000, liqSide: 'long',
      qtyCoin: 0.1, price: 90000, notionalUsd: 9000, late: true,
    }])
  })
  it('net + buy → short; exactly 120 s is not late', () => {
    const [l] = parseLiquidations(mk('BTC-USDT-SWAP', 'net', 'buy'), ct, 1000 + 120_000)
    expect(l).toMatchObject({ liqSide: 'short', late: false })
  })
  it('posSide short → short', () => {
    expect(parseLiquidations(mk('BTC-USDT-SWAP', 'short', 'buy'), ct, 1000)[0]!.liqSide).toBe('short')
    expect(parseLiquidations(mk('BTC-USDT-SWAP', 'long', 'sell'), ct, 1000)[0]!.liqSide).toBe('long')
  })
  it('a futures contract and an unknown instId are filtered out', () => {
    expect(parseLiquidations(mk('BTC-USDT-250327', 'long'), ct, 1000)).toEqual([])
    expect(parseLiquidations(mk('SOL-USDT-SWAP', 'long'), ct, 1000)).toEqual([])
  })
  it('if details is missing or not an array that item is skipped, the others are processed', () => {
    const data = [{ instId: 'BTC-USDT-SWAP' }, { instId: 'BTC-USDT-SWAP', details: null }, ...mk('BTC-USDT-SWAP', 'long')]
    const out = parseLiquidations(data, ct, 1000)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ symbol: 'BTC-USDT-SWAP', liqSide: 'long', qtyCoin: 0.1 })
  })
})
