// Pozisyon serisi PnL motoru (genel emir motoru yok).
// Tutulan h[t] = pos[t-1-delay]; net[t] = h[t]*ret[t] - maliyet*|h[t]-h[t-1]| - fonlama[t].
// Pencereden önce tutulan pozisyon 0 sayılır, böylece giriş maliyeti her zaman ödenir.
import { DAY_MS, isMajor } from './data.ts'
import type { FundingEvent, Panel } from './data.ts'

const SLOT_MS = 8 * 3_600_000
const MIN_MS = 60_000

export interface CostConfig {
  /** Taker ücreti (taraf başına, oran). */
  takerFee: number
  /** BTC/ETH kayması (bps, taraf başına). */
  majorSlippageBps: number
  /** Diğer semboller (bps). */
  otherSlippageBps: number
  /** Sembol bazlı kayma ezme (bps). */
  slippageBps: Record<string, number>
  /** Gerçek oran yokken 8 saatlik yuva başına uzunların ödediği kötümser fonlama; kısalar 0. */
  fallbackFunding8h: number
  /** Maker ücreti (taraf başına, kayma 0); yalnızca maker sayılan limit girişlerinde (S9 E2). Yoksa 0.0002. */
  makerFee?: number
}

export const DEFAULT_COSTS: CostConfig = {
  takerFee: 0.0005,
  majorSlippageBps: 2,
  otherSlippageBps: 5,
  slippageBps: {},
  fallbackFunding8h: 0.0003,
  makerFee: 0.0002,
}

export function costPerSide(symbol: string, cfg: CostConfig): number {
  const bps = cfg.slippageBps[symbol] ?? (isMajor(symbol) ? cfg.majorSlippageBps : cfg.otherSlippageBps)
  return cfg.takerFee + bps / 10_000
}

/** Maker taraf başı maliyet: ücret, kayma 0 (S9 ön kaydı §6). */
export function makerCostPerSide(cfg: CostConfig): number {
  return cfg.makerFee ?? 0.0002
}

export interface SimOptions {
  delay: 0 | 1
  /** Değerlendirme penceresi [from, to): yalnızca ts >= from && ts + tf <= to olan mumlar. */
  from: number
  to: number
  costs?: CostConfig
  funding?: Record<string, FundingEvent[]>
  /** Sembol başına |pos| ve brüt toplam sınırı (varsayılan 1; kıyaslar için Infinity). */
  maxGross?: number
}

export interface SimResult {
  /** Penceredeki mumların açılış zamanları. */
  ts: number[]
  net: number[]
  long: number[]
  short: number[]
  /** Penceredeki tutulan pozisyonlar (sembol başına). */
  held: Record<string, number[]>
  costPaid: number
  fundingPaid: number
}

/** Penceredeki mumların [ilk, son] indisleri (boşsa ilk > son). */
export function windowRange(panel: Panel, from: number, to: number): [number, number] {
  let lo = 0
  while (lo < panel.ts.length && panel.ts[lo] < from) lo++
  let hi = lo - 1
  while (hi + 1 < panel.ts.length && panel.ts[hi + 1] + panel.tfMs <= to) hi++
  return [lo, hi]
}

function clean(v: number | undefined): number {
  return v === undefined || !Number.isFinite(v) ? 0 : v
}

export function simulate(panel: Panel, pos: Record<string, number[]>, opts: SimOptions): SimResult {
  const cfg = opts.costs ?? DEFAULT_COSTS
  const maxGross = opts.maxGross ?? 1
  const tf = panel.tfMs
  const [lo, hi] = windowRange(panel, opts.from, opts.to)
  const n = Math.max(0, hi - lo + 1)
  const res: SimResult = {
    ts: panel.ts.slice(lo, hi + 1),
    net: new Array<number>(n).fill(0),
    long: new Array<number>(n).fill(0),
    short: new Array<number>(n).fill(0),
    held: {},
    costPaid: 0,
    fundingPaid: 0,
  }
  const eps = 1e-9
  for (let i = 0; i < panel.ts.length; i++) {
    let gross = 0
    for (const s of panel.symbols) {
      const v = Math.abs(clean(pos[s]?.[i]))
      if (v > maxGross + eps) throw new Error(`${s} @${new Date(panel.ts[i]).toISOString()}: |pos|=${v} > ${maxGross}`)
      gross += v
    }
    if (gross > maxGross + eps) throw new Error(`@${new Date(panel.ts[i]).toISOString()}: brüt ${gross} > ${maxGross}`)
  }

  for (const s of panel.symbols) {
    const c = panel.c[s]
    const p = pos[s] ?? []
    const side = costPerSide(s, cfg)
    // Fonlama: gerçek olaylar mumun (açılış, açılış+tf] aralığına; kapsanan 8s yuvaları kümesi.
    const realByBar = new Map<number, number>()
    const coveredSlots = new Set<number>()
    for (const e of opts.funding?.[s] ?? []) {
      // Borsa zaman damgaları yuva anından birkaç ms sapabiliyor: en yakın dakikaya yuvarla.
      const ts = Math.round(e.ts / MIN_MS) * MIN_MS
      const barTs = Math.ceil(ts / tf) * tf - tf
      realByBar.set(barTs, (realByBar.get(barTs) ?? 0) + e.rate)
      coveredSlots.add(Math.ceil(ts / SLOT_MS) * SLOT_MS)
    }
    const held = new Array<number>(n).fill(0)
    let lastClose = NaN
    for (let i = 0; i < lo; i++) if (Number.isFinite(c[i])) lastClose = c[i]
    let prev = 0
    for (let k = 0; k < n; k++) {
      const i = lo + k
      let ret = 0
      if (Number.isFinite(c[i])) {
        if (Number.isFinite(lastClose)) ret = c[i] / lastClose - 1
        lastClose = c[i]
      }
      const j = i - 1 - opts.delay
      const h = j >= 0 ? clean(p[j]) : 0
      held[k] = h
      const barTs = panel.ts[i]
      const real = realByBar.get(barTs) ?? 0
      let fallbackSlots = 0
      for (let f = Math.floor(barTs / SLOT_MS) * SLOT_MS + SLOT_MS; f <= barTs + tf; f += SLOT_MS) {
        if (!coveredSlots.has(f)) fallbackSlots++
      }
      const hp = Math.max(h, 0), hn = Math.min(h, 0)
      const pp = Math.max(prev, 0), pn = Math.min(prev, 0)
      const fundLong = hp * real + hp * cfg.fallbackFunding8h * fallbackSlots
      const fundShort = hn * real
      const costLong = side * Math.abs(hp - pp)
      const costShort = side * Math.abs(hn - pn)
      const rl = hp * ret - costLong - fundLong
      const rs = hn * ret - costShort - fundShort
      res.long[k] += rl
      res.short[k] += rs
      res.net[k] += rl + rs
      res.costPaid += costLong + costShort
      res.fundingPaid += fundLong + fundShort
      prev = h
    }
    res.held[s] = held
  }
  return res
}

export interface DailySeries {
  /** YYYY-MM-DD (UTC), [from, to) aralığındaki her gün. */
  dates: string[]
  ret: number[]
}

/** Mum getirilerini UTC günlerine bileşik toplar; mumu olmayan günler 0. */
export function toDaily(ts: number[], r: number[], from: number, to: number): DailySeries {
  const d0 = Math.floor(from / DAY_MS)
  const d1 = Math.ceil(to / DAY_MS)
  const growth = new Array<number>(Math.max(0, d1 - d0)).fill(1)
  for (let k = 0; k < ts.length; k++) {
    const d = Math.floor(ts[k] / DAY_MS) - d0
    if (d >= 0 && d < growth.length) growth[d] *= 1 + r[k]
  }
  return {
    dates: growth.map((_, i) => new Date((d0 + i) * DAY_MS).toISOString().slice(0, 10)),
    ret: growth.map((g) => g - 1),
  }
}
