import type { DatabaseSync } from 'node:sqlite'
import type { Candle, Ohlc, Tf } from '../../shared/types.ts'
import { Aggregator } from '../market/aggregate.ts'

type Row = [ts: number, o: number, h: number, l: number, c: number,
  volCoin: number, volQuote: number, takerBuyCoin: number | null, takerCoverage: number | null]

/**
 * [fromTs, toTs) aralığındaki 1m mumlardan tf mumları üretir; aggregate(getCandles(...)) ile aynı sonuç.
 * SQL SUM() Kahan toplaması kullanır ve JS toplamından son basamakta ayrışır; bu yüzden birleştirme
 * JS'te kalır; satırlar dizi olarak akıtılır (nesne satırlarına göre ~%35 hızlı, 1d × 500 gün < 1 sn).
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

/** [fromTs, toTs) aralığının tek OHLC'si; veri yoksa null. */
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

/** [fromTs, toTs) aralığındaki ilk 1m mumun açılışı; veri yoksa null. ohlcRange(...)?.o ile aynı satır, ama aralığı toplamadan. */
export function openAt(db: DatabaseSync, symbol: string, fromTs: number, toTs: number): number | null {
  const row = db.prepare('SELECT o FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts LIMIT 1')
    .get(symbol, fromTs, toTs) as { o: number } | undefined
  return row?.o ?? null
}
