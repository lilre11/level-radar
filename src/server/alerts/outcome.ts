import type { DatabaseSync } from 'node:sqlite'
import type { AlertOutcome, AlertPlan, LevelAlert } from '../../shared/alerts.ts'
import { MIN } from '../../shared/time.ts'
import type { Candle } from '../../shared/types.ts'
import type { Bus } from '../bus.ts'
import { getAlert, listOpenPlans, saveAlertOutcome } from '../db/alerts.ts'
import { getCandles } from '../db/candles.ts'
import { PLAN_R_SL, PLAN_R_TP } from './plan.ts'

type OpenPlan = Extract<AlertPlan, { skip: null }>

/** Whether the candle's range reached TP or SL; both at once → 'sl' (docs/alert-forward-test.md). */
export function planHit(plan: OpenPlan, bar: Pick<Candle, 'h' | 'l'>): 'tp' | 'sl' | null {
  const long = plan.dir === 'long'
  if (long ? bar.l <= plan.sl : bar.h >= plan.sl) return 'sl'
  if (long ? bar.h >= plan.tp : bar.l <= plan.tp) return 'tp'
  return null
}

/**
 * Resolves open alert plans (a plan exists, no outcome) with the 1m candles AFTER the touching candle; no time limit.
 * On every stored candle (live or backfilled) the open plans of that symbol are checked. Catch-up writes candles via REST but
 * does not emit 'candle1m:stored', and there are candles formed while the app was closed across restarts: at startup and on every
 * 'catchup:done' the open plans are scanned in order over the stored candles from the start. Net R = gross R − fee R.
 */
export class AlertOutcomeTracker {
  private readonly db: DatabaseSync
  private readonly bus: Bus
  private unsubs: Array<() => void> = []

  constructor(d: { db: DatabaseSync; bus: Bus }) {
    this.db = d.db
    this.bus = d.bus
  }

  start(): void {
    this.stop()
    this.unsubs = [
      this.bus.on('candle1m:stored', ({ symbol, candle }) => this.onStored(symbol, candle)),
      this.bus.on('catchup:done', () => this.sweep()),
    ]
    this.sweep()
  }

  stop(): void {
    for (const u of this.unsubs) u()
    this.unsubs = []
  }

  /** A stored candle can resolve open plans that come after the touching candle. */
  onStored(symbol: string, candle: Candle): void {
    for (const a of listOpenPlans(this.db, symbol, candle.ts)) this.apply(a, candle)
  }

  /** All open plans, in order with the stored candles after the touching candle. */
  sweep(): void {
    for (const a of listOpenPlans(this.db, null, Number.MAX_SAFE_INTEGER)) {
      for (const candle of getCandles(this.db, a.symbol, a.ts + MIN, Number.MAX_SAFE_INTEGER)) {
        if (this.apply(a, candle)) break
      }
    }
  }

  /** If the candle resolved the plan, saves it, emits 'alert:resolved' and returns true. */
  private apply(a: LevelAlert, candle: Candle): boolean {
    const plan = a.plan
    if (!plan || plan.skip !== null) return false
    const result = planHit(plan, candle)
    if (result === null) return false
    const outcome: AlertOutcome = { result, ts: candle.ts, rNet: (result === 'tp' ? PLAN_R_TP : PLAN_R_SL) - plan.feeR }
    if (!saveAlertOutcome(this.db, a.id, outcome)) return false
    this.bus.emit('alert:resolved', getAlert(this.db, a.id)!)
    return true
  }
}
