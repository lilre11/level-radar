import type { DatabaseSync } from 'node:sqlite'
import type { Candle } from '../../shared/types.ts'
import { MIN } from '../../shared/time.ts'

interface CandleRow {
  ts: number; o: number; h: number; l: number; c: number
  vol_coin: number; vol_quote: number; taker_buy_coin: number | null; taker_coverage: number | null
}

export function upsertCandles(db: DatabaseSync, symbol: string, candles: Candle[]): void {
  const stmt = db.prepare(`
    INSERT INTO candles_1m (symbol, ts, o, h, l, c, vol_coin, vol_quote, taker_buy_coin, taker_coverage)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (symbol, ts) DO UPDATE SET
      o = excluded.o, h = excluded.h, l = excluded.l, c = excluded.c,
      vol_coin = excluded.vol_coin, vol_quote = excluded.vol_quote,
      taker_buy_coin = COALESCE(excluded.taker_buy_coin, candles_1m.taker_buy_coin),
      taker_coverage = COALESCE(excluded.taker_coverage, candles_1m.taker_coverage)`)
  db.exec('BEGIN')
  try {
    for (const k of candles) {
      stmt.run(symbol, k.ts, k.o, k.h, k.l, k.c, k.volCoin, k.volQuote, k.takerBuyCoin, k.takerCoverage)
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

export function getCandles(db: DatabaseSync, symbol: string, fromTs: number, toTs: number): Candle[] {
  const rows = db.prepare(
    `SELECT ts, o, h, l, c, vol_coin, vol_quote, taker_buy_coin, taker_coverage
     FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts`,
  ).all(symbol, fromTs, toTs) as unknown as CandleRow[]
  return rows.map(r => ({
    ts: r.ts, o: r.o, h: r.h, l: r.l, c: r.c,
    volCoin: r.vol_coin, volQuote: r.vol_quote,
    takerBuyCoin: r.taker_buy_coin,
    takerCoverage: r.taker_coverage as 0 | 1 | null,
  }))
}

export function lastCandleTs(db: DatabaseSync, symbol: string): number | null {
  const row = db.prepare('SELECT MAX(ts) AS ts FROM candles_1m WHERE symbol = ?').get(symbol) as { ts: number | null }
  return row.ts
}

export function firstCandleTs(db: DatabaseSync, symbol: string): number | null {
  const row = db.prepare('SELECT MIN(ts) AS ts FROM candles_1m WHERE symbol = ?').get(symbol) as { ts: number | null }
  return row.ts
}

/** [fromTs, toTs) içindeki eksik dakika aralıkları; sınırlar dakikaya hizalı olmalı. */
export function findMissingMinutes(db: DatabaseSync, symbol: string, fromTs: number, toTs: number): Array<{ from: number; to: number }> {
  const rows = db.prepare('SELECT ts FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts')
    .all(symbol, fromTs, toTs) as unknown as Array<{ ts: number }>
  const missing: Array<{ from: number; to: number }> = []
  let expected = fromTs
  for (const { ts } of rows) {
    if (ts > expected) missing.push({ from: expected, to: ts })
    expected = ts + MIN
  }
  if (expected < toTs) missing.push({ from: expected, to: toTs })
  return missing
}
