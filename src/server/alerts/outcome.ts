import type { DatabaseSync } from 'node:sqlite'
import type { AlertOutcome, AlertPlan, LevelAlert } from '../../shared/alerts.ts'
import { MIN } from '../../shared/time.ts'
import type { Candle } from '../../shared/types.ts'
import type { Bus } from '../bus.ts'
import { getAlert, listOpenPlans, saveAlertOutcome } from '../db/alerts.ts'
import { getCandles } from '../db/candles.ts'
import { PLAN_R_SL, PLAN_R_TP } from './plan.ts'

type OpenPlan = Extract<AlertPlan, { skip: null }>

/** Mumun aralığı TP'ye ya da SL'ye ulaştı mı; ikisi birden → 'sl' (docs/alarm-ileri-test.md). */
export function planHit(plan: OpenPlan, bar: Pick<Candle, 'h' | 'l'>): 'tp' | 'sl' | null {
  const long = plan.dir === 'long'
  if (long ? bar.l <= plan.sl : bar.h >= plan.sl) return 'sl'
  if (long ? bar.h >= plan.tp : bar.l <= plan.tp) return 'tp'
  return null
}

/**
 * Açık alarm planlarını (plan var, sonuç yok) dokunan mumdan SONRAKİ 1m mumlarla sonuçlandırır; zaman sınırı yok.
 * Her kayıtlı mumda (canlı ya da geri doldurulan) o sembolün açık planlarına bakılır. Yakalama REST ile mum yazar ama
 * 'candle1m:stored' yayınlamaz, ayrıca yeniden başlatmada kapalıyken oluşan mumlar vardır: açılışta ve her 'catchup:done'da
 * açık planlar kayıtlı mumlardan baştan sona sırayla taranır. Net R = brüt R − ücret R.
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

  /** Kayıtlı mum, dokunan mumdan sonra gelen açık planları sonuçlandırabilir. */
  onStored(symbol: string, candle: Candle): void {
    for (const a of listOpenPlans(this.db, symbol, candle.ts)) this.apply(a, candle)
  }

  /** Tüm açık planlar, dokunan mumdan sonraki kayıtlı mumlarla sırayla. */
  sweep(): void {
    for (const a of listOpenPlans(this.db, null, Number.MAX_SAFE_INTEGER)) {
      for (const candle of getCandles(this.db, a.symbol, a.ts + MIN, Number.MAX_SAFE_INTEGER)) {
        if (this.apply(a, candle)) break
      }
    }
  }

  /** Mum planı sonuçlandırdıysa kaydeder, 'alert:resolved' yayınlar ve true döner. */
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
