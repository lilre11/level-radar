// S11 iki bacaklı delta-nötr carry simülatörü (spot long + USDT perp short), ön kayıt docs/research/2026-12-07-s11-on-kayit.md.
// Mevcut simulate() tek pozisyonlu ve |pos| ≤ 1 sınırlıdır; carry kendi miktar biçimli modeliyle (§3) burada simüle edilir.
//
// Kol durumu: düz (E = nakit) ya da pozisyonda (Q coin spot, Q coin perp short, USDT marj kovası M, F_ref).
//   E_t = Q × S_t + M_t − Q × (F_t − F_ref). Funding ve TÜM maliyetler M'ye işler; spot ücreti Q'yu değiştirmez.
// Saatlik sıra (her 1H kapanışı t; S, F son mevcut kapanışlar):
//   1) u_t = Q × (H^F_t − F_ref) / M_{t−1} (M_{t−1}: önceki kapanıştaki kova, bu saatin funding'i öncesi) ≥ 0.5 -> bekleyen dengeleme.
//   2) Yerleşim anı t'ye eşit olan yuvanın oranı, saat boyunca tutulan Q ile bekleyen funding'e eklenir; perp kapanışı varsa
//      oran × Q × F_t olarak M'ye işlenir (yoksa bir sonraki mevcut perp kapanışıyla).
//   3) Spot ve perp kapanışlarının ikisi de varsa: baz PnL'i (aynı uç noktalarla), sonra hedef (karar ızgarası; zorunlu çıkış
//      anında 0). Çıkış > giriş > dengeleme (spot ağırlığı tetiği ya da bekleyen tetik). İkisi yoksa işlem ertelenir.
//   Böylece t kapanışında girilen pozisyon t yuvasının funding'ini almaz; t kapanışında çıkan pozisyon alır.
// Günlük atama: işlem t kapanışında olur ve kapanışı t olan mumun (açılışı t − 1h) gününe yazılır. Simülasyon from − 1h
// mumundan başlar (kapanışı from = ilk karar anı) ve o mumun işlemleri ilk güne sayılır (taban = işlem öncesi E = 1).
import { DAY_MS, HOUR_MS } from './data.ts'
import type { SourcedFundingEvent } from './data.ts'
import { DEFAULT_COSTS, costPerSide } from './pnl.ts'
import { makeRng } from './stats.ts'

export const SLOT_MS = 8 * HOUR_MS
const MIN_MS = 60_000
/** Eşik karşılaştırma toleransı (§4). */
export const THRESHOLD_EPS = 1e-10
/** Yeniden dengeleme tetikleri (§3). */
export const U_TRIGGER = 0.5
export const U_REPORT = 0.8
export const SPOT_WEIGHT_TRIGGER = 0.25
/** Pozisyondayken |saatlik baz değişimi| eşiği (§8 kuyruk riski). */
export const BASIS_MOVE_REPORT = 0.01

export interface CarryCosts {
  spotFee: number
  perpFee: number
  spotMajorSlipBps: number
  spotOtherSlipBps: number
  perpMajorSlipBps: number
  perpOtherSlipBps: number
}

/** §2: perp taker %0.05, spot taker %0.10 (varsayım); kayma iki bacakta BTC/ETH 2 bps, diğer 5 bps. */
export const S11_COSTS: CarryCosts = {
  spotFee: 0.001, perpFee: 0.0005, spotMajorSlipBps: 2, spotOtherSlipBps: 5, perpMajorSlipBps: 2, perpOtherSlipBps: 5,
}

/** §8 maliyet duyarlılıkları: (a) spot kayması ×2; (b) iki bacakta BTC/ETH kayması 4 bps. */
export const COST_CASES: Record<string, CarryCosts> = {
  spot2x: { ...S11_COSTS, spotMajorSlipBps: 4, spotOtherSlipBps: 10 },
  major4: { ...S11_COSTS, spotMajorSlipBps: 4, perpMajorSlipBps: 4 },
}

/** Taraf başı maliyet oranları (perp bacak mevcut costPerSide ile). */
export function legCosts(symbol: string, c: CarryCosts): { spot: number; perp: number } {
  return {
    spot: costPerSide(symbol, { ...DEFAULT_COSTS, takerFee: c.spotFee, majorSlippageBps: c.spotMajorSlipBps, otherSlippageBps: c.spotOtherSlipBps }),
    perp: costPerSide(symbol, { ...DEFAULT_COSTS, takerFee: c.perpFee, majorSlippageBps: c.perpMajorSlipBps, otherSlippageBps: c.perpOtherSlipBps }),
  }
}

// ---------------------------------------------------------------- funding yuvaları (§1)

export type FundingSource = 'okx' | 'binance'

export interface Slot {
  rate: number
  /** Sinyal için bilinme anı: dakikaya yuvarlanmış kayıt zamanı (S7 kuralı). */
  knowTs: number
  source: FundingSource
}

/**
 * 8 saatlik yuva serisi. Yuva = dakikaya yuvarlanmış zaman damgasının en yakın 8 saat sınırı (S7 ile aynı, Math.round);
 * anahtar yuva sınırıdır (00/08/16 UTC, ödeme anı). Her kaynakta yuvadaki zamanca ilk kayıt; OKX varsa OKX, yoksa
 * Binance (vekil). okxOnly (K8): yalnız OKX.
 */
export function prepareSlots(events: SourcedFundingEvent[], okxOnly = false): Map<number, Slot> {
  const per: Record<FundingSource, Map<number, Slot>> = { okx: new Map(), binance: new Map() }
  const sorted = events.map((e) => ({ ...e, m: Math.round(e.ts / MIN_MS) * MIN_MS })).sort((a, b) => a.m - b.m || a.ts - b.ts)
  for (const e of sorted) {
    if (e.source !== 'okx' && e.source !== 'binance') throw new Error(`bilinmeyen funding kaynağı: ${e.source}`)
    const slot = Math.round(e.m / SLOT_MS) * SLOT_MS
    const m = per[e.source]
    if (!m.has(slot)) m.set(slot, { rate: e.rate, knowTs: e.m, source: e.source })
  }
  const out = new Map<number, Slot>(per.okx)
  if (!okxOnly) for (const [k, v] of per.binance) if (!out.has(k)) out.set(k, v)
  return out
}

/** Bilinme anı ≤ cut olan olaylar (kırpma denetimi; sinyalin kullandığı yuvarlanmış zamanla aynı). */
export function eventsKnownBy(events: SourcedFundingEvent[], cut: number): SourcedFundingEvent[] {
  return events.filter((e) => Math.round(e.ts / MIN_MS) * MIN_MS <= cut)
}

// ---------------------------------------------------------------- sinyal (§4)

/** F_L: D anında son L ızgara yuvasının (D, D − 8h, ...) ortalaması; biri eksik ya da D'de henüz bilinmiyorsa NaN. */
export function fundingMean(slots: Map<number, Slot>, d: number, l: number): number {
  const last = Math.floor(d / SLOT_MS) * SLOT_MS
  let s = 0
  for (let j = 0; j < l; j++) {
    const x = slots.get(last - j * SLOT_MS)
    if (!x || x.knowTs > d) return NaN
    s += x.rate
  }
  return s / l
}

/** from'dan (dahil) last'a (dahil) 8 saatlik karar anları. */
export function decisionGrid(from: number, last: number): number[] {
  if (from % SLOT_MS !== 0) throw new Error(`karar ızgarası 8 saat sınırında başlamalı: ${new Date(from).toISOString()}`)
  const out: number[] = []
  for (let d = from; d <= last; d += SLOT_MS) out.push(d)
  return out
}

/**
 * Karar durum makinesi (ızgaranın ilk anında düz başlar): düzken F_L ≥ X_in − ε -> 1; pozisyondayken F_L ≤ X_out + ε -> 0;
 * arada durum korunur; F_L tanımsızken durum korunur (yeni giriş yok, açık pozisyon tutulur).
 */
export function decide(slots: Map<number, Slot>, grid: number[], l: number, xIn: number, xOut: number): { fl: Float64Array; state: Uint8Array } {
  const fl = new Float64Array(grid.length)
  const state = new Uint8Array(grid.length)
  let cur = 0
  for (let i = 0; i < grid.length; i++) {
    const f = fundingMean(slots, grid[i], l)
    fl[i] = f
    if (Number.isFinite(f)) {
      if (cur === 0 && f >= xIn - THRESHOLD_EPS) cur = 1
      else if (cur === 1 && f <= xOut + THRESHOLD_EPS) cur = 0
    }
    state[i] = cur
  }
  return { fl, state }
}

/** §7 d1: giriş/çıkış kararları bir karar aralığı (8 saat) sonra uygulanır; ilk anda (A) düz. */
export function applyDelay(state: Uint8Array, delay: 0 | 1): Uint8Array {
  if (delay === 0) return state.slice()
  const out = new Uint8Array(state.length)
  for (let i = 1; i < state.length; i++) out[i] = state[i - 1]
  return out
}

// ---------------------------------------------------------------- K7 dairesel kaydırma (§8)

/** out[i] = state[(i − s) mod n]: içeride/dışarıda serisini s yuva ileri kaydırır (dairesel). */
export function circularShift(state: Uint8Array, s: number): Uint8Array {
  const n = state.length
  const out = new Uint8Array(n)
  for (let i = 0; i < n; i++) out[i] = state[(((i - s) % n) + n) % n]
  return out
}

/** Çekiliş × kol kaydırma miktarları, 1..n−1 düzgün; sıra: çekiliş, sonra kol sırası (tek tohumlu üreteç). */
export function k7Shifts(sleeves: number, n: number, draws: number, seed: number): number[][] {
  if (n < 2) throw new Error('K7: en az 2 yuva gerekir')
  const rng = makeRng(seed)
  const out: number[][] = []
  for (let d = 0; d < draws; d++) {
    const row: number[] = []
    for (let j = 0; j < sleeves; j++) row.push(1 + Math.floor(rng() * (n - 1)))
    out.push(row)
  }
  return out
}

// ---------------------------------------------------------------- kol simülasyonu (§3)

export interface SleeveData {
  symbol: string
  /** İlk saatin açılış zamanı (= from − 1h). Saat k: açılış t0 + k·1h, kapanış t0 + (k+1)·1h. */
  t0: number
  spotC: Float64Array
  perpC: Float64Array
  perpH: Float64Array
  /** PnL için funding yuvaları (ödeme anı = yuva sınırı). */
  slots: Map<number, Slot>
}

export interface Plan {
  /** Karar anları (artan) ve her birinden sonra uygulanan hedef durum (1 içeride). Hedef, kapanış c'de son grid[i] ≤ c'nin durumudur. */
  grid: number[]
  state: Uint8Array
  /** Bu kapanışta hedef 0'dır (zorunlu çıkış, §1: 2025-12-31 23:00 mumunun kapanışı). */
  forceExitAt: number
}

export interface CarryTrade {
  symbol: string
  /** Giriş ve çıkış kapanış zamanları (çıkış yoksa NaN = simülasyon sonunda açık). */
  entryTs: number
  exitTs: number
  /** Giriş öncesi ve çıkış sonrası kol özsermayesi (açıksa son değer). */
  eqEntry: number
  eqExit: number
  funding: number
  rebalances: number
  maxU: number
  /** Ters baz hareketi: max (F/S − 1) − (F_ref/S_ref − 1), F_ref/S_ref son giriş ya da dengeleme anında. */
  maxAdverseBasis: number
}

export interface FundingHit {
  /** Yuva sınırı. */
  ts: number
  rate: number
  /** 0 okx, 1 binance, 2 eksik. */
  src: 0 | 1 | 2
  /** Ödeme / kol özsermayesi (ödeme öncesi). */
  ret: number
}

export interface SleeveResult {
  symbol: string
  t0: number
  /** Saat başına: kapanış sonrası E (son mevcut fiyatlarla), saat boyunca pozisyonda mı, kapanışta Q·S (notional). */
  eq: Float64Array
  held: Uint8Array
  notional: Float64Array
  /** Saat başına bayraklar: u ≥ 0.8, pozisyondayken |Δbaz| ≥ %1, spot/perp kapanışı eksik. */
  uHigh: Uint8Array
  basisMove: Uint8Array
  spotMissing: Uint8Array
  perpMissing: Uint8Array
  /** Saat başına bileşenler (mutlak): funding, baz PnL'i, giriş/çıkış spot ve perp maliyeti, dengeleme maliyeti. */
  funding: Float64Array
  basis: Float64Array
  spotCost: Float64Array
  perpCost: Float64Array
  rebalCost: Float64Array
  trades: CarryTrade[]
  rebalances: { ts: number; kind: 'u' | 'w' }[]
  fundingHits: FundingHit[]
}

/** Tek kolun simülasyonu (§3). Plan hedefi; işlemler yalnızca spot ve perp kapanışlarının ikisi de olan saatlerde. */
export function simulateSleeve(d: SleeveData, plan: Plan, costs: CarryCosts): SleeveResult {
  const n = d.spotC.length
  if (d.perpC.length !== n || d.perpH.length !== n) throw new Error(`${d.symbol}: seri uzunlukları farklı`)
  const lc = legCosts(d.symbol, costs)
  const f64 = (): Float64Array => new Float64Array(n)
  const u8 = (): Uint8Array => new Uint8Array(n)
  const r: SleeveResult = {
    symbol: d.symbol, t0: d.t0, eq: f64(), held: u8(), notional: f64(), uHigh: u8(), basisMove: u8(), spotMissing: u8(), perpMissing: u8(),
    funding: f64(), basis: f64(), spotCost: f64(), perpCost: f64(), rebalCost: f64(), trades: [], rebalances: [], fundingHits: [],
  }
  let inPos = false
  let cash = 1
  let q = 0, m = 0, fRef = 0
  let lastS = NaN, lastF = NaN
  let bRef = 0, bPrev = NaN
  let pendingRebal: 'u' | 'w' | null = null
  let pendingFunding: { ts: number; sl: Slot }[] = []
  let trade: CarryTrade | null = null
  let gi = -1
  const equity = (): number => (inPos ? q * lastS + m - q * (lastF - fRef) : cash)

  for (let k = 0; k < n; k++) {
    const close = d.t0 + (k + 1) * HOUR_MS
    const s = d.spotC[k], f = d.perpC[k], h = d.perpH[k]
    const hasS = Number.isFinite(s), hasF = Number.isFinite(f)
    if (!hasS) r.spotMissing[k] = 1
    if (!hasF) r.perpMissing[k] = 1
    if (inPos && trade) {
      r.held[k] = 1
      // 1) Mum içi marj kullanımı, payda önceki kapanıştaki kova.
      if (Number.isFinite(h)) {
        const u = m > 0 ? (q * (h - fRef)) / m : Infinity
        if (u > trade.maxU) trade.maxU = u
        if (u >= U_REPORT) r.uHigh[k] = 1
        if (u >= U_TRIGGER && pendingRebal === null) pendingRebal = 'u'
      }
      // 2) Bu kapanışta yerleşen yuva (saat boyunca tutulan Q ile).
      if (close % SLOT_MS === 0) {
        const sl = d.slots.get(close)
        if (sl) pendingFunding.push({ ts: close, sl })
        else r.fundingHits.push({ ts: close, rate: 0, src: 2, ret: 0 })
      }
      if (pendingFunding.length > 0 && hasF) {
        for (const { ts, sl } of pendingFunding) {
          const e0 = equity()
          const amt = sl.rate * q * f
          m += amt
          r.funding[k] += amt
          trade.funding += amt
          r.fundingHits.push({ ts, rate: sl.rate, src: sl.source === 'okx' ? 0 : 1, ret: e0 > 0 ? amt / e0 : 0 })
        }
        pendingFunding = []
      }
    }
    // 3) Kapanışta değerleme ve işlem (iki kapanış da gerekli).
    if (hasS && hasF) {
      if (inPos && trade) {
        r.basis[k] += q * (s - lastS) - q * (f - lastF)
        const b = f / s - 1
        if (b - bRef > trade.maxAdverseBasis) trade.maxAdverseBasis = b - bRef
        if (Number.isFinite(bPrev) && Math.abs(b - bPrev) >= BASIS_MOVE_REPORT) r.basisMove[k] = 1
        bPrev = b
      }
      lastS = s
      lastF = f
      while (gi + 1 < plan.grid.length && plan.grid[gi + 1] <= close) gi++
      const target = close === plan.forceExitAt ? 0 : gi >= 0 ? plan.state[gi] : 0
      const e = equity()
      if (inPos && trade && target === 0) {
        const cs = q * s * lc.spot, cp = q * f * lc.perp
        r.spotCost[k] += cs
        r.perpCost[k] += cp
        cash = e - cs - cp
        trade.exitTs = close
        trade.eqExit = cash
        inPos = false
        trade = null
        q = 0; m = 0; fRef = 0
        pendingRebal = null
      } else if (!inPos && target === 1) {
        // Maliyet öncesi bölme: N = E/2, Q = N/S; giriş maliyeti marj kovasından.
        q = e / 2 / s
        const cs = q * s * lc.spot, cp = q * f * lc.perp
        r.spotCost[k] += cs
        r.perpCost[k] += cp
        m = e / 2 - cs - cp
        fRef = f
        bRef = f / s - 1
        bPrev = bRef
        inPos = true
        trade = { symbol: d.symbol, entryTs: close, exitTs: NaN, eqEntry: e, eqExit: NaN, funding: 0, rebalances: 0, maxU: -Infinity, maxAdverseBasis: 0 }
        r.trades.push(trade)
        pendingRebal = null
        pendingFunding = []
      } else if (inPos && trade) {
        if (pendingRebal === null && (q * s) / e < SPOT_WEIGHT_TRIGGER) pendingRebal = 'w'
        if (pendingRebal !== null) {
          // 1) E_t maliyet öncesi; 2) N' = E_t/2, Q' = N'/S_t; 3) |Q − Q'| iki bacakta; 4) M = E_t − Q'·S_t − c_r, F_ref = F_t.
          const q2 = e / 2 / s
          const dq = Math.abs(q - q2)
          const c = dq * s * lc.spot + dq * f * lc.perp
          r.rebalCost[k] += c
          m = e - q2 * s - c
          q = q2
          fRef = f
          bRef = f / s - 1
          trade.rebalances++
          r.rebalances.push({ ts: close, kind: pendingRebal })
          pendingRebal = null
        }
      }
    }
    r.eq[k] = equity()
    r.notional[k] = inPos && Number.isFinite(lastS) ? q * lastS : 0
  }
  if (trade) trade.eqExit = equity()
  return r
}

// ---------------------------------------------------------------- günlük seriler

/** Kolun [dayFrom, dayTo) günleri için gün sonu E ve bileşenleri; ilk saatin (from − 1h) işlemleri ilk güne sayılır. */
export interface SleeveDaily {
  /** Gün başına (gün indisi d → UTC gün dayFrom + d). */
  eqEnd: Float64Array
  /** İlk günün tabanı (işlem öncesi E). */
  eqStart: number
  funding: Float64Array
  basis: Float64Array
  spotCost: Float64Array
  perpCost: Float64Array
  rebalCost: Float64Array
  heldHours: Float64Array
  hours: Float64Array
  notionalHours: Float64Array
}

export function sleeveDaily(r: SleeveResult, from: number): SleeveDaily {
  const n = r.eq.length
  const dayFrom = Math.floor(from / DAY_MS)
  const lastOpen = r.t0 + (n - 1) * HOUR_MS
  const days = Math.floor(lastOpen / DAY_MS) - dayFrom + 1
  const z = (): Float64Array => new Float64Array(Math.max(0, days))
  const o: SleeveDaily = {
    eqEnd: z(), eqStart: 1, funding: z(), basis: z(), spotCost: z(), perpCost: z(), rebalCost: z(), heldHours: z(), hours: z(), notionalHours: z(),
  }
  for (let k = 0; k < n; k++) {
    const open = r.t0 + k * HOUR_MS
    const di = Math.max(0, Math.floor(open / DAY_MS) - dayFrom)
    o.eqEnd[di] = r.eq[k]
    o.funding[di] += r.funding[k]
    o.basis[di] += r.basis[k]
    o.spotCost[di] += r.spotCost[k]
    o.perpCost[di] += r.perpCost[k]
    o.rebalCost[di] += r.rebalCost[k]
    if (open >= from) {
      o.hours[di]++
      o.heldHours[di] += r.held[k]
      o.notionalHours[di] += r.notional[k]
    }
  }
  return o
}
