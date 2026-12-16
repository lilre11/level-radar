// Usage: npm run replay:signals -- --days 14 [--warm-days 400] [--end-days-ago 0] [--set bufferAtr=0.5,timeframes=1m/5m/15m] [--control-shift 0.01] [--all]
// Opens the DB_PATH source READ-ONLY; runs historical 1m candles in order through the real level/signal/outcome
// engines (in a separate in-memory DB, no Telegram) and lists the signals that would be produced and their outcomes.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { Bus } from '../src/server/bus.ts'
import { AlertEngine } from '../src/server/alerts/engine.ts'
import { listAlerts } from '../src/server/db/alerts.ts'
import { firstCandleTs, getCandles, lastCandleTs, upsertCandles } from '../src/server/db/candles.ts'
import { fillHourlyGaps } from '../src/server/db/candles1h.ts'
import { openDb } from '../src/server/db/db.ts'
import { kvGet, kvSet } from '../src/server/db/kv.ts'
import { listSignals } from '../src/server/db/signals.ts'
import { OkxRest, fetchInstrument } from '../src/server/feeds/okx/rest.ts'
import { deepCheckedKey, deepReadyKey } from '../src/server/levels/deep.ts'
import { LevelEngine } from '../src/server/levels/engine.ts'
import { SignalEngine } from '../src/server/signals/engine.ts'
import { OutcomeTracker } from '../src/server/signals/outcome.ts'
import { netR, rMultiple } from '../src/server/signals/plan.ts'
import { gte } from '../src/server/signals/num.ts'
import { DEFAULT_SIGNAL_SETTINGS, currentParamVersion, loadPositionSettings, loadSignalSettings } from '../src/server/signals/settings.ts'
import type { SignalSettings } from '../src/server/signals/settings.ts'
import { DAY, HOUR, MIN } from '../src/shared/time.ts'
import type { Candle, InstrumentInfo } from '../src/shared/types.ts'
import { SIGNAL_TFS, TRIGGERS } from '../src/shared/signals.ts'
import type { Reason, Signal, SignalTf } from '../src/shared/signals.ts'
import type { LevelAlert } from '../src/shared/alerts.ts'

export interface ReplayOptions {
  /** Used read-only; never written. */
  sourceDb: DatabaseSync
  symbols: InstrumentInfo[]
  /** The [fromTs, toTs) range to replay (minute-aligned). */
  fromTs: number
  toTs: number
  /** This many days of history before fromTs are copied for warm-up. */
  warmDays: number
  /** Only for 1 s candles in minutes where TP1 and SL fall in the same 1m candle; without it those minutes are 'ambiguous'. */
  rest?: OkxRest
  /** Written over the source's `signalSettings` only in the temporary DB (settings trial); the source is unchanged. */
  signalOverrides?: Partial<SignalSettings>
  /** Control trial: every level's price is multiplied by (1 + controlShift) (see snapshotAt); 0 if absent. */
  controlShift?: number
  /**
   * Alert mode (source of the S12 §2.3(a) code equivalence): AlertEngine listens instead of SignalEngine/OutcomeTracker
   * (levelShift = controlShift). For the seal, only candles_1m and candles_1h are read from the source: settings,
   * levels_manual, series tables and 1 s profiles are not copied; only deep1h:ready:<symbol> = true is written
   * (DEFAULT_LEVEL_SETTINGS, no manual levels).
   */
  alerts?: boolean
}

const WARM_CHUNK_MS = 30 * DAY

/**
 * In replay nobody reads the levels:update payload (no SSE); recompute only produces this payload and the get() cache,
 * and compute() has no side effects (it only reads). SignalEngine uses only settings(), trackerFor and deepFor; so
 * skipping recompute does not change the signals. The side effects in the 'candle1m:stored' hook (ensureProfiles,
 * deep.onCandle, tracker.onStored) run before recompute and continue unchanged. Recomputing all levels for both symbols
 * on every candle used to be most of the replay time.
 */
export class ReplayLevelEngine extends LevelEngine {
  recompute(): void {}
}

const noRest = { get: async () => { throw new Error('no REST client was provided') } } as unknown as OkxRest

/** Time column in time-series tables; rows are copied for [from, to) (queries look only up to the close, so there is no look-ahead). */
const SERIES: Array<[table: string, where: string]> = [
  ['oi', 'ts >= ? AND ts < ?'],
  ['funding', 'ts >= ? AND ts < ?'],
  ['liquidations', 'ts >= ? AND ts < ?'],
  ['gaps', 'to_ts > ? AND from_ts < ?'],
]

function copyRows(src: DatabaseSync, dst: DatabaseSync, table: string, where: string, args: SQLInputValue[]): number {
  const rows = src.prepare(`SELECT * FROM ${table}${where ? ` WHERE ${where}` : ''}`).all(...args)
  const first = rows[0]
  if (!first) return 0
  const cols = Object.keys(first)
  const stmt = dst.prepare(`INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
  dst.exec('BEGIN')
  try {
    for (const r of rows) stmt.run(...cols.map(c => r[c] as SQLInputValue))
    dst.exec('COMMIT')
  } catch (e) {
    dst.exec('ROLLBACK')
    throw e
  }
  return rows.length
}

/**
 * Copies the 1 s daily profiles in the source (session 'D', source '1s') and clears touched_at: the value in the source
 * knows what comes after replay time; replay rebuilds it from its own candles (ensureProfiles at init, then onStored).
 * If the source has no source column (a DB from before Task 18), nothing is copied. Returns the number of rows copied.
 */
export function copySecondsProfiles(src: DatabaseSync, dst: DatabaseSync): number {
  if (!src.prepare("SELECT 1 FROM pragma_table_info('profiles') WHERE name = 'source'").get()) return 0
  copyRows(src, dst, 'profiles', "session = 'D' AND source = '1s'", [])
  dst.prepare('UPDATE profiles SET touched_at = NULL').run()
  return (dst.prepare("SELECT COUNT(*) AS n FROM profiles WHERE source = '1s'").get() as { n: number }).n
}

/**
 * Copies the real 1H candles in the source with ts >= fromTs whose close (ts + HOUR) does not pass beforeTs; closed
 * hours only, no look-ahead. The source's synthetic rows are not copied: they carry the open of the candle after a gap
 * (which may not have closed yet). Gaps are filled after the copy in the temporary DB from the candles known up to that
 * moment. If the source has no candles_1h table (old DB), nothing is copied. Returns the number of rows copied.
 */
export function copyHourlyCandles(src: DatabaseSync, dst: DatabaseSync, fromTs: number, beforeTs: number): number {
  if (!src.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'candles_1h'").get()) return 0
  const symbols = src.prepare('SELECT DISTINCT symbol FROM candles_1h').all() as unknown as Array<{ symbol: string }>
  let n = 0
  for (const { symbol } of symbols) {
    // Copied per symbol, and only the gap left by the new rows is filled: every gap left from earlier calls was already
    // filled in that call; a new gap is either between dst's last row and the new first row or inside the new rows.
    const prev = (dst.prepare('SELECT MAX(ts) AS ts FROM candles_1h WHERE symbol = ?').get(symbol) as { ts: number | null }).ts
    const copied = copyRows(src, dst, 'candles_1h', 'symbol = ? AND ts >= ? AND ts + ? <= ? AND synthetic = 0', [symbol, fromTs, HOUR, beforeTs])
    if (copied === 0) continue
    const ts = (dst.prepare('SELECT ts FROM candles_1h WHERE symbol = ? AND ts >= ? ORDER BY ts').all(symbol, prev ?? 0) as unknown as Array<{ ts: number }>).map(r => r.ts)
    if (ts.some((t, i) => i > 0 && t - ts[i - 1]! > HOUR)) fillHourlyGaps(dst, symbol)
    n += copied
  }
  return n
}

/**
 * Copies raw data from the source: warm-up candles, oi/funding/liquidation/gap rows, settings and manual levels.
 * Of the profiles, only the stored 1 s daily profiles are copied (same values as live; touched_at is cleared, see
 * copySecondsProfiles); the rest is built from 1m by LevelEngine.init() from the candles in the temporary DB, as at a live start.
 * No look-ahead: the signal path reads only sessions that ended before ts (npocLevelsAt) and the VA of the day that ended;
 * rows of future days could only enter the levels:update payload (npocLevels); replay never computes that payload
 * (ReplayLevelEngine) and the payload would not produce signals anyway.
 * Known difference: live uses the 1m profile until ~6 min after the day close; replay uses 1 s from the close.
 * Deep levels (1H): profiles and extremes are not copied; LevelEngine builds them from the 1H candles in the temporary DB.
 * Initially only hours closed before fromTs are copied; each time replay moves into a new hour (like live HourlySync) the
 * hours closed up to that moment are added and the deep levels are rebuilt: months/years that close inside the window are
 * built, the future is never seen. The source's "checked" mark (deepCheckedKey) is deleted because it carries news from the
 * future; touches come from the 1H+1m candles in the temporary DB.
 * Replay candles are written to the temporary DB one by one; so "the candle after this moment" queries never see anything.
 */
export async function replaySignals(o: ReplayOptions): Promise<{ signals: Signal[]; profiles1s: number; paramSettings: string[]; alerts?: LevelAlert[] }> {
  const db = openDb(':memory:')
  try {
    const warmFrom = o.fromTs - o.warmDays * DAY
    for (const { instId } of o.symbols) {
      for (let t = warmFrom; t < o.fromTs; t += WARM_CHUNK_MS) {
        upsertCandles(db, instId, getCandles(o.sourceDb, instId, t, Math.min(t + WARM_CHUNK_MS, o.fromTs)))
      }
    }
    let profiles1s = 0
    if (o.alerts) {
      for (const { instId } of o.symbols) kvSet(db, deepReadyKey(instId), true)
    } else {
      copyRows(o.sourceDb, db, 'settings', '', [])
      if (o.signalOverrides) kvSet(db, 'signalSettings', { ...kvGet<Partial<SignalSettings>>(db, 'signalSettings'), ...o.signalOverrides })
      for (const { instId } of o.symbols) db.prepare('DELETE FROM settings WHERE key = ?').run(deepCheckedKey(instId))
      copyRows(o.sourceDb, db, 'levels_manual', 'created_at < ?', [o.toTs]) // those added after the window end would be look-ahead
      for (const [table, where] of SERIES) copyRows(o.sourceDb, db, table, where, [warmFrom, o.toTs])
      profiles1s = copySecondsProfiles(o.sourceDb, db) // before levels.init(): ensureProfiles does not overwrite these rows
    }
    let hourlyCopied = o.fromTs - (o.fromTs % HOUR) // 1H candles are copied up to this hour start (excluding the current hour if fromTs is mid-hour)
    copyHourlyCandles(o.sourceDb, db, 0, o.fromTs)

    let now = o.fromTs
    const bus = new Bus()
    const levels = new ReplayLevelEngine({ db, bus, instruments: o.symbols, now: () => now })
    const engine = o.alerts ? null : new SignalEngine({ db, bus, instruments: o.symbols, levels, now: () => now, levelShift: o.controlShift })
    const alertEngine = o.alerts ? new AlertEngine({ db, bus, instruments: o.symbols, levels, levelShift: o.controlShift }) : null
    const outcome = new OutcomeTracker({ db, bus, rest: o.rest ?? noRest })
    levels.init() // same as a live start: profiles + first level computation
    levels.start() // the level engine listens before the signal/alert engine
    engine?.warmUp()
    engine?.start()
    alertEngine?.start()

    const feed: Array<{ symbol: string; candle: Candle }> = []
    for (const { instId } of o.symbols) {
      for (const candle of getCandles(o.sourceDb, instId, o.fromTs, o.toTs)) feed.push({ symbol: instId, candle })
    }
    feed.sort((a, b) => a.candle.ts - b.candle.ts) // stable: the symbol order within the same minute is preserved

    for (let i = 0; i < feed.length;) {
      const ts = feed[i]!.candle.ts
      now = ts + MIN // so the engine passes the "processed within 60 s of the close" check
      const hourStart = ts - (ts % HOUR)
      if (hourStart > hourlyCopied) { // new hour: the closed hours come in (not skipped even if there is a candle gap), deep levels are rebuilt
        copyHourlyCandles(o.sourceDb, db, hourlyCopied, hourStart)
        hourlyCopied = hourStart
        for (const { instId } of o.symbols) levels.refreshDeep(instId)
      }
      for (; i < feed.length && feed[i]!.candle.ts === ts; i++) {
        const { symbol, candle } = feed[i]!
        upsertCandles(db, symbol, [candle])
        bus.emit('candle1m:stored', { symbol, candle, live: true })
      }
    }
    engine?.stop()
    alertEngine?.stop()
    levels.stop()
    if (o.alerts) return { signals: [], profiles1s, paramSettings: [], alerts: listAlerts(db, { limit: 100_000_000 }).reverse() }
    // Outcomes are derived from candles only and signal decisions do not look at outcome state (the dedup rule reads only
    // `sent` rows): instead of resolving every minute, all are resolved in one pass after all candles are written (same
    // result, much faster).
    await outcome.resolveAll()
    // The temporary DB contains only the setting versions opened during replay (param_versions is not copied from the
    // source). Even if no candidate appears, the effective settings are written once: so the paramHash in the trial
    // record always reflects the settings.
    currentParamVersion(db, levels.settings(), loadSignalSettings(db), now)
    const paramSettings = (db.prepare('SELECT settings FROM param_versions').all() as Array<{ settings: string }>).map(r => r.settings)
    return { signals: listSignals(db, { limit: 1_000_000 }).reverse(), profiles1s, paramSettings }
  } finally {
    db.close()
  }
}

// ---- Command line ----

const TR_OFFSET = 3 * HOUR
const tr = (ts: number) => new Date(ts + TR_OFFSET).toISOString().slice(0, 16).replace('T', ' ')
const counts = (xs: string[]) => {
  const m = new Map<string, number>()
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1)
  return [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}=${n}`).join('  ') || '-'
}
const avg = (xs: number[]) => (xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(3) : '-')

const NUMERIC_SIGNAL_KEYS = Object.entries(DEFAULT_SIGNAL_SETTINGS).filter(([, v]) => typeof v === 'number').map(([k]) => k)
/** Settings whose default is an array, and the allowed items of each. */
const LIST_SIGNAL_KEYS: Record<string, readonly string[]> = {
  timeframes: SIGNAL_TFS, crtTimeframes: SIGNAL_TFS, triggers: TRIGGERS,
}

/** List value: items separated by '/' (e.g. 1m/5m/15m); an empty value is an empty list. An unknown, empty or repeated item is an error. */
function parseListValue(key: string, val: string): string[] {
  if (val === '') return []
  const allowed = LIST_SIGNAL_KEYS[key]!
  const items = val.split('/').map(x => x.trim())
  for (const [i, item] of items.entries()) {
    if (item === '') throw new Error(`--set: empty item for "${key}" (separate items with /, e.g. ${allowed.slice(0, 2).join('/')}): "${val}"`)
    if (!allowed.includes(item)) throw new Error(`--set: in "${key}": unknown item "${item}" (valid: ${allowed.join(', ')})`)
    if (items.indexOf(item) !== i) throw new Error(`--set: in "${key}": "${item}" was given more than once`)
  }
  return items
}

/**
 * `--set` value: comma-separated key=value pairs. Numeric settings take a number; list settings (timeframes,
 * crtTimeframes, triggers) take '/'-separated items (e.g. timeframes=1m/5m/15m/1h/4h; empty value = empty list).
 */
export function parseSetArg(raw: string): Partial<SignalSettings> {
  const out: Record<string, number | string[]> = {}
  for (const part of raw.split(',')) {
    const p = part.trim()
    if (p === '') throw new Error(`--set: empty part (format: key=value,key=value): "${raw}"`)
    const eq = p.indexOf('=')
    const key = (eq < 0 ? p : p.slice(0, eq)).trim()
    const val = eq < 0 ? '' : p.slice(eq + 1).trim()
    if (eq < 0) throw new Error(`--set: "${p}" must be in key=value form`)
    const isList = Object.hasOwn(LIST_SIGNAL_KEYS, key)
    if (!isList && !NUMERIC_SIGNAL_KEYS.includes(key)) throw new Error(`--set: unknown setting "${key}" (valid: ${[...NUMERIC_SIGNAL_KEYS, ...Object.keys(LIST_SIGNAL_KEYS)].join(', ')})`)
    if (Object.hasOwn(out, key)) throw new Error(`--set: "${key}" was given more than once`)
    if (isList) {
      out[key] = parseListValue(key, val)
      continue
    }
    const v = val === '' ? NaN : Number(val)
    if (!Number.isFinite(v)) throw new Error(`--set: the value for "${key}" must be a finite number: "${val}"`)
    out[key] = v
  }
  return out as Partial<SignalSettings>
}

/** Value of the `--set` flag; undefined if absent. The flag can be given only once. */
function setArg(args: string[]): Partial<SignalSettings> | undefined {
  const i = args.indexOf('--set')
  if (i < 0) return undefined
  if (args.indexOf('--set', i + 1) >= 0) throw new Error('--set can be given only once (separate multiple settings with commas)')
  const raw = args[i + 1]
  if (raw === undefined) throw new Error('--set needs a value (e.g. --set bufferAtr=0.5,timeframes=1m/5m/15m)')
  return parseSetArg(raw)
}

/** `allowZero` only for flags where 0 is meaningful (--end-days-ago); the others require a positive number. */
function numArg(args: string[], name: string, fallback: number, allowZero = false): number {
  const i = args.indexOf(name)
  if (i < 0) return fallback
  const raw = args[i + 1]
  const v = raw === undefined || raw.trim() === '' ? NaN : Number(raw)
  if (!Number.isFinite(v) || (allowZero ? v < 0 : v <= 0)) throw new Error(`${name} must be a ${allowZero ? 'non-negative' : 'positive'} number`)
  return v
}

/** `--control-shift f`: relative shift of the levels in a control trial; finite and |f| <= 0.2; 0 if absent. */
export function controlShiftArg(args: string[]): number {
  const i = args.indexOf('--control-shift')
  if (i < 0) return 0
  if (args.indexOf('--control-shift', i + 1) >= 0) throw new Error('--control-shift can be given only once')
  const raw = args[i + 1]
  const v = raw === undefined || raw.trim() === '' ? NaN : Number(raw)
  if (!Number.isFinite(v) || Math.abs(v) > 0.2) throw new Error('--control-shift must be a finite number with |f| <= 0.2 (e.g. --control-shift 0.01)')
  return v
}

/**
 * Window to replay: toTs = close of the earliest last candle − endDaysAgo days (floored to the minute),
 * fromTs = toTs − days, no earlier than the first common candle. The last endDaysAgo days are left out (a "blind" final
 * slice for settings trials).
 */
export function replayWindow(o: { lasts: number[]; firsts: number[]; days: number; endDaysAgo: number }): { fromTs: number; toTs: number; coveredDays: number } {
  const rawTo = Math.min(...o.lasts) + MIN - o.endDaysAgo * DAY
  const toTs = Math.floor(rawTo / MIN) * MIN
  const fromTs = Math.max(toTs - o.days * DAY, Math.max(...o.firsts))
  if (toTs <= fromTs) throw new Error(`empty window: end ${tr(toTs)} TRT is before the first common candle (${tr(fromTs)}); reduce --end-days-ago`)
  return { fromTs, toTs, coveredDays: (toTs - fromTs) / DAY }
}

export interface ReportStats {
  n: number
  winRate: number | null
  avgWin: number | null
  avgLoss: number | null
  expectancy: number | null
  totalNet: number | null
  totalNetWithoutBest: number | null
  ci95: [number, number] | null
  breakEvenFeePct: number | null
}

const BOOT_RESAMPLES = 2000

/** Small seeded PRNG: the same input always gives the same confidence interval. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length

/** 95% bootstrap interval for the mean net R (2000 resamples, percentiles 2.5 / 97.5). */
function bootstrapCi95(xs: number[]): [number, number] {
  const rnd = mulberry32(1)
  const means: number[] = []
  for (let b = 0; b < BOOT_RESAMPLES; b++) {
    let sum = 0
    for (let k = 0; k < xs.length; k++) sum += xs[Math.floor(rnd() * xs.length)]!
    means.push(sum / xs.length)
  }
  means.sort((a, b) => a - b)
  return [means[Math.floor(0.025 * BOOT_RESAMPLES)]!, means[Math.ceil(0.975 * BOOT_RESAMPLES) - 1]!]
}

/**
 * Statistics showing how robust the result is; the same set as the "average R" line: sent signals with a resolved
 * rNet. breakEvenFeePct: the one-way per-trade fee % value f for which mean(rGross − 2·f/100·entry/|entry−SL|) = 0.
 */
export function reportStats(signals: Signal[]): ReportStats {
  const set = signals.filter(s => s.sent && s.rNet !== null)
  const n = set.length
  if (n === 0) return { n, winRate: null, avgWin: null, avgLoss: null, expectancy: null, totalNet: null, totalNetWithoutBest: null, ci95: null, breakEvenFeePct: null }
  const nets = set.map(s => s.rNet!)
  const wins = nets.filter(r => r > 0)
  const losses = nets.filter(r => r <= 0)
  const winRate = wins.length / n
  const avgWin = wins.length ? mean(wins) : null
  const avgLoss = losses.length ? mean(losses) : null
  const totalNet = nets.reduce((a, b) => a + b, 0)
  const grossMean = mean(set.map(s => s.rGross!))
  const feeUnit = mean(set.map(s => (2 * s.entry) / (100 * Math.abs(s.entry - s.sl)))) // R cost of a 1% fee
  return {
    n, winRate, avgWin, avgLoss,
    expectancy: winRate * (avgWin ?? 0) + (1 - winRate) * (avgLoss ?? 0),
    totalNet,
    totalNetWithoutBest: totalNet - Math.max(...nets),
    ci95: n < 2 ? null : bootstrapCi95(nets),
    breakEvenFeePct: grossMean > 0 && Number.isFinite(feeUnit) && feeUnit > 0 ? grossMean / feeUnit : null,
  }
}

export interface ReasonRow {
  key: string
  n: number
  resolved: number
  tp1Rate: number | null
  avgGross: number | null
  avgNet: number | null
  ci95: [number, number] | null
}

/**
 * Groups all candidates (sent and unsent) by rejection reason; each candidate is counted once, by its first reason.
 * Key: 'sent' for sent ones, otherwise primaryState ?? reasons[0] ?? 'unknown'. Order: 'sent' first, then n descending,
 * ties by key. Resolved = those with rNet filled; no_target / data_gap candidates are never resolved.
 */
export function reasonBreakdown(signals: Signal[]): ReasonRow[] {
  const groups = new Map<string, Signal[]>()
  for (const s of signals) {
    const key = s.sent ? 'sent' : (s.primaryState ?? s.reasons[0] ?? 'unknown')
    const g = groups.get(key)
    if (g) g.push(s)
    else groups.set(key, [s])
  }
  const rows: ReasonRow[] = [...groups].map(([key, g]) => {
    const res = g.filter(s => s.rNet !== null)
    const nets = res.map(s => s.rNet!)
    return {
      key,
      n: g.length,
      resolved: res.length,
      tp1Rate: res.length ? res.filter(s => s.tp1Hit).length / res.length : null,
      avgGross: res.length ? mean(res.map(s => s.rGross!)) : null,
      avgNet: res.length ? mean(nets) : null,
      ci95: res.length < 2 ? null : bootstrapCi95(nets),
    }
  })
  const rank = (r: ReasonRow) => (r.key === 'sent' ? 0 : 1)
  return rows.sort((a, b) => rank(a) - rank(b) || b.n - a.n || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

/** Common summary for a group's resolved candidates (rNet filled). */
export interface GroupStats {
  n: number
  tp1Rate: number | null
  avgGross: number | null
  avgNet: number | null
  ci95: [number, number] | null
}

function groupStats(resolved: Signal[]): GroupStats {
  const n = resolved.length
  if (n === 0) return { n, tp1Rate: null, avgGross: null, avgNet: null, ci95: null }
  const nets = resolved.map(s => s.rNet!)
  return {
    n,
    tp1Rate: resolved.filter(s => s.tp1Hit).length / n,
    avgGross: mean(resolved.map(s => s.rGross!)),
    avgNet: mean(nets),
    ci95: n < 2 ? null : bootstrapCi95(nets),
  }
}

export interface TfRow { tf: SignalTf; all: GroupStats; sent: GroupStats }

/** By signal timeframe: all resolved candidates and sent ones only. A TF with no resolved candidate is skipped; order 1m → 4h. */
export function tfBreakdown(signals: Signal[]): TfRow[] {
  const resolved = signals.filter(s => s.rNet !== null)
  return SIGNAL_TFS
    .map(tf => {
      const g = resolved.filter(s => s.tf === tf)
      return { tf, all: groupStats(g), sent: groupStats(g.filter(s => s.sent)) }
    })
    .filter(r => r.all.n > 0)
}

/** Net R planned to TP1 (same as the value in the engine's minR filter: netR(rMultiple(...tp1), entry, SL, fee)). */
const plannedNetR = (s: Signal, feePct: number): number => netR(rMultiple(s.direction, s.entry, s.sl, s.tp1), s.entry, s.sl, feePct)

/** Lower bound inclusive, upper bound exclusive; null = open end. The comparison uses the same floating-point tolerance as gte in the engine's minR filter. */
const PLANNED_R_BUCKETS: Array<{ label: string; lo: number | null; hi: number | null }> = [
  { label: '<0.5', lo: null, hi: 0.5 },
  { label: '0.5-1', lo: 0.5, hi: 1 },
  { label: '1-1.5', lo: 1, hi: 1.5 },
  { label: '1.5-2', lo: 1.5, hi: 2 },
  { label: '2-3', lo: 2, hi: 3 },
  { label: '>=3', lo: 3, hi: null },
]

export interface PlannedRRow extends GroupStats { label: string }

/**
 * Groups all resolved candidates (sent/unsent) by the net R range planned to TP1; empty ranges also become rows.
 * Candidates with zero risk (non-finite planned R) are skipped.
 */
export function plannedRBreakdown(signals: Signal[], feePct: number): PlannedRRow[] {
  const planned = signals.filter(s => s.rNet !== null).map(s => ({ s, r: plannedNetR(s, feePct) })).filter(x => Number.isFinite(x.r))
  return PLANNED_R_BUCKETS.map(b => ({
    label: b.label,
    ...groupStats(planned.filter(x => (b.lo === null || gte(x.r, b.lo)) && (b.hi === null || !gte(x.r, b.hi))).map(x => x.s)),
  }))
}

export const MIN_R_THRESHOLDS = [0.5, 1.0, 1.5]
/** Candidates rejected up front in the minR simulation: with any of these reasons they could not be sent regardless of minR. */
const MIN_R_SIM_EXCLUDED: Reason[] = ['no_target', 'sl_too_wide', 'data_gap', 'low_score']

export interface MinRRow extends GroupStats { minR: number; perDay: number }

/**
 * APPROXIMATE minR simulation: eligible = resolved candidates with none of no_target / sl_too_wide / data_gap / low_score
 * among their reasons; sent in the simulation = eligible and planned net R >= threshold. Overlap and duplicate (dedup)
 * rules are ignored: those rules depend on sent signals and would give a different result at a different threshold; so
 * this is not a real replay.
 */
export function minRSimulation(signals: Signal[], feePct: number, days: number, thresholds: number[] = MIN_R_THRESHOLDS): MinRRow[] {
  const eligible = signals
    .filter(s => s.rNet !== null && !s.reasons.some(r => MIN_R_SIM_EXCLUDED.includes(r)))
    .map(s => ({ s, r: plannedNetR(s, feePct) }))
    .filter(x => Number.isFinite(x.r))
  return thresholds.map(minR => {
    const g = eligible.filter(x => gte(x.r, minR)).map(x => x.s)
    return { minR, perDay: g.length / days, ...groupStats(g) }
  })
}

// ---- Trial log ----

export const TRIALS_PATH_DEFAULT = 'data/logs/replay-trials.jsonl'

export interface TrialEntry {
  runAt: string
  fromTs: number
  toTs: number
  days: number
  endDaysAgo: number
  commit: string | null
  dirty: boolean | null
  paramHash: string
  sent: number
  resolved: number
  avgNet: number | null
  ci95: [number, number] | null
  breakEvenFeePct: number | null
  /** Setting overrides given with `--set`; null if none. */
  overrides: Partial<SignalSettings> | null
  /** `--control-shift` value (control trial); 0 if absent. */
  controlShift: number
}

/** First 12 hex characters of the sha256 of the JSONs of the setting versions used (sorted, joined with '\n'). */
export function paramHashOf(paramSettings: string[]): string {
  return createHash('sha256').update([...paramSettings].sort().join('\n')).digest('hex').slice(0, 12)
}

/** Appends a single JSON line to the log (creates the folder) and returns the number of rows with the same paramHash / total rows, counting the appended one too. */
export function appendTrial(path: string, entry: TrialEntry): { sameParams: number; total: number } {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(entry)}\n`)
  let sameParams = 0
  let total = 0
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue
    total++
    try {
      if ((JSON.parse(line) as { paramHash?: string }).paramHash === entry.paramHash) sameParams++
    } catch { /* a corrupt line is counted only in the total */ }
  }
  return { sameParams, total }
}

function gitOut(args: string[]): string | null {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

const f3 = (x: number | null) => (x === null ? '-' : x.toFixed(3).replace(/^-(0\.0+)$/, '$1')) // so that floating-point residue does not print '-0.000'

/** Header + rows; the first column is left-aligned, the others right-aligned. */
function printTable(header: string[], body: string[][]): void {
  const widths = header.map((h, i) => Math.max(h.length, ...body.map(row => row[i]!.length)))
  const line = (cells: string[]) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join('  ')
  console.log(line(header))
  for (const row of body) console.log(line(row))
}

const ciText = (ci: [number, number] | null) => (ci ? `[${ci[0].toFixed(3)}, ${ci[1].toFixed(3)}]` : '-')
const pctText = (x: number | null) => (x === null ? '-' : (x * 100).toFixed(1))
const groupCells = (g: GroupStats) => [String(g.n), pctText(g.tp1Rate), f3(g.avgGross), f3(g.avgNet), ciText(g.ci95)]

export function printReport(signals: Signal[], all: boolean, days: number, feePct: number): void {
  const sent = signals.filter(s => s.sent)
  const unsent = signals.filter(s => !s.sent)
  console.log('\ntime (TRT)       symbol          tf   trigger   direction entry      SL         TP1        TP2        score sent        state      netR')
  for (const s of all ? signals : sent) {
    console.log([
      tr(s.ts), s.symbol.padEnd(15), s.tf.padEnd(4), s.trigger.padEnd(9), s.direction.padEnd(9),
      s.entry.toFixed(2).padEnd(10), s.sl.toFixed(2).padEnd(10), s.tp1.toFixed(2).padEnd(10), (s.tp2?.toFixed(2) ?? '-').padEnd(10),
      String(Math.round(s.score)).padEnd(5), (s.sent ? 'yes' : (s.primaryState ?? s.reasons[0] ?? '-')).padEnd(11),
      s.state.padEnd(10), s.rNet === null ? '-' : s.rNet.toFixed(2),
    ].join(' '))
  }
  const resolved = sent.filter(s => s.rNet !== null)
  console.log(`\ncandidates: ${signals.length}  sent: ${sent.length}  unsent: ${unsent.length}  (sent/day: ${(sent.length / days).toFixed(2)})`)
  console.log(`reasons for unsent: ${counts(unsent.map(s => s.primaryState ?? s.reasons[0] ?? 'unknown'))}`)
  console.log(`state distribution of sent: ${counts(sent.map(s => s.state))}`)
  console.log(`state distribution of all candidates: ${counts(signals.map(s => s.state))}`)
  console.log(`trigger distribution of sent: ${counts(sent.map(s => `${s.tf}/${s.trigger}`))}`)
  console.log(`average R (sent, resolved ${resolved.length}): gross ${avg(resolved.map(s => s.rGross!))}  net ${avg(resolved.map(s => s.rNet!))}`)
  const st = reportStats(signals)
  console.log(`hit rate: ${st.winRate === null ? '-' : `${(st.winRate * 100).toFixed(1)}%`}  avg win: ${f3(st.avgWin)}R  avg loss: ${f3(st.avgLoss)}R  expectancy: ${f3(st.expectancy)}R`)
  console.log(`total net R: ${f3(st.totalNet)}  excluding the best trade: ${f3(st.totalNetWithoutBest)}`)
  console.log(`average net R 95% confidence interval (bootstrap): ${st.ci95 ? `[${st.ci95[0].toFixed(3)}, ${st.ci95[1].toFixed(3)}]` : 'none (n < 2)'}`)
  console.log(`breakeven fee (one-way per trade): ${st.breakEvenFeePct === null ? 'none (gross mean ≤ 0 or a signal with zero risk)' : `${st.breakEvenFeePct.toFixed(4)}%`}`)
  console.log('\noutcomes by rejection reason (all candidates; each candidate once, by its first reason)')
  printTable(
    ['reason', 'candidates', 'resolved', 'TP1 %', 'avg gross R', 'avg net R', 'net 95% interval'],
    reasonBreakdown(signals).map(r => [r.key, String(r.n), String(r.resolved), pctText(r.tp1Rate), f3(r.avgGross), f3(r.avgNet), ciText(r.ci95)]),
  )
  console.log('note: no_target and data_gap candidates are never resolved (cannot be); the resolved column shows 0.')
  const groupHeader = ['n', 'TP1 %', 'avg gross R', 'avg net R', 'net 95% interval']
  console.log('\noutcomes by signal timeframe (resolved candidates only; "all" covers sent and unsent)')
  printTable(['tf / group', ...groupHeader], tfBreakdown(signals).flatMap(r => [[`${r.tf} all`, ...groupCells(r.all)], [`${r.tf} sent`, ...groupCells(r.sent)]]))
  console.log(`\noutcomes by net R planned to TP1 (all resolved candidates; planned = fee ${feePct}% per side)`)
  printTable(['planned net R', ...groupHeader], plannedRBreakdown(signals, feePct).map(r => [r.label, ...groupCells(r)]))
  console.log('\nminR simulation (approximate: overlap and duplicate rules are ignored; eligible = resolved and not no_target/sl_too_wide/data_gap/low_score)')
  printTable(['minR', 'n', 'n/day', ...groupHeader.slice(1)], minRSimulation(signals, feePct, days).map(r => {
    const [n, ...rest] = groupCells(r)
    return [r.minR.toFixed(1), n!, r.perDay.toFixed(2), ...rest]
  }))
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const days = numArg(args, '--days', 14)
  const warmDays = numArg(args, '--warm-days', 400) // nPOC looks back at most 365 days
  const endDaysAgo = numArg(args, '--end-days-ago', 0, true) // the last N days are left out (for settings trials)
  const overrides = setArg(args)
  const controlShift = controlShiftArg(args)
  const dbPath = process.env.DB_PATH ?? 'data/radar.db'
  const sourceDb = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rest = new OkxRest()
    const cached = kvGet<InstrumentInfo[]>(sourceDb, 'instruments') ?? []
    const symbols: InstrumentInfo[] = []
    for (const id of ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']) {
      symbols.push(cached.find(i => i.instId === id) ?? await fetchInstrument(rest, id))
    }
    const lasts = symbols.map(s => lastCandleTs(sourceDb, s.instId))
    const firsts = symbols.map(s => firstCandleTs(sourceDb, s.instId))
    if (lasts.includes(null) || firsts.includes(null)) throw new Error('no 1m candles in the source')
    const { fromTs, toTs, coveredDays } = replayWindow({ lasts: lasts as number[], firsts: firsts as number[], days, endDaysAgo })
    if (coveredDays < days) console.log(`warning: ${days} days requested, the source has ${coveredDays.toFixed(1)} days`)
    console.log(`source: ${dbPath} (read-only)  range: ${tr(fromTs)} → ${tr(toTs)} TRT  warm-up: ${warmDays} days${endDaysAgo > 0 ? `  excluding the last ${endDaysAgo} days` : ''}${overrides ? `  settings: ${Object.entries(overrides).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('/') : v}`).join(' ')}` : ''}${controlShift !== 0 ? `  CONTROL: levels shifted ×${(1 + controlShift).toFixed(4)}` : ''}`)

    const t0 = Date.now()
    const { signals, profiles1s, paramSettings } = await replaySignals({ sourceDb, symbols, fromTs, toTs, warmDays, rest, signalOverrides: overrides, controlShift })
    console.log(`replay took ${((Date.now() - t0) / 1000).toFixed(1)} s`)
    console.log(`1 s profiles: ${profiles1s} days (the rest 1m)`)
    printReport(signals, args.includes('--all'), coveredDays, loadPositionSettings(sourceDb).feePct)

    const st = reportStats(signals)
    const status = gitOut(['status', '--porcelain'])
    const entry: TrialEntry = {
      runAt: new Date().toISOString(), fromTs, toTs, days, endDaysAgo,
      commit: gitOut(['rev-parse', '--short', 'HEAD']), dirty: status === null ? null : status !== '',
      paramHash: paramHashOf(paramSettings), sent: signals.filter(s => s.sent).length, resolved: st.n,
      avgNet: st.n ? st.totalNet! / st.n : null, ci95: st.ci95, breakEvenFeePct: st.breakEvenFeePct,
      overrides: overrides ?? null, controlShift,
    }
    const { sameParams, total } = appendTrial(process.env.REPLAY_TRIALS_PATH ?? TRIALS_PATH_DEFAULT, entry)
    console.log(`trial: run ${sameParams} with these settings, ${total} in the log in total`)
  } finally {
    sourceDb.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
