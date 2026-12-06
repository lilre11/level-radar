// S11: delta-nötr funding carry (spot long + USDT perp short), mühürlü ön kayıt docs/research/2026-12-07-s11-on-kayit.md.
// Simülasyon carry.ts'tedir (iki bacak, marj kovası, yeniden dengeleme). Bu modül: başlangıç ayı A ve evren kuralları (§1),
// varyantlar (§5) ve AO kıyasları, veri yükleme (mühürlü yükleyiciler), kırpma değişmezliği, dilim raporları (§6, §8),
// K7 dairesel kaydırma plasebosu, K8 yalnız-OKX ve maliyet duyarlılıkları, çıktı dosyaları ve deneme günlüğü.
//
// Her varyant tek kesintisiz simülasyonla A'dan (ilk karar anı A, ilk işlem mumu A − 1h'in kapanışı) 2025-12-31 23:00
// mumunun kapanışına (zorunlu çıkış) kadar koşar; --split yalnızca raporlanan dilimi seçer (eğitim A..2023-12-31,
// doğrulama 2024..2025, trainval A..2025). Duman kipi (yalnız --split train) veriyi 2024-01-01'de keser, zorunlu çıkış
// yapmaz (eğitim dilimi tam koşununkiyle aynıdır) ve scratch/ altına + trials-scratch.jsonl'a yazar.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  COST_CASES, S11_COSTS, SLOT_MS, applyDelay, circularShift, decide, decisionGrid, eventsKnownBy, k7Shifts, prepareSlots,
  simulateSleeve, sleeveDaily,
} from '../carry.ts'
import type { CarryCosts, CarryTrade, Plan, SleeveData, SleeveDaily, SleeveResult, Slot } from '../carry.ts'
import { DAY_MS, HOLDOUT_TS, HOUR_MS, SPLITS, loadFundingSourced, loadFundingTs, loadHourly, loadSpot1h, loadSpot1hTs } from '../data.ts'
import type { Bar, LoadOptions, SourcedFundingEvent, SplitName } from '../data.ts'
import { maxDrawdown, perYear, summarize } from '../metrics.ts'
import type { Summary } from '../metrics.ts'
import { percentileOf, quantile, sharpe, sharpeCI } from '../stats.ts'
import type { Params } from '../strategy.ts'

export const S11_NAME = 's11-carry'
/** Simülasyon sonu (dahil değil) ve zorunlu çıkış anı: 2025-12-31 23:00 mumunun kapanışı. */
export const S11_END = HOLDOUT_TS
export const VALIDATE_FROM = SPLITS.validate.from
export const SMOKE_END = SPLITS.train.to
/** §1: A en geç 2022-07 (eğitim ≥ 18 ay); sonrası durdurma. */
export const LATEST_START = Date.UTC(2022, 6, 1)
export const MIN_COVERAGE = 0.95
export const MIN_U12 = 6
export const WARMUP_MS = 7 * DAY_MS
export const K7_DRAWS = 200
export const K7_SEED = 20261205
/** §4 OKX formül rejimi aday geçiş tarihleri (yalnız rapor). */
export const REGIME_DATES = ['2024-03-05', '2025-04-01']
/** §8 kuyruk riski: kol bazında aylık net getiri. */
export const TAIL_MONTHS = ['2022-05', '2022-11']
export const NOTIONAL_REF_RATE = 0.05

export const BTC = 'BTC-USDT-SWAP'
export const ETH = 'ETH-USDT-SWAP'
export const U2 = [BTC, ETH]

const universePath = fileURLToPath(new URL('../../../data/research/universe.json', import.meta.url))

/** Dondurulmuş 12 sembol (data/research/universe.json). */
export function universe12(): string[] {
  const u = JSON.parse(readFileSync(universePath, 'utf8')) as { universe: { instId: string }[] }
  return u.universe.map((x) => x.instId)
}

export interface S11Variant {
  id: string
  params: Params
  /** false: AO kıyası (deneme değildir, v* olamaz). */
  trial: boolean
}

/** §5 ızgarası (8 deneme) ve AO kıyasları (trial: false). */
export function s11Variants(): S11Variant[] {
  const out: S11Variant[] = []
  let k = 1
  for (const universe of ['U2', 'U12']) {
    for (const l of [3, 21]) {
      for (const xIn of [0.0001, 0.0003]) {
        out.push({ id: `S11-${String(k++).padStart(2, '0')}`, params: { universe, l, xIn, xOut: 0 }, trial: true })
      }
    }
  }
  out.push({ id: 'AO-U2', params: { universe: 'U2', ao: true }, trial: false })
  out.push({ id: 'AO-U12', params: { universe: 'U12', ao: true }, trial: false })
  return out
}

export const s11Carry = { kind: 'carry' as const, name: S11_NAME, variants: s11Variants }

// ---------------------------------------------------------------- başlangıç ayı ve evren (§1)

const monthStart = (y: number, m: number): number => Date.UTC(y, m, 1)
const nextMonth = (ts: number): number => {
  const d = new Date(ts)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
}
const iso = (ts: number): string => new Date(ts).toISOString()

/** Ay içindeki 8 saatlik yuvalardan OKX kaydı olanların payı. */
export function okxMonthCoverage(events: { ts: number; source: string }[], month: number): number {
  const end = nextMonth(month)
  const slots = new Set<number>()
  for (const e of events) {
    if (e.source !== 'okx') continue
    const slot = Math.round(Math.round(e.ts / 60_000) * 60_000 / SLOT_MS) * SLOT_MS
    if (slot >= month && slot < end) slots.add(slot)
  }
  return slots.size / ((end - month) / SLOT_MS)
}

/** Spot kapsamı: [from, end) beklenen saatlerinden mevcut olanların payı ve ilk mumun from'dan önce/da olması. */
export function spotCoverageFrom(ts: number[], from: number, end: number): { coverage: number; firstOk: boolean } {
  let n = 0
  for (const t of ts) if (t >= from && t < end) n++
  return { coverage: n / ((end - from) / HOUR_MS), firstOk: ts.length > 0 && ts[0] <= from }
}

/**
 * Başlangıç ayı A: (a) BTC ve ETH'de OKX funding o ayın yuvalarının ≥ %95'i ve (b) BTC ve ETH spot 1H [A, end)
 * saatlerinin ≥ %95'i, ilk spot mumu ≤ A. İlk tam UTC ayı; bulunamazsa NaN.
 */
export function startMonth(funding: Record<string, { ts: number; source: string }[]>, spotTs: Record<string, number[]>, end: number, firstMonth = monthStart(2020, 0)): number {
  for (let m = firstMonth; nextMonth(m) <= end; m = nextMonth(m)) {
    const ok = U2.every((s) => {
      const sp = spotCoverageFrom(spotTs[s] ?? [], m, end)
      return okxMonthCoverage(funding[s] ?? [], m) >= MIN_COVERAGE && sp.coverage >= MIN_COVERAGE && sp.firstOk
    })
    if (ok) return m
  }
  return NaN
}

export interface UniverseInfo {
  a: number
  /** §1 mekanik kuralın verdiği A (startOverride yoksa a ile aynı). */
  aRule: number
  /** Sembol başına spot kapsamı [A, end) ve ilk mum koşulu. */
  spot: Record<string, { coverage: number; firstOk: boolean; included: boolean }>
  okxCoverageA: Record<string, number>
  u12: string[]
  u12Runs: boolean
}

/**
 * A ve U12 (yalnız zaman damgaları ve funding kaynağı; fiyat ve oran okunmaz; tam mühürlü aralık, duman kipinde de). BTC/ETH sağlamazsa ya da A > 2022-07 ise hata.
 * startOverride: A'yı elle verir (Sapma kaydı kararı için; mekanik A ayrıca aRule'da döner).
 */
export function resolveUniverse(symbols12: string[], opts: LoadOptions, startOverride?: number): UniverseInfo {
  const funding: Record<string, { ts: number; source: string }[]> = {}
  const spotTs: Record<string, number[]> = {}
  for (const s of new Set([...U2, ...symbols12])) {
    spotTs[s] = loadSpot1hTs(s, monthStart(2020, 0), S11_END, opts)
    if (U2.includes(s)) funding[s] = loadFundingTs(s, monthStart(2020, 0), S11_END, opts)
  }
  const aRule = startMonth(funding, spotTs, S11_END)
  if (startOverride !== undefined && (new Date(startOverride).getUTCDate() !== 1 || startOverride % DAY_MS !== 0)) throw new Error('--start-month bir ay başı olmalı (YYYY-MM)')
  const a = startOverride ?? aRule
  if (!Number.isFinite(a)) throw new Error('S11 çalışmaz: §1 başlangıç ayı koşulu hiçbir ayda sağlanmıyor')
  if (a > LATEST_START) throw new Error(`S11 çalışmaz (§1 durdurma): A = ${iso(a).slice(0, 7)} > 2022-07`)
  const spot: UniverseInfo['spot'] = {}
  for (const s of Object.keys(spotTs)) {
    const c = spotCoverageFrom(spotTs[s], a, S11_END)
    spot[s] = { ...c, included: c.coverage >= MIN_COVERAGE && c.firstOk }
  }
  for (const s of U2) if (!spot[s].included) throw new Error(`S11 çalışmaz: ${s} spot kapsamı koşulu sağlanmıyor`)
  const u12 = symbols12.filter((s) => spot[s].included)
  return {
    a, aRule, spot, okxCoverageA: Object.fromEntries(U2.map((s) => [s, okxMonthCoverage(funding[s], a)])), u12, u12Runs: u12.length >= MIN_U12,
  }
}

// ---------------------------------------------------------------- veri

export interface SleeveInput {
  data: SleeveData
  /** Tüm olaylar (ısınma dahil), kırpma denetimi ve tanılar için. */
  events: SourcedFundingEvent[]
}

/** Saatlik ızgara [t0, tEnd): spot ve perp kapanışları, perp high; eksik NaN. */
export function buildSleeveData(symbol: string, perp: Bar[], spot: Bar[], slots: Map<number, Slot>, t0: number, tEnd: number): SleeveData {
  const n = Math.max(0, Math.round((tEnd - t0) / HOUR_MS))
  const nan = (): Float64Array => new Float64Array(n).fill(NaN)
  const d: SleeveData = { symbol, t0, spotC: nan(), perpC: nan(), perpH: nan(), slots }
  for (const b of perp) {
    const k = (b.ts - t0) / HOUR_MS
    if (k >= 0 && k < n && Number.isInteger(k)) { d.perpC[k] = b.c; d.perpH[k] = b.h }
  }
  for (const b of spot) {
    const k = (b.ts - t0) / HOUR_MS
    if (k >= 0 && k < n && Number.isInteger(k)) d.spotC[k] = b.c
  }
  return d
}

/** Kolun ilk n saatine kırpılmış kopyası. */
function truncateData(d: SleeveData, n: number, slots: Map<number, Slot>): SleeveData {
  return { ...d, spotC: d.spotC.slice(0, n), perpC: d.perpC.slice(0, n), perpH: d.perpH.slice(0, n), slots }
}

// ---------------------------------------------------------------- plan ve kırpma değişmezliği

export interface SignalParams {
  ao: boolean
  l: number
  xIn: number
  xOut: number
}

export function signalParams(p: Params): SignalParams {
  return { ao: p.ao === true, l: Number(p.l), xIn: Number(p.xIn), xOut: Number(p.xOut ?? 0) }
}

/** Kolun planı: AO'da ilk andan itibaren hep içeride; aksi halde F_L kuralı ve gecikme. */
export function makePlan(slots: Map<number, Slot>, grid: number[], sp: SignalParams, delay: 0 | 1, forceExitAt: number): { plan: Plan; fl: Float64Array; decided: Uint8Array } {
  if (sp.ao) {
    const state = new Uint8Array(grid.length).fill(1)
    return { plan: { grid, state, forceExitAt }, fl: new Float64Array(grid.length).fill(NaN), decided: state }
  }
  const { fl, state } = decide(slots, grid, sp.l, sp.xIn, sp.xOut)
  return { plan: { grid, state: applyDelay(state, delay), forceExitAt }, fl, decided: state }
}

/**
 * Kırpma değişmezliği (§12): veri cut anında kesildiğinde (mumlar kapanışı ≤ cut, funding bilinme anı ≤ cut) cut'a kadarki
 * F_L, karar durumu ve fiilen pozisyonda olma serisi değişmemeli. Özsermaye karşılaştırılmaz: geç yayımlanan (yuva
 * sınırından sonra kaydedilen) oranlar PnL'de yuva sınırında ödenir ve bu tasarım gereği kırpmaya göre değişmez değildir.
 */
export function checkCarryLookahead(input: SleeveInput, sp: SignalParams, delay: 0 | 1, okxOnly: boolean, grid: number[], forceExitAt: number, cuts: number[], costs: CarryCosts): string[] {
  const d = input.data
  const full = makePlan(d.slots, grid, sp, delay, forceExitAt)
  const fullRes = simulateSleeve(d, full.plan, costs)
  const bad: string[] = []
  for (const cut of cuts) {
    const slots = prepareSlots(eventsKnownBy(input.events, cut), okxOnly)
    const g = grid.filter((x) => x <= cut)
    const part = makePlan(slots, g, sp, delay, forceExitAt)
    for (let i = 0; i < g.length; i++) {
      const a = full.fl[i], b = part.fl[i]
      if (!(Object.is(a, b) || (Number.isNaN(a) && Number.isNaN(b))) || full.decided[i] !== part.decided[i] || full.plan.state[i] !== part.plan.state[i]) {
        bad.push(`${d.symbol} kesim=${iso(cut)} karar ${iso(g[i])}: F_L ${a}/${b} durum ${full.plan.state[i]}/${part.plan.state[i]}`)
        break
      }
    }
    const nh = Math.max(0, Math.floor((cut - d.t0) / HOUR_MS))
    const pr = simulateSleeve(truncateData(d, nh, slots), part.plan, costs)
    for (let k = 0; k < nh; k++) {
      if (pr.held[k] !== fullRes.held[k]) {
        bad.push(`${d.symbol} kesim=${iso(cut)} saat ${iso(d.t0 + k * HOUR_MS)}: pozisyon ${fullRes.held[k]}/${pr.held[k]}`)
        break
      }
    }
    // Kesimin kapanışındaki işlem de aynı olmalı (pozisyon kesim saatinden sonra görünür): giriş/çıkış zamanları.
    const tr = (x: SleeveResult): string => x.trades.filter((t) => t.entryTs <= cut).map((t) => `${t.entryTs}-${t.exitTs <= cut ? t.exitTs : 'açık'}`).join(',')
    if (tr(pr) !== tr(fullRes)) bad.push(`${d.symbol} kesim=${iso(cut)}: işlem zamanları farklı`)
  }
  return bad
}

/** Izgarada eşit aralıklı 5 kesim (son an dahil); kesimler karar anlarıdır (geç yayımlanan oranlara en duyarlı nokta). */
export function carryCuts(grid: number[], count = 5): number[] {
  if (grid.length === 0) return []
  const out = new Set<number>([grid[grid.length - 1]])
  for (let j = 1; j < count; j++) out.add(grid[Math.floor(((grid.length - 1) * j) / count)])
  return [...out].sort((a, b) => a - b)
}

// ---------------------------------------------------------------- dilim raporu

export interface SliceReport {
  dates: string[]
  daily: number[]
  metrics: {
    summary: Summary
    sharpeCI: { lo: number; hi: number }
    perYear: Record<string, Summary>
    /** Pozisyonda geçen kol-saat payı. */
    exposure: number
    trades: { n: number; avgHoldHours: number; rebalances: { u: number; w: number } }
    /** Günlük bileşen getirilerinin (bileşen / önceki gün sonu E, kollar ortalaması) toplamları. */
    decomposition: { funding: number; basis: number; spotCost: number; perpCost: number; rebalCost: number }
    decompositionPerYear: Record<string, { funding: number; basis: number; spotCost: number; perpCost: number; rebalCost: number; net: number }>
    /** Notional başına yıllık net getiri (Σ PnL / Σ notional-gün × 365) ve − %5 referans. */
    perNotionalAnnual: number
    perNotionalMinusRef: number
    fundingSources: { okx: number; binance: number; missing: number }
    perSleeve: Record<string, { totalReturn: number; funding: number; basis: number; spotCost: number; perpCost: number; rebalCost: number; trades: number; exposure: number }>
    regime: Record<string, { before: { exposure: number; totalReturn: number }; after: { exposure: number; totalReturn: number } }>
    tail: {
      worstDays: { date: string; ret: number }[]
      worstHour: { ts: string; ret: number }
      maxDrawdown: number
      longestDrawdownDays: number
      worstBasisTrades: { symbol: string; entry: string; maxAdverseBasis: number }[]
      basisMoveHours: number
      maxU: number
      worstUTrades: { symbol: string; entry: string; maxU: number }[]
      uRebalances: number
      uHighHours: number
      worstFunding: { symbol: string; ts: string; rate: number; ret: number } | null
      negativeFunding: { slots: number; sumRate: number; sumRet: number }
      monthly: Record<string, Record<string, number>>
    }
    diagnostics: { missingHours: Record<string, Record<string, { spot: number; perp: number }>> }
  }
  tradeList: (Omit<CarryTrade, 'entryTs' | 'exitTs'> & { entry: string; exit: string | null })[]
}

export interface SleeveRun {
  res: SleeveResult
  daily: SleeveDaily
}

const day = (ts: number): string => iso(ts).slice(0, 10)

/** [from, to) dilimi: günlük seriler takvim gününe, işlemler giriş zamanına (2024-01-01 kesimi: doğrulamada parça sayılır). */
export function reportSlice(runs: SleeveRun[], simFrom: number, from: number, to: number, seed: number): SliceReport {
  if (runs.length === 0) throw new Error('kol yok')
  const dayFrom0 = Math.floor(simFrom / DAY_MS)
  const d0 = Math.floor(from / DAY_MS) - dayFrom0
  const days = Math.min(Math.floor(to / DAY_MS) - dayFrom0, runs[0].daily.eqEnd.length) - d0
  if (days <= 0) throw new Error('dilimde gün yok')
  const dates: string[] = []
  const daily = new Array<number>(days).fill(0)
  const comp = { funding: new Array<number>(days).fill(0), basis: new Array<number>(days).fill(0), spotCost: new Array<number>(days).fill(0), perpCost: new Array<number>(days).fill(0), rebalCost: new Array<number>(days).fill(0) }
  const perSleeve: SliceReport['metrics']['perSleeve'] = {}
  let held = 0, hours = 0, pnlAbs = 0, notionalDays = 0
  const sleeveRets: number[][] = []
  for (let i = 0; i < days; i++) dates.push(day((dayFrom0 + d0 + i) * DAY_MS))
  for (const { res, daily: sd } of runs) {
    const rets: number[] = []
    let eq = 1
    const ps = { totalReturn: 0, funding: 0, basis: 0, spotCost: 0, perpCost: 0, rebalCost: 0, trades: 0, exposure: 0 }
    let sh = 0, sH = 0
    for (let i = 0; i < days; i++) {
      const di = d0 + i
      const prev = di === 0 ? sd.eqStart : sd.eqEnd[di - 1]
      const r = sd.eqEnd[di] / prev - 1
      rets.push(r)
      eq *= 1 + r
      daily[i] += r / runs.length
      const c = { funding: sd.funding[di] / prev, basis: sd.basis[di] / prev, spotCost: sd.spotCost[di] / prev, perpCost: sd.perpCost[di] / prev, rebalCost: sd.rebalCost[di] / prev }
      for (const k of Object.keys(comp) as (keyof typeof comp)[]) { comp[k][i] += c[k] / runs.length; ps[k] += c[k] }
      sh += sd.heldHours[di]
      sH += sd.hours[di]
      pnlAbs += sd.eqEnd[di] - prev
      notionalDays += sd.notionalHours[di] / 24
    }
    held += sh
    hours += sH
    ps.totalReturn = eq - 1
    ps.exposure = sH > 0 ? sh / sH : 0
    perSleeve[res.symbol] = ps
    sleeveRets.push(rets)
  }
  // İşlemler: girişi dilimde olanlar + (dilim 2024-01-01'de başlıyorsa) kesimi aşan parçalar.
  const pieces: { t: CarryTrade; start: number; end: number }[] = []
  for (const { res } of runs) {
    for (const t of res.trades) {
      const end = Number.isFinite(t.exitTs) ? t.exitTs : res.t0 + res.eq.length * HOUR_MS
      if (t.entryTs >= from && t.entryTs < to) pieces.push({ t, start: t.entryTs, end })
      else if (from === VALIDATE_FROM && t.entryTs < from && end > from) pieces.push({ t, start: from, end })
    }
    perSleeve[res.symbol].trades = pieces.filter((p) => p.t.symbol === res.symbol).length
  }
  const inSlice = (ts: number): boolean => ts >= from && ts < to
  let uReb = 0, wReb = 0
  for (const { res } of runs) {
    for (const rb of res.rebalances) {
      if (!inSlice(rb.ts)) continue
      if (rb.kind === 'u') uReb++
      else wReb++
    }
  }
  // Funding kaynakları ve kuyruk.
  const src = { okx: 0, binance: 0, missing: 0 }
  let worstFunding: SliceReport['metrics']['tail']['worstFunding'] = null
  const neg = { slots: 0, sumRate: 0, sumRet: 0 }
  for (const { res } of runs) {
    for (const h of res.fundingHits) {
      if (!inSlice(h.ts)) continue
      if (h.src === 0) src.okx++
      else if (h.src === 1) src.binance++
      else src.missing++
      if (h.src !== 2 && h.rate < 0) { neg.slots++; neg.sumRate += h.rate; neg.sumRet += h.ret }
      if (h.src !== 2 && (worstFunding === null || h.ret < worstFunding.ret)) worstFunding = { symbol: res.symbol, ts: iso(h.ts), rate: h.rate, ret: h.ret }
    }
  }
  // Saatlik portföy (en kötü saat), baz ve u bayrakları, eksik saatler.
  let worstHour = { ts: '', ret: Infinity }
  let basisMoveHours = 0, uHighHours = 0
  const missingHours: SliceReport['metrics']['diagnostics']['missingHours'] = {}
  const t0 = runs[0].res.t0
  const nH = runs[0].res.eq.length
  for (let k = 0; k < nH; k++) {
    const open = t0 + k * HOUR_MS
    if (open < from || open >= to) continue
    let r = 0
    for (const { res } of runs) {
      const prev = k === 0 ? 1 : res.eq[k - 1]
      r += (res.eq[k] / prev - 1) / runs.length
      basisMoveHours += res.basisMove[k]
      uHighHours += res.uHigh[k]
      if (res.spotMissing[k] || res.perpMissing[k]) {
        const y = iso(open).slice(0, 4)
        const m = (missingHours[res.symbol] ??= {})
        const e = (m[y] ??= { spot: 0, perp: 0 })
        e.spot += res.spotMissing[k]
        e.perp += res.perpMissing[k]
      }
    }
    if (r < worstHour.ret) worstHour = { ts: iso(open), ret: r }
  }
  const trades = pieces.map((p) => p.t)
  const uniqTrades = [...new Set(trades)]
  const regime: SliceReport['metrics']['regime'] = {}
  for (const rd of REGIME_DATES) {
    const cut = Date.parse(`${rd}T00:00:00Z`)
    const part = (lo: number, hi: number): { exposure: number; totalReturn: number } => {
      let eq = 1, h = 0, n = 0
      for (let i = 0; i < days; i++) {
        const ts = (dayFrom0 + d0 + i) * DAY_MS
        if (ts < lo || ts >= hi) continue
        eq *= 1 + daily[i]
        for (const { daily: sd } of runs) { h += sd.heldHours[d0 + i]; n += sd.hours[d0 + i] }
      }
      return { exposure: n > 0 ? h / n : 0, totalReturn: eq - 1 }
    }
    regime[rd] = { before: part(from, cut), after: part(cut, to) }
  }
  const monthly: Record<string, Record<string, number>> = {}
  for (const mo of TAIL_MONTHS) {
    sleeveRets.forEach((rets, j) => {
      let eq = 1, any = false
      rets.forEach((r, i) => { if (dates[i].startsWith(mo)) { eq *= 1 + r; any = true } })
      if (any) (monthly[mo] ??= {})[runs[j].res.symbol] = eq - 1
    })
  }
  const sorted = daily.map((r, i) => ({ date: dates[i], ret: r })).sort((a, b) => a.ret - b.ret)
  const sumYear: SliceReport['metrics']['decompositionPerYear'] = {}
  dates.forEach((dt, i) => {
    const y = dt.slice(0, 4)
    const e = (sumYear[y] ??= { funding: 0, basis: 0, spotCost: 0, perpCost: 0, rebalCost: 0, net: 0 })
    e.funding += comp.funding[i]; e.basis += comp.basis[i]; e.spotCost += comp.spotCost[i]; e.perpCost += comp.perpCost[i]; e.rebalCost += comp.rebalCost[i]; e.net += daily[i]
  })
  const sum = (a: number[]): number => a.reduce((x, y) => x + y, 0)
  const perNotional = notionalDays > 0 ? (pnlAbs / notionalDays) * 365 : 0
  return {
    dates,
    daily,
    metrics: {
      summary: summarize(daily),
      sharpeCI: sharpeCI(daily, { reps: 1000, meanBlock: 10, seed }),
      perYear: perYear(dates, daily),
      exposure: hours > 0 ? held / hours : 0,
      trades: { n: pieces.length, avgHoldHours: pieces.length > 0 ? sum(pieces.map((p) => (Math.min(p.end, to) - p.start) / HOUR_MS)) / pieces.length : 0, rebalances: { u: uReb, w: wReb } },
      decomposition: { funding: sum(comp.funding), basis: sum(comp.basis), spotCost: sum(comp.spotCost), perpCost: sum(comp.perpCost), rebalCost: sum(comp.rebalCost) },
      decompositionPerYear: sumYear,
      perNotionalAnnual: perNotional,
      perNotionalMinusRef: perNotional - NOTIONAL_REF_RATE,
      fundingSources: src,
      perSleeve,
      regime,
      tail: {
        worstDays: sorted.slice(0, 10),
        worstHour,
        maxDrawdown: maxDrawdown(daily),
        longestDrawdownDays: longestDrawdown(daily),
        worstBasisTrades: uniqTrades.slice().sort((a, b) => b.maxAdverseBasis - a.maxAdverseBasis).slice(0, 10).map((t) => ({ symbol: t.symbol, entry: iso(t.entryTs), maxAdverseBasis: t.maxAdverseBasis })),
        basisMoveHours,
        maxU: uniqTrades.reduce((x, t) => Math.max(x, t.maxU), -Infinity),
        worstUTrades: uniqTrades.slice().sort((a, b) => b.maxU - a.maxU).slice(0, 10).map((t) => ({ symbol: t.symbol, entry: iso(t.entryTs), maxU: t.maxU })),
        uRebalances: uReb,
        uHighHours,
        worstFunding,
        negativeFunding: neg,
        monthly,
      },
      diagnostics: { missingHours },
    },
    tradeList: uniqTrades.map(({ entryTs, exitTs, ...rest }) => ({ ...rest, entry: iso(entryTs), exit: Number.isFinite(exitTs) ? iso(exitTs) : null })),
  }
}

/** En uzun düşüş süresi (gün): zirveden yeni zirveye (ya da seri sonuna) kadar. */
export function longestDrawdown(daily: number[]): number {
  let eq = 1, peak = 1, start = -1, best = 0
  daily.forEach((r, i) => {
    eq *= 1 + r
    if (eq >= peak) {
      if (start >= 0) best = Math.max(best, i - start)
      peak = eq
      start = -1
    } else if (start < 0) start = i
  })
  if (start >= 0) best = Math.max(best, daily.length - start)
  return best
}

// ---------------------------------------------------------------- koşu

export interface S11RunOptions extends LoadOptions {
  split: SplitName
  delay: 0 | 1
  variantIds?: string[]
  smoke?: boolean
  /** K8: yalnız OKX funding (PnL ve sinyal); sonek .okx, trial: false. */
  okxOnly?: boolean
  /** Maliyet duyarlılığı (COST_CASES anahtarı); sonek .<ad>, trial: false. */
  costCase?: string
  /** K7 çekiliş sayısı (yalnız --split validate, d0): <id>.validate.d0.k7.json. */
  k7Draws?: number
  seed: number
  outDir: string
  /** Testler için U12 sembol listesi (varsayılan universe.json). */
  symbols12?: string[]
  /** A'yı elle ver (UTC ay başı, ms); §1 mekanik kuralından sapma, Sapma kaydı gerektirir. */
  startMonth?: number
  /** Kırpma değişmezliği kesim sayısı (varsayılan 5). */
  lookaheadCuts?: number
  log?: (line: string) => void
}

export interface S11VariantOutput {
  variantId: string
  params: Params
  trial: boolean
  report: SliceReport
  k7?: K7Result
}

export interface K7Result {
  real: number
  shift0: number
  draws: number[]
  p95: number
  percentile: number
  slots: number
  seed: number
  pass: boolean
}

interface Loaded {
  info: UniverseInfo
  inputs: Record<string, SleeveInput>
  simFrom: number
  simEnd: number
  lastClose: number
}

/** Kolların verisi: perp 1H, spot 1H, funding (A − 7 gün ısınma); [A − 1h, simEnd) saatlik ızgara. */
export function loadS11(symbols: string[], info: UniverseInfo, simEnd: number, okxOnly: boolean, opts: LoadOptions): Loaded {
  const a = info.a
  const t0 = a - HOUR_MS
  const inputs: Record<string, SleeveInput> = {}
  for (const s of symbols) {
    const perp = loadHourly(s, t0, simEnd, opts)
    const spot = loadSpot1h(s, t0, simEnd, opts)
    const events = loadFundingSourced(s, a - WARMUP_MS, simEnd, opts)
    if (perp.length === 0 || spot.length === 0) throw new Error(`${s}: A'dan itibaren perp ya da spot mum yok`)
    inputs[s] = { data: buildSleeveData(s, perp, spot, prepareSlots(events, okxOnly), t0, simEnd), events }
  }
  return { info, inputs, simFrom: a, simEnd, lastClose: simEnd }
}

/**
 * Veri tanıları (§1, §8): sembol başına [A, simEnd) yuvalarından birleşik oranı olmayanlar (yalnız OKX kipinde OKX'siz),
 * OKX'siz (Binance vekilli) yuvalar, ardışık OKX kayıtları arasında 8 saatten farklı aralıklar ve spot kapsamı.
 */
export function dataDiagnostics(l: Loaded, symbols: string[]): Record<string, { slots: number; missingSlots: number; proxySlots: number; okxNon8h: number; spotCoverage: number }> {
  const out: ReturnType<typeof dataDiagnostics> = {}
  for (const s of symbols) {
    const { data, events } = l.inputs[s]
    let slots = 0, missing = 0, proxy = 0
    for (let t = l.simFrom; t < l.simEnd; t += SLOT_MS) {
      slots++
      const x = data.slots.get(t + SLOT_MS)
      if (!x) missing++
      else if (x.source === 'binance') proxy++
    }
    const okx = events.filter((e) => e.source === 'okx' && e.ts >= l.simFrom).map((e) => Math.round(e.ts / 60_000) * 60_000)
    let non8 = 0
    for (let i = 1; i < okx.length; i++) if (okx[i] - okx[i - 1] !== SLOT_MS) non8++
    out[s] = { slots, missingSlots: missing, proxySlots: proxy, okxNon8h: non8, spotCoverage: l.info.spot[s]?.coverage ?? NaN }
  }
  return out
}

/** Varyantın kollarını simüle eder (ileriye bakma denetimiyle); kol başına sonuç ve günlük seriler. */
export function simulateVariant(l: Loaded, symbols: string[], params: Params, delay: 0 | 1, okxOnly: boolean, costs: CarryCosts, cuts: number): { runs: SleeveRun[]; plans: Record<string, Plan> } {
  const sp = signalParams(params)
  const grid = decisionGrid(l.simFrom, l.lastClose)
  const runs: SleeveRun[] = []
  const plans: Record<string, Plan> = {}
  for (const s of symbols) {
    const input = l.inputs[s]
    if (cuts > 0 && !sp.ao) {
      const bad = checkCarryLookahead(input, sp, delay, okxOnly, grid, S11_END, carryCuts(grid, cuts), costs)
      if (bad.length > 0) throw new Error(`S11/${s}: ileriye bakma tespit edildi\n${bad.slice(0, 5).join('\n')}`)
    }
    const { plan } = makePlan(input.data.slots, grid, sp, delay, S11_END)
    const res = simulateSleeve(input.data, plan, costs)
    runs.push({ res, daily: sleeveDaily(res, l.simFrom) })
    plans[s] = plan
  }
  return { runs, plans }
}

/**
 * K7 (§8): her kolun doğrulamadaki uygulanan içeride/dışarıda serisi (8 saatlik karar ızgarası, 2024-01-01 00:00'dan)
 * kendi bağımsız kaydırmasıyla (1..n−1) dairesel kaydırılır, doğrulama penceresi düz başlayıp (2023-12-31 23:00 mumunun
 * kapanışında, giriş maliyetiyle) zorunlu çıkışa kadar yeniden simüle edilir. Gerçek değer ana koşunun doğrulama Sharpe'ı.
 */
export function runK7(l: Loaded, symbols: string[], plans: Record<string, Plan>, real: number, costs: CarryCosts, draws: number, seed: number): K7Result {
  const grid = decisionGrid(VALIDATE_FROM, S11_END - SLOT_MS)
  const t0 = VALIDATE_FROM - HOUR_MS
  const k = (t0 - l.inputs[symbols[0]].data.t0) / HOUR_MS
  const states: Record<string, Uint8Array> = {}
  const data: Record<string, SleeveData> = {}
  for (const s of symbols) {
    const p = plans[s]
    const st = new Uint8Array(grid.length)
    let j = -1
    grid.forEach((g, i) => {
      while (j + 1 < p.grid.length && p.grid[j + 1] <= g) j++
      st[i] = j >= 0 ? p.state[j] : 0
    })
    states[s] = st
    const d = l.inputs[s].data
    data[s] = { ...d, t0, spotC: d.spotC.slice(k), perpC: d.perpC.slice(k), perpH: d.perpH.slice(k) }
  }
  const sim = (shift: (s: string, j: number) => number): number => {
    const runs = symbols.map((s, j) => {
      const res = simulateSleeve(data[s], { grid, state: circularShift(states[s], shift(s, j)), forceExitAt: S11_END }, costs)
      return { res, daily: sleeveDaily(res, VALIDATE_FROM) }
    })
    return sharpe(portfolioDaily(runs, VALIDATE_FROM, VALIDATE_FROM, S11_END))
  }
  const shifts = k7Shifts(symbols.length, grid.length, draws, seed)
  const out = shifts.map((row) => sim((_, j) => row[j]))
  const p95 = quantile(out.slice().sort((a, b) => a - b), 0.95)
  return { real, shift0: sim(() => 0), draws: out, p95, percentile: percentileOf(real, out), slots: grid.length, seed, pass: real > p95 }
}

/** Kolların [from, to) günlük getirilerinin eşit ağırlıklı ortalaması (sleeveDaily(res, simFrom) ile kurulmuş günler). */
export function portfolioDaily(runs: SleeveRun[], simFrom: number, from: number, to: number): number[] {
  const sf = Math.floor(simFrom / DAY_MS)
  const d0 = Math.floor(from / DAY_MS) - sf
  const days = Math.min(Math.floor(to / DAY_MS) - sf, runs[0].daily.eqEnd.length) - d0
  const out = new Array<number>(Math.max(0, days)).fill(0)
  for (const { daily } of runs) {
    for (let i = 0; i < days; i++) {
      const di = d0 + i
      const prev = di === 0 ? daily.eqStart : daily.eqEnd[di - 1]
      out[i] += (daily.eqEnd[di] / prev - 1) / runs.length
    }
  }
  return out
}

/** Bir varyant dosyasının adı: <id>.<split>.d<delay>[.okx][.<maliyet>][.bench]. */
export function s11FileBase(id: string, split: SplitName, delay: 0 | 1, o: { okxOnly?: boolean; costCase?: string; ao: boolean }): string {
  return `${id}.${split}.d${delay}${o.okxOnly ? '.okx' : ''}${o.costCase ? `.${o.costCase}` : ''}${o.ao ? '.bench' : ''}`
}

export function runS11(o: S11RunOptions, git: { commit: string | null; dirty: boolean | null }): S11VariantOutput[] {
  const log = o.log ?? ((x: string) => console.log(x))
  if (o.split === 'holdout' || o.holdout === true) throw new Error('S11: hold-out adımı (§10) bu koşucuda yok')
  if (o.smoke && o.split !== 'train') throw new Error('duman kipi yalnızca --split train ile (doğrulama verisinde duman koşusu yok)')
  if (o.k7Draws !== undefined && (o.split !== 'validate' || o.delay !== 0)) throw new Error('K7 yalnızca --split validate ve d0 ile')
  const costs = o.costCase === undefined ? S11_COSTS : COST_CASES[o.costCase]
  if (!costs) throw new Error(`bilinmeyen maliyet durumu: ${o.costCase} (${Object.keys(COST_CASES).join(', ')})`)
  const all = s11Variants()
  const variants = all.filter((v) => !o.variantIds || o.variantIds.length === 0 || o.variantIds.includes(v.id))
  if (variants.length === 0) throw new Error(`varyant yok: ${o.variantIds?.join(', ')} (mevcut: ${all.map((v) => v.id).join(', ')})`)
  const loadOpts: LoadOptions = { researchDbPath: o.researchDbPath, radarDbPath: o.radarDbPath, fundingDbPath: o.fundingDbPath, spotDbPath: o.spotDbPath }
  const sym12 = o.symbols12 ?? universe12()
  const info = resolveUniverse(sym12, loadOpts, o.startMonth)
  if (info.a !== info.aRule) log(`! S11: A elle verildi (${iso(info.a).slice(0, 7)}); §1 mekanik kuralı A = ${Number.isFinite(info.aRule) ? iso(info.aRule).slice(0, 7) : 'yok'} (Sapma kaydı gerekir)`)
  log(`S11: A = ${iso(info.a).slice(0, 7)} | OKX funding kapsamı A ayında ${JSON.stringify(info.okxCoverageA)}`)
  log(`  spot kapsamı [A, 2025-12-31]: ${Object.entries(info.spot).map(([s, c]) => `${s} ${(c.coverage * 100).toFixed(2)}%${c.firstOk ? '' : ' (geç başlıyor)'}${c.included ? '' : ' ÇIKAR'}`).join(', ')}`)
  log(`  U12 = ${info.u12.length} sembol${info.u12Runs ? '' : ` (< ${MIN_U12}: U12 varyantları çalıştırılmaz)`}`)
  const simEnd = o.smoke ? SMOKE_END : S11_END
  const needU12 = variants.some((v) => v.params.universe === 'U12')
  if (needU12 && !info.u12Runs) throw new Error(`U12 varyantları çalıştırılmaz: kapsamı sağlayan ${info.u12.length} < ${MIN_U12} sembol (§1)`)
  const loaded = loadS11(needU12 ? info.u12 : U2, info, simEnd, o.okxOnly === true, loadOpts)
  const split = SPLITS[o.split]
  const rFrom = Math.max(split.from, info.a), rTo = Math.min(split.to, simEnd)
  if (rTo <= rFrom) throw new Error(`${o.split}: pencerede veri yok`)

  const resultsDir = o.smoke ? join(o.outDir, 'scratch', 'results', S11_NAME) : join(o.outDir, 'results', S11_NAME)
  mkdirSync(resultsDir, { recursive: true })
  const trialsPath = join(o.outDir, o.smoke ? 'trials-scratch.jsonl' : 'trials.jsonl')
  const out: S11VariantOutput[] = []
  for (const v of variants) {
    const t0 = Date.now()
    const symbols = v.params.universe === 'U12' ? info.u12 : U2
    const ao = v.params.ao === true
    const { runs, plans } = simulateVariant(loaded, symbols, v.params, o.delay, o.okxOnly === true, costs, o.lookaheadCuts ?? 5)
    const report = reportSlice(runs, info.a, rFrom, rTo, o.seed)
    const trial = v.trial && !o.smoke && o.delay === 0 && !o.okxOnly && o.costCase === undefined && o.k7Draws === undefined
    const meta = {
      strategy: S11_NAME, variantId: v.id, params: v.params, split: o.split, delay: o.delay, holdout: false, seed: o.seed, trial,
      commit: git.commit, dirty: git.dirty, A: day(info.a), aRule: Number.isFinite(info.aRule) ? day(info.aRule) : null,
      ...(info.a !== info.aRule ? { startOverride: true } : {}), symbols, ...(o.smoke ? { smoke: true } : {}),
      ...(o.okxOnly ? { okxOnly: true } : {}), ...(o.costCase ? { costCase: o.costCase, costs } : {}),
    }
    const diagnostics = dataDiagnostics(loaded, symbols)
    const base = join(resultsDir, s11FileBase(v.id, o.split, o.delay, { okxOnly: o.okxOnly, costCase: o.costCase, ao }))
    const m = report.metrics
    let k7: K7Result | undefined
    if (o.k7Draws !== undefined) {
      k7 = runK7(loaded, symbols, plans, m.summary.sharpe, costs, o.k7Draws, K7_SEED)
      writeFileSync(`${base}.k7.json`, JSON.stringify({ ...meta, trial: false, control: 'k7', k7 }))
      const { draws: _draws, ...k7Row } = k7
      appendFileSync(trialsPath, JSON.stringify({ time: new Date().toISOString(), ...meta, trial: false, control: 'k7', metrics: { ...k7Row, draws: k7.draws.length } }) + '\n')
      log(`${v.id} K7: gerçek ${k7.real.toFixed(3)} kaydırmasız ${k7.shift0.toFixed(3)} p95 ${k7.p95.toFixed(3)} yüzdelik ${k7.percentile.toFixed(1)} -> ${k7.pass ? 'GEÇER' : 'GEÇMEZ'}`)
    } else {
      writeFileSync(`${base}.json`, JSON.stringify({ ...meta, dataDiagnostics: diagnostics, ...report }))
      appendFileSync(trialsPath, JSON.stringify({
        time: new Date().toISOString(), ...meta,
        metrics: { ...m.summary, sharpeCI: m.sharpeCI, exposure: m.exposure, trades: m.trades.n, avgHoldHours: m.trades.avgHoldHours, decomposition: m.decomposition },
      }) + '\n')
    }
    log(
      `${v.id}${ao ? ' (AO)' : ''}: işlem ${m.trades.n} ort. tutma ${(m.trades.avgHoldHours / 24).toFixed(1)} gün maruziyet ${(m.exposure * 100).toFixed(1)}%` +
        ` dengeleme u/w ${m.trades.rebalances.u}/${m.trades.rebalances.w} | funding kaynağı ${JSON.stringify(m.fundingSources)}` +
        (o.smoke ? '' : ` | Sharpe ${m.summary.sharpe.toFixed(2)} CAGR ${(m.summary.cagr * 100).toFixed(2)}% MaxDD ${(m.summary.maxDrawdown * 100).toFixed(2)}%`),
    )
    log(`  süre ${((Date.now() - t0) / 1000).toFixed(1)} sn`)
    out.push({ variantId: v.id, params: v.params, trial, report, k7 })
  }
  return out
}
