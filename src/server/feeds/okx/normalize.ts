import type { Candle } from '../../../shared/types.ts'

/** OKX satırı: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]; vol kontrat cinsindendir, kullanılmaz. */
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
