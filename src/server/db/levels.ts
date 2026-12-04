import type { DatabaseSync } from 'node:sqlite'

export type ProfileSession = 'D' | 'W' | 'M' | 'Y'

export interface ProfileRow {
  symbol: string
  session: ProfileSession
  sessionStart: number
  rowSize: number
  poc: number
  vah: number
  val: number
  touchedAt: number | null
}

interface ProfileDbRow {
  symbol: string; session: ProfileSession; session_start: number; row_size: number
  poc: number; vah: number; val: number; touched_at: number | null
}

export function upsertProfile(db: DatabaseSync, r: ProfileRow, source: '1m' | '1h' = '1m'): void {
  db.prepare(`
    INSERT INTO profiles (symbol, session, session_start, row_size, poc, vah, val, touched_at, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (symbol, session, session_start) DO UPDATE SET
      row_size = excluded.row_size, poc = excluded.poc, vah = excluded.vah, val = excluded.val,
      touched_at = excluded.touched_at, source = excluded.source`)
    .run(r.symbol, r.session, r.sessionStart, r.rowSize, r.poc, r.vah, r.val, r.touchedAt, source)
}

/** sessionStart ≥ sinceTs olan profiller, oturum başlangıcına göre artan. */
export function listProfiles(db: DatabaseSync, symbol: string, session: ProfileSession, sinceTs: number): ProfileRow[] {
  const rows = db.prepare(
    `SELECT symbol, session, session_start, row_size, poc, vah, val, touched_at
     FROM profiles WHERE symbol = ? AND session = ? AND session_start >= ? ORDER BY session_start`,
  ).all(symbol, session, sinceTs) as unknown as ProfileDbRow[]
  return rows.map(r => ({
    symbol: r.symbol, session: r.session, sessionStart: r.session_start, rowSize: r.row_size,
    poc: r.poc, vah: r.vah, val: r.val, touchedAt: r.touched_at,
  }))
}

/** Oturumun ts'ye kadar dokunulmamış profilleri (touched_at yok ya da ts'den sonra), oturum başlangıcına göre artan. */
export function listUntouchedProfiles(db: DatabaseSync, symbol: string, session: ProfileSession, ts: number): ProfileRow[] {
  const rows = db.prepare(
    `SELECT symbol, session, session_start, row_size, poc, vah, val, touched_at
     FROM profiles WHERE symbol = ? AND session = ? AND (touched_at IS NULL OR touched_at > ?) ORDER BY session_start`,
  ).all(symbol, session, ts) as unknown as ProfileDbRow[]
  return rows.map(r => ({
    symbol: r.symbol, session: r.session, sessionStart: r.session_start, rowSize: r.row_size,
    poc: r.poc, vah: r.vah, val: r.val, touchedAt: r.touched_at,
  }))
}

export function markTouched(db: DatabaseSync, symbol: string, session: ProfileSession, sessionStart: number, ts: number): void {
  db.prepare('UPDATE profiles SET touched_at = MIN(COALESCE(touched_at, ?), ?) WHERE symbol = ? AND session = ? AND session_start = ?')
    .run(ts, ts, symbol, session, sessionStart)
}

/** Günlük profilin değerlerini 1 sn profiliyle değiştirir (row_size aynı kalır); touched_at verilen değer olur. */
export function setSecondsProfile(
  db: DatabaseSync, symbol: string, sessionStart: number, p: { poc: number; vah: number; val: number }, touchedAt: number | null,
): void {
  db.prepare(`UPDATE profiles SET poc = ?, vah = ?, val = ?, touched_at = ?, source = '1s'
              WHERE symbol = ? AND session = 'D' AND session_start = ?`)
    .run(p.poc, p.vah, p.val, touchedAt, symbol, sessionStart)
}

/** [sinceTs, untilTs] aralığında başlayan, hâlâ 1m'den kurulu günlük profiller; en yeni önce. */
export function listDaily1mProfiles(
  db: DatabaseSync, sinceTs: number, untilTs: number,
): Array<{ symbol: string; sessionStart: number; rowSize: number; poc: number }> {
  const rows = db.prepare(
    `SELECT symbol, session_start, row_size, poc FROM profiles
     WHERE session = 'D' AND source = '1m' AND session_start >= ? AND session_start <= ? ORDER BY session_start DESC`,
  ).all(sinceTs, untilTs) as unknown as Array<{ symbol: string; session_start: number; row_size: number; poc: number }>
  return rows.map(r => ({ symbol: r.symbol, sessionStart: r.session_start, rowSize: r.row_size, poc: r.poc }))
}

/** [sinceTs, untilTs] aralığında başlayan günlük profillerin kaynağa göre sayısı. */
export function countDailyProfilesBySource(db: DatabaseSync, sinceTs: number, untilTs: number): Record<string, number> {
  const rows = db.prepare(
    `SELECT source, COUNT(*) AS n FROM profiles
     WHERE session = 'D' AND session_start >= ? AND session_start <= ? GROUP BY source`,
  ).all(sinceTs, untilTs) as unknown as Array<{ source: string; n: number }>
  return Object.fromEntries(rows.map(r => [r.source, r.n]))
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
