import type { DatabaseSync } from 'node:sqlite'
import type { Candle, InstrumentInfo, Level } from '../../shared/types.ts'
import type { Reason, Signal, SignalTf, Trigger } from '../../shared/signals.ts'
import { HOUR, MIN, tfStart } from '../../shared/time.ts'
import type { Bus } from '../bus.ts'
import { findMissingMinutes, lastCandleTs } from '../db/candles.ts'
import { findSentByMember, getSignal, insertSignal } from '../db/signals.ts'
import { queryTfCandles } from '../db/tf.ts'
import { zoneTolerance } from '../levels/confluence.ts'
import type { LevelEngine, LevelSettings } from '../levels/engine.ts'
import { atrWilder } from '../market/indicators.ts'
import { breakoutStep } from './breakout.ts'
import type { BreakoutBook } from './breakout.ts'
import { gte } from './num.ts'
import { applyStops, netR, primaryState, resolveConflicts, rMultiple, selectTargets } from './plan.ts'
import { scoreParts, totalScore } from './score.ts'
import { currentParamVersion, loadPositionSettings, loadSignalSettings } from './settings.ts'
import type { SignalSettings } from './settings.ts'
import { snapshotAt } from './snapshot.ts'
import type { Snapshot } from './snapshot.ts'
import { crtHit, crtStep, detectReaction } from './triggers.ts'
import type { CrtState, TriggerHit } from './triggers.ts'

const TF_MS: Record<SignalTf, number> = { '1m': MIN, '5m': 5 * MIN, '15m': 15 * MIN, '1h': HOUR, '4h': 4 * HOUR }
const TF_ORDER: SignalTf[] = ['1m', '5m', '15m', '1h', '4h']
const TRIGGER_TEXT: Record<Trigger, string> = { reaction: 'reaction', crt: 'CRT', breakout: 'breakout' }
const LIVE_MAX_DELAY_MS = 60_000
const ATR_BARS = 100 // including the trigger
const WARM_BARS = 200
const DROPPED: Reason[] = ['data_gap', 'no_target', 'sl_too_wide']

/** Symbol × timeframe state. lastOpen: open of the last processed candle. The breakout book is in memory only (P2-K4). */
interface TfState { lastOpen: number; crt: CrtState; book: BreakoutBook }

type Draft = Omit<Signal, 'id'>

interface BarCtx {
  symbol: string
  tf: SignalTf
  end: number
  bars: Candle[] // the last ATR_BARS candles, the last one is the trigger
  snap: Snapshot
  atr: number
  tolTf: number
  gap: boolean
  ss: SignalSettings
  feePct: number // fee % per side; the minR filter is applied to net R
}

/** levelShift: only for the replay's control run (see snapshotAt); not passed live. */
interface Deps { db: DatabaseSync; bus: Bus; instruments: InstrumentInfo[]; levels: LevelEngine; now?: () => number; levelShift?: number }

/** Reaction and breakout run on `timeframes`, CRT on `crtTimeframes`; timeframes of disabled triggers are not evaluated. */
const reactionOn = (ss: SignalSettings, tf: SignalTf): boolean => ss.triggers.includes('reaction') && ss.timeframes.includes(tf)
const breakoutOn = (ss: SignalSettings, tf: SignalTf): boolean => ss.triggers.includes('breakout') && ss.timeframes.includes(tf)
const crtOn = (ss: SignalSettings, tf: SignalTf): boolean => ss.triggers.includes('crt') && ss.crtTimeframes.includes(tf)

const allTfs = (ss: SignalSettings): SignalTf[] =>
  TF_ORDER.filter(tf => reactionOn(ss, tf) || breakoutOn(ss, tf) || crtOn(ss, tf))

/** Spec §10: evaluates triggers at timeframe closes, stores every candidate and emits 'signal:new'. */
export class SignalEngine {
  private readonly db: DatabaseSync
  private readonly bus: Bus
  private readonly levels: LevelEngine
  private readonly now: () => number
  private readonly levelShift: number
  private readonly instruments = new Map<string, InstrumentInfo>()
  private readonly states = new Map<string, TfState>()
  private unsubs: Array<() => void> = []

  constructor(d: Deps) {
    this.db = d.db
    this.bus = d.bus
    this.levels = d.levels
    this.now = d.now ?? Date.now
    this.levelShift = d.levelShift ?? 0
    for (const inst of d.instruments) this.instruments.set(inst.instId, inst)
  }

  /** For every symbol × timeframe, builds the CRT mother candle up to the last closed candles; produces no signals, breakout books are empty. */
  warmUp(): void {
    const ss = loadSignalSettings(this.db)
    for (const symbol of this.instruments.keys()) {
      const last = lastCandleTs(this.db, symbol)
      if (last === null) continue
      for (const tf of allTfs(ss)) {
        // end of the last closed timeframe candle (same criterion as isBucketComplete)
        const boundary = tfStart(last + MIN, tf)
        this.states.set(`${symbol}|${tf}`, this.rebuild(symbol, tf, boundary, crtOn(ss, tf)))
      }
    }
  }

  start(): void {
    this.stop()
    this.unsubs = [
      this.bus.on('candle1m:stored', ({ symbol, candle, live }) => this.onStored(symbol, candle, live)),
    ]
  }

  stop(): void {
    for (const u of this.unsubs) u()
    this.unsubs = []
  }

  private onStored(symbol: string, candle: Candle, live: boolean): void {
    const inst = this.instruments.get(symbol)
    if (!inst) return
    const end = candle.ts + MIN
    const ss = loadSignalSettings(this.db)
    const closing = allTfs(ss).filter(tf => tfStart(end, tf) === end)
    if (closing.length === 0) return
    // Liveness: REST/reconnect candles and delayed closes only advance the state.
    const fresh = live && this.now() - end <= LIVE_MAX_DELAY_MS
    const ls = this.levels.settings()

    const drafts: Draft[] = []
    for (const tf of closing) drafts.push(...this.evaluate(symbol, inst, tf, end, ss, ls, fresh))
    if (drafts.length === 0) return

    const paramVersion = currentParamVersion(this.db, ls, ss, this.now())
    for (const d of this.finalize(drafts, symbol, end, ss)) {
      const s = { ...d, paramVersion }
      const id = insertSignal(this.db, s)
      this.bus.emit('signal:new', getSignal(this.db, id)!)
    }
  }

  /** Processes a timeframe candle exactly once: advances the CRT/breakout state; returns draft candidates if `fresh`. */
  private evaluate(
    symbol: string, inst: InstrumentInfo, tf: SignalTf, end: number, ss: SignalSettings, ls: LevelSettings, fresh: boolean,
  ): Draft[] {
    const tfMs = TF_MS[tf]
    const openTs = end - tfMs
    const key = `${symbol}|${tf}`
    const prev = this.states.get(key)
    if (prev && openTs <= prev.lastOpen) return []
    const bars = queryTfCandles(this.db, symbol, tf, end - ATR_BARS * tfMs, end)
    const bar = bars.at(-1)
    if (!bar || bar.ts !== openTs) return []
    const withCrt = crtOn(ss, tf)
    // Discontinuity (the first candle, or a range filled by REST without events being emitted): CRT is rebuilt from history, setups are dropped.
    const base = !prev || openTs !== prev.lastOpen + tfMs ? this.rebuild(symbol, tf, openTs, withCrt) : prev
    let { crt, book } = base

    const atr = atrWilder(bars, 14)
    const tolTf = zoneTolerance(bar.c, atr, ls.confluencePct, ls.atrMult)
    const snap = snapshotAt({
      db: this.db, symbol, inst, tracker: this.levels.trackerFor(symbol), deep: this.levels.deepFor(symbol), settings: ls, levelShift: this.levelShift,
    }, openTs, end)

    const hits: TriggerHit[] = []
    if (reactionOn(ss, tf)) hits.push(...detectReaction(bar, snap.zones, tolTf))
    if (withCrt) {
      const r = crtStep(crt, bar)
      crt = r.state
      const h = r.sweep ? crtHit(r.sweep, bar, snap.zones, tolTf) : null
      if (h) hits.push(h)
    }
    if (breakoutOn(ss, tf)) {
      // spec §10.2(c): excluding VWAP members
      const r = breakoutStep(book, bar, snap.staticZones, tolTf)
      book = r.book
      hits.push(...r.hits)
    }
    // The state is written only if the snapshot/CRT/breakout steps succeeded; an error makes the next candle discontinuous.
    this.states.set(key, { lastOpen: openTs, crt, book })

    if (!fresh || atr === null || hits.length === 0) return []
    // A missing 1m row is invisible in the aggregated candle (takerCoverage stays 1): checked before scoring.
    const gap = findMissingMinutes(this.db, symbol, openTs, end).length > 0
    const ctx: BarCtx = { symbol, tf, end, bars, snap, atr, tolTf, gap, ss, feePct: loadPositionSettings(this.db).feePct }
    return hits.map(h => this.draft(ctx, h))
  }

  private rebuild(symbol: string, tf: SignalTf, openTs: number, withCrt: boolean): TfState {
    const tfMs = TF_MS[tf]
    let crt: CrtState = { mother: null }
    if (withCrt) {
      for (const b of queryTfCandles(this.db, symbol, tf, openTs - WARM_BARS * tfMs, openTs)) crt = crtStep(crt, b).state
    }
    return { lastOpen: openTs - tfMs, crt, book: { setups: [], barIdx: 0 } }
  }

  /** Target, stop, R filter and score; conflict/duplicate/low score are handled in finalize. */
  private draft(c: BarCtx, hit: TriggerHit): Draft {
    // For breakouts hit.zone carries the members frozen at the breakout candle (no lookup in the snapshot).
    const zone = hit.zone
    const zoneIds = new Set(zone.members.map(m => m.id))
    const long = hit.direction === 'long'
    const bar = c.bars.at(-1)!

    const targets = selectTargets(hit, c.snap.zones, c.tolTf)
    const stop = applyStops(hit, c.atr, c.ss.bufferAtr, c.ss.minSlAtr, c.ss.maxSlPct)
    // sl_too_wide: the real buffered stop is stored (for outcome tracking)
    const sl = 'sl' in stop ? stop.sl : hit.slBase + (long ? -1 : 1) * c.ss.bufferAtr * c.atr
    // no_target: tp1 placeholder = entry (NOT NULL column); outcome tracking cannot meaningfully resolve these candidates
    const tp1 = targets?.tp1 ?? hit.entry
    const tp2 = targets?.tp2 ?? null

    const reasons: Reason[] = []
    let parts: Signal['scoreParts'] = []
    if (c.gap) {
      reasons.push('data_gap') // processing stops: no score, filter, conflict or duplicate check
    } else {
      if (!targets) reasons.push('no_target')
      if (!('sl' in stop)) reasons.push('sl_too_wide')
      // The minR filter is applied to NET R: the round-trip fee is deducted from the gross R to TP1 (netR, plan.ts)
      if (targets && 'sl' in stop) {
        const netTp1 = netR(rMultiple(hit.direction, hit.entry, sl, tp1), hit.entry, sl, c.feePct)
        if (!gte(netTp1, c.ss.minR)) reasons.push('filtered')
      }
      parts = scoreParts({
        db: this.db, symbol: c.symbol, tf: c.tf, trigger: hit.trigger, direction: hit.direction, zone,
        bar, prevBars: c.bars.slice(0, -1), closeTs: c.end,
      })
    }

    // levels_snapshot: members of the trigger zone + members of the target zones (CRT targets are not zones)
    const snapshot = new Map<string, Level>(zone.members.map(m => [m.id, m]))
    if (targets && !hit.targetsOverride) {
      const tps = [targets.tp1, targets.tp2]
      for (const z of c.snap.zones) {
        if (z.members.some(m => zoneIds.has(m.id)) || !tps.includes(long ? z.low : z.high)) continue
        for (const m of z.members) snapshot.set(m.id, m)
      }
    }

    return {
      ts: c.end, symbol: c.symbol, tf: c.tf, trigger: hit.trigger, direction: hit.direction,
      entry: hit.entry, sl, tp1, tp2, score: totalScore(parts), scoreParts: parts,
      zoneMembers: [...zoneIds], families: [...new Set(zone.members.map(m => m.family))],
      levelsSnapshot: [...snapshot.values()], notes: hit.note ? [hit.note] : [],
      paramVersion: 0, sent: false, reasons, primaryState: null,
      state: 'open', tp1Hit: false, rGross: null, rNet: null, mfeR: 0, maeR: 0, resolvedAt: null,
      lastCheckedTs: c.end - MIN, // last scanned 1m candle = the last minute of the trigger candle; scanning starts from c.end
      userAction: null, telegramMsgId: null,
    }
  }

  /** Spec §10.4: conflict (non-dropped candidates only), duplicate, low score; sent = no reasons. */
  private finalize(drafts: Draft[], symbol: string, end: number, ss: SignalSettings): Draft[] {
    // A dropped candidate (data_gap/no_target/sl_too_wide) is stored with its own reasons; it cannot suppress a tradable candidate.
    const live = drafts.filter(d => !d.reasons.some(r => DROPPED.includes(r)))
    const { keep, conflict, superseded } = resolveConflicts(live)
    const winners = [...keep, ...conflict]
    for (const i of conflict) live[i]!.reasons.push('conflict')
    for (const i of superseded) {
      const lost = live[i]!
      const win = live[winners.find(w => live[w]!.direction === lost.direction)!]!
      const note = `also on ${lost.tf} (${TRIGGER_TEXT[lost.trigger]})`
      if (!win.notes.includes(note)) win.notes.push(note)
    }
    const dropped = new Set(superseded.map(i => live[i]!))

    const out: Draft[] = []
    for (const d of drafts) {
      if (dropped.has(d)) continue
      if (!d.reasons.includes('data_gap')) {
        const since = end - ss.dedupHours * HOUR
        if (findSentByMember(this.db, symbol, d.direction, d.zoneMembers, since).length > 0) d.reasons.push('dedup')
        if (d.score < ss.minScore) d.reasons.push('low_score')
      }
      d.primaryState = primaryState(d.reasons)
      d.sent = d.reasons.length === 0
      out.push(d)
    }
    return out
  }
}
