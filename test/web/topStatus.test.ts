import { describe, expect, it } from 'vitest'
import { backfillPct, PRICE_STALE_MS, telegramView, topStatus, type StatusInput } from '../../src/web/topStatus.ts'
import type { StreamStatus } from '../../src/shared/types.ts'

const BTC = 'BTC-USDT-SWAP'
const ETH = 'ETH-USDT-SWAP'
const NOW = 1_000_000
const st = (name: string, connected: boolean): StreamStatus => ({ name, connected, connectedSince: null, lastMessageAt: null, reconnects: 0 })
const base = (p: Partial<StatusInput> = {}): StatusInput => ({
  connected: true,
  streams: { 'okx:public': st('okx:public', true) },
  priceAt: { [BTC]: NOW - 1_000 },
  backfill: {},
  ...p,
})

describe('topStatus', () => {
  it('all fine → live', () => {
    expect(topStatus(base(), BTC, NOW)).toEqual({ kind: 'live' })
  })

  it('when SSE is down the local-server strip comes before the others', () => {
    const s = base({ connected: false, streams: { 'okx:public': st('okx:public', false) }, backfill: { [BTC]: { symbol: BTC, doneMs: 1, totalMs: 10 } } })
    expect(topStatus(s, BTC, NOW)).toEqual({ kind: 'sse' })
  })

  it('okx:public down → offline', () => {
    expect(topStatus(base({ streams: { 'okx:public': st('okx:public', false) } }), BTC, NOW)).toEqual({ kind: 'offline' })
  })

  it('selected symbol\'s last price older than 15 s → offline; exactly 15 s is not', () => {
    expect(topStatus(base({ priceAt: { [BTC]: NOW - PRICE_STALE_MS - 1 } }), BTC, NOW)).toEqual({ kind: 'offline' })
    expect(topStatus(base({ priceAt: { [BTC]: NOW - PRICE_STALE_MS } }), BTC, NOW)).toEqual({ kind: 'live' })
    expect(topStatus(base({ priceAt: { [BTC]: NOW - 60_000, [ETH]: NOW } }), ETH, NOW)).toEqual({ kind: 'live' })
  })

  it('no stream status or price yet is not counted as offline', () => {
    expect(topStatus(base({ streams: {}, priceAt: {} }), BTC, NOW)).toEqual({ kind: 'live' })
  })

  it('strip while backfill is under 100%; gone at 100%; offline comes first', () => {
    const half = { [BTC]: { symbol: BTC, doneMs: 100, totalMs: 100 }, [ETH]: { symbol: ETH, doneMs: 62, totalMs: 100 } }
    expect(topStatus(base({ backfill: half }), BTC, NOW)).toEqual({ kind: 'backfill', symbol: ETH, pct: 62 })
    const done = { [BTC]: { symbol: BTC, doneMs: 100, totalMs: 100 }, [ETH]: { symbol: ETH, doneMs: 100, totalMs: 100 } }
    expect(topStatus(base({ backfill: done }), BTC, NOW)).toEqual({ kind: 'live' })
    expect(topStatus(base({ backfill: half, streams: { 'okx:public': st('okx:public', false) } }), BTC, NOW)).toEqual({ kind: 'offline' })
  })
})

describe('backfillPct', () => {
  it('rounds down; 100% if the total is 0', () => {
    expect(backfillPct({ doneMs: 999, totalMs: 1000 })).toBe(99)
    expect(backfillPct({ doneMs: 5, totalMs: 0 })).toBe(100)
  })
})

describe('telegramView', () => {
  it('dot follows the server status', () => {
    expect(telegramView('running', true)).toEqual({ cls: 'ok', txt: 'connected' })
    expect(telegramView('error', true)).toEqual({ cls: 'bad', txt: 'error' })
    expect(telegramView('unbound', true)).toEqual({ cls: 'warn', txt: 'no chat linked' })
    expect(telegramView('disabled', true)).toEqual({ cls: 'warn', txt: 'off' })
  })
  it('no SSE or status not read → unknown', () => {
    expect(telegramView('running', false)).toEqual({ cls: 'warn', txt: 'unknown' })
    expect(telegramView(null, true)).toEqual({ cls: 'warn', txt: 'unknown' })
    expect(telegramView('new', true)).toEqual({ cls: 'warn', txt: 'unknown' })
  })
})
