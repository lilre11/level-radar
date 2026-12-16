import type { Candle, FundingSample, Liquidation, OiSample, Ticker, TradeTick } from '../../../shared/types.ts'

/** OKX row: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]; vol is in contracts and is not used. */
export function parseCandleRow(row: string[]): { candle: Candle; confirm: boolean } {
  return {
    candle: {
      ts: Number(row[0]),
      o: Number(row[1]), h: Number(row[2]), l: Number(row[3]), c: Number(row[4]),
      volCoin: Number(row[6]),
      volQuote: Number(row[7]),
      takerBuyCoin: null,
      takerCoverage: null,
    },
    confirm: row[8] === '1',
  }
}

type Row = Record<string, string | undefined>

export type OkxMessage =
  | { kind: 'pong' }
  | { kind: 'event'; event: string; code?: string; msg?: string }
  | { kind: 'data'; channel: string; instId?: string; data: unknown[] }

export function routeOkxMessage(text: string): OkxMessage {
  if (text === 'pong') return { kind: 'pong' }
  let m: null | { event?: string; code?: string; msg?: string; arg?: { channel?: string; instId?: string }; data?: unknown }
  try { m = JSON.parse(text) } catch { return { kind: 'event', event: 'unparseable' } }
  if (m === null || typeof m !== 'object') return { kind: 'event', event: 'unparseable' }
  if (m.event) return { kind: 'event', event: m.event, code: m.code, msg: m.msg }
  if (m.arg?.channel && Array.isArray(m.data)) {
    return { kind: 'data', channel: m.arg.channel, instId: m.arg.instId, data: m.data }
  }
  return { kind: 'event', event: 'unknown' }
}

function numOrNull(s: string | undefined): number | null {
  return s === undefined || s === '' ? null : Number(s)
}

export function parseTicker(d: Row): Ticker {
  return { symbol: d.instId!, last: Number(d.last), open24h: Number(d.open24h), ts: Number(d.ts) }
}

/** oiCcy (coin) if present; otherwise oi (contracts) × ctVal. */
export function parseOi(d: Row, ctVal: number): OiSample {
  const oiCcy = numOrNull(d.oiCcy)
  return { symbol: d.instId!, ts: Number(d.ts), period: '1m', oiCoin: oiCcy ?? Number(d.oi) * ctVal }
}

/** ts: the message's own ts field; otherwise fundingTime. */
export function parseFunding(d: Row): FundingSample {
  const fundingTime = Number(d.fundingTime)
  const next = numOrNull(d.nextFundingTime)
  return {
    symbol: d.instId!, ts: numOrNull(d.ts) ?? fundingTime, kind: 'predicted',
    rate: Number(d.fundingRate), premium: numOrNull(d.premium), fundingTime,
    intervalH: next !== null && Number.isFinite(fundingTime) ? (next - fundingTime) / 3.6e6 : 8,
  }
}

export function parseTrade(d: Row, ctVal: number): TradeTick {
  return { symbol: d.instId!, ts: Number(d.ts), side: d.side === 'sell' ? 'sell' : 'buy', qtyCoin: Number(d.sz) * ctVal, price: Number(d.px) }
}

interface LiqData { instId: string; details: { side: string; posSide: string; sz: string; bkPx: string; ts: string }[] }

export function parseLiquidations(data: unknown[], ctVals: Record<string, number>, receivedAt: number): Liquidation[] {
  const out: Liquidation[] = []
  for (const item of data as LiqData[]) {
    const ctVal = ctVals[item.instId]
    if (ctVal === undefined || !Array.isArray(item.details)) continue
    for (const d of item.details) {
      const ts = Number(d.ts)
      const qtyCoin = Number(d.sz) * ctVal
      const price = Number(d.bkPx)
      out.push({
        venue: 'okx', symbol: item.instId, ts, receivedAt,
        liqSide: d.posSide === 'long' || d.posSide === 'short' ? d.posSide : d.side === 'sell' ? 'long' : 'short',
        qtyCoin, price, notionalUsd: qtyCoin * price, late: receivedAt - ts > 120_000,
      })
    }
  }
  return out
}
