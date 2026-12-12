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

/** levelShift: yalnızca araştırma oynatıcısının kontrol denemesi (S12 kaydırılmış seviyeler, bkz. snapshotAt); canlıda verilmez, varsayılan 0. */
interface Deps { db: DatabaseSync; bus: Bus; instruments: InstrumentInfo[]; levels: LevelEngine; levelShift?: number }

/**
 * Seviye dokunma alarmı: her kapanmış 1m mumda, önceki mumun kapanışındaki bölgelerden birine dokunulduysa
 * (bölge puanı ≥ 1) bir alarm saklar ve 'alert:new' yayınlar. Sinyal motorundan bağımsızdır; alarma sabit bir işlem planı
 * (ya da işlem yok nedeni) yazılır, bkz. plan.ts; açık planları AlertOutcomeTracker sonuçlandırır.
 * Geri doldurulan (canlı olmayan) mumlar da saklanır; Telegram'a yalnızca yeni olanlar gider (bkz. TelegramNotifier).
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

  /** Yeni alarmları döndürür (testler için); aynı mum yeniden işlenirse dedup yüzünden boş döner. */
  onStored(symbol: string, candle: Candle): LevelAlert[] {
    const inst = this.instruments.get(symbol)
    if (!inst) return []
    // Önceki mum yoksa (boşluk) yön bilinmez: alarm yok. Bölgeler önceki mumun kapanışındaki hâliyle (bu mumun seviye güncellemesi yok).
    const prev = getCandles(this.db, symbol, candle.ts - MIN, candle.ts)[0]
    if (!prev) return []
    const snap = snapshotAt({
      db: this.db, symbol, inst, tracker: this.levels.trackerFor(symbol), deep: this.levels.deepFor(symbol), settings: this.levels.settings(),
      levelShift: this.levelShift,
    }, prev.ts, candle.ts)

    const out: LevelAlert[] = []
    for (const { zone, side } of detectTouches(prev.c, candle, snap.zones)) {
      // Aynı mumda önceki bölge için az önce eklenen alarm da DB'de olduğundan kesişen komşu bölge de elenir (üye paylaşan bölge de, bkz. hasRecentAlert).
      if (hasRecentAlert(this.db, symbol, side, zone.low, zone.high, zone.members.map(m => m.id), candle.ts - ALERT_DEDUP_HOURS * HOUR)) continue
      // Dokunma numarası ve retest: eklemeden önce hesaplanır (bu alarm sayılmaz); aynı mumda daha önce eklenen komşu bölge alarmı sayılır.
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
