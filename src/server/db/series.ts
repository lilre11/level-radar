import type { DatabaseSync } from 'node:sqlite'
import type { OiSample, FundingSample, Liquidation } from '../../shared/types.ts'

export function insertOi(db: DatabaseSync, s: OiSample): void {
  db.prepare(`INSERT INTO oi (symbol, ts, period, oi_coin) VALUES (?, ?, ?, ?)
    ON CONFLICT (symbol, period, ts) DO UPDATE SET oi_coin = excluded.oi_coin`)
    .run(s.symbol, s.ts, s.period, s.oiCoin)
}

export function getOi(db: DatabaseSync, symbol: string, period: OiSample['period'], fromTs: number, toTs: number): OiSample[] {
  const rows = db.prepare(
    'SELECT ts, oi_coin FROM oi WHERE symbol = ? AND period = ? AND ts >= ? AND ts < ? ORDER BY ts',
  ).all(symbol, period, fromTs, toTs) as unknown as Array<{ ts: number; oi_coin: number }>
  return rows.map(r => ({ symbol, ts: r.ts, period, oiCoin: r.oi_coin }))
}

export function insertFunding(db: DatabaseSync, f: FundingSample): void {
  db.prepare(`INSERT INTO funding (symbol, ts, kind, rate, premium, interval_h, funding_time)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (symbol, kind, ts) DO UPDATE SET
      rate = excluded.rate, premium = excluded.premium,
      interval_h = excluded.interval_h, funding_time = excluded.funding_time`)
    .run(f.symbol, f.ts, f.kind, f.rate, f.premium, f.intervalH, f.fundingTime)
}

export function getFunding(db: DatabaseSync, symbol: string, kind: FundingSample['kind'], fromTs: number, toTs: number): FundingSample[] {
  const rows = db.prepare(
    `SELECT ts, rate, premium, interval_h, funding_time FROM funding
     WHERE symbol = ? AND kind = ? AND ts >= ? AND ts < ? ORDER BY ts`,
  ).all(symbol, kind, fromTs, toTs) as unknown as Array<{ ts: number; rate: number; premium: number | null; interval_h: number; funding_time: number }>
  return rows.map(r => ({ symbol, ts: r.ts, kind, rate: r.rate, premium: r.premium, intervalH: r.interval_h, fundingTime: r.funding_time }))
}

/** Tekrar ise false döner. */
export function insertLiquidation(db: DatabaseSync, l: Liquidation): boolean {
  const res = db.prepare(`INSERT OR IGNORE INTO liquidations
    (venue, symbol, ts, received_at, liq_side, qty_coin, price, notional_usd, late)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(l.venue, l.symbol, l.ts, l.receivedAt, l.liqSide, l.qtyCoin, l.price, l.notionalUsd, l.late ? 1 : 0)
  return Number(res.changes) > 0
}

/** [fromTs, toTs) aralığında zamanında gelmiş (late = 0) likidasyonların toplam notional'ı (USD). */
export function sumLiquidationNotional(
  db: DatabaseSync, venue: Liquidation['venue'], symbol: string, liqSide: Liquidation['liqSide'], fromTs: number, toTs: number,
): number {
  const row = db.prepare(
    `SELECT COALESCE(SUM(notional_usd), 0) AS total FROM liquidations
     WHERE venue = ? AND symbol = ? AND liq_side = ? AND late = 0 AND ts >= ? AND ts < ?`,
  ).get(venue, symbol, liqSide, fromTs, toTs) as { total: number }
  return row.total
}
