// S12 alarm üreticisi (ön kayıt docs/research/2026-12-07-s12-on-kayit.md §2): uygulamanın kendi seviye ve alarm motorları
// (LevelEngine, AlertEngine, snapshotAt) bellek içi DB'de, geçmiş 1m mumlar TEK TEK `upsertCandles` + `candle1m:stored` ile
// beslenerek oynatılır (replay-signals.ts'in yapısı: ReplayLevelEngine, saat başında copyHourlyCandles + refreshDeep).
// Girdiler: 1m araştırma DB'si (mühürlü loadMinute) ya da çapraz kontrolde radar.db candles_1m; 1H her zaman radar.db
// candles_1h (yalnızca kapanmış saatler, synthetic = 0, ts < 2026-01-01). Ayarlar: deep1h:ready = true, DEFAULT_LEVEL_SETTINGS,
// manuel seviye yok. Alarm listesi işlemden bağımsızdır ve bir kez üretilip dosyaya yazılır (commit hash'i ve levelShift ile).
//
// Kullanım (hepsi salt okunur; çıktılar data/research/s12/ altına):
//   node scripts/research/s12-alerts.ts generate [--level-shift f] [--from 2020-01-01] [--alerts-from 2020-08-31] [--to 2026-01-01]
//     [--minute-db data/research/candles1m.db] [--radar-db data/radar.db] [--cache] [--out data/research/s12]
//   node scripts/research/s12-alerts.ts crosscheck-a   (§2.3(a): replaySignals alarm kipi ↔ üretici, ikisi de radar.db 1m)
//   node scripts/research/s12-alerts.ts crosscheck-b   (§2.3(b): radar.db 1m ↔ candles1m.db 1m; mum raporu + alarm eşleşmesi)
//   node scripts/research/s12-alerts.ts crosscheck-c --full <tam liste dosyası>   (§2.3(c), yalnız bilgi)
//   node scripts/research/s12-alerts.ts cache-check [--seed n]   (§2.1 Hız: eğitimde rastgele 30 gün, önbellekli ↔ önbelleksiz)
//   node scripts/research/s12-alerts.ts lookahead --full <tam liste dosyası> [--cuts 5] [--cut i]   (§12 kırpma değişmezliği; --cut ile tek kesim)
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { copyHourlyCandles, replaySignals, ReplayLevelEngine } from '../replay-signals.ts'
import { AlertEngine } from '../../src/server/alerts/engine.ts'
import { Bus } from '../../src/server/bus.ts'
import { listAlerts } from '../../src/server/db/alerts.ts'
import { upsertCandles } from '../../src/server/db/candles.ts'
import { openDb } from '../../src/server/db/db.ts'
import { kvSet } from '../../src/server/db/kv.ts'
import { deepReadyKey } from '../../src/server/levels/deep.ts'
import type { LevelAlert, TouchSide } from '../../src/shared/alerts.ts'
import type { Candle, InstrumentInfo } from '../../src/shared/types.ts'
import { DAY_MS, DEFAULT_PATHS, HOLDOUT_TS, HOUR_MS, MINUTE_MS, loadMinute } from './data.ts'
import type { Bar, LoadOptions } from './data.ts'
import { installReplayCache } from './s12-cache.ts'
import { makeRng } from './stats.ts'

/**
 * Enstrüman bilgisi (dondurulmuş varsayım): canlı uygulama OKX'ten okur; §2.3(a) radar.db'den yalnızca mumların okunmasına
 * izin verdiği için sabittir. Seviye yolunda yalnızca tickSz kullanılır (profil satır boyu, rowSizeFor).
 */
export const S12_INSTRUMENTS: InstrumentInfo[] = [
  { instId: 'BTC-USDT-SWAP', ctVal: 0.01, tickSz: 0.1, lotSz: 0.01 },
  { instId: 'ETH-USDT-SWAP', ctVal: 0.1, tickSz: 0.01, lotSz: 0.01 },
]
export const S12_REPLAY_FROM = Date.UTC(2020, 0, 1)
/** Alarm motoru bir günlük ön sarmayla başlar (§2.1); ts < 2020-09-01 alarmları yalnızca geçmiştir. */
export const S12_ALERTS_FROM = Date.UTC(2020, 7, 31)
export const S12_TO = HOLDOUT_TS
/** §2.3 çapraz kontrol penceresi: 1m ısınması 2025-10-29'da başlar, karşılaştırılan alarmlar 2025-11-01..2025-12-31. */
export const XC_FROM = Date.UTC(2025, 9, 29)
export const XC_CMP_FROM = Date.UTC(2025, 10, 1)
export const XC_TO = HOLDOUT_TS

/** Dosyaya yazılan alarm satırı: LevelAlert alanları (sent hariç) + prevClose (alarm mumundan önceki 1m kapanışı, §3 aynı dakika kuralı). */
export interface S12Alert {
  id: number
  ts: number
  symbol: string
  side: TouchSide
  price: number
  zoneLow: number
  zoneHigh: number
  members: Array<{ id: string; kind: string; family: string; price: number }>
  nextAbove: number | null
  nextBelow: number | null
  touchNo: number
  retest: boolean
  prevClose: number
}

export interface AlertFile {
  commit: string | null
  dirty: boolean | null
  levelShift: number
  source: string
  from: number
  alertsFrom: number
  to: number
  cache: boolean
  generatedAt: string
  durationSec: number
  minutes: number
  alerts: S12Alert[]
}

export interface GenerateOptions {
  /** 1m kaynağı: [from, to) mumları (mühürlü yükleyici); ay ay çağrılır. */
  minute: (symbol: string, from: number, to: number) => Bar[]
  /** 1H kaynağı (radar.db, salt okunur): candles_1h, yalnızca kapanmış saatler ve synthetic = 0. */
  hourlyDb: DatabaseSync
  symbols?: InstrumentInfo[]
  /** 1m ısınmasının başı (init() bu anda, boş DB'de). */
  fromTs: number
  /** Alarm motorunun başladığı an (bu ve sonrası mumlarda dinler). */
  alertsFrom: number
  toTs: number
  levelShift?: number
  /** Davranışı değiştirmeyen önbellek (bkz. s12-cache.ts installReplayCache). */
  cache?: boolean
  /** Her ay sonunda çağrılır (ilerleme). */
  progress?: (ts: number, alerts: number) => void
}

const CHUNK_MS = 30 * DAY_MS

export function toCandle(b: Bar): Candle {
  return { ts: b.ts, o: b.o, h: b.h, l: b.l, c: b.c, volCoin: b.vol, volQuote: 0, takerBuyCoin: null, takerCoverage: null }
}

export function toS12Alert(a: LevelAlert, prevClose: number): S12Alert {
  return {
    id: a.id, ts: a.ts, symbol: a.symbol, side: a.side, price: a.price, zoneLow: a.zoneLow, zoneHigh: a.zoneHigh,
    members: a.members.map((m) => ({ id: m.id, kind: m.kind, family: m.family, price: m.price })),
    nextAbove: a.nextAbove, nextBelow: a.nextBelow, touchNo: a.touchNo, retest: a.retest, prevClose,
  }
}

/** S12 alarm listesi: tek kesintisiz oynatma [fromTs, toTs); alarm motoru alertsFrom'da başlar. */
export function generateAlerts(o: GenerateOptions): { alerts: S12Alert[]; minutes: number; cacheStats: Record<string, number> | null } {
  if (o.toTs > HOLDOUT_TS) throw new Error(`mühür: üretici ${new Date(o.toTs).toISOString()} > 2026-01-01 okuyamaz`)
  const symbols = o.symbols ?? S12_INSTRUMENTS
  const db = openDb(':memory:')
  try {
    const cacheStats = o.cache ? installReplayCache(db) : null
    for (const { instId } of symbols) kvSet(db, deepReadyKey(instId), true)
    let hourlyCopied = o.fromTs - (o.fromTs % HOUR_MS)
    copyHourlyCandles(o.hourlyDb, db, 0, o.fromTs)

    let now = o.fromTs
    const bus = new Bus()
    const levels = new ReplayLevelEngine({ db, bus, instruments: symbols, now: () => now })
    const engine = new AlertEngine({ db, bus, instruments: symbols, levels, levelShift: o.levelShift ?? 0 })
    levels.init() // canlı açılışla aynı, boş başlangıçta
    levels.start() // seviye motoru alarm motorundan önce dinler
    let started = false
    const prevClose = new Map<number, number>() // alarm id -> önceki 1m kapanışı
    const lastBar = new Map<string, Bar>()
    let pendingIds = 0
    bus.on('alert:new', (a) => {
      const p = lastBar.get(a.symbol)
      if (!p || p.ts !== a.ts - MINUTE_MS) throw new Error(`${a.symbol} ${new Date(a.ts).toISOString()}: önceki mum yok`)
      prevClose.set(a.id, p.c)
      pendingIds++
    })
    let minutes = 0
    for (let t = o.fromTs; t < o.toTs; t += CHUNK_MS) {
      const end = Math.min(t + CHUNK_MS, o.toTs)
      const feed: Array<{ symbol: string; bar: Bar }> = []
      for (const { instId } of symbols) for (const bar of o.minute(instId, t, end)) feed.push({ symbol: instId, bar })
      feed.sort((a, b) => a.bar.ts - b.bar.ts) // kararlı: aynı dakikada sembol sırası korunur (replaySignals ile aynı)
      for (let i = 0; i < feed.length;) {
        const ts = feed[i].bar.ts
        now = ts + MINUTE_MS
        const hourStart = ts - (ts % HOUR_MS)
        if (hourStart > hourlyCopied) {
          copyHourlyCandles(o.hourlyDb, db, hourlyCopied, hourStart)
          hourlyCopied = hourStart
          for (const { instId } of symbols) levels.refreshDeep(instId)
        }
        if (!started && ts >= o.alertsFrom) { engine.start(); started = true }
        for (; i < feed.length && feed[i].bar.ts === ts; i++) {
          const { symbol, bar } = feed[i]
          upsertCandles(db, symbol, [toCandle(bar)])
          bus.emit('candle1m:stored', { symbol, candle: toCandle(bar), live: true })
          lastBar.set(symbol, bar)
          minutes++
        }
      }
      o.progress?.(end, pendingIds)
    }
    engine.stop()
    levels.stop()
    const alerts = listAlerts(db, { limit: 100_000_000 }).reverse().map((a) => toS12Alert(a, prevClose.get(a.id) as number))
    return { alerts, minutes, cacheStats: cacheStats ? { ...cacheStats } : null }
  } finally {
    db.close()
  }
}

// ---- Çapraz kontrol (§2.3) ----

const rel = (a: number, b: number): number => (a === b ? 0 : Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b)))
const relEq = (a: number | null, b: number | null): boolean => (a === null || b === null ? a === b : rel(a, b) <= 1e-9)
const ids = (a: { members: Array<{ id: string }> }): string => a.members.map((m) => m.id).sort().join(',')

/** §2.3(a) alanları: (ts, sembol, yön, zoneLow, zoneHigh, üye kimlikleri, nextAbove, nextBelow, touchNo, retest); kayan noktada göreli ≤ 1e-9. */
export function sameAlert(a: Omit<S12Alert, 'id' | 'prevClose'>, b: Omit<S12Alert, 'id' | 'prevClose'>): boolean {
  return a.ts === b.ts && a.symbol === b.symbol && a.side === b.side && relEq(a.zoneLow, b.zoneLow) && relEq(a.zoneHigh, b.zoneHigh) &&
    ids(a) === ids(b) && relEq(a.nextAbove, b.nextAbove) && relEq(a.nextBelow, b.nextBelow) && a.touchNo === b.touchNo && a.retest === b.retest
}

/** Kod denkliği: iki liste sırayla birebir; uyumsuzluklar (en çok 20) ve sayılar. */
export function compareExact(ref: Omit<S12Alert, 'id' | 'prevClose'>[], cand: Omit<S12Alert, 'id' | 'prevClose'>[]): { ref: number; cand: number; equal: number; diffs: string[] } {
  const key = (a: { ts: number; symbol: string; side: string; zoneLow: number }) => `${a.ts}|${a.symbol}|${a.side}|${a.zoneLow.toPrecision(12)}`
  const sorter = (x: typeof ref[number], y: typeof ref[number]) => x.ts - y.ts || (x.symbol < y.symbol ? -1 : x.symbol > y.symbol ? 1 : 0) || x.zoneLow - y.zoneLow || (x.side < y.side ? -1 : 1)
  const r = [...ref].sort(sorter), c = [...cand].sort(sorter)
  const diffs: string[] = []
  let equal = 0
  for (let i = 0; i < Math.max(r.length, c.length); i++) {
    const a = r[i], b = c[i]
    if (a && b && sameAlert(a, b)) { equal++; continue }
    if (diffs.length < 20) diffs.push(`#${i}: ref ${a ? key(a) + ` t${a.touchNo}${a.retest ? 'R' : ''}` : '-'} | aday ${b ? key(b) + ` t${b.touchNo}${b.retest ? 'R' : ''}` : '-'}`)
  }
  return { ref: r.length, cand: c.length, equal, diffs }
}

/** §2.3(b) eşleşmesi: aynı sembol, ts, yön ve kesişen bölge aralığı (uçlar dahil). Açgözlü, sırayla bire bir. */
export function matchAlerts(a: S12Alert[], b: S12Alert[]): { matchedA: number; matchedB: number; nA: number; nB: number; pairs: Array<[S12Alert, S12Alert]> } {
  const byKey = new Map<string, S12Alert[]>()
  for (const x of b) {
    const k = `${x.symbol}|${x.ts}|${x.side}`
    const l = byKey.get(k)
    if (l) l.push(x)
    else byKey.set(k, [x])
  }
  const used = new Set<S12Alert>()
  const pairs: Array<[S12Alert, S12Alert]> = []
  for (const x of a) {
    const cand = (byKey.get(`${x.symbol}|${x.ts}|${x.side}`) ?? []).find((y) => !used.has(y) && x.zoneLow <= y.zoneHigh && y.zoneLow <= x.zoneHigh)
    if (cand) { used.add(cand); pairs.push([x, cand]) }
  }
  return { matchedA: pairs.length, matchedB: pairs.length, nA: a.length, nB: b.length, pairs }
}

/** Yön ipucu (touchDirection ile aynı kural). */
const hint = (a: S12Alert): string => ((a.side === 'from_above') !== a.retest ? 'short' : 'long')

/** Mum düzeyi rapor (§2.3(b)): eksik dakikalar, OHLC'si farklı dakikalar, en büyük |fark| (bps), hacim oranı dağılımı. */
export function candleReport(a: Bar[], b: Bar[], from: number, to: number): Record<string, unknown> {
  const mb = new Map(b.map((x) => [x.ts, x]))
  const ma = new Set(a.map((x) => x.ts))
  const total = (to - from) / MINUTE_MS
  let diff = 0, maxBps = 0
  const ratios: number[] = []
  for (const x of a) {
    const y = mb.get(x.ts)
    if (!y) continue
    let d = 0
    for (const k of ['o', 'h', 'l', 'c'] as const) d = Math.max(d, Math.abs(x[k] - y[k]) / x[k] * 1e4)
    if (d > 0) diff++
    maxBps = Math.max(maxBps, d)
    if (x.vol > 0) ratios.push(y.vol / x.vol)
  }
  ratios.sort((p, q) => p - q)
  const q = (p: number) => (ratios.length ? ratios[Math.min(ratios.length - 1, Math.floor(p * ratios.length))] : NaN)
  return {
    minutes: total, missingA: total - a.length, missingB: total - b.length, onlyA: a.filter((x) => !mb.has(x.ts)).length,
    onlyB: b.filter((x) => !ma.has(x.ts)).length, ohlcDiffMinutes: diff, maxAbsDiffBps: maxBps,
    volRatio: { p01: q(0.01), p50: q(0.5), p99: q(0.99), min: ratios[0] ?? NaN, max: ratios[ratios.length - 1] ?? NaN },
  }
}

// ---- Komut satırı ----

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

/** Alarm dosyasının adı: levelShift ve kaynakla. */
export function alertFileName(levelShift: number, tag = ''): string {
  return `alerts${levelShift !== 0 ? `.shift${levelShift}` : ''}${tag}.json`
}

export function readAlertFile(path: string): AlertFile {
  return JSON.parse(readFileSync(path, 'utf8')) as AlertFile
}

function minuteLoader(path: string): (s: string, f: number, t: number) => Bar[] {
  const opts: LoadOptions = { minuteDbPath: path }
  return (s, f, t) => loadMinute(s, f, t, opts)
}

function runGenerate(o: { minuteDb: string; radarDb: string; from: number; alertsFrom: number; to: number; levelShift: number; cache: boolean; source: string }): AlertFile {
  const hourlyDb = new DatabaseSync(o.radarDb, { readOnly: true })
  try {
    const t0 = Date.now()
    const { alerts, minutes } = generateAlerts({
      minute: minuteLoader(o.minuteDb), hourlyDb, fromTs: o.from, alertsFrom: o.alertsFrom, toTs: o.to, levelShift: o.levelShift, cache: o.cache,
      progress: (ts, n) => console.log(`  ${iso(ts)} alarm ${n} (${((Date.now() - t0) / 1000).toFixed(0)} sn, RSS ${(process.memoryUsage().rss / 2 ** 20).toFixed(0)} MB)`),
    })
    const status = gitOut(['status', '--porcelain'])
    return {
      commit: gitOut(['rev-parse', '--short', 'HEAD']), dirty: status === null ? null : status !== '', levelShift: o.levelShift, source: o.source,
      from: o.from, alertsFrom: o.alertsFrom, to: o.to, cache: o.cache, generatedAt: new Date().toISOString(),
      durationSec: (Date.now() - t0) / 1000, minutes, alerts,
    }
  } finally {
    hourlyDb.close()
  }
}

const pct = (a: number, b: number): string => (b > 0 ? `${((a / b) * 100).toFixed(2)}%` : '-')

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const mode = args[0]
  const outDir = argOf(args, '--out') ?? 'data/research/s12'
  const radarDb = argOf(args, '--radar-db') ?? DEFAULT_PATHS.radarDbPath
  const minuteDb = argOf(args, '--minute-db') ?? DEFAULT_PATHS.minuteDbPath
  const levelShift = Number(argOf(args, '--level-shift') ?? 0)
  if (!Number.isFinite(levelShift) || Math.abs(levelShift) > 0.2) throw new Error('--level-shift f (ör. -0.02, 0.01)')
  mkdirSync(outDir, { recursive: true })
  const write = (name: string, x: unknown) => { writeFileSync(join(outDir, name), JSON.stringify(x)); console.log(`yazıldı: ${join(outDir, name)}`) }

  if (mode === 'generate') {
    const f = runGenerate({
      minuteDb, radarDb, from: day(argOf(args, '--from'), S12_REPLAY_FROM), alertsFrom: day(argOf(args, '--alerts-from'), S12_ALERTS_FROM),
      to: day(argOf(args, '--to'), S12_TO), levelShift, cache: args.includes('--cache'), source: minuteDb,
    })
    console.log(`alarm ${f.alerts.length}, dakika ${f.minutes}, süre ${f.durationSec.toFixed(0)} sn`)
    write(argOf(args, '--name') ?? alertFileName(levelShift), f)
    return
  }
  if (mode === 'crosscheck-a') {
    // Kaynak: replaySignals alarm kipi (önbelleksiz), radar.db 1m 2025-10-29.. ; aday: üretici, aynı girdi. Alarm motoru iki tarafta da 2025-10-29'da başlar.
    const src = new DatabaseSync(radarDb, { readOnly: true })
    let ref: S12Alert[]
    const t0 = Date.now()
    try {
      const r = await replaySignals({ sourceDb: src, symbols: S12_INSTRUMENTS, fromTs: XC_FROM, toTs: XC_TO, warmDays: 0, alerts: true, controlShift: levelShift })
      ref = (r.alerts ?? []).map((a) => toS12Alert(a, NaN))
    } finally {
      src.close()
    }
    const tRef = (Date.now() - t0) / 1000
    const cand = runGenerate({ minuteDb: radarDb, radarDb, from: XC_FROM, alertsFrom: XC_FROM, to: XC_TO, levelShift, cache: args.includes('--cache'), source: radarDb })
    const inWin = (a: S12Alert) => a.ts >= XC_CMP_FROM && a.ts < XC_TO
    const cmp = compareExact(ref.filter(inWin), cand.alerts.filter(inWin))
    const pass = cmp.ref === cmp.cand && cmp.equal === cmp.ref
    console.log(`§2.3(a) kod denkliği: kaynak ${cmp.ref} alarm (${tRef.toFixed(0)} sn), aday ${cmp.cand} alarm (${cand.durationSec.toFixed(0)} sn), birebir aynı ${cmp.equal} -> ${pass ? 'GEÇTİ' : 'KALDI'}`)
    for (const d of cmp.diffs) console.log(`  ${d}`)
    write(`crosscheck-a${levelShift !== 0 ? `.shift${levelShift}` : ''}.json`, { pass, ...cmp, refSec: tRef, candSec: cand.durationSec, ref, cand })
    return
  }
  if (mode === 'crosscheck-b') {
    const a = runGenerate({ minuteDb: radarDb, radarDb, from: XC_FROM, alertsFrom: XC_FROM, to: XC_TO, levelShift: 0, cache: true, source: radarDb })
    const b = runGenerate({ minuteDb, radarDb, from: XC_FROM, alertsFrom: XC_FROM, to: XC_TO, levelShift: 0, cache: true, source: minuteDb })
    const candles: Record<string, unknown> = {}
    for (const { instId } of S12_INSTRUMENTS) {
      candles[instId] = candleReport(loadMinute(instId, XC_FROM, XC_TO, { minuteDbPath: radarDb }), loadMinute(instId, XC_FROM, XC_TO, { minuteDbPath: minuteDb }), XC_FROM, XC_TO)
    }
    const inWin = (x: S12Alert) => x.ts >= XC_CMP_FROM && x.ts < XC_TO
    const m = matchAlerts(a.alerts.filter(inWin), b.alerts.filter(inWin))
    const same = m.pairs.filter(([x, y]) => x.touchNo === y.touchNo && x.retest === y.retest && hint(x) === hint(y)).length
    const pass = m.matchedA / m.nA >= 0.95 && m.matchedB / m.nB >= 0.95 && same / m.pairs.length >= 0.95
    console.log(`mum raporu ${JSON.stringify(candles)}`)
    console.log(`§2.3(b) veri denkliği: radar ${m.nA} alarm, eşleşen ${pct(m.matchedA, m.nA)}; candles1m ${m.nB} alarm, eşleşen ${pct(m.matchedB, m.nB)};` +
      ` eşleşenlerde touchNo/retest/yön ipucu aynı ${pct(same, m.pairs.length)} -> ${pass ? 'GEÇTİ' : 'KALDI'}`)
    write('crosscheck-b.json', { pass, candles, nA: m.nA, nB: m.nB, matched: m.pairs.length, sameAttrs: same, a, b })
    return
  }
  if (mode === 'crosscheck-c') {
    const full = readAlertFile(argOf(args, '--full') ?? join(outDir, alertFileName(0)))
    const b = JSON.parse(readFileSync(join(outDir, 'crosscheck-b.json'), 'utf8')) as { b: AlertFile }
    const inWin = (x: S12Alert) => x.ts >= XC_CMP_FROM && x.ts < XC_TO
    const m = matchAlerts(full.alerts.filter(inWin), b.b.alerts.filter(inWin))
    const same = m.pairs.filter(([x, y]) => x.touchNo === y.touchNo && x.retest === y.retest).length
    console.log(`§2.3(c) ısınma etkisi (bilgi): tam geçmiş ${m.nA} alarm eşleşen ${pct(m.matchedA, m.nA)}; 2025-10-29 ısınmalı ${m.nB} eşleşen ${pct(m.matchedB, m.nB)}; touchNo/retest aynı ${pct(same, m.pairs.length)}`)
    return
  }
  if (mode === 'cache-check') {
    // Eğitimde (ts < 2024-01-01, ısınma sonrası) rastgele 30 günlük pencere; ısınma pencere başından 35 gün önce (önceki ay uçları dolu).
    const rng = makeRng(Number(argOf(args, '--seed') ?? 20261205))
    const lo = Date.UTC(2020, 8, 1), hi = Date.UTC(2024, 0, 1) - 30 * DAY_MS
    const start = lo + Math.floor(rng() * ((hi - lo) / DAY_MS)) * DAY_MS
    const from = start - 35 * DAY_MS
    console.log(`pencere ${iso(start)} .. ${iso(start + 30 * DAY_MS)} (ısınma ${iso(from)})`)
    const g = (cache: boolean) => runGenerate({ minuteDb, radarDb, from, alertsFrom: from, to: start + 30 * DAY_MS, levelShift: 0, cache, source: minuteDb })
    const off = g(false), on = g(true)
    const cmp = compareExact(off.alerts, on.alerts)
    const pass = cmp.ref === cmp.cand && cmp.equal === cmp.ref
    console.log(`önbelleksiz ${off.alerts.length} alarm ${off.durationSec.toFixed(0)} sn; önbellekli ${on.alerts.length} alarm ${on.durationSec.toFixed(0)} sn; birebir ${cmp.equal} -> ${pass ? 'GEÇTİ' : 'KALDI'}`)
    for (const d of cmp.diffs) console.log(`  ${d}`)
    write('cache-check.json', { pass, start, from, ...cmp })
    return
  }
  if (mode === 'lookahead') {
    // §12: kesimden önceki alarmlar, kesime kadar koşan oynatmada aynı olmalı. Kesimler tam pencereye eşit aralıklı.
    const full = readAlertFile(argOf(args, '--full') ?? join(outDir, alertFileName(levelShift)))
    const k = Number(argOf(args, '--cuts') ?? 5)
    // --cut i: yalnızca i. kesim (paralel süreçler için); sonuç lookahead[.shift].cut<i>.json'a yazılır, böylece kapanmada biten kesimler kaybolmaz.
    const only = argOf(args, '--cut')
    const cuts = only === undefined ? Array.from({ length: k }, (_, j) => j + 1) : [Number(only)]
    const bad: string[] = []
    for (const i of cuts) {
      const cut = full.from + Math.floor(((full.to - full.from) * i) / (k + 1) / MINUTE_MS) * MINUTE_MS
      const part = runGenerate({ minuteDb: full.source, radarDb, from: full.from, alertsFrom: full.alertsFrom, to: cut, levelShift: full.levelShift, cache: full.cache, source: full.source })
      const cmp = compareExact(full.alerts.filter((x) => x.ts < cut), part.alerts)
      const ok = cmp.ref === cmp.cand && cmp.equal === cmp.ref
      console.log(`kesim ${iso(cut)}: ${cmp.equal}/${cmp.ref} ${ok ? 'aynı' : 'FARKLI'}`)
      if (!ok) bad.push(iso(cut), ...cmp.diffs)
    }
    write(`lookahead${levelShift !== 0 ? `.shift${levelShift}` : ''}${only === undefined ? '' : `.cut${only}`}.json`, { pass: bad.length === 0, cuts, k, bad })
    if (bad.length > 0) throw new Error('kırpma değişmezliği ihlali')
    return
  }
  throw new Error('kip: generate | crosscheck-a | crosscheck-b | crosscheck-c | cache-check | lookahead')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
