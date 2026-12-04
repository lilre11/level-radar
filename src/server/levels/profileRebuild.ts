import type { DatabaseSync } from 'node:sqlite'
import type { Candle, InstrumentInfo } from '../../shared/types.ts'
import { DAY, HOUR, MIN, tfStart } from '../../shared/time.ts'
import type { Bus } from '../bus.ts'
import { getCandles } from '../db/candles.ts'
import { countDailyProfilesBySource, listDaily1mProfiles } from '../db/levels.ts'
import type { OkxRest } from '../feeds/okx/rest.ts'
import { fetchSeconds } from '../feeds/okx/seconds.ts'
import { profileFromSeconds } from '../market/profile.ts'
import type { LevelEngine } from './engine.ts'

/** OKX 1 sn mumlarını ~3 ay saklar (spec §6.1); bundan eski günler hiç istenmez, 1m kalır. */
export const RETENTION_1S_DAYS = 80
/** Canlı gün kapanışından sonra bu kadar dakika beklenir: son saniyelerin OKX'te onaylanmasına zaman. */
export const DAY_CLOSE_DELAY_MIN = 5
/** Kapsama denetimi tutmayan sembol-gün bu süre yeniden denenmez. */
const RETRY_AFTER_MS = HOUR
/** 1 sn toplam hacmi, günün 1m toplam hacminin en az bu oranı olmalı (fazlası kabul). */
const MIN_VOL_RATIO = 0.99

export interface ProfileRebuildStatus { done: number; pending: number; running: boolean; lastError: string | null }

interface Deps {
  db: DatabaseSync
  bus: Bus
  /** startApp'teki örnek: history-candles hız sınırı kovası yakalama ile paylaşılır. */
  rest: OkxRest
  engine: LevelEngine
  instruments: InstrumentInfo[]
  now?: () => number
}

class Stopped extends Error {}

const day = (ts: number) => new Date(ts).toISOString().slice(0, 10)
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))
const sumVol = (cs: Candle[]) => cs.reduce((s, k) => s + k.volCoin, 0)

/**
 * Kapanmış UTC günlerinin günlük profilini OKX 1 sn mumlarından yeniden kurar (kullanıcı kararı 2026-12-04).
 * Arka planda, sıralı, en yeni gün önce; bir sembol-günün tüm saniyeleri alındıktan sonra tek senkron blokta yazılır.
 */
export class ProfileRebuilder {
  private readonly d: Deps
  private readonly now: () => number
  private readonly retryAfter = new Map<string, number>()
  private unsubs: Array<() => void> = []
  private current: Promise<void> | null = null
  private again = false
  private stopped = false
  private lastError: string | null = null

  constructor(d: Deps) {
    this.d = d
    this.now = d.now ?? Date.now
  }

  start(): void {
    this.unsubs = [
      this.d.bus.on('catchup:done', () => { void this.trigger() }),
      this.d.bus.on('candle1m:stored', ({ candle, live }) => {
        if (live && candle.ts === tfStart(candle.ts, '1d') + DAY_CLOSE_DELAY_MIN * MIN) void this.trigger()
      }),
    ]
  }

  stop(): void {
    this.stopped = true
    for (const u of this.unsubs) u()
    this.unsubs = []
  }

  /** Tek uçuş: tur sürüyorsa bir tur daha işaretlenir ve süren sözü döner. Söz hiç reddedilmez. */
  trigger(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    this.again = true
    this.current ??= this.loop()
    return this.current
  }

  status(): ProfileRebuildStatus {
    const { since, until } = this.window()
    const n = countDailyProfilesBySource(this.d.db, since, until)
    return { done: n['1s'] ?? 0, pending: n['1m'] ?? 0, running: this.current !== null, lastError: this.lastError }
  }

  /**
   * Aday günler: [en eski, en yeni] oturum başlangıcı. Gün, kapanışından DAY_CLOSE_DELAY_MIN dakika sonra uygun olur:
   * gece yarısından hemen sonraki bir catchup:done günü erken (son saniyeler onaylanmadan) denemez; denese kapsama
   * tutmaz ve 1 saatlik bekleme 00:05 tetiğini de boşa çıkarırdı.
   */
  private window(): { since: number; until: number } {
    const now = this.now()
    const maxAge = this.d.engine.settings().npoc.maxAgeDays.D
    return {
      since: Math.max(now - maxAge * DAY, now - RETENTION_1S_DAYS * DAY),
      until: now - DAY - DAY_CLOSE_DELAY_MIN * MIN,
    }
  }

  /** Sıradaki sembol-gün: en yeni gün, aynı günde instruments sırası; 1 sa beklemedekiler atlanır. */
  private next(): { symbol: string; sessionStart: number; rowSize: number; poc: number } | undefined {
    const { since, until } = this.window()
    const now = this.now()
    const order = new Map(this.d.instruments.map((inst, i) => [inst.instId, i]))
    return listDaily1mProfiles(this.d.db, since, until)
      .filter(r => order.has(r.symbol) && now >= (this.retryAfter.get(`${r.symbol}:${r.sessionStart}`) ?? 0))
      .sort((a, b) => b.sessionStart - a.sessionStart || order.get(a.symbol)! - order.get(b.symbol)!)[0]
  }

  private async loop(): Promise<void> {
    try {
      while (this.again && !this.stopped) {
        this.again = false
        await this.round()
      }
    } catch (err) {
      if (this.stopped) return // durdurulmuş turun hatası günlüğe yazılmaz
      this.lastError = errText(err)
      console.error(`[profil] 1 sn profil yeniden kurulumu durdu: ${this.lastError}`)
      // OKX büyük olasılıkla erişilemez: tur biter, satırlar değişmez; sonraki tetik yeniden dener.
    } finally {
      this.current = null // son `again` denetimiyle aynı adımda: araya giren trigger yeni tur başlatır
    }
  }

  /**
   * Her sembol-günden sonra liste yeniden okunur: uzun bir tur (ör. ilk 30 günlük kurulum) sürerken kapanan yeni gün
   * sıranın başına geçer. Biten gün '1s' olur, kapsaması tutmayan 1 sa beklemeye girer → döngü sonlanır.
   */
  private async round(): Promise<void> {
    for (;;) {
      if (this.stopped) return
      const row = this.next()
      if (row === undefined) return
      const key = `${row.symbol}:${row.sessionStart}`
      const start = row.sessionStart
      const end = start + DAY
      let seconds: Candle[]
      try {
        seconds = await fetchSeconds(this.d.rest, row.symbol, start, end, () => { if (this.stopped) throw new Stopped() })
      } catch (err) {
        if (this.stopped) return
        throw err
      }
      if (this.stopped) return // startApp.stop() DB'yi kapatır

      // Buradan sonrası tek senkron blok: canlı onForming araya giremez.
      const minuteVol = sumVol(getCandles(this.d.db, row.symbol, start, end))
      const prof = profileFromSeconds(seconds, row.rowSize)
      const miss = seconds.length === 0 ? 'saniye yok'
        : seconds[0]!.ts >= start + MIN ? 'ilk dakika eksik'
          : seconds.at(-1)!.ts < end - MIN ? 'son dakika eksik'
            : sumVol(seconds) < MIN_VOL_RATIO * minuteVol ? `hacim ${(sumVol(seconds) / minuteVol).toFixed(4)} × 1m`
              : prof === null ? 'profil kurulamadı'
                : null
      if (miss !== null || prof === null) {
        console.warn(`[profil] ${row.symbol} ${day(start)} 1 sn kapsaması eksik (${miss}); 1m kalıyor, 1 sa sonra yeniden denenecek`)
        this.retryAfter.set(key, this.now() + RETRY_AFTER_MS)
        continue
      }
      this.d.engine.trackerFor(row.symbol).applySecondsProfile(start, prof)
      this.d.engine.recompute(row.symbol)
      this.retryAfter.delete(key)
      this.lastError = null
      console.log(`[profil] ${row.symbol} ${day(start)} 1 sn: POC ${row.poc} → ${prof.poc} (${Math.round(Math.abs(prof.poc - row.poc) / row.rowSize)} satır)`)
    }
  }
}
