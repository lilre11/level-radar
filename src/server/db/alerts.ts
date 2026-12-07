import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { LevelAlert, TouchSide } from '../../shared/alerts.ts'

type Row = Record<string, any>

function fromRow(r: Row): LevelAlert {
  return {
    id: r.id, ts: r.ts, symbol: r.symbol, side: r.side, price: r.price, zoneLow: r.zone_low, zoneHigh: r.zone_high,
    members: JSON.parse(r.members), nextAbove: r.next_above, nextBelow: r.next_below, sent: r.sent === 1,
    touchNo: r.touch_no, retest: r.retest === 1,
  }
}

export function insertAlert(db: DatabaseSync, a: Omit<LevelAlert, 'id'>): number {
  const res = db.prepare(`INSERT INTO level_alerts
    (ts, symbol, side, price, zone_low, zone_high, members, next_above, next_below, sent, touch_no, retest)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(a.ts, a.symbol, a.side, a.price, a.zoneLow, a.zoneHigh, JSON.stringify(a.members),
      a.nextAbove, a.nextBelow, a.sent ? 1 : 0, a.touchNo, a.retest ? 1 : 0)
  return Number(res.lastInsertRowid)
}

export function getAlert(db: DatabaseSync, id: number): LevelAlert | null {
  const r = db.prepare('SELECT * FROM level_alerts WHERE id = ?').get(id) as Row | undefined
  return r ? fromRow(r) : null
}

export interface AlertQuery { symbol?: string; fromTs?: number; toTs?: number; limit: number }

/** En yeni başta; `toTs` hariç. */
export function listAlerts(db: DatabaseSync, q: AlertQuery): LevelAlert[] {
  const where: string[] = []
  const args: SQLInputValue[] = []
  if (q.symbol !== undefined) { where.push('symbol = ?'); args.push(q.symbol) }
  if (q.fromTs !== undefined) { where.push('ts >= ?'); args.push(q.fromTs) }
  if (q.toTs !== undefined) { where.push('ts < ?'); args.push(q.toTs) }
  const sql = `SELECT * FROM level_alerts${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC, id DESC LIMIT ?`
  return (db.prepare(sql).all(...args, q.limit) as Row[]).map(fromRow)
}

/**
 * Aynı sembol + yön için `sinceTs`'den sonra (hariç) kayıtlı alarm var mı (dedup)? Şunlardan biri yeterli:
 * - [zoneLow, zoneHigh] aralığı kesişir (uçlar dahil): bölgeye VWAP katılması ya da nPOC'un düşmesi yeni alarm sayılmaz;
 * - üyelerden biri ortak: hareketli seviye (VWAP) tek başına bölge olduğunda her dakika başka fiyatta, kesişmeyen bir bölge verir.
 */
export function hasRecentAlert(
  db: DatabaseSync, symbol: string, side: TouchSide, zoneLow: number, zoneHigh: number, memberIds: string[], sinceTs: number,
): boolean {
  return db.prepare(`SELECT 1 FROM level_alerts
    WHERE symbol = ? AND side = ? AND ts > ? AND (
      (zone_low <= ? AND zone_high >= ?)
      OR EXISTS (SELECT 1 FROM json_each(members) je WHERE json_extract(je.value, '$.id') IN (SELECT value FROM json_each(?)))
    ) LIMIT 1`)
    .get(symbol, side, sinceTs, zoneHigh, zoneLow, JSON.stringify(memberIds)) !== undefined
}

/**
 * Aynı sembol + bölge için `sinceTs`'den sonra (hariç) kayıtlı alarmlar, yön fark etmeksizin: sayı ve en yeninin yönü.
 * Bölge eşleşmesi hasRecentAlert ile aynıdır (aralık kesişimi, uçlar dahil, ya da ortak üye).
 */
export function zoneTouchHistory(
  db: DatabaseSync, symbol: string, zoneLow: number, zoneHigh: number, memberIds: string[], sinceTs: number,
): { count: number; lastSide: TouchSide | null } {
  const rows = db.prepare(`SELECT side FROM level_alerts
    WHERE symbol = ? AND ts > ? AND (
      (zone_low <= ? AND zone_high >= ?)
      OR EXISTS (SELECT 1 FROM json_each(members) je WHERE json_extract(je.value, '$.id') IN (SELECT value FROM json_each(?)))
    ) ORDER BY ts DESC, id DESC`)
    .all(symbol, sinceTs, zoneHigh, zoneLow, JSON.stringify(memberIds)) as Array<{ side: TouchSide }>
  return { count: rows.length, lastSide: rows[0]?.side ?? null }
}

export function markAlertSent(db: DatabaseSync, id: number): void {
  db.prepare('UPDATE level_alerts SET sent = 1 WHERE id = ?').run(id)
}
