import { describe, expect, it, vi } from 'vitest'
import { Bus } from '../../../../src/server/bus.ts'
import { OkxFeed } from '../../../../src/server/feeds/okx/feed.ts'
import type { ReconnectingSocket, SocketOptions } from '../../../../src/server/feeds/socket.ts'
import type { InstrumentInfo } from '../../../../src/shared/types.ts'

const INSTS: InstrumentInfo[] = [
  { instId: 'BTC-USDT-SWAP', ctVal: 0.01, tickSz: 0.1, lotSz: 0.01 },
  { instId: 'ETH-USDT-SWAP', ctVal: 0.1, tickSz: 0.01, lotSz: 0.01 },
]

class FakeSocket {
  sent: string[] = []
  reconnect = vi.fn()
  start = vi.fn()
  stop = vi.fn()
  status
  o: SocketOptions
  constructor(o: SocketOptions) {
    this.o = o
    this.status = { name: o.name, connected: false, connectedSince: null, lastMessageAt: null, reconnects: 0 }
  }
  send(t: string) { this.sent.push(t); return true }
}

function setup() {
  const bus = new Bus()
  const socks: Record<string, FakeSocket> = {}
  const feed = new OkxFeed({
    bus, instruments: INSTS, now: () => 1000,
    socketFactory: (o) => (socks[o.name] = new FakeSocket(o)) as unknown as ReconnectingSocket,
  })
  const events: Record<string, unknown[]> = {}
  for (const k of ['candle1m:forming', 'candle1m:closed', 'stream:status', 'ticker', 'oi', 'funding', 'trade', 'liquidation'] as const) {
    events[k] = []
    bus.on(k, (p) => { events[k].push(p) })
  }
  feed.start()
  return { bus, feed, socks, events }
}
const candleMsg = (instId: string, ts: number, c: string, confirm: '0' | '1', vol = '1') =>
  JSON.stringify({ arg: { channel: 'candle1m', instId }, data: [[String(ts), '10', '12', '9', c, '5', vol, '100', confirm]] })

describe('OkxFeed', () => {
  it('socket names and URL', () => {
    const { socks } = setup()
    expect(Object.keys(socks).sort()).toEqual(['okx:business', 'okx:public'])
    expect(socks['okx:public'].o.url).toBe('wss://ws.okx.com/ws/v5/public')
    expect(socks['okx:business'].o.url).toBe('wss://ws.okx.com/ws/v5/business')
    expect(socks['okx:public'].o.pingText).toBe('ping')
    expect(socks['okx:public'].o.isPong('pong')).toBe(true)
    expect(socks['okx:public'].o.idlePingMs).toBe(20_000)
  })

  it('onOpen: business 2, public 8+1 subscription arguments', () => {
    const { socks } = setup()
    const args = (s: FakeSocket) => s.sent.flatMap((t) => JSON.parse(t).args as unknown[])
    socks['okx:business'].o.onOpen(socks['okx:business'] as unknown as ReconnectingSocket)
    socks['okx:public'].o.onOpen(socks['okx:public'] as unknown as ReconnectingSocket)
    expect(args(socks['okx:business'])).toHaveLength(2)
    const pub = args(socks['okx:public']) as { channel: string; instId?: string; instType?: string }[]
    expect(pub).toHaveLength(9)
    expect(pub.filter((a) => a.channel === 'liquidation-orders')).toEqual([{ channel: 'liquidation-orders', instType: 'SWAP' }])
  })

  it('the same confirm=1 candle twice → closed once, receivedAt from the socket', () => {
    const { socks, events } = setup()
    const m = candleMsg('BTC-USDT-SWAP', 60_000, '11', '1')
    socks['okx:business'].o.onMessage(m, 5)
    socks['okx:business'].o.onMessage(m, 6)
    expect(events['candle1m:closed']).toHaveLength(1)
    expect(events['candle1m:closed'][0]).toMatchObject({ symbol: 'BTC-USDT-SWAP', receivedAt: 5 })
  })

  it('confirm=0 for T after T closed → no forming', () => {
    const { socks, events } = setup()
    socks['okx:business'].o.onMessage(candleMsg('BTC-USDT-SWAP', 60_000, '11', '1'), 1)
    socks['okx:business'].o.onMessage(candleMsg('BTC-USDT-SWAP', 60_000, '12', '0'), 2)
    expect(events['candle1m:forming']).toHaveLength(0)
  })

  it('forming only when h/l/c/vol change', () => {
    const { socks, events } = setup()
    const b = socks['okx:business']
    b.o.onMessage(candleMsg('BTC-USDT-SWAP', 120_000, '11', '0'), 1)
    b.o.onMessage(candleMsg('BTC-USDT-SWAP', 120_000, '11', '0'), 2)
    b.o.onMessage(candleMsg('BTC-USDT-SWAP', 120_000, '11.5', '0'), 3)
    expect(events['candle1m:forming']).toHaveLength(2)
  })

  it('notice 64008 → the related socket reconnects', () => {
    const { socks } = setup()
    socks['okx:public'].o.onMessage('{"event":"notice","code":"64008","msg":"x"}', 1)
    expect(socks['okx:public'].reconnect).toHaveBeenCalledTimes(1)
    expect(socks['okx:business'].reconnect).not.toHaveBeenCalled()
  })

  it('event:error is written to the console and stream:status is emitted', () => {
    const { socks, events } = setup()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    socks['okx:public'].o.onMessage('{"event":"error","code":"60012","msg":"bad"}', 1)
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
    expect(events['stream:status']).toHaveLength(1)
  })

  it('onStatus → stream:status; statuses() returns both sockets', () => {
    const { socks, events, feed } = setup()
    socks['okx:public'].o.onStatus!({ ...socks['okx:public'].status, connected: true })
    expect(events['stream:status']).toHaveLength(1)
    expect(feed.statuses().map((s) => s.name)).toEqual(['okx:public', 'okx:business'])
  })

  it('ticker/oi/funding/trade/liquidation data messages are emitted', () => {
    const { socks, events } = setup()
    const p = socks['okx:public']
    p.o.onMessage(JSON.stringify({ arg: { channel: 'tickers', instId: 'BTC-USDT-SWAP' }, data: [{ instId: 'BTC-USDT-SWAP', last: '5', open24h: '4', ts: '9' }] }), 1)
    p.o.onMessage(JSON.stringify({ arg: { channel: 'open-interest', instId: 'BTC-USDT-SWAP' }, data: [{ instId: 'BTC-USDT-SWAP', oi: '100', oiCcy: '1', ts: '9' }] }), 1)
    p.o.onMessage(JSON.stringify({ arg: { channel: 'funding-rate', instId: 'BTC-USDT-SWAP' }, data: [{ instId: 'BTC-USDT-SWAP', fundingRate: '0.0001', fundingTime: '9', nextFundingTime: '28800009', ts: '9' }] }), 1)
    p.o.onMessage(JSON.stringify({ arg: { channel: 'trades', instId: 'ETH-USDT-SWAP' }, data: [{ instId: 'ETH-USDT-SWAP', px: '5', sz: '10', side: 'sell', ts: '9' }] }), 1)
    p.o.onMessage(JSON.stringify({ arg: { channel: 'liquidation-orders' }, data: [{ instId: 'BTC-USDT-SWAP', details: [{ side: 'sell', posSide: 'long', sz: '10', bkPx: '5', ts: '9' }] }] }), 1)
    expect(events['ticker']).toHaveLength(1)
    expect(events['oi']).toHaveLength(1)
    expect(events['funding']).toHaveLength(1)
    expect(events['trade'][0]).toMatchObject({ symbol: 'ETH-USDT-SWAP', qtyCoin: 1 })
    expect(events['liquidation']).toHaveLength(1)
  })

  it('a malformed message does not throw', () => {
    const { socks } = setup()
    expect(() => socks['okx:public'].o.onMessage('{broken', 1)).not.toThrow()
  })
})
