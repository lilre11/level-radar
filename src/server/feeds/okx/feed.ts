import type { Bus } from '../../bus.ts'
import { ReconnectingSocket } from '../socket.ts'
import type { SocketOptions } from '../socket.ts'
import {
  parseCandleRow, parseFunding, parseLiquidations, parseOi, parseTicker, parseTrade, routeOkxMessage,
} from './normalize.ts'
import type { Candle, InstrumentInfo, StreamStatus } from '../../../shared/types.ts'

type Row = Record<string, string | undefined>

const PUBLIC_URL = 'wss://ws.okx.com/ws/v5/public'
const BUSINESS_URL = 'wss://ws.okx.com/ws/v5/business'

export class OkxFeed {
  private readonly bus: Bus
  private readonly ctVals: Record<string, number>
  private readonly instIds: string[]
  private readonly now: () => number
  private readonly pub: ReconnectingSocket
  private readonly biz: ReconnectingSocket
  private readonly lastClosedTs = new Map<string, number>()
  private readonly lastForming = new Map<string, Candle>() // only the last forming minute per symbol
  private unknownCount = 0

  constructor(d: { bus: Bus; instruments: InstrumentInfo[]; socketFactory?: (o: SocketOptions) => ReconnectingSocket; now?: () => number }) {
    this.bus = d.bus
    this.instIds = d.instruments.map((i) => i.instId)
    this.ctVals = Object.fromEntries(d.instruments.map((i) => [i.instId, i.ctVal]))
    this.now = d.now ?? Date.now
    const make = d.socketFactory ?? ((o: SocketOptions) => new ReconnectingSocket(o))
    const common = { idlePingMs: 20_000, pingText: 'ping', isPong: (t: string) => t === 'pong' }
    this.pub = make({
      ...common, name: 'okx:public', url: PUBLIC_URL, now: this.now,
      onOpen: (s) => this.subscribe(s, [
        ...this.instIds.flatMap((instId) => ['tickers', 'open-interest', 'funding-rate', 'trades'].map((channel) => ({ channel, instId }))),
        { channel: 'liquidation-orders', instType: 'SWAP' },
      ]),
      onMessage: (t, at) => this.onPublic(t, at),
      onStatus: (s) => this.bus.emit('stream:status', s),
    })
    this.biz = make({
      ...common, name: 'okx:business', url: BUSINESS_URL, now: this.now,
      onOpen: (s) => this.subscribe(s, this.instIds.map((instId) => ({ channel: 'candle1m', instId }))),
      onMessage: (t, at) => this.onBusiness(t, at),
      onStatus: (s) => this.bus.emit('stream:status', s),
    })
  }

  start(): void { this.pub.start(); this.biz.start() }
  stop(): void { this.pub.stop(); this.biz.stop() }
  reconnect(): void { this.pub.reconnect(); this.biz.reconnect() }
  statuses(): StreamStatus[] { return [{ ...this.pub.status }, { ...this.biz.status }] }

  private subscribe(sock: ReconnectingSocket, args: object[]): void {
    sock.send(JSON.stringify({ op: 'subscribe', args }))
  }

  /** true → event handled, the data path should not continue. */
  private onEvent(sock: ReconnectingSocket, m: ReturnType<typeof routeOkxMessage>): boolean {
    if (m.kind === 'pong') return true
    if (m.kind !== 'event') return false
    if (m.event === 'notice' && m.code === '64008') sock.reconnect()
    else if (m.event === 'error') {
      console.error(`[${sock.status.name}] OKX error ${m.code ?? ''}: ${m.msg ?? ''}`)
      this.bus.emit('stream:status', { ...sock.status })
    } else if (m.event === 'unparseable' || m.event === 'unknown') this.unknownCount++
    return true
  }

  private onPublic(text: string, receivedAt: number): void {
    const m = routeOkxMessage(text)
    if (this.onEvent(this.pub, m) || m.kind !== 'data') return
    const rows = m.data as Row[]
    switch (m.channel) {
      case 'tickers': for (const r of rows) this.bus.emit('ticker', parseTicker(r)); break
      case 'open-interest': for (const r of rows) this.bus.emit('oi', parseOi(r, this.ctVals[r.instId!] ?? NaN)); break
      case 'funding-rate': for (const r of rows) this.bus.emit('funding', parseFunding(r)); break
      case 'trades': for (const r of rows) this.bus.emit('trade', parseTrade(r, this.ctVals[r.instId!] ?? NaN)); break
      case 'liquidation-orders':
        for (const l of parseLiquidations(m.data, this.ctVals, receivedAt)) this.bus.emit('liquidation', l)
        break
    }
  }

  private onBusiness(text: string, receivedAt: number): void {
    const m = routeOkxMessage(text)
    if (this.onEvent(this.biz, m) || m.kind !== 'data' || m.channel !== 'candle1m' || !m.instId) return
    const symbol = m.instId
    for (const row of m.data as string[][]) {
      const { candle, confirm } = parseCandleRow(row)
      const lastClosed = this.lastClosedTs.get(symbol)
      if (confirm) {
        if (lastClosed !== undefined && candle.ts <= lastClosed) continue
        this.lastClosedTs.set(symbol, candle.ts)
        this.bus.emit('candle1m:closed', { symbol, candle, receivedAt })
        continue
      }
      if (lastClosed !== undefined && candle.ts <= lastClosed) continue
      const prev = this.lastForming.get(symbol)
      if (prev && prev.ts === candle.ts && prev.h === candle.h && prev.l === candle.l && prev.c === candle.c && prev.volCoin === candle.volCoin) continue
      this.lastForming.set(symbol, candle)
      this.bus.emit('candle1m:forming', { symbol, candle })
    }
  }
}
