import type { DatabaseSync } from 'node:sqlite'
import type { GapRow } from '../../shared/types.ts'

export function addGap(db: DatabaseSync, g: GapRow): void {
  db.prepare('INSERT INTO gaps (stream, from_ts, to_ts, reason) VALUES (?, ?, ?, ?)')
    .run(g.stream, g.fromTs, g.toTs, g.reason)
}

/** Newest to oldest. */
export function listGaps(db: DatabaseSync, limit: number): GapRow[] {
  const rows = db.prepare('SELECT stream, from_ts, to_ts, reason FROM gaps ORDER BY from_ts DESC, id DESC LIMIT ?')
    .all(limit) as unknown as Array<{ stream: string; from_ts: number; to_ts: number; reason: string }>
  return rows.map(r => ({ stream: r.stream, fromTs: r.from_ts, toTs: r.to_ts, reason: r.reason }))
}

/** Is there a gap record that intersects the (fromTs, toTs) range. */
export function hasGap(db: DatabaseSync, stream: string, fromTs: number, toTs: number): boolean {
  const row = db.prepare('SELECT 1 AS hit FROM gaps WHERE stream = ? AND from_ts < ? AND to_ts > ? LIMIT 1')
    .get(stream, toTs, fromTs)
  return row !== undefined
}
