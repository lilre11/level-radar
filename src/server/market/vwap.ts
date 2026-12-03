import type { DatabaseSync } from 'node:sqlite'
import type { Candle } from '../../shared/types.ts'

/** Σ((h+l+c)/3 · volCoin) / Σ volCoin; hacim yoksa null. */
export function vwap(candles: Candle[]): number | null {
  let pv = 0
  let v = 0
  for (const k of candles) {
    pv += ((k.h + k.l + k.c) / 3) * k.volCoin
    v += k.volCoin
  }
  return v === 0 ? null : pv / v
}

/** [anchorTs, toTs) için aynı formül, SQL ile. */
export function vwapSince(db: DatabaseSync, symbol: string, anchorTs: number, toTs: number): number | null {
  const row = db.prepare(
    `SELECT SUM((h + l + c) / 3.0 * vol_coin) AS pv, SUM(vol_coin) AS v
     FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ?`,
  ).get(symbol, anchorTs, toTs) as { pv: number | null; v: number | null }
  if (row.v === null || row.v === 0 || row.pv === null) return null
  return row.pv / row.v
}
