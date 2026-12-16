import type { DatabaseSync } from 'node:sqlite'

export interface DeepExtreme {
  symbol: string
  period: 'M' | 'Y'
  periodStart: number
  side: 'H' | 'L'
  price: number
  atTs: number
  touchedAt: number | null
}

interface DeepExtremeDbRow {
  symbol: string; period: 'M' | 'Y'; period_start: number; side: 'H' | 'L'
  price: number; at_ts: number; touched_at: number | null
}

export function upsertExtreme(db: DatabaseSync, e: DeepExtreme): void {
  db.prepare(`
    INSERT INTO deep_extremes (symbol, period, period_start, side, price, at_ts, touched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (symbol, period, period_start, side) DO UPDATE SET
      price = excluded.price, at_ts = excluded.at_ts, touched_at = excluded.touched_at`)
    .run(e.symbol, e.period, e.periodStart, e.side, e.price, e.atTs, e.touchedAt)
}

export function listExtremes(db: DatabaseSync, symbol: string): DeepExtreme[] {
  const rows = db.prepare(
    `SELECT symbol, period, period_start, side, price, at_ts, touched_at
     FROM deep_extremes WHERE symbol = ? ORDER BY period, period_start, side`,
  ).all(symbol) as unknown as DeepExtremeDbRow[]
  return rows.map(r => ({
    symbol: r.symbol, period: r.period, periodStart: r.period_start, side: r.side,
    price: r.price, atTs: r.at_ts, touchedAt: r.touched_at,
  }))
}

/** touched_at only ever decreases (same as markTouched). */
export function markExtremeTouched(
  db: DatabaseSync, symbol: string, period: 'M' | 'Y', periodStart: number, side: 'H' | 'L', ts: number,
): void {
  db.prepare(`UPDATE deep_extremes SET touched_at = MIN(COALESCE(touched_at, ?), ?)
              WHERE symbol = ? AND period = ? AND period_start = ? AND side = ?`)
    .run(ts, ts, symbol, period, periodStart, side)
}
