import type { DatabaseSync } from 'node:sqlite'
import type { InstrumentInfo } from '../../shared/types.ts'
import { HOUR, MIN, tfStart } from '../../shared/time.ts'
import type { Bus } from '../bus.ts'
import { syncHourly } from '../feeds/okx/hourly.ts'
import type { OkxRest } from '../feeds/okx/rest.ts'
import type { LevelEngine } from './engine.ts'

/** Saat başından bu kadar sonra (OKX'in kapanan saati onaylaması için) saatlik tur başlar. */
export const HOURLY_DELAY_MIN = 2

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
 * HOURLY_DELAY_MIN dk sonra. Süren tur varken gelen tetik atılır (bir sonrakine kalır).
 */
export class HourlySync {
  private readonly d: Deps
  private readonly now: () => number
  private unsub: (() => void) | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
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
    for (const { instId } of this.d.instruments) {
      if (this.stopped) return
      try {
        const r = await syncHourly(this.d.rest, this.d.db, instId, this.now(), () => this.stopped)
        if (this.stopped) return // startApp.stop() DB'yi kapatır
        this.d.engine.refreshDeep(instId)
        if (r.added > 0) console.log(`[derin] ${instId} 1H: ${r.added} mum eklendi${r.complete ? '' : ' (geçmiş henüz tamamlanmadı)'}`)
      } catch (err) {
        if (this.stopped) return
        console.error(`[derin] ${instId} 1H eşitleme başarısız, sonraki tetikte yeniden denenecek: ${errText(err)}`)
      }
    }
  }
}
