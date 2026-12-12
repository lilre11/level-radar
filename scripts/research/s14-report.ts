// S14 sonuç raporu ve ölçütler (ön kayıt docs/research/2026-12-11-s14-on-kayit.md §8–§10). Yalnızca tam koşuların yazdığı sonuç
// dosyalarını (data/research/results/s14-div/) okur; simülasyon yapmaz.
//   Rapor:  node scripts/research/s14-report.ts [--dir data/research/results/s14-div] [--out <dir>/report.json]
//   K1:     node scripts/research/s14-report.ts --rc [--root data/research/results] [--vstar S14-02] [--draws 2000] [--block 20]
//           [--seed 20261205] [--force]  (aile K = 116, ortak pencere; <dir>/rc.json; rapor K1'i oradan okur)
//   Kapı:   node scripts/research/s14-report.ts --rc --gate-s12   (S12'nin yayımlanmış K = 104 satırını yeniden üretir)
// Dosya adları (trade-run'ın yazdıkları): <id>.<train|validate|trainval>.d0.json, .d1.json (K5), .d0.reverse=1.json (K8),
// .d0.slip4.json, .d0.indep.json (bağımsız simülasyon + delta plasebosu), validate için .d0.k7.json (K7).
// Ölçütler üç durumludur: geçti / kaldı / eksik (dosya yok). Genel karar: bir ölçüt kaldıysa KALDI, kalan yoksa ama eksik varsa EKSİK.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DEFAULT_COSTS, costPerSide } from './pnl.ts'
import type { CostConfig } from './pnl.ts'
import { mean, scaledRealityCheck, std, studentizedRealityCheck, subsetMeanPlacebo } from './stats.ts'
import { S14_FIXED, S14_THETA, s14BaseOf, s14Variants } from './strategies/s14-div.ts'

export const S14_RESULTS_DIR = 'data/research/results/s14-div'
export const SPLITS3 = ['train', 'validate', 'trainval'] as const
export type Split3 = (typeof SPLITS3)[number]
export type Kind = 'd0' | 'd1' | 'reverse' | 'slip4'
const KIND_SUFFIX: Record<Kind, string> = { d0: '.d0', d1: '.d1', reverse: '.d0.reverse=1', slip4: '.d0.slip4' }
const MONTH_DAYS = 30.4375

const num = (x: unknown): number => (typeof x === 'number' ? x : NaN)
const fx = (x: number | null | undefined, d = 2): string => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(d) : '-')
const pct = (x: number | null | undefined, d = 1): string => (typeof x === 'number' && Number.isFinite(x) ? `${(x * 100).toFixed(d)}%` : '-')

// ---------------------------------------------------------------------------------------------------------------------
// Özetler (dosyadan çıkarılan sıkı alanlar; büyük tradeList hemen atılır)

export interface Quant { n: number; mean: number; p5: number; p25: number; p50: number; p75: number; p95: number }

/** Doğrusal ara değerli yüzdelikler (NaN'lar atılır). */
export function quants(xs: number[]): Quant {
  const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  const q = (p: number): number => {
    if (v.length === 0) return NaN
    const pos = (v.length - 1) * p
    const a = Math.floor(pos), b = Math.ceil(pos)
    return v[a] + (v[b] - v[a]) * (pos - a)
  }
  return { n: v.length, mean: v.length > 0 ? mean(v) : NaN, p5: q(0.05), p25: q(0.25), p50: q(0.5), p75: q(0.75), p95: q(0.95) }
}

/** Net R kovaları (S8–S10 ile aynı, s12-alert-trade.ts rHistogram'ıyla aynı kenarlar). */
export function rHistogram(rs: number[]): Record<string, number> {
  const edges = [-1.5, -1, -0.5, 0, 0.5, 1, 2, 3]
  const labels = ['<=-1.5', '(-1.5,-1]', '(-1,-0.5]', '(-0.5,0]', '(0,0.5]', '(0.5,1]', '(1,2]', '(2,3]', '>3']
  const out: Record<string, number> = Object.fromEntries(labels.map((l) => [l, 0]))
  for (const r of rs) {
    let k = edges.findIndex((e) => r <= e)
    if (k < 0) k = labels.length - 1
    out[labels[k]]++
  }
  return out
}

export interface RunSummary {
  variantId: string
  params: Record<string, unknown>
  days: number
  sharpe: number
  cagr: number
  maxDrawdown: number
  totalReturn: number
  grossSharpe: number
  grossTotalReturn: number
  longSharpe: number
  shortSharpe: number
  exposure: number
  buyHoldSharpe: number
  /** Yıl başına net / brüt getiri. */
  perYear: Record<string, { net: number; gross: number }>
  /** Takvim ayı başına bileşik net getiri. */
  monthly: number[]
  n: number
  expectancyNet: number
  expectancyGross: number
  hitNet: number
  hitGross: number
  avgWinR: number
  avgLossR: number
  longN: number
  longExpectancyNet: number
  shortN: number
  shortExpectancyNet: number
  exits: Record<string, number>
  failed: { n: number; share: number; avgPct: number; avgR: number }
  skips: Record<string, number>
  stopTargetBars: number
  capped: number
  tradesPerMonthPerArm: Record<string, number>
  perSymbol: Record<string, { totalReturn: number; trades: number; expectancyNet: number }>
  dPlan: Quant
  /** 2c / d_plan (R cinsinden) dağılımı ve 0.5R'yi aşanların oranı. */
  costShare: Quant & { over05: number }
  /** Dolum kayması: yön × (dolum − E_plan) / ATR; pozitif = aleyhe. */
  fillSlipAtr: Quant
  years: Record<string, { n: number; expectancyNet: number; expectancyGross: number; capped: number }>
  hours: Record<string, { n: number; expectancyNet: number }>
  rHistogram: Record<string, number>
  regime: Record<string, unknown> | null
  diag: Record<string, Record<string, number>> | null
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/** Ana sonuç dosyasından (trade-run `{...meta, ...r}`) özet çıkarır. */
export function extractRun(j: any): RunSummary {
  const m = j.metrics ?? {}
  const t = m.trades ?? {}
  const tl: any[] = j.tradeList ?? []
  const costs: CostConfig = j.costs ?? DEFAULT_COSTS
  const days = Array.isArray(j.dates) ? j.dates.length : 0
  const mean0 = (xs: number[]): number => (xs.length > 0 ? mean(xs) : NaN)
  const perYear: RunSummary['perYear'] = {}
  for (const y of Object.keys(m.perYear ?? {})) perYear[y] = { net: num(m.perYear[y].totalReturn), gross: num(m.grossPerYear?.[y]?.totalReturn) }
  const monthly: number[] = []
  if (Array.isArray(j.dates) && Array.isArray(j.daily)) {
    let cur = '', eq = 1
    j.dates.forEach((d: string, i: number) => {
      const k = d.slice(0, 7)
      if (k !== cur) { if (cur) monthly.push(eq - 1); cur = k; eq = 1 }
      eq *= 1 + num(j.daily[i])
    })
    if (cur) monthly.push(eq - 1)
  }
  const failTr = tl.filter((x) => x.reason === 'fail')
  const dPlan: number[] = [], cost: number[] = [], slip: number[] = []
  const years: RunSummary['years'] = {}
  const yAcc: Record<string, any[]> = {}
  const hAcc: Record<string, number[]> = {}
  for (const x of tl) {
    const dp = num(x.info?.dPlan)
    if (Number.isFinite(dp) && dp > 0) {
      dPlan.push(dp)
      cost.push((2 * costPerSide(x.symbol, costs)) / dp)
    }
    const atr = num(x.info?.atr)
    if (Number.isFinite(atr) && atr > 0) slip.push((x.side * (x.entryPrice - (x.stop + x.target) / 2)) / atr)
    const y = new Date(x.entryTs).getUTCFullYear().toString()
    ;(yAcc[y] ??= []).push(x)
    const h = String(new Date(x.entryTs).getUTCHours())
    ;(hAcc[h] ??= []).push(num(x.rNet))
  }
  for (const [y, xs] of Object.entries(yAcc)) {
    years[y] = { n: xs.length, expectancyNet: mean(xs.map((x) => num(x.rNet))), expectancyGross: mean(xs.map((x) => num(x.rGross))), capped: xs.filter((x) => x.capped).length }
  }
  const hours = Object.fromEntries(Object.entries(hAcc).map(([h, xs]) => [h, { n: xs.length, expectancyNet: mean(xs) }]))
  const n = num(t.n)
  const exits: Record<string, number> = t.exits ?? {}
  return {
    variantId: j.variantId,
    params: j.params ?? {},
    days,
    sharpe: num(m.summary?.sharpe), cagr: num(m.summary?.cagr), maxDrawdown: num(m.summary?.maxDrawdown), totalReturn: num(m.summary?.totalReturn),
    grossSharpe: num(m.gross?.sharpe), grossTotalReturn: num(m.gross?.totalReturn),
    longSharpe: num(m.long?.sharpe), shortSharpe: num(m.short?.sharpe),
    exposure: num(m.exposure),
    buyHoldSharpe: num(j.benchmarks?.buyHold?.summary?.sharpe),
    perYear, monthly,
    n,
    expectancyNet: num(t.expectancyNet), expectancyGross: num(t.expectancyGross),
    hitNet: num(t.hitRate), hitGross: tl.length > 0 ? tl.filter((x) => num(x.rGross) > 0).length / tl.length : NaN,
    avgWinR: num(t.avgWinR), avgLossR: num(t.avgLossR),
    longN: num(t.long?.n), longExpectancyNet: num(t.long?.expectancyNet), shortN: num(t.short?.n), shortExpectancyNet: num(t.short?.expectancyNet),
    exits,
    failed: { n: num(exits.fail), share: n > 0 ? num(exits.fail) / n : NaN, avgPct: num(t.failedAvgPct), avgR: mean0(failTr.map((x) => num(x.rNet))) },
    skips: t.skips ?? {},
    stopTargetBars: num(t.stopTargetBars),
    capped: num(t.capped),
    tradesPerMonthPerArm: Object.fromEntries(Object.entries<any>(m.perSymbol ?? {}).map(([s, v]) => [s, days > 0 ? num(v.trades) / (days / MONTH_DAYS) : NaN])),
    perSymbol: m.perSymbol ?? {},
    dPlan: quants(dPlan),
    costShare: { ...quants(cost), over05: cost.length > 0 ? cost.filter((c) => c > 0.5).length / cost.length : NaN },
    fillSlipAtr: quants(slip),
    years, hours,
    rHistogram: rHistogram(tl.map((x) => num(x.rNet)).filter((r) => Number.isFinite(r))),
    regime: j.extra?.regime ?? null,
    diag: j.diag ?? null,
  }
}

export interface Bucket { n: number; lo: number; hi: number; meanGross: number; meanNet: number }

/** δ'ya göre beş (k) eşit sayılı kova (artan δ); NaN δ dışarıda bırakılır (çağıran sayar). */
export function deltaBuckets(rows: { delta: number; rGross: number; rNet: number }[], k = 5): Bucket[] {
  const v = rows.filter((r) => Number.isFinite(r.delta)).sort((a, b) => a.delta - b.delta)
  const out: Bucket[] = []
  for (let i = 0; i < k; i++) {
    const s = v.slice(Math.floor((i * v.length) / k), Math.floor(((i + 1) * v.length) / k))
    out.push({ n: s.length, lo: s.length > 0 ? s[0].delta : NaN, hi: s.length > 0 ? s[s.length - 1].delta : NaN, meanGross: s.length > 0 ? mean(s.map((r) => r.rGross)) : NaN, meanNet: s.length > 0 ? mean(s.map((r) => r.rNet)) : NaN })
  }
  return out
}

export interface IndepSummary {
  gate: string
  n: number
  nPass: number
  meanAll: number
  meanPass: number
  meanFail: number
  grossAll: number
  grossPass: number
  grossFail: number
  /** Dosyadaki (net R) delta plasebosu. */
  placebo: { draws: number; seed: number; percentile: number; p95: number } | null
  /** Brüt R ile aynı hesap (dosyadaki havuzdan yeniden: aynı çekiliş sayısı ve tohum; tanı). */
  placeboGross: { percentile: number; p95: number } | null
  /** Ters delta tanısı: işaretli δ ≤ −θ olan havuz adayları. */
  reverseDelta: { theta: number; n: number; meanNet: number; meanGross: number } | null
  /** Yön başına ham δ'nın beş eşit sayılı kovası (artan δ), brüt ve net R. */
  buckets: { long: Bucket[]; short: Bucket[] }
  deltaQuantiles: { long: Quant; short: Quant }
  nanDelta: number
}

/** Bağımsız simülasyon dosyasından (`<...>.indep.json`) özet; havuz = G1–G3 adayları, info.pass = G4 (§9). */
export function extractIndep(j: any): IndepSummary {
  const ind = j.independent ?? {}
  const gate = String(j.params?.gate ?? '')
  const tr: any[] = j.trades ?? []
  const row = (x: any) => ({ side: x.side as number, delta: num(x.info?.delta), pass: x.info?.pass === 1, rNet: num(x.rNet), rGross: num(x.rGross) })
  const rows = tr.map(row)
  const m = (xs: number[]): number => (xs.length > 0 ? mean(xs) : NaN)
  const pass = rows.filter((r) => r.pass), fail = rows.filter((r) => !r.pass)
  const theta = gate in S14_THETA ? S14_THETA[gate as keyof typeof S14_THETA] : NaN
  const opp = Number.isFinite(theta) ? rows.filter((r) => r.side * r.delta <= -theta) : []
  const pl = ind.placebo ? { draws: num(ind.placebo.draws), seed: num(ind.placebo.seed), percentile: num(ind.placebo.percentile), p95: num(ind.placebo.p95) } : null
  let placeboGross: IndepSummary['placeboGross'] = null
  if (pl && Number.isFinite(theta) && pass.length > 0) {
    const g = subsetMeanPlacebo(m(pass.map((r) => r.rGross)), rows.map((r) => r.rGross), pass.length, pl.draws, pl.seed)
    placeboGross = { percentile: g.percentile, p95: g.p95 }
  }
  const bySide = (s: number) => rows.filter((r) => r.side === s)
  return {
    gate,
    n: rows.length,
    nPass: pass.length,
    meanAll: m(rows.map((r) => r.rNet)), meanPass: m(pass.map((r) => r.rNet)), meanFail: m(fail.map((r) => r.rNet)),
    grossAll: m(rows.map((r) => r.rGross)), grossPass: m(pass.map((r) => r.rGross)), grossFail: m(fail.map((r) => r.rGross)),
    placebo: pl,
    placeboGross,
    reverseDelta: Number.isFinite(theta) ? { theta, n: opp.length, meanNet: m(opp.map((r) => r.rNet)), meanGross: m(opp.map((r) => r.rGross)) } : null,
    buckets: { long: deltaBuckets(bySide(1)), short: deltaBuckets(bySide(-1)) },
    deltaQuantiles: { long: quants(bySide(1).map((r) => r.delta)), short: quants(bySide(-1).map((r) => r.delta)) },
    nanDelta: rows.filter((r) => !Number.isFinite(r.delta)).length,
  }
}

export interface K7Summary { real: number; percentile: number; p95: number; pass: boolean; draws: number; seed: number; nTrades: number; droppedMean: number; droppedMax: number; noFitMean: number; shortfallMean: number }

export function extractK7(j: any): K7Summary {
  const k = j.k7 ?? {}
  return { real: num(k.real), percentile: num(k.percentile), p95: num(k.p95), pass: k.pass === true, draws: num(k.draws), seed: num(k.seed), nTrades: num(k.nTrades), droppedMean: num(k.droppedMean), droppedMax: num(k.droppedMax), noFitMean: num(k.noFitMean), shortfallMean: num(k.shortfallMean) }
}

export interface RcSummary {
  vstar: string
  K: number
  n: number
  studentized: { c95: number; T: number; p: number }
  [k: string]: unknown
}

/** Sonuç dosyalarına erişim (diskte ya da testte bellekte). null = dosya yok. */
export interface Store {
  run(id: string, split: Split3, kind: Kind): RunSummary | null
  indep(id: string, split: 'train' | 'validate'): IndepSummary | null
  k7(id: string): K7Summary | null
  rc(): RcSummary | null
  /** Şimdiye dek istenip bulunamayan dosyalar. */
  missing(): string[]
}

export function diskStore(dir: string): Store {
  const cache = new Map<string, unknown>()
  const miss = new Set<string>()
  const read = <T>(file: string, f: (j: any) => T): T | null => {
    if (cache.has(file)) return cache.get(file) as T | null
    const p = join(dir, file)
    let v: T | null = null
    if (existsSync(p)) v = f(JSON.parse(readFileSync(p, 'utf8')))
    else miss.add(file)
    cache.set(file, v)
    return v
  }
  return {
    run: (id, split, kind) => read(`${id}.${split}${KIND_SUFFIX[kind]}.json`, extractRun),
    indep: (id, split) => read(`${id}.${split}.d0.indep.json`, extractIndep),
    k7: (id) => read(`${id}.validate.d0.k7.json`, extractK7),
    rc: () => read('rc.json', (j) => j as RcSummary),
    missing: () => [...miss].sort(),
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// v* (§8) ve ölçütler (§10)

export type Tri = boolean | null
export interface Crit { id: string; title: string; pass: Tri; value: Record<string, unknown>; note?: string }

export const S14_IDS: string[] = s14Variants().map((v) => v.id)

export interface VStar {
  id: string | null
  eligible: { id: string; trades: number; sharpe: number }[]
  /** Doğrulama d0 dosyası olmayan varyantlar (seçim eksik veriyle yapılamaz). */
  missing: string[]
}

/** §8: doğrulamada ≥ 100 işlem (başarısız dolumlar dahil); en yüksek doğrulama d0 net Sharpe'ı; eşitlikte küçük ID. */
export function selectVStar(store: Store, ids: string[] = S14_IDS): VStar {
  const eligible: VStar['eligible'] = []
  const missing: string[] = []
  for (const id of ids) {
    const r = store.run(id, 'validate', 'd0')
    if (!r) { missing.push(id); continue }
    if (r.n >= 100) eligible.push({ id, trades: r.n, sharpe: r.sharpe })
  }
  eligible.sort((a, b) => (b.sharpe - a.sharpe) || (a.id < b.id ? -1 : 1))
  return { id: eligible.length > 0 && missing.length === 0 ? eligible[0].id : null, eligible, missing }
}

/** K2–K11 (K1: rc.json). v* yoksa hepsi eksik/kalır. */
export function evaluateCriteria(store: Store, vstar: VStar, ids: string[] = S14_IDS): Crit[] {
  const out: Crit[] = []
  const id = vstar.id
  const V = id ? store.run(id, 'validate', 'd0') : null
  const T = id ? store.run(id, 'trainval', 'd0') : null
  const TR = id ? store.run(id, 'train', 'd0') : null
  const none = (cid: string, title: string, note: string): Crit => ({ id: cid, title, pass: null, value: {}, note })
  const noV = vstar.missing.length > 0 ? `doğrulama d0 dosyası eksik: ${vstar.missing.join(', ')}` : 'uygun varyant yok (doğrulamada ≥ 100 işlem): S14 başarısız (§8)'
  // K1
  {
    const rc = store.rc()
    if (!id) out.push(none('K1', 'T_{v*} > c95 (studentize Reality Check, K = 116, ortak pencere)', noV))
    else if (!rc) out.push(none('K1', 'T_{v*} > c95 (studentize Reality Check, K = 116, ortak pencere)', 'rc.json yok: node scripts/research/s14-report.ts --rc'))
    else if (rc.vstar !== id) out.push(none('K1', 'T_{v*} > c95 (studentize Reality Check, K = 116, ortak pencere)', `rc.json v* = ${rc.vstar}, rapordaki v* = ${id}: --rc yeniden koşulmalı`))
    else out.push({ id: 'K1', title: 'T_{v*} > c95 (studentize Reality Check, K = 116, ortak pencere)', pass: (rc.studentized.T > rc.studentized.c95), value: { K: rc.K, n: rc.n, c95: rc.studentized.c95, T: rc.studentized.T, p: rc.studentized.p } })
  }
  // K2: 12 doğrulama net Sharpe'ının medyanı; işlemsiz varyant 0
  {
    const sh: number[] = []
    const miss: string[] = []
    for (const v of ids) {
      const r = store.run(v, 'validate', 'd0')
      if (!r) miss.push(v)
      else sh.push(r.n === 0 ? 0 : r.sharpe)
    }
    if (miss.length > 0) out.push(none('K2', '12 varyantın doğrulama net Sharpe medyanı > 0', `eksik: ${miss.join(', ')}`))
    else {
      const s = [...sh].sort((a, b) => a - b)
      const med = s.length % 2 === 1 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
      out.push({ id: 'K2', title: '12 varyantın doğrulama net Sharpe medyanı > 0', pass: (med > 0), value: { median: med, n: s.length, sorted: s } })
    }
  }
  // K3: tam pencerenin 6 takvim yılında net getiri > 0 (işlemsiz yıl pozitif değil), en az 4
  if (!id) out.push(none('K3', 'v* net getirisi 6 takvim yılının en az 4\'ünde pozitif', noV))
  else if (!T) out.push(none('K3', 'v* net getirisi 6 takvim yılının en az 4\'ünde pozitif', 'v* trainval d0 dosyası yok'))
  else {
    const years = ['2020', '2021', '2022', '2023', '2024', '2025']
    const rows = years.map((y) => ({ year: y, trades: T.years[y]?.n ?? 0, net: T.perYear[y]?.net ?? NaN, positive: (T.years[y]?.n ?? 0) > 0 && (T.perYear[y]?.net ?? NaN) > 0 }))
    const k = rows.filter((r) => r.positive).length
    out.push({ id: 'K3', title: 'v* net getirisi 6 takvim yılının en az 4\'ünde pozitif', pass: (k >= 4), value: { positiveYears: k, years: rows }, note: 'işlemsiz yıl pozitif değil sayılır (S12 kuralı)' })
  }
  // K4: v* net Sharpe > Binance BTC+ETH al-ve-tut net Sharpe; tam pencere ve doğrulama
  if (!id) out.push(none('K4', 'v* net Sharpe > al-ve-tut (tam pencere ve doğrulama)', noV))
  else if (!T || !V) out.push(none('K4', 'v* net Sharpe > al-ve-tut (tam pencere ve doğrulama)', 'v* trainval/validate d0 dosyası yok'))
  else out.push({
    id: 'K4', title: 'v* net Sharpe > al-ve-tut (tam pencere ve doğrulama)', pass: (T.sharpe > T.buyHoldSharpe && V.sharpe > V.buyHoldSharpe),
    value: { full: { sharpe: T.sharpe, buyHold: T.buyHoldSharpe }, validate: { sharpe: V.sharpe, buyHold: V.buyHoldSharpe } },
  })
  // K5: bir 1m ek gecikmeyle doğrulama net Sharpe > 0 ve gecikmesizin ≥ %50'si
  {
    const d1 = id ? store.run(id, 'validate', 'd1') : null
    if (!id) out.push(none('K5', 'bir 1m gecikmeyle doğrulama net Sharpe > 0 ve ≥ %50', noV))
    else if (!d1 || !V) out.push(none('K5', 'bir 1m gecikmeyle doğrulama net Sharpe > 0 ve ≥ %50', 'v* validate d1 dosyası yok (--delay 1)'))
    else out.push({ id: 'K5', title: 'bir 1m gecikmeyle doğrulama net Sharpe > 0 ve ≥ %50', pass: (d1.sharpe > 0 && d1.sharpe >= 0.5 * V.sharpe), value: { d1: d1.sharpe, d0: V.sharpe, ratio: V.sharpe !== 0 ? d1.sharpe / V.sharpe : NaN } })
  }
  // K6: tam pencere net getirisi her iki kolda > 0 (işlemsiz kol pozitif değil)
  if (!id) out.push(none('K6', 'tam pencere net getirisi BTC ve ETH kolunda > 0', noV))
  else if (!T) out.push(none('K6', 'tam pencere net getirisi BTC ve ETH kolunda > 0', 'v* trainval d0 dosyası yok'))
  else {
    const arm = (s: string) => ({ symbol: s, trades: num(T.perSymbol[s]?.trades), totalReturn: num(T.perSymbol[s]?.totalReturn), positive: num(T.perSymbol[s]?.trades) > 0 && num(T.perSymbol[s]?.totalReturn) > 0 })
    const arms = ['BTCUSDT', 'ETHUSDT'].map(arm)
    out.push({ id: 'K6', title: 'tam pencere net getirisi BTC ve ETH kolunda > 0', pass: (arms.every((a) => a.positive)), value: { arms } })
  }
  // K7: dosya yoksa "hesaplanmadı"
  {
    const k7 = id ? store.k7(id) : null
    if (!id) out.push(none('K7', 'doğrulama net Sharpe > 200 zaman plasebosu %95 yüzdeliği', noV))
    else if (!k7) out.push(none('K7', 'doğrulama net Sharpe > 200 zaman plasebosu %95 yüzdeliği', 'hesaplanmadı (.k7.json yok; --k7 200). §10: yalnızca başka bir ölçüt zaten kaldıysa atlanabilir'))
    else {
      const ok = k7.draws === 200 && k7.seed === S14_FIXED.placeboSeed
      out.push({ id: 'K7', title: 'doğrulama net Sharpe > 200 zaman plasebosu %95 yüzdeliği', pass: ok ? (V ? V.sharpe > k7.p95 : k7.pass) : null, value: { ...k7, realFromRun: V?.sharpe }, note: ok ? undefined : 'çekiliş sayısı ya da tohum ön kayıttan farklı (200 / 20261205)' })
    }
  }
  // K8: v* doğrulama net E[R] > ters yön kontrolü
  {
    const rev = id ? store.run(id, 'validate', 'reverse') : null
    if (!id) out.push(none('K8', 'doğrulama net E[R] > ters yön kontrolü', noV))
    else if (!rev || !V) out.push(none('K8', 'doğrulama net E[R] > ters yön kontrolü', 'v* validate d0 reverse=1 dosyası yok (--param reverse=1)'))
    else out.push({ id: 'K8', title: 'doğrulama net E[R] > ters yön kontrolü', pass: (V.expectancyNet > rev.expectancyNet), value: { vstar: V.expectancyNet, reverse: rev.expectancyNet } })
  }
  // K9: net E[R] eğitimde > 0 ve doğrulamada > 0
  if (!id) out.push(none('K9', 'net E[R] eğitimde > 0 ve doğrulamada > 0', noV))
  else if (!TR || !V) out.push(none('K9', 'net E[R] eğitimde > 0 ve doğrulamada > 0', 'v* train/validate d0 dosyası yok'))
  else out.push({ id: 'K9', title: 'net E[R] eğitimde > 0 ve doğrulamada > 0', pass: (TR.expectancyNet > 0 && V.expectancyNet > 0), value: { train: TR.expectancyNet, validate: V.expectancyNet } })
  // K10: v* DIV ve doğrulama net E[R] > temel eşinki; FİYAT -> kalır
  if (!id) out.push(none('K10', 'v* DIV ve doğrulama net E[R] > temel eşi (FİYAT)', noV))
  else {
    const base = s14BaseOf(id)
    if (base === null) out.push({ id: 'K10', title: 'v* DIV ve doğrulama net E[R] > temel eşi (FİYAT)', pass: false, value: { vstar: id }, note: 'v* bir FİYAT varyantı: K10 başarısız (§10)' })
    else {
      const B = store.run(base, 'validate', 'd0')
      if (!B || !V) out.push(none('K10', 'v* DIV ve doğrulama net E[R] > temel eşi (FİYAT)', `${base} validate d0 dosyası yok`))
      else out.push({ id: 'K10', title: 'v* DIV ve doğrulama net E[R] > temel eşi (FİYAT)', pass: (V.expectancyNet > B.expectancyNet), value: { vstar: V.expectancyNet, base: B.expectancyNet, baseId: base } })
    }
  }
  // K11: delta plasebosu; FİYAT -> kalır
  if (!id) out.push(none('K11', 'delta plasebosu: G4\'ü geçenlerin bağımsız net R ortalaması > 2000 çekiliş %95', noV))
  else if (s14BaseOf(id) === null) out.push({ id: 'K11', title: 'delta plasebosu: G4\'ü geçenlerin bağımsız net R ortalaması > 2000 çekiliş %95', pass: false, value: { vstar: id }, note: 'v* FİYAT: K11 değerlendirilemez ve başarısız sayılır (§10)' })
  else {
    const ind = store.indep(id, 'validate')
    if (!ind) out.push(none('K11', 'delta plasebosu: G4\'ü geçenlerin bağımsız net R ortalaması > 2000 çekiliş %95', 'v* validate d0 indep dosyası yok (--independent)'))
    else {
      const pl = ind.placebo
      const paramsOk = !!pl && pl.draws === S14_FIXED.placeboDraws && pl.seed === S14_FIXED.placeboSeed
      out.push({
        id: 'K11', title: 'delta plasebosu: G4\'ü geçenlerin bağımsız net R ortalaması > 2000 çekiliş %95', pass: paramsOk ? (ind.meanPass > (pl as { p95: number }).p95) : null,
        value: { nPass: ind.nPass, n: ind.n, meanPass: ind.meanPass, meanFail: ind.meanFail, meanAll: ind.meanAll, p95: pl?.p95, percentile: pl?.percentile, draws: pl?.draws, seed: pl?.seed, gross: { meanPass: ind.grossPass, p95: ind.placeboGross?.p95, percentile: ind.placeboGross?.percentile } },
        note: paramsOk ? undefined : 'plasebo çekiliş sayısı ya da tohum ön kayıttan farklı (2000 / 20261205)',
      })
    }
  }
  return out
}

export function verdict(c: Crit[]): 'GEÇTİ' | 'KALDI' | 'EKSİK' {
  if (c.some((x) => x.pass === false)) return 'KALDI'
  return c.every((x) => x.pass === true) ? 'GEÇTİ' : 'EKSİK'
}

// ---------------------------------------------------------------------------------------------------------------------
// Rapor

const VARIANT_ROWS = ['d0', 'd1', 'reverse', 'slip4'] as const

/** Aday sayaçları (§9): geçit geçme oranları ve ayda ham aday (tüm simülasyon; split'e bağlı değil). */
export function gateRates(diag: Record<string, Record<string, number>>, days: number): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {}
  const months = Math.max(1, days - 1) / MONTH_DAYS
  const sum: Record<string, number> = {}
  for (const [sym, d] of Object.entries(diag)) {
    for (const [k, v] of Object.entries(d)) sum[k] = (sum[k] ?? 0) + v
    out[sym] = rateRow(d, months)
  }
  out.all = rateRow(sum, months)
  return out
}
function rateRow(d: Record<string, number>, months: number): Record<string, number> {
  const r = (a: number, b: number): number => (b > 0 ? a / b : NaN)
  const g = (k: string): number => d[k] ?? 0
  const row: Record<string, number> = {}
  for (const [s, suf] of [['long', 'L'], ['short', 'S']] as const) {
    row[`${s}.g1PerTfBar`] = r(g(`g1${suf}`), g('tfBars'))
    row[`${s}.g2GivenG1`] = r(g(`g12${suf}`), g(`g1${suf}`))
    row[`${s}.g3GivenG12`] = r(g(`g123${suf}`), g(`g12${suf}`))
    row[`${s}.g4_08GivenG123`] = r(g(`g4_08${suf}`), g(`g123${suf}`))
    row[`${s}.g4_16GivenG123`] = r(g(`g4_16${suf}`), g(`g123${suf}`))
    row[`${s}.rawPerMonth`] = g(`raw${suf}`) / months
    row[`${s}.cooldown`] = g(`cooldown${suf}`)
    row[`${s}.signal`] = g(`signal${suf}`)
  }
  row.twoSidedBars = g('twoSidedBars')
  row.atrUndefined = g('atrUndefined')
  row.tfBars = g('tfBars')
  row.invalidTfBars = g('invalidTfBars')
  return row
}

/** Deltalı varyantın FİYAT eşiyle farkı (§9 birincil soru 1). */
function variantDiff(store: Store, id: string, base: string, split: Split3): Record<string, number> | null {
  const a = store.run(id, split, 'd0'), b = store.run(base, split, 'd0')
  if (!a || !b) return null
  return { expectancyNet: a.expectancyNet, baseExpectancyNet: b.expectancyNet, dExpectancyNet: a.expectancyNet - b.expectancyNet, sharpe: a.sharpe, baseSharpe: b.sharpe, dSharpe: a.sharpe - b.sharpe, n: a.n, baseN: b.n }
}

export function buildReport(store: Store, ids: string[] = S14_IDS): Record<string, unknown> {
  const vstar = selectVStar(store, ids)
  const criteria = evaluateCriteria(store, vstar, ids)
  // d0 ve d1 her varyant için (§9); ters yön ve 4 bps kayma yalnızca v* için (§10 kontroller).
  const variants: Record<string, unknown> = {}
  for (const id of ids) {
    const entry: Record<string, Record<string, RunSummary>> = {}
    for (const kind of VARIANT_ROWS) {
      if ((kind === 'reverse' || kind === 'slip4') && id !== vstar.id) continue
      for (const split of SPLITS3) {
        const r = store.run(id, split, kind)
        if (r) (entry[kind] ??= {})[split] = r
      }
    }
    variants[id] = { base: s14BaseOf(id), ...entry }
  }
  const primary: Record<string, unknown> = {}
  for (const id of ids) {
    const base = s14BaseOf(id)
    if (base === null) continue
    primary[id] = {
      base,
      variantLevel: Object.fromEntries(SPLITS3.map((s) => [s, variantDiff(store, id, base, s)])),
      tradeLevel: Object.fromEntries((['train', 'validate'] as const).map((s) => [s, store.indep(id, s)])),
    }
  }
  const fiyatDelta: Record<string, unknown> = {}
  for (const id of ids) if (s14BaseOf(id) === null) fiyatDelta[id] = Object.fromEntries((['train', 'validate'] as const).map((s) => [s, store.indep(id, s)?.deltaQuantiles ?? null]))
  const firstTv = ids.map((i) => store.run(i, 'trainval', 'd0')).find((r) => r !== null) ?? null
  const gates: Record<string, unknown> = {}
  const dataDiag: Record<string, unknown> = {}
  for (const id of ids) {
    const r = store.run(id, 'trainval', 'd0')
    if (r?.diag) gates[id] = gateRates(r.diag, r.days)
  }
  if (firstTv?.diag) {
    for (const [sym, d] of Object.entries(firstTv.diag)) dataDiag[sym] = Object.fromEntries(Object.entries(d).filter(([k]) => /^(missing1m|zeroVol|takerGtVol)/.test(k)))
  }
  const V = vstar.id ? store.run(vstar.id, 'validate', 'd0') : null
  const sigmaM = V && V.monthly.length >= 2 ? std(V.monthly) : NaN
  return {
    dir: 'S14',
    missingFiles: store.missing(),
    vstar,
    verdict: verdict(criteria),
    criteria,
    variants,
    primaryQuestion: { variants: primary, fiyatDeltaQuantiles: fiyatDelta },
    diagnostics: { gates, dataDiag },
    veto: { sigmaM, months: V?.monthly.length ?? 0, threshold: Number.isFinite(sigmaM) ? -1 * sigmaM * Math.sqrt(11) : NaN, note: 'σ_m = v*\'ın doğrulamadaki aylık net getirilerinin örnek standart sapması (n − 1); hold-out yalnız K1–K11 geçilirse (§10)' },
    notDerivable: NOT_DERIVABLE,
  }
}

/** §9/§10'un çıktı dosyalarından türetilemeyen ya da dolaylı olanları. */
export const NOT_DERIVABLE: string[] = [
  'K1: rc.json gerekir (--rc); aile yalnızca sonuç dosyalarından kurulur.',
  'Aday sayaçları (G1.. oranları, ayda ham aday): tüm simülasyonun (2020-09..2025-12) toplamı; bölüme (eğitim/doğrulama) bölünemez.',
  'Eğitim/doğrulama/tam pencere "ayda işlem": gün sayısı dosyadaki tarih eksenindendir (ay = 30.4375 gün).',
  'Dolum kayması ve maliyet payı: E_plan = (stop + hedef) / 2 ve info.atr / info.dPlan\'dan; maliyet DEFAULT_COSTS (slip4 dosyasında dosyadaki maliyetler).',
  'Rejim kırılımı yalnızca bu araçtan sonra koşulan dosyalarda (extra.regime); eski dosyalarda yoktur.',
  'δ kovaları ham δ (işaretsiz) ve yön başına: §9 "δ\'nın beş eşit sayılı kovası" yönü belirtmez (belirsizlik).',
]

// ---------------------------------------------------------------------------------------------------------------------
// Metin çıktısı

export function formatReport(rep: Record<string, any>): string[] {
  const L: string[] = []
  const vs = rep.vstar
  L.push(`S14 rapor | karar: ${rep.verdict}`)
  if (rep.missingFiles.length > 0) L.push(`eksik dosyalar (${rep.missingFiles.length}): ${rep.missingFiles.slice(0, 8).join(', ')}${rep.missingFiles.length > 8 ? ' ...' : ''} (tamamı report.json'da)`)
  L.push(`v* (§8): ${vs.id ?? 'YOK'} | uygun ${vs.eligible.length}: ${vs.eligible.map((e: any) => `${e.id} (${e.trades} işlem, Sharpe ${fx(e.sharpe)})`).join('; ')}`)
  L.push('')
  L.push('Ölçütler (geçti / kaldı / eksik):')
  for (const c of rep.criteria as Crit[]) {
    L.push(`  ${c.id.padEnd(3)} ${c.pass === true ? 'GEÇTİ' : c.pass === false ? 'KALDI' : 'EKSİK'}  ${c.title}${c.note ? `  [${c.note}]` : ''}`)
    if (Object.keys(c.value).length > 0) L.push(`        ${JSON.stringify(c.value, (_k, v) => (typeof v === 'number' ? Number(v.toPrecision(5)) : v))}`)
  }
  L.push('')
  L.push('Varyant tablosu (d0): Sharpe | CAGR | MaxDD | işlem | isabet net/brüt | E[R] net/brüt | çıkışlar | başarısız dolum | atlama')
  for (const id of Object.keys(rep.variants)) {
    for (const s of ['train', 'validate', 'trainval'] as const) {
      const r: RunSummary | undefined = rep.variants[id].d0?.[s]
      if (!r) continue
      L.push(`  ${id} ${s.padEnd(8)} ${fx(r.sharpe)} | ${pct(r.cagr)} | ${pct(r.maxDrawdown)} | ${r.n} | ${pct(r.hitNet)}/${pct(r.hitGross)} | ${fx(r.expectancyNet, 3)}/${fx(r.expectancyGross, 3)}` +
        ` | ${JSON.stringify(r.exits)} | ${r.failed.n} (${pct(r.failed.share)}, ort. ${fx(r.failed.avgR)}R) | ${JSON.stringify(r.skips)}`)
    }
  }
  L.push('')
  L.push('Birincil soru (DIV − FİYAT eşi): varyant düzeyi doğrulama dE[R]/dSharpe; işlem düzeyi (bağımsız, doğrulama) geçen/geçmeyen/tümü net R, yüzdelik')
  for (const [id, p] of Object.entries<any>(rep.primaryQuestion.variants)) {
    const v = p.variantLevel.validate
    const t: IndepSummary | null = p.tradeLevel.validate
    L.push(`  ${id} vs ${p.base}: ${v ? `dE ${fx(v.dExpectancyNet, 4)} dSharpe ${fx(v.dSharpe)}` : 'varyant dosyası eksik'} | ` +
      (t ? `n ${t.n} geçen ${t.nPass}: ${fx(t.meanPass, 4)} geçmeyen ${fx(t.meanFail, 4)} tümü ${fx(t.meanAll, 4)} | plasebo yüzdelik ${fx(t.placebo?.percentile, 1)} p95 ${fx(t.placebo?.p95, 4)} | brüt geçen ${fx(t.grossPass, 4)} yüzdelik ${fx(t.placeboGross?.percentile, 1)}` : 'indep dosyası eksik'))
  }
  L.push('')
  if (vs.id) {
    L.push(`v* ${vs.id} kontrolleri (§10):`)
    const vv = rep.variants[vs.id]
    for (const [kind, label] of [['d0', 'd0'], ['d1', 'gecikme d1 (K5)'], ['reverse', 'ters yön (K8)'], ['slip4', '4 bps kayma']] as const) {
      for (const sp of ['train', 'validate', 'trainval'] as const) {
        const r: RunSummary | undefined = vv[kind]?.[sp]
        if (r) L.push(`  ${label.padEnd(16)} ${sp.padEnd(8)} Sharpe ${fx(r.sharpe)} (brüt ${fx(r.grossSharpe)}) CAGR ${pct(r.cagr)} MaxDD ${pct(r.maxDrawdown)} işlem ${r.n} E[R] ${fx(r.expectancyNet, 3)}/${fx(r.expectancyGross, 3)}`)
      }
    }
    const T: RunSummary | undefined = vv.d0?.trainval, Va: RunSummary | undefined = vv.d0?.validate
    if (T) {
      L.push(`  yıl (tam): ${Object.keys(T.perYear).map((y) => `${y}: ${T.years[y]?.n ?? 0} işlem E[R] ${fx(T.years[y]?.expectancyNet, 3)} net ${pct(T.perYear[y].net)} tavan ${T.years[y]?.capped ?? 0}`).join(' | ')}`)
      L.push(`  yön (tam): uzun ${T.longN} E[R] ${fx(T.longExpectancyNet, 3)} Sharpe ${fx(T.longSharpe)} | kısa ${T.shortN} E[R] ${fx(T.shortExpectancyNet, 3)} Sharpe ${fx(T.shortSharpe)}`)
      L.push(`  rejim (tam): ${JSON.stringify(T.regime)}`)
      L.push(`  d_plan p5/p50/p95 ${fx(T.dPlan.p5, 4)}/${fx(T.dPlan.p50, 4)}/${fx(T.dPlan.p95, 4)} | maliyet R payı p50 ${fx(T.costShare.p50, 3)} > 0.5R: ${pct(T.costShare.over05)} | tavan bağlayan ${T.capped} | dolum kayması (ATR, + aleyhe) ort. ${fx(T.fillSlipAtr.mean, 3)} p95 ${fx(T.fillSlipAtr.p95, 3)} | stop+hedef aynı mum ${T.stopTargetBars}`)
      L.push(`  R kovaları (tam): ${JSON.stringify(T.rHistogram)}`)
      L.push(`  UTC saat (n/E[R]): ${Object.keys(T.hours).sort((a, b) => Number(a) - Number(b)).map((h) => `${h}:${T.hours[h].n}/${fx(T.hours[h].expectancyNet, 2)}`).join(' ')}`)
    }
    if (Va) L.push(`  doğrulama aylık net getiri σ: ${fx(rep.veto.sigmaM, 4)} (veto eşiği R < ${fx(rep.veto.threshold, 4)})`)
    L.push('')
  }
  L.push(`Veto (hold-out yalnız K1–K11 geçilirse): σ_m ${fx(rep.veto.sigmaM, 4)} (${rep.veto.months} ay) -> eşik R < ${fx(rep.veto.threshold, 4)}`)
  L.push('')
  L.push('Türetilemeyenler / dikkat:')
  for (const n of rep.notDerivable) L.push(`  - ${n}`)
  return L
}

// ---------------------------------------------------------------------------------------------------------------------
// K1: Reality Check ailesi (§10; aile dosyalarından)

export const RC_WINDOW = { from: '2022-02-01', to: '2025-12-31', n: 1430 }
const RC_NEW_FAMILIES = ['s8-breakout', 's9-small-tf', 's10-sweep-flow', 's11-carry', 's12-alert', 's14-div']
export const RC_EXPECTED: Record<string, number> = { eski: 46, 's8-breakout': 12, 's9-small-tf': 16, 's10-sweep-flow': 16, 's11-carry': 8, 's12-alert': 6, 's14-div': 12 }

export interface RcSeries { key: string; family: string; dates: string[]; daily: number[] }

/** `<root>/<dizin>/<id>.trainval.<d0|d1>.json`. Kimlikte nokta olabilir (s1-1d `DC-1D-20-flip0.05`); ek dosyalar (.shift/.slip/
 * .k7/.indep/.candidates/.bench/.reverse=1) gecikmeden sonra ek taşıdığı için dışarıda kalır. */
export function loadFamily(root: string, delay: 'd0' | 'd1'): RcSeries[] {
  const re = new RegExp(`^(.+)\\.trainval\\.${delay}\\.json$`)
  const out: RcSeries[] = []
  for (const d of readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    for (const f of readdirSync(join(root, d)).sort()) {
      const m = re.exec(f)
      if (!m) continue
      const j = JSON.parse(readFileSync(join(root, d, f), 'utf8'))
      if (!Array.isArray(j.dates) || !Array.isArray(j.daily) || j.dates.length !== j.daily.length) throw new Error(`${d}/${f}: dates/daily yok`)
      out.push({ key: `${d}/${m[1]}`, family: RC_NEW_FAMILIES.includes(d) ? d : 'eski', dates: j.dates, daily: j.daily })
    }
  }
  return out
}

/** Pencerede [from, to] ortak tarih ekseni; her seri her tarihte sonlu değer vermeli (aksi hata). */
export function alignWindow(series: RcSeries[], from: string, to: string): { dates: string[]; matrix: number[][] } {
  const dates = series[0].dates.filter((d) => d >= from && d <= to)
  const matrix = series.map((s) => {
    const idx = new Map(s.dates.map((d, i) => [d, s.daily[i]]))
    return dates.map((d) => {
      const v = idx.get(d)
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${s.key}: ${d} günü yok ya da sonlu değil`)
      return v
    })
  })
  return { dates, matrix }
}

export interface RcRow { c95: number; T: number; p: number; K: number; n: number; best: string; bestT: number }

function rcOne(keys: string[], matrix: number[][], vkey: string, o: { draws: number; block: number; seed: number }, kind: 'studentized' | 'scaled'): RcRow {
  const r = kind === 'studentized' ? studentizedRealityCheck(matrix, { reps: o.draws, meanBlock: o.block, seed: o.seed }) : scaledRealityCheck(matrix, { reps: o.draws, meanBlock: o.block, seed: o.seed })
  const i = keys.indexOf(vkey)
  if (i < 0) throw new Error(`v* ${vkey} ailede yok`)
  return { c95: r.c95, T: r.stats[i], p: r.pValueOf(r.stats[i]), K: keys.length, n: matrix[0].length, best: keys[r.best], bestT: r.max }
}

export interface RcOptions { vkey: string; draws: number; block: number; seed: number; force: boolean; exclude: string[]; expected: Record<string, number> }

/** K1 ve ek bilgiler: studentize (K1) ve geleneksel; tüm aile, yalnız S14 (ortak ve tam pencere), d1. */
export function computeRc(root: string, o: RcOptions, log: (l: string) => void = () => {}): Record<string, unknown> {
  const all = loadFamily(root, 'd0').filter((s) => !o.exclude.includes(s.family))
  const counts: Record<string, number> = {}
  for (const s of all) counts[s.family] = (counts[s.family] ?? 0) + 1
  const bad = Object.entries(o.expected).filter(([f, c]) => (counts[f] ?? 0) !== c)
  if (bad.length > 0 && !o.force) throw new Error(`aile sayıları beklenenden farklı: ${bad.map(([f, c]) => `${f} ${counts[f] ?? 0} != ${c}`).join(', ')} (--force ile geçilir)`)
  const win = alignWindow(all, RC_WINDOW.from, RC_WINDOW.to)
  if (win.dates.length !== RC_WINDOW.n && !o.force) throw new Error(`ortak pencere ${win.dates.length} gün (beklenen ${RC_WINDOW.n}; --force ile geçilir)`)
  // Ortak pencerede hiç işlem yapmayan (tümü 0) S14 varyantı dışlanır ve not edilir (§10).
  const excluded: string[] = []
  const keep = all.map((s, i) => ({ s, row: win.matrix[i] })).filter(({ s, row }) => {
    const zero = s.family === 's14-div' && row.every((x) => x === 0)
    if (zero) excluded.push(s.key)
    return !zero
  })
  const keys = keep.map((k) => k.s.key)
  const matrix = keep.map((k) => k.row)
  const base = { draws: o.draws, block: o.block, seed: o.seed }
  log(`aile K = ${all.length} (dışlanan ${excluded.length}), ortak pencere ${win.dates[0]}..${win.dates[win.dates.length - 1]} n = ${win.dates.length}`)
  const res: Record<string, unknown> = {
    vstar: o.vkey.split('/')[1], vkey: o.vkey, K: keys.length, n: win.dates.length, window: [win.dates[0], win.dates[win.dates.length - 1]], counts, excluded,
    studentized: rcOne(keys, matrix, o.vkey, base, 'studentized'),
    scaled: rcOne(keys, matrix, o.vkey, base, 'scaled'),
  }
  const s14 = keys.map((k, i) => ({ k, i })).filter(({ k }) => k.startsWith('s14-div/'))
  if (s14.length > 0 && s14.some(({ k }) => k === o.vkey)) {
    const sk = s14.map((x) => x.k)
    res.s14Only = {
      common: { studentized: rcOne(sk, s14.map((x) => matrix[x.i]), o.vkey, base, 'studentized'), scaled: rcOne(sk, s14.map((x) => matrix[x.i]), o.vkey, base, 'scaled') },
    }
    // Tam pencere (S14'ün kendi ekseni, n = 1948): zero-trade dışlaması yok sayılır, aynı kural.
    const full = alignWindow(all.filter((s) => s.family === 's14-div' && !excluded.includes(s.key)), '0000-00-00', '9999-12-31')
    ;(res.s14Only as Record<string, unknown>).full = {
      studentized: rcOne(sk, full.matrix, o.vkey, base, 'studentized'), scaled: rcOne(sk, full.matrix, o.vkey, base, 'scaled'),
    }
  }
  // d1: aynı aile d1 dosyalarından (eksik varsa atlanır).
  try {
    const d1 = loadFamily(root, 'd1').filter((s) => !o.exclude.includes(s.family) && !excluded.includes(s.key))
    if (d1.length === keys.length) {
      const w1 = alignWindow(d1, RC_WINDOW.from, RC_WINDOW.to)
      const k1 = d1.map((s) => s.key)
      res.d1 = { studentized: rcOne(k1, w1.matrix, o.vkey, base, 'studentized'), scaled: rcOne(k1, w1.matrix, o.vkey, base, 'scaled') }
    } else res.d1 = { skipped: `d1 dosya sayısı ${d1.length} != ${keys.length}` }
  } catch (e) {
    res.d1 = { skipped: (e as Error).message }
  }
  return res
}

// ---------------------------------------------------------------------------------------------------------------------

function argOf(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

function main(): void {
  const args = process.argv.slice(2)
  const dir = argOf(args, '--dir') ?? S14_RESULTS_DIR
  if (args.includes('--rc')) {
    const root = argOf(args, '--root') ?? join(dir, '..')
    const gate = args.includes('--gate-s12')
    let vkey: string
    if (gate) vkey = 's12-alert/S12-01'
    else {
      const id = argOf(args, '--vstar') ?? selectVStar(diskStore(dir)).id
      if (!id) throw new Error('v* seçilemedi (doğrulama d0 dosyaları eksik ya da uygun varyant yok); --vstar S14-xx verin')
      vkey = `s14-div/${id}`
    }
    const exp = { ...RC_EXPECTED }
    if (gate) delete exp['s14-div']
    const res = computeRc(root, {
      vkey, draws: Number(argOf(args, '--draws') ?? 2000), block: Number(argOf(args, '--block') ?? 20), seed: Number(argOf(args, '--seed') ?? S14_FIXED.placeboSeed),
      force: args.includes('--force'), exclude: gate ? ['s14-div'] : [], expected: exp,
    }, console.log)
    const out = join(dir, gate ? 'rc-s12-gate.json' : 'rc.json')
    writeFileSync(out, JSON.stringify(res))
    const st = res.studentized as RcRow, sc = res.scaled as RcRow
    console.log(`${vkey}: studentize c95 ${fx(st.c95, 3)} T ${fx(st.T, 3)} p ${fx(st.p, 4)} | geleneksel c95 ${fx(sc.c95, 3)} T ${fx(sc.T, 3)} p ${fx(sc.p, 4)} (K ${st.K}, n ${st.n})`)
    if (gate) {
      const ok = Math.abs(st.c95 - 3.276) < 0.0015 && Math.abs(st.T - -3.765) < 0.0015 && Math.abs(sc.c95 - 8.251) < 0.0015
      console.log(`S12 kapısı (yayımlanmış: studentize c95 3.276, T(S12-01) −3.765; geleneksel c95 8.251): ${ok ? 'YENİDEN ÜRETİLDİ' : 'ÜRETİLEMEDİ — K1\'e güvenmeyin'}`)
    }
    console.log(`yazıldı: ${out}`)
    return
  }
  const store = diskStore(dir)
  const rep = buildReport(store)
  const out = argOf(args, '--out') ?? join(dir, 'report.json')
  for (const l of formatReport(rep)) console.log(l)
  writeFileSync(out, JSON.stringify(rep))
  console.log(`yazıldı: ${out}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
