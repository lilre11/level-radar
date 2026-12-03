import type { DatabaseSync } from 'node:sqlite'

export interface ProfileRow {
  symbol: string
  session: 'D' | 'W' | 'M'
  sessionStart: number
  rowSize: number
  poc: number
  vah: number
  val: number
  touchedAt: number | null
}

interface ProfileDbRow {
  symbol: string; session: 'D' | 'W' | 'M'; session_start: number; row_size: number
  poc: number; vah: number; val: number; touched_at: number | null
}

export function upsertProfile(db: DatabaseSync, r: ProfileRow): void {
  db.prepare(`
    INSERT INTO profiles (symbol, session, session_start, row_size, poc, vah, val, touched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (symbol, session, session_start) DO UPDATE SET
      row_size = excluded.row_size, poc = excluded.poc, vah = excluded.vah, val = excluded.val,
      touched_at = excluded.touched_at`)
    .run(r.symbol, r.session, r.sessionStart, r.rowSize, r.poc, r.vah, r.val, r.touchedAt)
}

/** sessionStart ≥ sinceTs olan profiller, oturum başlangıcına göre artan. */
export function listProfiles(db: DatabaseSync, symbol: string, session: 'D' | 'W' | 'M', sinceTs: number): ProfileRow[] {
  const rows = db.prepare(
    `SELECT symbol, session, session_start, row_size, poc, vah, val, touched_at
     FROM profiles WHERE symbol = ? AND session = ? AND session_start >= ? ORDER BY session_start`,
  ).all(symbol, session, sinceTs) as unknown as ProfileDbRow[]
  return rows.map(r => ({
    symbol: r.symbol, session: r.session, sessionStart: r.session_start, rowSize: r.row_size,
    poc: r.poc, vah: r.vah, val: r.val, touchedAt: r.touched_at,
  }))
}

export function markTouched(db: DatabaseSync, symbol: string, session: 'D' | 'W' | 'M', sessionStart: number, ts: number): void {
  db.prepare('UPDATE profiles SET touched_at = MIN(COALESCE(touched_at, ?), ?) WHERE symbol = ? AND session = ? AND session_start = ?')
    .run(ts, ts, symbol, session, sessionStart)
}

export function addManualLevel(db: DatabaseSync, symbol: string, price: number, label: string): number {
  const res = db.prepare('INSERT INTO levels_manual (symbol, price, label, created_at) VALUES (?, ?, ?, ?)')
    .run(symbol, price, label, Date.now())
  return Number(res.lastInsertRowid)
}

export function deleteManualLevel(db: DatabaseSync, id: number): boolean {
  return Number(db.prepare('DELETE FROM levels_manual WHERE id = ?').run(id).changes) > 0
}

export function listManualLevels(db: DatabaseSync, symbol: string): Array<{ id: number; price: number; label: string }> {
  return db.prepare('SELECT id, price, label FROM levels_manual WHERE symbol = ? ORDER BY id')
    .all(symbol) as unknown as Array<{ id: number; price: number; label: string }>
}
