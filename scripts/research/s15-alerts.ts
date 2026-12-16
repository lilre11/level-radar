// S15 alert generator (pre-registration: docs/research/2026-12-15-s15-preregistration.md). The app's own level and alert
// engines (LevelEngine, AlertEngine, snapshotAt) are replayed in an in-memory DB, fed with the 1m candles from radar.db
// one by one via `upsertCandles` + `candle1m:stored`. 1H candles are copied from radar.db at the start of every hour and
// deep levels are built with `refreshDeep`. Because the engines are symbol-independent, a single-symbol replay produces
// the same alerts as a two-symbol one (except ids). The cache is optional and must not change behaviour (cache-check).
//
// Usage (outputs go under data/research/s15):
//   node scripts/research/s15-alerts.ts generate [--symbol BTC-USDT-SWAP] [--from 2025-10-29] [--alerts-from 2025-11-29]
//     [--to 2026-12-16] [--radar-db data/radar.db] [--out data/research/s15] [--cache]
//   node scripts/research/s15-alerts.ts cache-check [--symbol BTC-USDT-SWAP] [--from 2025-11-20] [--alerts-from 2025-11-29]
//     [--to 2025-12-02] [--radar-db data/radar.db] [--out data/research/s15]
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { AlertEngine } from '../../src/server/alerts/engine.ts'
import { Bus } from '../../src/server/bus.ts'
import { listAlerts } from '../../src/server/db/alerts.ts'
import { upsertCandles } from '../../src/server/db/candles.ts'
import { openDb } from '../../src/server/db/db.ts'
import { kvSet } from '../../src/server/db/kv.ts'
import { deepReadyKey } from '../../src/server/levels/deep.ts'
import type { AlertPlan, LevelAlert } from '../../src/shared/alerts.ts'
import { HOUR, MIN } from '../../src/shared/time.ts'
import type { Candle, InstrumentInfo } from '../../src/shared/types.ts'
import { copyHourlyCandles, ReplayLevelEngine } from '../replay-signals.ts'
import { installReplayCache } from './replay-cache.ts'
import type { ReplayCacheStats } from './replay-cache.ts'

export const S15_INSTRUMENTS: InstrumentInfo[] = [
  { instId: 'BTC-USDT-SWAP', ctVal: 0.01, tickSz: 0.1, lotSz: 0.01 },
  { instId: 'ETH-USDT-SWAP', ctVal: 0.1, tickSz: 0.01, lotSz: 0.01 },
]
export const S15_FROM = Date.UTC(2025, 9, 29)
export const S15_ALERTS_FROM = Date.UTC(2025, 10, 29)
export const S15_TO = Date.UTC(2026, 11, 16)
const CHUNK_MS = 30 * 24 * HOUR

export interface S15Member { id: string; kind: string; family: string; price: number }

/** Alert row written to the JSON (LevelAlert fields + the previous 1m close). */
export interface S15Alert {
  id: number
  ts: number
  symbol: string
  side: LevelAlert['side']
  price: number
  zoneLow: number
  zoneHigh: number
  members: S15Member[]
  nextAbove: number | null
  nextBelow: number | null
  touchNo: number
  retest: boolean
  prevClose: number | null
  plan: AlertPlan | null
}

export interface S15AlertFile {
  symbol: string
  source: string
  from: number
  alertsFrom: number
  to: number
  actualLastTs: number | null
  cache: boolean
  commit: string | null
  dirty: boolean | null
  generatedAt: string
  durationSec: number
  minutes: number
  alertCount: number
  cacheStats: ReplayCacheStats | null
  alerts: S15Alert[]
}

export interface GenerateOptions {
  sourceDb: DatabaseSync
  inst: InstrumentInfo
  fromTs: number
  alertsFrom: number
  toTs: number
  cache: boolean
  progress?: (ts: number, alerts: number, lastTs: number | null) => void
}

type SourceRow = [ts: number, o: number, h: number, l: number, c: number, volCoin: number, volQuote: number, takerBuyCoin: number | null, takerCoverage: 0 | 1 | null]

function toS15Alert(a: LevelAlert, prevClose: number | null): S15Alert {
  return {
    id: a.id, ts: a.ts, symbol: a.symbol, side: a.side, price: a.price, zoneLow: a.zoneLow, zoneHigh: a.zoneHigh,
    members: a.members.map((m) => ({ id: m.id, kind: m.kind, family: m.family, price: m.price })),
    nextAbove: a.nextAbove, nextBelow: a.nextBelow, touchNo: a.touchNo, retest: a.retest,
    prevClose, plan: a.plan ?? null,
  }
}

/** Replays the [fromTs, toTs) feed for a single symbol; the engine produces alerts from alertsFrom onward. */
export function generateSymbolAlerts(o: GenerateOptions): { alerts: S15Alert[]; minutes: number; actualLastTs: number | null; cacheStats: ReplayCacheStats | null } {
  const symbol = o.inst.instId
  const db = openDb(':memory:')
  try {
    const cacheStats = o.cache ? installReplayCache(db) : null
    kvSet(db, deepReadyKey(symbol), true)
    copyHourlyCandles(o.sourceDb, db, 0, o.fromTs)

    let now = o.fromTs
    const bus = new Bus()
    const levels = new ReplayLevelEngine({ db, bus, instruments: [o.inst], now: () => now })
    const engine = new AlertEngine({ db, bus, instruments: [o.inst], levels })
    levels.init()
    levels.start()

    let started = false
    let hourlyCopied = o.fromTs - (o.fromTs % HOUR)
    let lastTs: number | null = null
    const prevClose = new Map<number, number>()
    let lastClose: number | null = null
    bus.on('alert:new', (a) => { if (lastClose !== null) prevClose.set(a.id, lastClose) })

    const src = o.sourceDb.prepare(
      `SELECT ts, o, h, l, c, vol_coin, vol_quote, taker_buy_coin, taker_coverage
       FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts`)
    src.setReturnArrays(true)

    let minutes = 0
    for (let t = o.fromTs; t < o.toTs; t += CHUNK_MS) {
      const end = Math.min(t + CHUNK_MS, o.toTs)
      for (const r of src.iterate(symbol, t, end) as unknown as Iterable<SourceRow>) {
        const candle: Candle = {
          ts: r[0], o: r[1], h: r[2], l: r[3], c: r[4], volCoin: r[5], volQuote: r[6],
          takerBuyCoin: r[7], takerCoverage: r[8],
        }
        now = candle.ts + MIN
        const hourStart = candle.ts - (candle.ts % HOUR)
        if (hourStart > hourlyCopied) {
          copyHourlyCandles(o.sourceDb, db, hourlyCopied, hourStart)
          hourlyCopied = hourStart
          levels.refreshDeep(symbol)
        }
        if (!started && candle.ts >= o.alertsFrom) { engine.start(); started = true }
        upsertCandles(db, symbol, [candle])
        bus.emit('candle1m:stored', { symbol, candle, live: true })
        lastClose = candle.c
        lastTs = candle.ts
        minutes++
      }
      o.progress?.(end, prevClose.size, lastTs)
    }
    engine.stop()
    levels.stop()
    const alerts = listAlerts(db, { limit: 100_000_000 }).reverse()
      .map((a) => toS15Alert(a, prevClose.get(a.id) ?? null))
    return { alerts, minutes, actualLastTs: lastTs, cacheStats: cacheStats ? { ...cacheStats } : null }
  } finally {
    db.close()
  }
}

// ---- Command line ----

function gitOut(args: string[]): string | null {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

function argOf(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

const day = (s: string | undefined, def: number): number => (s === undefined ? def : Date.parse(`${s}T00:00:00Z`))
const iso = (ts: number): string => new Date(ts).toISOString().slice(0, 16)

function runGenerate(o: { sourceDb: DatabaseSync; sourcePath: string; inst: InstrumentInfo; fromTs: number; alertsFrom: number; toTs: number; cache: boolean; outDir: string; name?: string; label: string }): S15AlertFile {
  const t0 = Date.now()
  const res = generateSymbolAlerts({
    sourceDb: o.sourceDb, inst: o.inst, fromTs: o.fromTs, alertsFrom: o.alertsFrom, toTs: o.toTs, cache: o.cache,
    progress: (ts, alerts, lastTs) => {
      console.log(`  [${o.label}] ${iso(ts)} alerts ${alerts} last ${lastTs === null ? '-' : iso(lastTs)} (${((Date.now() - t0) / 1000).toFixed(0)} s, RSS ${(process.memoryUsage().rss / 2 ** 20).toFixed(0)} MB)`)
    },
  })
  const status = gitOut(['status', '--porcelain'])
  const file: S15AlertFile = {
    symbol: o.inst.instId, source: o.sourcePath, from: o.fromTs, alertsFrom: o.alertsFrom, to: o.toTs,
    actualLastTs: res.actualLastTs, cache: o.cache,
    commit: gitOut(['rev-parse', '--short', 'HEAD']), dirty: status === null ? null : status !== '',
    generatedAt: new Date().toISOString(), durationSec: (Date.now() - t0) / 1000, minutes: res.minutes,
    alertCount: res.alerts.length, cacheStats: res.cacheStats, alerts: res.alerts,
  }
  const name = o.name ?? `alerts-${o.inst.instId}.json`
  mkdirSync(o.outDir, { recursive: true })
  writeFileSync(join(o.outDir, name), JSON.stringify(file))
  console.log(`${o.label}: alerts ${file.alertCount}, minutes ${file.minutes}, duration ${file.durationSec.toFixed(1)} s, written ${join(o.outDir, name)}`)
  if (res.cacheStats) console.log(`  cache: ${JSON.stringify(res.cacheStats)}`)
  return file
}

function main(): void {
  const args = process.argv.slice(2)
  const mode = args[0]
  const radarDb = argOf(args, '--radar-db') ?? 'data/radar.db'
  const outDir = argOf(args, '--out') ?? 'data/research/s15'
  const symbolArg = argOf(args, '--symbol')
  const symbols = symbolArg ? S15_INSTRUMENTS.filter((s) => s.instId === symbolArg) : S15_INSTRUMENTS
  if (symbols.length === 0) throw new Error(`--symbol: unknown symbol ${symbolArg}`)
  const from = day(argOf(args, '--from'), S15_FROM)
  const alertsFrom = day(argOf(args, '--alerts-from'), S15_ALERTS_FROM)
  const to = day(argOf(args, '--to'), S15_TO)

  if (mode === 'generate') {
    const sourceDb = new DatabaseSync(radarDb, { readOnly: true })
    try {
      for (const inst of symbols) {
        runGenerate({ sourceDb, sourcePath: radarDb, inst, fromTs: from, alertsFrom, toTs: to, cache: args.includes('--cache'), outDir, name: argOf(args, '--name'), label: inst.instId })
      }
    } finally {
      sourceDb.close()
    }
    return
  }
  if (mode === 'cache-check') {
    if (symbols.length !== 1) throw new Error('cache-check needs a single symbol (--symbol)')
    const inst = symbols[0]!
    const sourceDb = new DatabaseSync(radarDb, { readOnly: true })
    try {
      const off = runGenerate({ sourceDb, sourcePath: radarDb, inst, fromTs: from, alertsFrom, toTs: to, cache: false, outDir, name: 'cache-check-off.json', label: 'uncached' })
      const on = runGenerate({ sourceDb, sourcePath: radarDb, inst, fromTs: from, alertsFrom, toTs: to, cache: true, outDir, name: 'cache-check-on.json', label: 'cached' })
      const eq = off.alertCount === on.alertCount && JSON.stringify(off.alerts) === JSON.stringify(on.alerts)
      const result = { pass: eq, symbol: inst.instId, from, alertsFrom, to, offAlerts: off.alertCount, onAlerts: on.alertCount, offSec: off.durationSec, onSec: on.durationSec }
      mkdirSync(outDir, { recursive: true })
      writeFileSync(join(outDir, 'cache-check.json'), JSON.stringify(result, null, 2))
      console.log(`cache-check: uncached ${off.alertCount} alerts (${off.durationSec.toFixed(1)} s), cached ${on.alertCount} alerts (${on.durationSec.toFixed(1)} s) -> ${eq ? 'PASSED' : 'FAILED'}`)
      if (!eq) process.exitCode = 1
    } finally {
      sourceDb.close()
    }
    return
  }
  throw new Error('mode: generate | cache-check')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
