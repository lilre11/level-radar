import type { DatabaseSync } from 'node:sqlite'
import type { InstrumentInfo, Level, LevelFamily, LevelKind, LevelsPayload } from '../../shared/types.ts'
import { MIN, tfStart } from '../../shared/time.ts'
import type { Bus } from '../bus.ts'
import { getCandles, lastCandleTs } from '../db/candles.ts'
import { kvGet } from '../db/kv.ts'
import { atr1hAt, composeLevels } from './compose.ts'
import { buildZones, zoneTolerance } from './confluence.ts'
import { DeepTracker } from './deep.ts'
import { NpocTracker } from './npoc.ts'
import type { NpocLimits } from './npoc.ts'

export interface LevelSettings {
  sources: Record<LevelFamily, boolean>
  npoc: NpocLimits
  /** Derin seviyeler (eski ay/yıl uçları, eski ve yıllık nPOC, geçen yıl VA) için fiyata en çok uzaklık, %. */
  deep: { maxDistancePct: number }
  confluencePct: number
  atrMult: number
}

export const DEFAULT_LEVEL_SETTINGS: LevelSettings = {
  sources: { daily: true, weekly: true, monthly: true, npoc: true, vwap: true, va: true, manual: true },
  npoc: { maxDistancePct: 8, maxAgeDays: { D: 30, W: 182, M: 365 } },
  deep: { maxDistancePct: 15 },
  confluencePct: 0.0015,
  atrMult: 0.25,
}

const NPOC_KIND = { D: 'NPOC_D', W: 'NPOC_W', M: 'NPOC_M' } as const satisfies Record<string, LevelKind>
const NPOC_LABEL = { D: 'nPOC-G', W: 'nPOC-H', M: 'nPOC-A' } as const

interface Deps {
  db: DatabaseSync
  bus: Bus
  instruments: InstrumentInfo[]
  now?: () => number
}

/** Tüm seviyeleri derler, confluence bölgelerine toplar, 1m mumlarla güncel tutar ve dokunuşları yayınlar. */
export class LevelEngine {
  private readonly db: DatabaseSync
  private readonly bus: Bus
  private readonly now: () => number
  private readonly trackers = new Map<string, NpocTracker>()
  private readonly deeps = new Map<string, DeepTracker>()
  private readonly payloads = new Map<string, LevelsPayload>()
  private readonly tickerPrice = new Map<string, number>()
  private readonly touched = new Map<string, { ts: number; ids: Set<string> }>()
  private unsubs: Array<() => void> = []

  constructor(d: Deps) {
    this.db = d.db
    this.bus = d.bus
    this.now = d.now ?? Date.now
    for (const inst of d.instruments) {
      this.trackers.set(inst.instId, new NpocTracker(d.db, inst))
      this.deeps.set(inst.instId, new DeepTracker(d.db, inst))
    }
  }

  /** Her yakalamadan sonra çağrılır: profiller ve derin seviyeler kurulur, kapalıyken gelen dokunuşlar işlenir. */
  init(): void {
    const limits = this.settings().npoc
    for (const [symbol, tracker] of this.trackers) {
      tracker.ensureProfiles(this.now(), limits)
      try {
        this.deepFor(symbol).ensure(this.now(), limits)
      } catch (err) {
        // Derin seviyeler motoru ve sinyalleri bekletmez; sonraki HourlySync turu yeniden dener.
        console.error(`[derin] ${symbol} derin seviyeler kurulamadı: ${err instanceof Error ? err.message : String(err)}`)
      }
      this.recompute(symbol)
    }
  }

  start(): void {
    this.stop()
    this.unsubs = [
      this.bus.on('ticker', t => { this.tickerPrice.set(t.symbol, t.last) }),
      this.bus.on('candle1m:stored', ({ symbol, candle }) => {
        const tracker = this.trackers.get(symbol)
        if (!tracker) return
        // Gün (dolayısıyla hafta/ay) sınırı: yeni oturumun profilleri hemen kurulsun.
        const end = candle.ts + MIN
        if (tfStart(end, '1d') === end) tracker.ensureProfiles(this.now(), this.settings().npoc)
        this.deepFor(symbol).onCandle(candle.h, candle.l, candle.ts)
        tracker.onStored(candle.h, candle.l, candle.ts)
        this.recompute(symbol)
      }),
      this.bus.on('candle1m:forming', ({ symbol, candle }) => this.onForming(symbol, candle)),
    ]
  }

  stop(): void {
    for (const u of this.unsubs) u()
    this.unsubs = []
  }

  recompute(symbol: string): void {
    const payload = this.compute(symbol)
    this.payloads.set(symbol, payload)
    this.bus.emit('levels:update', payload)
  }

  trackerFor(symbol: string): NpocTracker {
    const t = this.trackers.get(symbol)
    if (!t) throw new Error(`Bilinmeyen sembol: ${symbol}`)
    return t
  }

  deepFor(symbol: string): DeepTracker {
    const t = this.deeps.get(symbol)
    if (!t) throw new Error(`Bilinmeyen sembol: ${symbol}`)
    return t
  }

  /** Derin seviyeleri yeniden kurar/denetler (ör. 1H deposu güncellenince) ve yükü yeniden hesaplar. */
  refreshDeep(symbol: string): void {
    this.deepFor(symbol).ensure(this.now(), this.settings().npoc)
    this.recompute(symbol)
  }

  get(symbol: string): LevelsPayload {
    return this.payloads.get(symbol) ?? this.compute(symbol)
  }

  /** Kayıtlı ayar varsayılanla birleşir: eski kayıtta olmayan alanlar (ör. deep) varsayılandan gelir. */
  settings(): LevelSettings {
    const saved = kvGet<Partial<LevelSettings>>(this.db, 'levelSettings')
    if (!saved) return DEFAULT_LEVEL_SETTINGS
    return { ...DEFAULT_LEVEL_SETTINGS, ...saved, deep: { ...DEFAULT_LEVEL_SETTINGS.deep, ...saved.deep } }
  }

  private lastClose(symbol: string): number | null {
    const ts = lastCandleTs(this.db, symbol)
    if (ts === null) return null
    return getCandles(this.db, symbol, ts, ts + MIN)[0]?.c ?? null
  }

  private compute(symbol: string): LevelsPayload {
    const tracker = this.trackers.get(symbol)
    const deep = this.deeps.get(symbol)
    if (!tracker || !deep) return { symbol, levels: [], zones: [], tol: 0, price: null }
    const s = this.settings()
    const now = this.now()
    const lastTs = lastCandleTs(this.db, symbol)
    const price = this.tickerPrice.get(symbol) ?? this.lastClose(symbol)

    // Derin seviyeler nPOC listesiyle birlikte verilir; aile süzgeci composeLevels'ta onları da kapsar.
    const extra = price !== null ? [...tracker.npocLevels(price, now, s.npoc), ...deep.levelsAt(price, now, s, true)] : []
    const levels = composeLevels({ db: this.db, symbol, tracker, settings: s }, now, extra, now + MIN)

    const refPrice = price ?? 0
    const atr = lastTs !== null ? atr1hAt(this.db, symbol, lastTs) : null
    const tol = zoneTolerance(refPrice, atr, s.confluencePct, s.atrMult)
    return { symbol, levels, zones: buildZones(levels, tol), tol, price }
  }

  private onForming(symbol: string, candle: { ts: number; h: number; l: number; c: number }): void {
    const tracker = this.trackers.get(symbol)
    if (!tracker) return
    const s = this.settings()
    let mem = this.touched.get(symbol)
    if (!mem || mem.ts !== candle.ts) this.touched.set(symbol, (mem = { ts: candle.ts, ids: new Set() }))

    const candidates: Level[] = [...this.get(symbol).levels]
    // Derin uç/Y satırları önce işaretlenir; yükteki derin seviyelerin olayı aşağıdaki döngüden çıkar.
    this.deepFor(symbol).onCandle(candle.h, candle.l, candle.ts)
    for (const p of tracker.onForming(candle.h, candle.l, candle.ts)) {
      candidates.push({
        id: `${NPOC_KIND[p.session]}:${p.sessionStart}`, symbol, kind: NPOC_KIND[p.session], family: 'npoc',
        price: p.poc, label: NPOC_LABEL[p.session],
      })
    }
    for (const level of candidates) {
      if (!s.sources[level.family] || mem.ids.has(level.id)) continue
      if (candle.l <= level.price && level.price <= candle.h) {
        mem.ids.add(level.id)
        this.bus.emit('level:touch', { symbol, level, ts: candle.ts, price: candle.c })
      }
    }
  }
}
