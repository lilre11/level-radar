import type { DatabaseSync } from 'node:sqlite'
import type { Candle, Ohlc, Tf } from '../../shared/types.ts'
import { Aggregator } from '../market/aggregate.ts'

type Row = [ts: number, o: number, h: number, l: number, c: number,
  volCoin: number, volQuote: number, takerBuyCoin: number | null, takerCoverage: number | null]

/**
 * Builds tf candles from the 1m candles in [fromTs, toTs); same result as aggregate(getCandles(...)).
 * SQL SUM() uses Kahan summation and differs from the JS sum in the last digit; so the merging
 * stays in JS; rows are streamed as arrays (~35% faster than object rows, 1d × 500 days < 1 s).
 */
export function queryTfCandles(db: DatabaseSync, symbol: string, tf: Tf, fromTs: number, toTs: number): Candle[] {
  const stmt = db.prepare(
    `SELECT ts, o, h, l, c, vol_coin, vol_quote, taker_buy_coin, taker_coverage
     FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts`)
  stmt.setReturnArrays(true)
  const agg = new Aggregator(tf)
  for (const r of stmt.iterate(symbol, fromTs, toTs) as unknown as Iterable<Row>) {
    agg.add(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8])
  }
  return agg.result()
}

/** The single OHLC of the [fromTs, toTs) range; null if there is no data. */
export function ohlcRange(db: DatabaseSync, symbol: string, fromTs: number, toTs: number): Ohlc | null {
  const row = db.prepare(`
    SELECT
      (SELECT o FROM candles_1m WHERE symbol = @s AND ts >= @f AND ts < @t ORDER BY ts ASC LIMIT 1) AS o,
      MAX(h) AS h, MIN(l) AS l,
      (SELECT c FROM candles_1m WHERE symbol = @s AND ts >= @f AND ts < @t ORDER BY ts DESC LIMIT 1) AS c,
      SUM(vol_coin) AS volCoin, COUNT(*) AS n
    FROM candles_1m WHERE symbol = @s AND ts >= @f AND ts < @t`)
    .get({ s: symbol, f: fromTs, t: toTs }) as { o: number; h: number; l: number; c: number; volCoin: number; n: number }
  if (row.n === 0) return null
  return { o: row.o, h: row.h, l: row.l, c: row.c, volCoin: row.volCoin }
}

/** Open of the first 1m candle in [fromTs, toTs); null if there is no data. Same row as ohlcRange(...)?.o, but without aggregating the range. */
export function openAt(db: DatabaseSync, symbol: string, fromTs: number, toTs: number): number | null {
  const row = db.prepare('SELECT o FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts LIMIT 1')
    .get(symbol, fromTs, toTs) as { o: number } | undefined
  return row?.o ?? null
}
