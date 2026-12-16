import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { Signal, SignalTf, SignalUpdate, Trigger, Direction } from '../../shared/signals.ts'

type Row = Record<string, any>

function fromRow(r: Row): Signal {
  return {
    id: r.id, ts: r.ts, symbol: r.symbol, tf: r.tf, trigger: r.trigger, direction: r.direction,
    entry: r.entry, sl: r.sl, tp1: r.tp1, tp2: r.tp2, score: r.score,
    scoreParts: JSON.parse(r.score_parts), zoneMembers: JSON.parse(r.zone_members),
    families: JSON.parse(r.families), levelsSnapshot: JSON.parse(r.levels_snapshot), notes: JSON.parse(r.notes),
    paramVersion: r.param_version, sent: r.sent === 1, reasons: JSON.parse(r.reasons), primaryState: r.primary_state,
    state: r.state, tp1Hit: r.tp1_hit === 1, rGross: r.r_gross, rNet: r.r_net, mfeR: r.mfe_r, maeR: r.mae_r,
    resolvedAt: r.resolved_at, lastCheckedTs: r.last_checked_ts, userAction: r.user_action, telegramMsgId: r.telegram_msg_id,
  }
}

export function insertSignal(db: DatabaseSync, s: Omit<Signal, 'id'>): number {
  const res = db.prepare(`INSERT INTO signals
    (ts, symbol, tf, trigger, direction, entry, sl, tp1, tp2, score, score_parts, zone_members, families,
     levels_snapshot, notes, param_version, sent, reasons, primary_state, state, tp1_hit, r_gross, r_net,
     mfe_r, mae_r, resolved_at, last_checked_ts, user_action, telegram_msg_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(s.ts, s.symbol, s.tf, s.trigger, s.direction, s.entry, s.sl, s.tp1, s.tp2, s.score,
      JSON.stringify(s.scoreParts), JSON.stringify(s.zoneMembers), JSON.stringify(s.families),
      JSON.stringify(s.levelsSnapshot), JSON.stringify(s.notes), s.paramVersion, s.sent ? 1 : 0,
      JSON.stringify(s.reasons), s.primaryState, s.state, s.tp1Hit ? 1 : 0, s.rGross, s.rNet,
      s.mfeR, s.maeR, s.resolvedAt, s.lastCheckedTs, s.userAction, s.telegramMsgId)
  return Number(res.lastInsertRowid)
}

export function getSignal(db: DatabaseSync, id: number): Signal | null {
  const r = db.prepare('SELECT * FROM signals WHERE id = ?').get(id) as Row | undefined
  return r ? fromRow(r) : null
}

export interface SignalQuery {
  symbol?: string; tf?: SignalTf; trigger?: Trigger; sent?: boolean; taken?: boolean
  paramVersion?: number; fromTs?: number; toTs?: number; limit: number; beforeId?: number
}

export function listSignals(db: DatabaseSync, q: SignalQuery): Signal[] {
  const where: string[] = []
  const args: SQLInputValue[] = []
  if (q.symbol !== undefined) { where.push('symbol = ?'); args.push(q.symbol) }
  if (q.tf !== undefined) { where.push('tf = ?'); args.push(q.tf) }
  if (q.trigger !== undefined) { where.push('trigger = ?'); args.push(q.trigger) }
  if (q.sent !== undefined) { where.push('sent = ?'); args.push(q.sent ? 1 : 0) }
  if (q.taken) where.push("user_action = 'taken'")
  if (q.paramVersion !== undefined) { where.push('param_version = ?'); args.push(q.paramVersion) }
  if (q.fromTs !== undefined) { where.push('ts >= ?'); args.push(q.fromTs) }
  if (q.toTs !== undefined) { where.push('ts < ?'); args.push(q.toTs) }
  if (q.beforeId !== undefined) { where.push('id < ?'); args.push(q.beforeId) }
  const sql = `SELECT * FROM signals${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`
  return (db.prepare(sql).all(...args, q.limit) as Row[]).map(fromRow)
}

/** What outcome tracking scans: unresolved open/tp1 (data_gap/no_target get resolvedAt when skipped, state stays 'open'). */
export function listOpenSignals(db: DatabaseSync): Signal[] {
  const rows = db.prepare(
    "SELECT * FROM signals WHERE resolved_at IS NULL AND state IN ('open', 'tp1') ORDER BY id",
  ).all() as Row[]
  return rows.map(fromRow)
}

type OutcomePatch = Partial<Pick<Signal, 'state' | 'tp1Hit' | 'rGross' | 'rNet' | 'mfeR' | 'maeR' | 'resolvedAt' | 'lastCheckedTs'>>

const OUTCOME_COLUMNS: Record<keyof OutcomePatch, string> = {
  state: 'state', tp1Hit: 'tp1_hit', rGross: 'r_gross', rNet: 'r_net',
  mfeR: 'mfe_r', maeR: 'mae_r', resolvedAt: 'resolved_at', lastCheckedTs: 'last_checked_ts',
}

export function updateSignalOutcome(db: DatabaseSync, id: number, patch: OutcomePatch): void {
  const sets: string[] = []
  const args: SQLInputValue[] = []
  for (const key of Object.keys(OUTCOME_COLUMNS) as Array<keyof OutcomePatch>) {
    const v = patch[key]
    if (v === undefined) continue
    sets.push(`${OUTCOME_COLUMNS[key]} = ?`)
    args.push(typeof v === 'boolean' ? (v ? 1 : 0) : v)
  }
  if (sets.length === 0) return
  db.prepare(`UPDATE signals SET ${sets.join(', ')} WHERE id = ?`).run(...args, id)
}

export function insertSignalUpdate(db: DatabaseSync, u: SignalUpdate): void {
  db.prepare('INSERT INTO signal_updates (signal_id, ts, state, price, r_gross, r_net) VALUES (?, ?, ?, ?, ?, ?)')
    .run(u.signalId, u.ts, u.state, u.price, u.rGross, u.rNet)
}

export function listSignalUpdates(db: DatabaseSync, signalId: number): SignalUpdate[] {
  const rows = db.prepare(
    'SELECT signal_id, ts, state, price, r_gross, r_net FROM signal_updates WHERE signal_id = ? ORDER BY ts, rowid',
  ).all(signalId) as Row[]
  return rows.map(r => ({ signalId: r.signal_id, ts: r.ts, state: r.state, price: r.price, rGross: r.r_gross, rNet: r.r_net }))
}

/** Returns false if there is no such signal. */
export function setUserAction(db: DatabaseSync, id: number, a: 'taken' | 'skipped' | null): boolean {
  const res = db.prepare('UPDATE signals SET user_action = ? WHERE id = ?').run(a, id)
  return Number(res.changes) > 0
}

export function setTelegramMsgId(db: DatabaseSync, id: number, msgId: number): void {
  db.prepare('UPDATE signals SET telegram_msg_id = ? WHERE id = ?').run(msgId, id)
}

/** Repeat rule: signals that were sent, same symbol+direction, `ts >= sinceTs`, and share at least one zone member. */
export function findSentByMember(
  db: DatabaseSync, symbol: string, direction: Direction, memberIds: string[], sinceTs: number,
): Signal[] {
  const rows = db.prepare(
    'SELECT * FROM signals WHERE sent = 1 AND symbol = ? AND direction = ? AND ts >= ? ORDER BY id',
  ).all(symbol, direction, sinceTs) as Row[]
  const wanted = new Set(memberIds)
  return rows.map(fromRow).filter(s => s.zoneMembers.some(m => wanted.has(m)))
}

export function upsertParamVersion(db: DatabaseSync, settingsJson: string, now: number): number {
  const existing = db.prepare('SELECT version FROM param_versions WHERE settings = ?').get(settingsJson) as { version: number } | undefined
  if (existing) return existing.version
  const max = db.prepare('SELECT MAX(version) AS v FROM param_versions').get() as { v: number | null }
  const version = (max.v ?? 0) + 1
  db.prepare('INSERT INTO param_versions (version, created_at, settings) VALUES (?, ?, ?)').run(version, now, settingsJson)
  return version
}

export function getParamVersion(db: DatabaseSync, v: number): string | null {
  const r = db.prepare('SELECT settings FROM param_versions WHERE version = ?').get(v) as { settings: string } | undefined
  return r ? r.settings : null
}
