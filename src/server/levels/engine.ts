import type { DatabaseSync } from 'node:sqlite'
import type { InstrumentInfo, Level, LevelFamily, LevelKind, LevelsPayload } from '../../shared/types.ts'
import { HOUR, MIN, tfStart } from '../../shared/time.ts'
import type { Bus } from '../bus.ts'
import { getCandles, lastCandleTs } from '../db/candles.ts'
import { kvGet } from '../db/kv.ts'
import { listManualLevels } from '../db/levels.ts'
import { ohlcRange, queryTfCandles } from '../db/tf.ts'
import { isBucketComplete } from '../market/aggregate.ts'
import { atrWilder } from '../market/indicators.ts'
import { vwapSince } from '../market/vwap.ts'
import { buildZones, zoneTolerance } from './confluence.ts'
import { NpocTracker } from './npoc.ts'
import type { NpocLimits } from './npoc.ts'
import { computeStaticLevels } from './sources.ts'

export interface LevelSettings {
  sources: Record<LevelFamily, boolean>
  npoc: NpocLimits
  confluencePct: number
  atrMult: number
}

export const DEFAULT_LEVEL_SETTINGS: LevelSettings = {
  sources: { daily: true, weekly: true, monthly: true, npoc: true, vwap: true, va: true, manual: true },
  npoc: { maxDistancePct: 8, maxAgeDays: { D: 30, W: 182, M: 365 } },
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
  private readonly payloads = new Map<string, LevelsPayload>()
  private readonly tickerPrice = new Map<string, number>()
  private readonly touched = new Map<string, { ts: number; ids: Set<string> }>()
  private unsubs: Array<() => void> = []

  constructor(d: Deps) {
    this.db = d.db
    this.bus = d.bus
    this.now = d.now ?? Date.now
    for (const inst of d.instruments) this.trackers.set(inst.instId, new NpocTracker(d.db, inst))
  }

  init(): void {
    const limits = this.settings().npoc
    for (const [symbol, tracker] of this.trackers) {
      tracker.ensureProfiles(this.now(), limits)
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

  get(symbol: string): LevelsPayload {
    return this.payloads.get(symbol) ?? this.compute(symbol)
  }

  private settings(): LevelSettings {
    return kvGet<LevelSettings>(this.db, 'levelSettings') ?? DEFAULT_LEVEL_SETTINGS
  }

  private lastClose(symbol: string): number | null {
    const ts = lastCandleTs(this.db, symbol)
    if (ts === null) return null
    return getCandles(this.db, symbol, ts, ts + MIN)[0]?.c ?? null
  }

  private compute(symbol: string): LevelsPayload {
    const tracker = this.trackers.get(symbol)
    if (!tracker) return { symbol, levels: [], zones: [], tol: 0, price: null }
    const s = this.settings()
    const now = this.now()
    const lastTs = lastCandleTs(this.db, symbol)
    const price = this.tickerPrice.get(symbol) ?? this.lastClose(symbol)

    const all: Level[] = computeStaticLevels(symbol, now, (f, t) => ohlcRange(this.db, symbol, f, t))
    if (price !== null) all.push(...tracker.npocLevels(price, now, s.npoc))
    all.push(...tracker.prevDayValueArea(now))
    const dayStart = tfStart(now, '1d')
    const weekStart = tfStart(now, '1w')
    const vd = vwapSince(this.db, symbol, dayStart, now + MIN)
    if (vd !== null) all.push({ id: `VWAP_D:${dayStart}`, symbol, kind: 'VWAP_D', family: 'vwap', price: vd, label: 'VWAP-G' })
    const vw = vwapSince(this.db, symbol, weekStart, now + MIN)
    if (vw !== null) all.push({ id: `VWAP_W:${weekStart}`, symbol, kind: 'VWAP_W', family: 'vwap', price: vw, label: 'VWAP-H' })
    for (const m of listManualLevels(this.db, symbol)) {
      all.push({ id: `MANUAL:${m.id}`, symbol, kind: 'MANUAL', family: 'manual', price: m.price, label: m.label })
    }
    const levels = all.filter(l => s.sources[l.family])

    const refPrice = price ?? 0
    let atr: number | null = null
    if (lastTs !== null) {
      const bars = queryTfCandles(this.db, symbol, '1h', lastTs - 101 * HOUR, lastTs + MIN)
        .filter(c => isBucketComplete(c.ts, '1h', lastTs)).slice(-100)
      atr = atrWilder(bars, 14)
    }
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
