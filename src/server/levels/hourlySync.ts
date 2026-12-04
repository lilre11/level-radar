import type { DatabaseSync } from 'node:sqlite'
import type { InstrumentInfo } from '../../shared/types.ts'
import { HOUR, MIN, tfStart } from '../../shared/time.ts'
import type { Bus } from '../bus.ts'
import { kvGet } from '../db/kv.ts'
import { syncHourly } from '../feeds/okx/hourly.ts'
import type { OkxRest } from '../feeds/okx/rest.ts'
import { deepReadyKey } from './deep.ts'
import type { LevelEngine } from './engine.ts'

/** Saat başından bu kadar sonra (OKX'in kapanan saati onaylaması için) saatlik tur başlar. */
export const HOURLY_DELAY_MIN = 2
/** Hazır olmayan bir sembolün turu başarısız ya da eksik bittiyse bu kadar dk sonra tek seferlik yeni tur. */
export const RETRY_MIN = 5
/** Hazır depoda bundan az eklenen mum (olağan saatlik tur) loglanmaz. */
const QUIET_ADDED = 24

interface Deps {
  db: DatabaseSync
  bus: Bus
  /** startApp'teki örnek: history-candles hız sınırı kovası diğer servislerle paylaşılır. */
  rest: OkxRest
  engine: LevelEngine
  instruments: InstrumentInfo[]
  now?: () => number
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * 1H mum deposunu OKX ile eşitler ve derin seviyeleri tazeler: her `catchup:done`'da ve her saat başından
 * HOURLY_DELAY_MIN dk sonra. Süren tur varken gelen tetik atılır (bir sonrakine kalır). Hazır olmayan bir sembolün
 * eşitlemesi hata verir ya da tamamlanmazsa RETRY_MIN dk sonra tek seferlik bir tur daha açılır.
 */
export class HourlySync {
  private readonly d: Deps
  private readonly now: () => number
  private unsub: (() => void) | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private current: Promise<void> | null = null
  private stopped = false

  constructor(d: Deps) {
    this.d = d
    this.now = d.now ?? Date.now
  }

  start(): void {
    this.unsub = this.d.bus.on('catchup:done', () => { this.trigger() })
    this.schedule()
  }

  stop(): void {
    this.stopped = true
    this.unsub?.()
    this.unsub = null
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  /** Sıradaki saat başı + HOURLY_DELAY_MIN dk anına zamanlayıcı kurar. */
  private schedule(): void {
    const now = this.now()
    let at = tfStart(now, '1h') + HOURLY_DELAY_MIN * MIN
    if (at <= now) at += HOUR
    this.timer = setTimeout(() => {
      this.timer = null
      this.trigger()
      this.schedule()
    }, at - now)
  }

  private trigger(): void {
    if (this.stopped || this.current !== null) return
    this.current = this.round().finally(() => { this.current = null })
  }

  /** Sembolleri sırayla eşitler, ardından derin seviyeleri tazeler. Bir sembolün hatası sonrakini durdurmaz. */
  private async round(): Promise<void> {
    let retry = false
    for (const { instId } of this.d.instruments) {
      if (this.stopped) return
      let r: { added: number; complete: boolean } | null = null
      try {
        r = await syncHourly(this.d.rest, this.d.db, instId, this.now(), () => this.stopped)
      } catch (err) {
        if (this.stopped) return
        console.error(`[derin] ${instId} 1H eşitleme başarısız, sonraki tetikte yeniden denenecek: ${errText(err)}`)
      }
      if (this.stopped) return // startApp.stop() DB'yi kapatır
      if (r?.complete !== true && kvGet<boolean>(this.d.db, deepReadyKey(instId)) !== true) retry = true
      if (r === null) continue
      if (r.added > 0 && (!r.complete || r.added > QUIET_ADDED)) {
        console.log(`[derin] ${instId} 1H: ${r.added} mum eklendi${r.complete ? '' : ' (geçmiş henüz tamamlanmadı)'}`)
      }
      try {
        this.d.engine.refreshDeep(instId)
      } catch (err) {
        console.error(`[derin] ${instId} derin seviyeler tazelenemedi: ${errText(err)}`)
      }
    }
    if (retry && !this.stopped && this.retryTimer === null) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null
        this.trigger()
      }, RETRY_MIN * MIN)
    }
  }
}
