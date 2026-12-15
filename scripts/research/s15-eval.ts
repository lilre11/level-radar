// S15 değerlendiricisi: ön kayıtlı H0–H10 kurallarını (docs/research/2026-12-15-s15-on-kayit.md) alarm dosyaları
// üzerinde uygular. Giriş maliyetleri gerçekçidir: sonraki 1m açılışı, aleyhe 1 tick kayma, taraf başına %0,05 taker
// ücreti, kesinleşmiş funding (varsa) ve muhafazakâr SL önceliği. Değerlendirme saf fonksiyonlardır; DB'den yalnızca
// 1m mumlar ve kesinleşmiş funding okunur.
//
// Kullanım:
//   node scripts/research/s15-eval.ts [--dir data/research/s15] [--radar-db data/radar.db] [--out data/research/s15/results.json]
//     [--split 2026-07-16] [--to 2026-12-15T12:45:00Z] [--bootstrap 2000] [--seed 20261215]
//   --to verilmezse ortak veri sonu + 1 dk kullanılır; ön kayıtlı koşu --to 2026-12-15T12:45:00Z ile 12:44'ü dahil eder.
//   (isteğe bağlı konumsal argümanlar: değerlendirilecek alarm JSON dosyaları)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { DAY, HOUR, MIN } from '../../src/shared/time.ts'
import type { PlanDir } from '../../src/shared/alerts.ts'
import type { S15Alert, S15AlertFile } from './s15-alerts.ts'

export const VARIANTS = ['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7', 'H8', 'H9', 'H10'] as const
export type Variant = (typeof VARIANTS)[number]
export const DEFAULT_SPLIT = Date.UTC(2026, 6, 16)
const FEE_PCT_PER_SIDE = 0.0005
const SLIP_TICK_BY_SYMBOL: Record<string, number> = { 'BTC-USDT-SWAP': 0.1, 'ETH-USDT-SWAP': 0.01 }
const HTF_KINDS = new Set(['NPOC_W', 'NPOC_M', 'NPOC_Y', 'NMH', 'NML', 'NYH', 'NYL', 'VAH_Y', 'VAL_Y'])

export interface Bars { symbol: string; fromTs: number; toTs: number; n: number; ts: Float64Array; o: Float64Array; h: Float64Array; l: Float64Array; c: Float64Array }
export interface FundingSeries { t: number[]; pref: Float64Array }

export type ExitReason = 'tp' | 'sl' | 'time' | 'open'
export interface Trade {
  variant: Variant
  alertId: number
  ts: number
  symbol: string
  dir: 1 | -1
  group: string
  entryTs: number
  entryFill: number
  sl: number
  tp: number
  risk: number
  exitReason: ExitReason
  exitTs: number | null
  exitFill: number | null
  holdMin: number | null
  grossR: number | null
  feeR: number | null
  fundingR: number | null
  netR: number | null
}
export type Decision = { kind: 'skip'; reason: string } | { kind: 'trade'; trade: Trade }
export interface RuleResult { trade: Trade | null; reason: string | null }
export interface BootstrapResult { B: number; seed: number; lower: number | null; upper: number | null }
export interface Metrics {
  alerts: number
  resolved: number
  open: number
  skipped: number
  skipReasons: Record<string, number>
  winRate: number | null
  avgNetR: number | null
  sumNetR: number | null
  medianNetR: number | null
  avgGrossR: number | null
  avgFeeR: number | null
  avgFundingR: number | null
  avgHoldMin: number | null
  exitCounts: Record<ExitReason, number>
  maxDrawdownR: number | null
  bootstrap: BootstrapResult | null
}

// ---- Saf yardımcılar ----

export function makeBars(symbol: string, fromTs: number, rows: ArrayLike<number>[] | { ts: number; o: number; h: number; l: number; c: number }[]): Bars {
  const n = rows.length
  const ts = new Float64Array(n), o = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n), c = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const r = rows[i] as unknown as ArrayLike<number>
    ts[i] = r[0]!; o[i] = r[1]!; h[i] = r[2]!; l[i] = r[3]!; c[i] = r[4]!
  }
  return { symbol, fromTs, toTs: fromTs + n * MIN, n, ts, o, h, l, c }
}

export function makeFunding(rows: { t: number; r: number }[]): FundingSeries {
  const sorted = rows.slice().sort((a, b) => a.t - b.t)
  const t = sorted.map((r) => r.t)
  const pref = new Float64Array(sorted.length + 1)
  for (let i = 0; i < sorted.length; i++) pref[i + 1] = pref[i]! + sorted[i]!.r
  return { t, pref }
}

/** (fromExclusive, toInclusive] aralığındaki kesinleşmiş funding oranları toplamı. */
export function fundingSum(f: FundingSeries, fromExclusive: number, toInclusive: number): number {
  const upper = (x: number): number => { let lo = 0, hi = f.t.length; while (lo < hi) { const m = (lo + hi) >> 1; if (f.t[m]! <= x) lo = m + 1; else hi = m } return lo }
  const i = upper(fromExclusive), j = upper(toInclusive)
  return j > i ? (f.pref[j]! - f.pref[i]!) : 0
}

const planBase = (a: S15Alert): { dir: 1 | -1; tp: number; sl: number } | null => {
  const p = a.plan
  if (!p || p.skip !== null) return null
  return { dir: p.dir === 'long' ? 1 : -1, tp: p.tp, sl: p.sl }
}

const dirOf = (d: PlanDir): 1 | -1 => (d === 'long' ? 1 : -1)

/** Ortak giriş/çıkış simülatörü. entryIdx verilen mumun açılışından girer; seviyeler ham (kayma öncesi) TP/SL'dir. */
export function simulateAdv({
  bars, funding, alert, variant, entryIdx, dir, tp, sl, tick, timeStopBars,
}: {
  bars: Bars; funding: FundingSeries; alert: S15Alert; variant: Variant; entryIdx: number; dir: 1 | -1; tp: number; sl: number; tick: number; timeStopBars?: number
}): RuleResult {
  if (!Number.isFinite(tp) || !Number.isFinite(sl) || !(dir * (tp - sl) > 0)) return { trade: null, reason: 'bad-levels' }
  if (entryIdx < 0 || entryIdx >= bars.n) return { trade: null, reason: 'entry-no-data' }
  const rawEntry = bars.o[entryIdx]!
  const entryFill = rawEntry + dir * tick
  // Giriş (kayma sonrası) TP'nin ötesinde ya da SL'de/ötesindeyse işlem atlanır.
  if (!(dir * (tp - entryFill) > 0)) return { trade: null, reason: 'entry-beyond-tp' }
  if (!(dir * (entryFill - sl) > 0)) return { trade: null, reason: 'entry-beyond-sl' }
  const risk = Math.abs(entryFill - sl)
  if (!(risk > 0)) return { trade: null, reason: 'bad-risk' }
  const entryOpenTs = bars.ts[entryIdx]!
  let exitReason: ExitReason = 'open'
  let exitBar = -1
  for (let i = entryIdx; i < bars.n; i++) {
    const hi = bars.h[i]!, lo = bars.l[i]!
    const hitSL = dir === 1 ? lo <= sl : hi >= sl
    const hitTP = dir === 1 ? hi >= tp : lo <= tp
    if (hitSL) { exitReason = 'sl'; exitBar = i; break }
    if (hitTP) { exitReason = 'tp'; exitBar = i; break }
    if (timeStopBars !== undefined && i - entryIdx + 1 === timeStopBars) { exitReason = 'time'; exitBar = i; break }
  }
  const base = { variant, alertId: alert.id, ts: alert.ts, symbol: alert.symbol, dir, group: '', entryTs: entryOpenTs, entryFill, sl, tp, risk }
  if (exitReason === 'open') {
    return { trade: { ...base, exitReason, exitTs: null, exitFill: null, holdMin: null, grossR: null, feeR: null, fundingR: null, netR: null }, reason: null }
  }
  const exitBarTs = bars.ts[exitBar]!
  const rawExit = exitReason === 'tp' ? tp : exitReason === 'sl' ? sl : bars.c[exitBar]!
  const exitFill = rawExit - dir * tick
  const exitCloseTs = exitBarTs + MIN
  const grossR = (dir * (exitFill - entryFill)) / risk
  const feeR = (FEE_PCT_PER_SIDE * (entryFill + exitFill)) / risk
  const fundingR = (-dir * entryFill * fundingSum(funding, entryOpenTs, exitCloseTs)) / risk
  const netR = grossR - feeR - fundingR
  return {
    trade: {
      ...base, exitReason, exitTs: exitBarTs, exitFill, holdMin: (exitCloseTs - entryOpenTs) / MIN,
      grossR, feeR, fundingR, netR, group: '',
    },
    reason: null,
  }
}

/** Bilgi amaçlı "kapanıştan giriş" (canlı planın giriş anı): H0 seviyeleri, giriş alarm mumunun kapanışından,
 * kayma/ücret/funding ortak maliyet modeliyle; TP/SL sonraki mumlardan taranır. Karar ölçütünde kullanılmaz. */
export function simulateCloseEntry({ bars, funding, alert, tick }: { bars: Bars; funding: FundingSeries; alert: S15Alert; tick: number }): RuleResult {
  const base = planBase(alert)
  if (!base) return skip('no-plan')
  const idx = (alert.ts - bars.fromTs) / MIN
  if (!Number.isInteger(idx) || idx < 0 || idx >= bars.n || bars.ts[idx] !== alert.ts) return skip('alert-outside-bars')
  const { dir, tp, sl } = base
  if (!Number.isFinite(tp) || !Number.isFinite(sl) || !(dir * (tp - sl) > 0)) return skip('bad-levels')
  const entryTs = bars.ts[idx]! + MIN // alarm mumu kapanışı = giriş anı
  const entryFill = bars.c[idx]! + dir * tick
  if (!(dir * (tp - entryFill) > 0)) return skip('entry-beyond-tp')
  if (!(dir * (entryFill - sl) > 0)) return skip('entry-beyond-sl')
  const risk = Math.abs(entryFill - sl)
  let exitReason: ExitReason = 'open'
  let exitBar = -1
  for (let i = idx + 1; i < bars.n; i++) {
    const hi = bars.h[i]!, lo = bars.l[i]!
    const hitSL = dir === 1 ? lo <= sl : hi >= sl
    const hitTP = dir === 1 ? hi >= tp : lo <= tp
    if (hitSL) { exitReason = 'sl'; exitBar = i; break }
    if (hitTP) { exitReason = 'tp'; exitBar = i; break }
  }
  const meta = { variant: 'H0' as Variant, alertId: alert.id, ts: alert.ts, symbol: alert.symbol, dir, group: `H0close:${alert.symbol}:${alert.id}`, entryTs, entryFill, sl, tp, risk }
  if (exitReason === 'open') return { trade: { ...meta, exitReason, exitTs: null, exitFill: null, holdMin: null, grossR: null, feeR: null, fundingR: null, netR: null }, reason: null }
  const exitBarTs = bars.ts[exitBar]!
  const rawExit = exitReason === 'tp' ? tp : sl
  const exitFill = rawExit - dir * tick
  const exitCloseTs = exitBarTs + MIN
  const grossR = (dir * (exitFill - entryFill)) / risk
  const feeR = (FEE_PCT_PER_SIDE * (entryFill + exitFill)) / risk
  const fundingR = (-dir * entryFill * fundingSum(funding, entryTs, exitCloseTs)) / risk
  return { trade: { ...meta, exitReason, exitTs: exitBarTs, exitFill, holdMin: (exitCloseTs - entryTs) / MIN, grossR, feeR, fundingR, netR: grossR - feeR - fundingR }, reason: null }
}

function toDecision(res: RuleResult): Decision {
  return res.trade ? { kind: 'trade', trade: res.trade } : { kind: 'skip', reason: res.reason ?? 'skip' }
}
const skip = (reason: string): RuleResult => ({ trade: null, reason })

function hourlyTrend(bars: Bars): { ema20: Float64Array; ema50: Float64Array } {
  const hours = Math.floor(bars.n / 60)
  const ema20 = new Float64Array(hours), ema50 = new Float64Array(hours)
  const a20 = 2 / 21, a50 = 2 / 51
  let e20 = 0, e50 = 0
  for (let h = 0; h < hours; h++) {
    const close = bars.c[h * 60 + 59]!
    if (h === 0) { e20 = close; e50 = close } else { e20 = a20 * close + (1 - a20) * e20; e50 = a50 * close + (1 - a50) * e50 }
    ema20[h] = e20; ema50[h] = e50
  }
  return { ema20, ema50 }
}

function trendAt(trend: { ema20: Float64Array; ema50: Float64Array }, bars: Bars, ts: number): 1 | -1 | 0 | null {
  const k = Math.floor((ts - bars.fromTs) / HOUR) - 1
  if (k < 49 || k >= trend.ema20.length) return null
  return trend.ema20[k]! > trend.ema50[k]! ? 1 : trend.ema20[k]! < trend.ema50[k]! ? -1 : 0
}

// ---- Ön kayıtlı kurallar (H0–H10) ----

export interface EvalData { barsBySymbol: Map<string, Bars>; fundingBySymbol: Map<string, FundingSeries>; ticks?: Record<string, number> }
const tickOf = (d: EvalData, symbol: string): number => d.ticks?.[symbol] ?? SLIP_TICK_BY_SYMBOL[symbol] ?? SLIP_TICK_BY_SYMBOL['BTC-USDT-SWAP']!

/** H1/H2'nin bölge geçersizleşme stopu. */
export function invalidationSl(a: S15Alert, tick: number): number {
  const p = a.plan
  if (!p || p.skip !== null) throw new Error('plan yok')
  const buf = Math.max(tick, 0.0005 * p.entry)
  return p.dir === 'long' ? a.zoneLow - buf : a.zoneHigh + buf
}

/** Tek alarm için H6 dışındaki kuralları hesaplar; H5 çağıran tarafından H0 sonuçlarıyla sonradan uygulanır. */
export function evalAlertRules(a: S15Alert, bars: Bars, funding: FundingSeries, tick: number, trend: { ema20: Float64Array; ema50: Float64Array }): Record<Exclude<Variant, 'H5' | 'H6'>, Decision> {
  const out = {} as Record<Exclude<Variant, 'H5' | 'H6'>, Decision>
  const idx = (a.ts - bars.fromTs) / MIN
  const alertIdx = Number.isInteger(idx) ? idx : -1
  if (alertIdx < 0 || alertIdx >= bars.n || bars.ts[alertIdx] !== a.ts) {
    for (const v of ['H0', 'H1', 'H2', 'H3', 'H4', 'H7', 'H8', 'H9', 'H10'] as const) out[v] = { kind: 'skip', reason: 'alert-outside-bars' }
    return out
  }
  const base = planBase(a)
  const sim = (v: Variant, entryIdx: number, dir: 1 | -1, tp: number, sl: number, timeStopBars?: number): Decision =>
    toDecision(simulateAdv({ bars, funding, alert: a, variant: v, entryIdx, dir, tp, sl, tick, timeStopBars }))
  if (!base) {
    for (const v of ['H0', 'H1', 'H2', 'H3', 'H4', 'H7', 'H8', 'H9', 'H10'] as const) out[v] = { kind: 'skip', reason: 'no-plan' }
    return out
  }
  const e = alertIdx + 1

  out.H0 = sim('H0', e, base.dir, base.tp, base.sl)

  const sl1 = invalidationSl(a, tick)
  out.H1 = sim('H1', e, base.dir, base.tp, sl1)

  if (e >= bars.n) out.H2 = { kind: 'skip', reason: 'entry-no-data' }
  else {
    const open = bars.o[e]!
    const rrOk = base.dir === 1 ? open > sl1 && base.tp - open >= 1.5 * (open - sl1) : open < sl1 && open - base.tp >= 1.5 * (sl1 - open)
    out.H2 = rrOk ? sim('H2', e, base.dir, base.tp, sl1) : { kind: 'skip', reason: 'rr-filter' }
  }

  out.H3 = sim('H3', e, base.dir, base.tp, base.sl, 240)

  // H4: 30 mum içinde reddedilme kapanışı; aynı mumda önce ham SL kontrol edilir.
  let h4: RuleResult | null = null
  const lastScan = Math.min(alertIdx + 30, bars.n - 1)
  for (let k = alertIdx + 1; k <= lastScan; k++) {
    const hitSl = base.dir === 1 ? bars.l[k]! <= base.sl : bars.h[k]! >= base.sl
    if (hitSl) { h4 = skip('confirm-invalidated'); break }
    const confirmed = base.dir === 1 ? bars.c[k]! > a.zoneHigh : bars.c[k]! < a.zoneLow
    if (confirmed) { h4 = simulateAdv({ bars, funding, alert: a, variant: 'H4', entryIdx: k + 1, dir: base.dir, tp: base.tp, sl: base.sl, tick }); break }
  }
  out.H4 = toDecision(h4 ?? skip('no-confirm'))

  out.H7 = a.members.some((m) => m.family === 'vwap') ? { kind: 'skip', reason: 'vwap-zone' } : sim('H7', e, base.dir, base.tp, base.sl)
  out.H8 = a.members.some((m) => HTF_KINDS.has(m.kind)) ? sim('H8', e, base.dir, base.tp, base.sl) : { kind: 'skip', reason: 'no-htf-level' }

  // H9: ters yön kontrolü — TP ve SL yer değiştirir, maliyet modeli ortaktır.
  out.H9 = sim('H9', e, (-base.dir) as 1 | -1, base.sl, base.tp)

  const tr = trendAt(trend, bars, a.ts)
  if (tr === null) out.H10 = { kind: 'skip', reason: 'trend-warmup' }
  else if (tr === 0 || tr !== base.dir) out.H10 = { kind: 'skip', reason: 'trend-filter' }
  else out.H10 = sim('H10', e, base.dir, base.tp, base.sl)

  for (const v of ['H0', 'H1', 'H2', 'H3', 'H4', 'H7', 'H8', 'H9', 'H10'] as const) {
    const d = out[v]
    if (d.kind === 'trade') d.trade.group = `${v}:${d.trade.symbol}:${d.trade.alertId}`
  }
  return out
}

/** H5: H0'da SL ile kapanmış bir alarmın bölgesiyle 24 saat içinde kesişen yeni alarmı atlar. */
export function applyH5(alerts: S15Alert[], h0: Decision[]): Decision[] {
  const stopped: Array<{ low: number; high: number; memberIds: Set<string>; exitTs: number; alertId: number; symbol: string }> = []
  const out: Decision[] = []
  for (let i = 0; i < alerts.length; i++) {
    const a = alerts[i]!, d = h0[i]!
    if (d.kind === 'skip') { out.push(d); continue }
    const tr = d.trade
    if (tr.exitReason === 'sl' && tr.exitTs !== null) {
      stopped.push({ low: a.zoneLow, high: a.zoneHigh, memberIds: new Set(a.members.map((m) => m.id)), exitTs: tr.exitTs, alertId: a.id, symbol: a.symbol })
    }
    const blocked = stopped.some((s) => {
      const exitCloseTs = s.exitTs + MIN // çıkış mumu kapanışı
      return s.alertId !== a.id && s.symbol === a.symbol && exitCloseTs <= a.ts && a.ts - exitCloseTs <= 24 * HOUR &&
        ((a.zoneLow <= s.high && s.low <= a.zoneHigh) || a.members.some((m) => s.memberIds.has(m.id)))
    })
    out.push(blocked ? { kind: 'skip', reason: 'stopped-zone-24h' } : d)
  }
  return out
}

// ---- Metrikler ----

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** İşlem günü (UTC) kümeli bootstrap; her yeniden örneklemede günler yerine, oran = toplam netR / toplam işlem. */
export function bootstrapDayMean(closed: Trade[], B: number, seed: number): BootstrapResult {
  const byDay = new Map<number, number[]>()
  for (const t of closed) {
    const day = Math.floor(t.ts / DAY)
    const arr = byDay.get(day)
    if (arr) arr.push(t.netR!)
    else byDay.set(day, [t.netR!])
  }
  const clusters = [...byDay.values()]
  if (clusters.length === 0) return { B, seed, lower: null, upper: null }
  const means = new Float64Array(B)
  const rnd = mulberry32(seed)
  for (let b = 0; b < B; b++) {
    let sum = 0, cnt = 0
    for (let c = 0; c < clusters.length; c++) {
      const cl = clusters[Math.floor(rnd() * clusters.length)]!
      for (const v of cl) { sum += v; cnt++ }
    }
    means[b] = sum / cnt
  }
  means.sort()
  const lo = Math.floor(0.025 * (B - 1)), hi = Math.ceil(0.975 * (B - 1))
  return { B, seed, lower: means[lo]!, upper: means[hi]! }
}

/** Bir pencere için metrikler. decisions: files/alerts ile aynı sırada, tüm semboller; ts alanı alarm ts'sidir. */
export function computeMetrics(decisions: Array<{ ts: number; decision: Decision }>, fromTs: number, toTs: number, B: number, seed: number): Metrics {
  const inWin = decisions.filter((x) => x.ts >= fromTs && x.ts < toTs)
  const closed: Trade[] = []
  const skipReasons: Record<string, number> = {}
  const exitCounts: Record<ExitReason, number> = { tp: 0, sl: 0, time: 0, open: 0 }
  let open = 0, skipped = 0
  for (const { decision } of inWin) {
    if (decision.kind === 'skip') { skipped++; skipReasons[decision.reason] = (skipReasons[decision.reason] ?? 0) + 1; continue }
    const tr = decision.trade
    exitCounts[tr.exitReason]++
    if (tr.exitReason === 'open') open++
    else closed.push(tr)
  }
  const n = closed.length
  const vals = closed.map((t) => t.netR!).sort((a, b) => a - b)
  const mean = n > 0 ? vals.reduce((s, v) => s + v, 0) / n : null
  const median = n > 0 ? (n % 2 === 1 ? vals[(n - 1) / 2]! : (vals[n / 2 - 1]! + vals[n / 2]!) / 2) : null
  const byTs = closed.slice().sort((a, b) => a.ts - b.ts || a.alertId - b.alertId)
  let cum = 0, peak = 0, maxDd = n > 0 ? 0 : null
  for (const t of byTs) { cum += t.netR!; if (cum > peak) peak = cum; if (peak - cum > maxDd!) maxDd = peak - cum }
  return {
    alerts: inWin.length, resolved: n, open, skipped, skipReasons,
    winRate: n > 0 ? closed.filter((t) => t.netR! > 0).length / n : null,
    avgNetR: mean, sumNetR: n > 0 ? vals.reduce((s, v) => s + v, 0) : null, medianNetR: median,
    avgGrossR: n > 0 ? closed.reduce((s, t) => s + t.grossR!, 0) / n : null,
    avgFeeR: n > 0 ? closed.reduce((s, t) => s + t.feeR!, 0) / n : null,
    avgFundingR: n > 0 ? closed.reduce((s, t) => s + t.fundingR!, 0) / n : null,
    avgHoldMin: n > 0 ? closed.reduce((s, t) => s + t.holdMin!, 0) / n : null,
    exitCounts, maxDrawdownR: maxDd,
    bootstrap: n > 0 ? bootstrapDayMean(closed, B, seed) : null,
  }
}

// ---- Tüm veri kümesini değerlendirme ----

export interface Evaluated { decisionsByVariant: Record<Variant, Decision[]>; alertKeys: Array<{ symbol: string; ts: number }> }

/** Alarmları sembol sırasıyla düzleştirir; her varyant için kararları (alerts ile aynı sırada) döndürür. */
export function evaluateAll(files: S15AlertFile[], data: EvalData): Evaluated {
  const flat: Array<{ file: S15AlertFile; a: S15Alert }> = []
  for (const file of files) for (const a of file.alerts) flat.push({ file, a })
  const decisionsByVariant = Object.fromEntries(VARIANTS.map((v) => [v, new Array<Decision>(flat.length)])) as Record<Variant, Decision[]>
  // Sembol içi kurallar (H0–H4, H7–H10, H5).
  const bySymbol = new Map<string, number[]>()
  for (let i = 0; i < flat.length; i++) {
    const idxs = bySymbol.get(flat[i]!.a.symbol)
    if (idxs) idxs.push(i); else bySymbol.set(flat[i]!.a.symbol, [i])
  }
  for (const [symbol, idxs] of bySymbol) {
    const bars = data.barsBySymbol.get(symbol)
    const funding = data.fundingBySymbol.get(symbol)
    if (!bars || !funding) throw new Error(`sembol verisi yok: ${symbol}`)
    const tick = tickOf(data, symbol)
    const trend = hourlyTrend(bars)
    const h0: Decision[] = []
    for (const i of idxs) {
      const res = evalAlertRules(flat[i]!.a, bars, funding, tick, trend)
      for (const v of Object.keys(res) as Array<Exclude<Variant, 'H5' | 'H6'>>) decisionsByVariant[v][i] = res[v]
      h0.push(res.H0)
    }
    const alerts = idxs.map((i) => flat[i]!.a)
    const h5 = applyH5(alerts, h0)
    idxs.forEach((i, k) => { decisionsByVariant.H5[i] = h5[k]! })
  }
  // H6: iki sembol birlikte tek pozisyon; sıra ts, BTC→ETH, alarm id.
  const order = flat.map((x, i) => ({ i, a: x.a, symRank: x.a.symbol === 'BTC-USDT-SWAP' ? 0 : 1 }))
    .sort((x, y) => x.a.ts - y.a.ts || x.symRank - y.symRank || x.a.id - y.a.id || x.i - y.i)
  let busyUntil = -Infinity
  for (const o of order) {
    const d = decisionsByVariant.H0[o.i]!
    if (d.kind === 'skip') { decisionsByVariant.H6[o.i] = d; continue }
    const base = d.trade
    const entryAt = base.entryTs
    if (entryAt < busyUntil) { decisionsByVariant.H6[o.i] = { kind: 'skip', reason: 'busy' }; continue }
    const tr: Trade = { ...base, variant: 'H6', group: `H6:${base.symbol}:${base.alertId}` }
    decisionsByVariant.H6[o.i] = { kind: 'trade', trade: tr }
    busyUntil = base.exitTs !== null ? base.exitTs + MIN : Infinity
  }
  return {
    decisionsByVariant,
    alertKeys: flat.map((x) => ({ symbol: x.a.symbol, ts: x.a.ts })),
  }
}

// ---- DB yükleme + CLI ----

export interface LoadOptions { radarDb: string; evalFrom: number; evalTo: number; symbols: string[] }

export function loadEvalData(o: LoadOptions): EvalData {
  const db = new DatabaseSync(o.radarDb, { readOnly: true })
  try {
    const barsBySymbol = new Map<string, Bars>()
    const fundingBySymbol = new Map<string, FundingSeries>()
    for (const symbol of o.symbols) {
      const st = db.prepare(`SELECT ts, o, h, l, c FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts`)
      st.setReturnArrays(true)
      const rows: number[][] = []
      for (const r of st.iterate(symbol, o.evalFrom, o.evalTo) as unknown as Iterable<number[]>) rows.push(r)
      const expect = (o.evalTo - o.evalFrom) / MIN
      if (rows.length !== expect) throw new Error(`${symbol}: 1m mum sayısı ${rows.length}, beklenen ${expect} (${new Date(o.evalFrom).toISOString()} → ${new Date(o.evalTo).toISOString()})`)
      const bars = makeBars(symbol, o.evalFrom, rows)
      for (let i = 0; i < bars.n; i++) if (bars.ts[i] !== o.evalFrom + i * MIN) throw new Error(`${symbol}: 1m seri kesintili (i=${i}, ts=${bars.ts[i]})`)
      barsBySymbol.set(symbol, bars)

      const fr = db.prepare(`SELECT funding_time AS t, rate AS r FROM funding WHERE symbol = ? AND kind = 'settled' AND funding_time > ? AND funding_time <= ? ORDER BY funding_time`)
      fr.setReturnArrays(true)
      const frows: Array<{ t: number; r: number }> = []
      for (const r of fr.iterate(symbol, o.evalFrom, o.evalTo) as unknown as Iterable<[number, number]>) frows.push({ t: r[0], r: Number(r[1]) })
      fundingBySymbol.set(symbol, makeFunding(frows))
      if (o.symbols.indexOf(symbol) === 0) {
        if (fundingBySymbol.get(symbol)!.t.length === 0) console.warn(`${symbol}: kesinleşmiş funding yok — funding 0 alınır (bilinen veri sınırı)`)
      }
    }
    return { barsBySymbol, fundingBySymbol }
  } finally {
    db.close()
  }
}

export interface EvalOptions {
  files: S15AlertFile[]
  data: EvalData
  splitTs: number
  evalFrom: number
  evalTo: number
  bootstrapB: number
  bootstrapSeed: number
}

export interface VariantReport {
  windows: { dev: Metrics; holdout: Metrics; all: Metrics }
  bySymbol: Record<string, { dev: Metrics; holdout: Metrics; all: Metrics }>
}

export function evaluate(opts: EvalOptions): { results: Record<Variant, VariantReport>; meta: Record<string, unknown>; closeEntry: { windows: { dev: Metrics; holdout: Metrics; all: Metrics }; bySymbol: Record<string, { dev: Metrics; holdout: Metrics; all: Metrics }> } } {
  const { files, data, splitTs, evalFrom, evalTo, bootstrapB, bootstrapSeed } = opts
  const ev = evaluateAll(files, data)
  const windows = [
    { from: evalFrom, to: splitTs },
    { from: splitTs, to: evalTo },
    { from: evalFrom, to: evalTo },
  ] as const
  const metricsFor = (variant: Variant, symbols?: Set<string>): { dev: Metrics; holdout: Metrics; all: Metrics } => {
    const decisions = ev.decisionsByVariant[variant]
    const arr: Array<{ ts: number; decision: Decision }> = []
    for (let i = 0; i < decisions.length; i++) {
      if (symbols && !symbols.has(ev.alertKeys[i]!.symbol)) continue
      arr.push({ ts: ev.alertKeys[i]!.ts, decision: decisions[i]! })
    }
    return {
      dev: computeMetrics(arr, windows[0].from, windows[0].to, bootstrapB, bootstrapSeed),
      holdout: computeMetrics(arr, windows[1].from, windows[1].to, bootstrapB, bootstrapSeed),
      all: computeMetrics(arr, windows[2].from, windows[2].to, bootstrapB, bootstrapSeed),
    }
  }
  const symbolSet = new Set(ev.alertKeys.map((k) => k.symbol))
  const results = {} as Record<Variant, VariantReport>
  for (const v of VARIANTS) {
    const bySymbol: VariantReport['bySymbol'] = {}
    for (const s of symbolSet) bySymbol[s] = metricsFor(v, new Set([s]))
    results[v] = { windows: metricsFor(v), bySymbol }
  }
  // Bilgi amaçlı kapanıştan giriş (H0 seviyeleri); aday değildir.
  const closeArr: Array<{ ts: number; symbol: string; decision: Decision }> = []
  for (const file of files) for (const a of file.alerts) {
    const bars = data.barsBySymbol.get(a.symbol)!, funding = data.fundingBySymbol.get(a.symbol)!
    closeArr.push({ ts: a.ts, symbol: a.symbol, decision: toDecision(simulateCloseEntry({ bars, funding, alert: a, tick: tickOf(data, a.symbol) })) })
  }
  const closeWin = (symbol?: string): { dev: Metrics; holdout: Metrics; all: Metrics } => {
    const arr = closeArr.filter((x) => symbol === undefined || x.symbol === symbol).map(({ ts, decision }) => ({ ts, decision }))
    return {
      dev: computeMetrics(arr, windows[0].from, windows[0].to, bootstrapB, bootstrapSeed),
      holdout: computeMetrics(arr, windows[1].from, windows[1].to, bootstrapB, bootstrapSeed),
      all: computeMetrics(arr, windows[2].from, windows[2].to, bootstrapB, bootstrapSeed),
    }
  }
  const closeEntry = { windows: closeWin(), bySymbol: Object.fromEntries([...symbolSet].map((s) => [s, closeWin(s)])) as Record<string, { dev: Metrics; holdout: Metrics; all: Metrics }> }
  const meta = {
    variants: VARIANTS, splitTs, evalFrom, evalTo, bootstrapB, bootstrapSeed,
    files: files.map((f) => ({ symbol: f.symbol, alertCount: f.alertCount, cache: f.cache, durationSec: f.durationSec, actualLastTs: f.actualLastTs })),
    candidateRule: 'holdout.resolved >= 100 && avgNetR > 0 && bootstrap.lower > 0',
  }
  const candidates = VARIANTS.filter((v) => {
    const m = results[v].windows.holdout
    return m.resolved >= 100 && m.avgNetR !== null && m.avgNetR > 0 && m.bootstrap?.lower !== null && m.bootstrap!.lower! > 0
  })
  return { results, meta: { ...meta, candidates }, closeEntry }
}

function argOf(args: string[], name: string): string | undefined { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const isoDay = (ts: number): string => new Date(ts).toISOString().slice(0, 10)
function fmt(x: number | null, d = 4): string { return x === null ? '-' : (x >= 0 ? '+' : '') + x.toFixed(d) }

function main(): void {
  const args = process.argv.slice(2)
  const dir = argOf(args, '--dir') ?? 'data/research/s15'
  const radarDb = argOf(args, '--radar-db') ?? 'data/radar.db'
  const outPath = argOf(args, '--out') ?? join(dir, 'results.json')
  const splitTs = Date.parse(`${argOf(args, '--split') ?? '2026-07-16'}T00:00:00Z`)
  const B = Number(argOf(args, '--bootstrap') ?? 2000)
  const seed = Number(argOf(args, '--seed') ?? 20261215)
  const positional = args.filter((a, i) => !a.startsWith('--') && (i === 0 || !args[i - 1]!.startsWith('--')))
  const paths = positional.length > 0 ? positional : ['BTC-USDT-SWAP', 'ETH-USDT-SWAP'].map((s) => join(dir, `alerts-${s}.json`))
  const files = paths.map((p) => JSON.parse(readFileSync(p, 'utf8')) as S15AlertFile)
  if (files.length === 0) throw new Error('alarm dosyası yok')
  const evalFrom = Math.min(...files.map((f) => f.from))
  const lastTs = Math.min(...files.map((f) => f.actualLastTs ?? NaN))
  if (!Number.isFinite(lastTs)) throw new Error('alarm dosyasında actualLastTs yok')
  const toArg = argOf(args, '--to')
  const evalTo = toArg === undefined ? lastTs + MIN : Date.parse(toArg)
  if (!Number.isFinite(evalTo)) throw new Error(`--to: geçersiz zaman ${toArg}`)
  if (evalTo > lastTs + MIN) throw new Error(`--to, yüklenmiş verinin sonunu aşıyor (${new Date(evalTo).toISOString()} > ${new Date(lastTs + MIN).toISOString()})`)
  if (!Number.isInteger((evalTo - evalFrom) / MIN)) throw new Error('değerlendirme sınırları dakika hizalı olmalı')
  if (files.some((f) => f.from !== evalFrom)) throw new Error('alarm dosyalarının from değerleri farklı; aynı besleme başı gerekli')
  for (const f of files) for (const a of f.alerts) {
    if (!(a.ts >= f.alertsFrom && a.ts <= (f.actualLastTs ?? -Infinity))) throw new Error(`${f.symbol}: alarm ts'si alarm penceresi dışında (${a.ts})`)
  }
  const symbols = [...new Set(files.map((f) => f.symbol))]
  const data = loadEvalData({ radarDb, evalFrom, evalTo, symbols })
  const { results, meta, closeEntry } = evaluate({ files, data, splitTs, evalFrom, evalTo, bootstrapB: B, bootstrapSeed: seed })
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify({
    generatedAt: new Date().toISOString(), prereg: 'docs/research/2026-12-15-s15-on-kayit.md',
    meta, results, closeEntry, windows: { dev: [evalFrom, splitTs], holdout: [splitTs, evalTo], all: [evalFrom, evalTo] },
  }, null, 2))
  console.log(`değerlendirme: ${files.map((f) => f.symbol).join(', ')} | geliştirme < ${isoDay(splitTs)} | doğrulama ≥ ${isoDay(splitTs)} | ${isoDay(evalFrom)} → ${new Date(evalTo).toISOString().slice(0, 16)} | ${outPath}`)
  console.log('varyant | pencere | n | açık | atlanan | isabet | ortNetR | toplam | medyan | brüt | ücret | fund | maxDD | CI95 alt/üst')
  for (const v of VARIANTS) {
    for (const w of ['dev', 'holdout', 'all'] as const) {
      const m = results[v].windows[w]
      console.log([v, w, m.resolved, m.open, m.skipped, m.winRate === null ? '-' : (m.winRate * 100).toFixed(1) + '%', fmt(m.avgNetR), fmt(m.sumNetR, 2), fmt(m.medianNetR), fmt(m.avgGrossR), fmt(m.avgFeeR), fmt(m.avgFundingR), fmt(m.maxDrawdownR, 2), m.bootstrap ? `${fmt(m.bootstrap.lower)}/${fmt(m.bootstrap.upper)}` : '-'].join(' | '))
    }
  }
  console.log(`adaylar (doğrulama: n≥100, ortNetR>0, CI alt>0): ${((meta as { candidates: string[] }).candidates).join(', ') || 'yok'}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
