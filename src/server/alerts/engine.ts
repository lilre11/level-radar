import type { DatabaseSync } from 'node:sqlite'
import type { LevelAlert } from '../../shared/alerts.ts'
import type { Candle, InstrumentInfo } from '../../shared/types.ts'
import { HOUR, MIN } from '../../shared/time.ts'
import type { Bus } from '../bus.ts'
import { getAlert, hasRecentAlert, insertAlert, zoneTouchHistory } from '../db/alerts.ts'
import { getCandles } from '../db/candles.ts'
import type { LevelEngine } from '../levels/engine.ts'
import { loadPositionSettings } from '../signals/settings.ts'
import { snapshotAt } from '../signals/snapshot.ts'
import { alertPlan } from './plan.ts'
import { ALERT_DEDUP_HOURS, TOUCH_WINDOW_HOURS, detectTouches, neighbourMids, touchPrice } from './touch.ts'

/** levelShift: only for the research replayer's control experiment (S12 shifted levels, see snapshotAt); not passed live, defaults to 0. */
interface Deps { db: DatabaseSync; bus: Bus; instruments: InstrumentInfo[]; levels: LevelEngine; levelShift?: number }

/**
 * Level touch alert: on every closed 1m candle, if one of the zones at the previous candle's close was touched
 * (zone score ≥ 1), stores an alert and emits 'alert:new'. Independent of the signal engine; a fixed trade plan
 * (or a no-trade reason) is written to the alert, see plan.ts; AlertOutcomeTracker resolves the open plans.
 * Backfilled (non-live) candles are stored too; only new ones go to Telegram (see TelegramNotifier).
 */
export class AlertEngine {
  private readonly db: DatabaseSync
  private readonly bus: Bus
  private readonly levels: LevelEngine
  private readonly levelShift: number
  private readonly instruments = new Map<string, InstrumentInfo>()
  private unsubs: Array<() => void> = []

  constructor(d: Deps) {
    this.db = d.db
    this.bus = d.bus
    this.levels = d.levels
    this.levelShift = d.levelShift ?? 0
    for (const inst of d.instruments) this.instruments.set(inst.instId, inst)
  }

  start(): void {
    this.stop()
    this.unsubs = [this.bus.on('candle1m:stored', ({ symbol, candle }) => this.onStored(symbol, candle))]
  }

  stop(): void {
    for (const u of this.unsubs) u()
    this.unsubs = []
  }

  /** Returns the new alerts (for tests); if the same candle is processed again the result is empty because of dedup. */
  onStored(symbol: string, candle: Candle): LevelAlert[] {
    const inst = this.instruments.get(symbol)
    if (!inst) return []
    // With no previous candle (gap) the direction is unknown: no alert. Zones are as of the previous candle's close (without this candle's level update).
    const prev = getCandles(this.db, symbol, candle.ts - MIN, candle.ts)[0]
    if (!prev) return []
    const snap = snapshotAt({
      db: this.db, symbol, inst, tracker: this.levels.trackerFor(symbol), deep: this.levels.deepFor(symbol), settings: this.levels.settings(),
      levelShift: this.levelShift,
    }, prev.ts, candle.ts)

    const out: LevelAlert[] = []
    for (const { zone, side } of detectTouches(prev.c, candle, snap.zones)) {
      // An alert just added for a previous zone on the same candle is also in the DB, so an overlapping neighbouring zone is rejected too (as is a zone sharing members, see hasRecentAlert).
      if (hasRecentAlert(this.db, symbol, side, zone.low, zone.high, zone.members.map(m => m.id), candle.ts - ALERT_DEDUP_HOURS * HOUR)) continue
      // Touch number and retest: computed before inserting (this alert is not counted); a neighbouring zone alert added earlier on the same candle is counted.
      const history = zoneTouchHistory(this.db, symbol, zone.low, zone.high, zone.members.map(m => m.id), candle.ts - TOUCH_WINDOW_HOURS * HOUR)
      const touchNo = history.count + 1
      const retest = history.lastSide !== null && history.lastSide !== side
      const { nextAbove, nextBelow } = neighbourMids(zone, snap.zones)
      const id = insertAlert(this.db, {
        ts: candle.ts, symbol, side, price: touchPrice(candle, side), zoneLow: zone.low, zoneHigh: zone.high,
        members: zone.members, nextAbove, nextBelow, sent: false, touchNo, retest,
        plan: alertPlan({
          side, retest, entry: candle.c, zoneLow: zone.low, zoneHigh: zone.high,
          staticZones: snap.staticZones, feePct: loadPositionSettings(this.db).feePct,
        }),
        outcome: null, telegramMsgId: null,
      })
      const alert = getAlert(this.db, id)!
      out.push(alert)
      this.bus.emit('alert:new', alert)
    }
    return out
  }
}
