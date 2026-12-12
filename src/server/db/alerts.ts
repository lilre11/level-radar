import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { AlertOutcome, AlertPlan, LevelAlert, TouchSide } from '../../shared/alerts.ts'

type Row = Record<string, any>

function planFromRow(r: Row): AlertPlan | null {
  if (r.plan_dir === null) return null // eski satır: plan yok
  if (r.plan_skip !== null) return { dir: r.plan_dir, entry: r.plan_entry, skip: r.plan_skip, feeR: r.plan_fee_r }
  return { dir: r.plan_dir, entry: r.plan_entry, tp: r.plan_tp, sl: r.plan_sl, feeR: r.plan_fee_r, skip: null }
}

function fromRow(r: Row): LevelAlert {
  return {
    id: r.id, ts: r.ts, symbol: r.symbol, side: r.side, price: r.price, zoneLow: r.zone_low, zoneHigh: r.zone_high,
    members: JSON.parse(r.members), nextAbove: r.next_above, nextBelow: r.next_below, sent: r.sent === 1,
    touchNo: r.touch_no, retest: r.retest === 1, plan: planFromRow(r),
    outcome: r.outcome === null ? null : { result: r.outcome, ts: r.outcome_ts, rNet: r.r_net },
    telegramMsgId: r.telegram_msg_id,
  }
}

export function insertAlert(db: DatabaseSync, a: Omit<LevelAlert, 'id'>): number {
  const p = a.plan
  const res = db.prepare(`INSERT INTO level_alerts
    (ts, symbol, side, price, zone_low, zone_high, members, next_above, next_below, sent, touch_no, retest,
     plan_dir, plan_entry, plan_tp, plan_sl, plan_fee_r, plan_skip, outcome, outcome_ts, r_net, telegram_msg_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(a.ts, a.symbol, a.side, a.price, a.zoneLow, a.zoneHigh, JSON.stringify(a.members),
      a.nextAbove, a.nextBelow, a.sent ? 1 : 0, a.touchNo, a.retest ? 1 : 0,
      p?.dir ?? null, p?.entry ?? null, p?.skip === null ? p.tp : null, p?.skip === null ? p.sl : null, p?.feeR ?? null, p?.skip ?? null,
      a.outcome?.result ?? null, a.outcome?.ts ?? null, a.outcome?.rNet ?? null, a.telegramMsgId ?? null)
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

/** Alarm mesajının Telegram kimliği (yanıtlar bu mesaja gider). */
export function setAlertTelegramMsgId(db: DatabaseSync, id: number, msgId: number): void {
  db.prepare('UPDATE level_alerts SET telegram_msg_id = ? WHERE id = ?').run(msgId, id)
}

/** Açık planlar (işlem açılmış, sonuç yok), `ts < beforeTs`: dokunan mumun kendisi hariç kalır. `symbol` null ise hepsi; eski alarm başta. */
export function listOpenPlans(db: DatabaseSync, symbol: string | null, beforeTs: number): LevelAlert[] {
  const sql = `SELECT * FROM level_alerts WHERE plan_tp IS NOT NULL AND outcome IS NULL AND ts < ?${symbol === null ? '' : ' AND symbol = ?'} ORDER BY ts, id`
  const rows = (symbol === null ? db.prepare(sql).all(beforeTs) : db.prepare(sql).all(beforeTs, symbol)) as Row[]
  return rows.map(fromRow)
}

/** Planı sonuçlandırır; zaten sonuçlanmışsa dokunmaz ve false döner (yinelenen olay ikinci kez yayınlanmasın). */
export function saveAlertOutcome(db: DatabaseSync, id: number, o: AlertOutcome): boolean {
  const res = db.prepare('UPDATE level_alerts SET outcome = ?, outcome_ts = ?, r_net = ? WHERE id = ? AND outcome IS NULL')
    .run(o.result, o.ts, o.rNet, id)
  return Number(res.changes) > 0
}
