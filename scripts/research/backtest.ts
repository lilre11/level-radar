// Bir varyantın değerlendirmesi: ileriye bakma denetimi, PnL, metrikler, kıyaslar, plasebo.
import { truncatePanel } from './data.ts'
import type { FundingEvent, Panel } from './data.ts'
import { perYear, positionStats, summarize } from './metrics.ts'
import type { PositionStats, Summary } from './metrics.ts'
import { simulate, toDaily, windowRange } from './pnl.ts'
import type { CostConfig } from './pnl.ts'
import { makeRng, percentileOf, sharpeCI, shufflePositions, std } from './stats.ts'
import type { Params, Strategy, Variant } from './strategy.ts'

/**
 * Kırpma değişmezliği: panel k. mumda kesildiğinde 0..k pozisyonları değişmemeli.
 * Ham çıktı (NaN dahil) karşılaştırılır. İhlalleri döndürür (boş = temiz).
 */
export function checkLookahead(strategy: Strategy, panel: Panel, params: Params, cuts: number[]): string[] {
  const full = strategy.positions(panel, params)
  const bad: string[] = []
  for (const k of cuts) {
    if (k < 0 || k >= panel.ts.length) continue
    const part = strategy.positions(truncatePanel(panel, k), params)
    for (const s of panel.symbols) {
      for (let i = 0; i <= k; i++) {
        const a = full[s]?.[i], b = part[s]?.[i]
        if (!Object.is(a, b) && !(Number.isNaN(a) && Number.isNaN(b))) {
          bad.push(`${s} kesim=${k} i=${i}: tam=${a} kırpık=${b}`)
          break
        }
      }
    }
  }
  return bad
}

/** Pencere içinde eşit aralıklı kesim noktaları (son mum dahil). */
export function lookaheadCuts(lo: number, hi: number, count: number): number[] {
  if (hi < lo) return []
  const out = new Set<number>([hi])
  for (let j = 1; j < count; j++) out.add(lo + Math.floor(((hi - lo) * j) / count))
  return [...out].sort((a, b) => a - b)
}

export interface EvalOptions {
  delay: 0 | 1
  from: number
  to: number
  costs?: CostConfig
  funding?: Record<string, FundingEvent[]>
  seed: number
  placeboDraws: number
  bootstrapReps: number
  meanBlock: number
  lookaheadCuts: number
}

export interface BenchmarkResult {
  /** Sembol başına sabit uzun ağırlık çarpanı (toplam brüt). */
  factor: number
  summary: Summary
}

export interface VariantResult {
  variantId: string
  params: Params
  dates: string[]
  daily: number[]
  metrics: {
    summary: Summary
    sharpeCI: { lo: number; hi: number }
    positions: PositionStats
    perYear: Record<string, Summary>
    long: Summary
    short: Summary
    costPaid: number
    fundingPaid: number
  }
  benchmarks: { buyHold: BenchmarkResult; exposureMatched: BenchmarkResult; volMatched: BenchmarkResult }
  placebo: { draws: number; percentile: number; sharpes: { p5: number; p50: number; p95: number } }
}

function constantLong(panel: Panel, syms: string[], gross: number): Record<string, number[]> {
  const w = syms.length > 0 ? gross / syms.length : 0
  const out: Record<string, number[]> = {}
  for (const s of syms) out[s] = panel.c[s].map((c) => (Number.isFinite(c) ? w : 0))
  return out
}

export function evaluateVariant(strategy: Strategy, panel: Panel, variant: Variant, o: EvalOptions): VariantResult {
  const [lo, hi] = windowRange(panel, o.from, o.to)
  if (hi < lo) throw new Error(`${variant.id}: pencerede mum yok`)
  const bad = checkLookahead(strategy, panel, variant.params, lookaheadCuts(lo, hi, o.lookaheadCuts))
  if (bad.length > 0) throw new Error(`${strategy.name}/${variant.id}: ileriye bakma tespit edildi\n${bad.slice(0, 5).join('\n')}`)

  const pos = strategy.positions(panel, variant.params)
  const sim = simulate(panel, pos, { delay: o.delay, from: o.from, to: o.to, costs: o.costs, funding: o.funding })
  const day = (r: number[]): number[] => toDaily(sim.ts, r, o.from, o.to).ret
  const { dates, ret: daily } = toDaily(sim.ts, sim.net, o.from, o.to)
  const ps = positionStats(sim.held)

  // Kıyaslar: stratejinin işlem yaptığı semboller (hiç yoksa panelin tümü) üzerinde eşit ağırlıklı sabit uzun.
  const traded = panel.symbols.filter((s) => sim.held[s].some((h) => h !== 0))
  const universe = traded.length > 0 ? traded : panel.symbols
  const bench = (gross: number): BenchmarkResult => {
    const b = simulate(panel, constantLong(panel, universe, gross), {
      delay: o.delay, from: o.from, to: o.to, costs: o.costs, funding: o.funding, maxGross: Infinity,
    })
    return { factor: gross, summary: summarize(toDaily(b.ts, b.net, o.from, o.to).ret) }
  }
  const buyHold = bench(1)
  const bhVol = buyHold.summary.vol
  const exposureMatched = bench(ps.avgGross)
  const volMatched = bench(bhVol > 0 ? (std(daily) * Math.sqrt(365)) / bhVol : 0)

  // Plasebo: her sembolde segmentleri, tutulan seriyi üreten pos aralığında karıştır.
  const rng = makeRng(o.seed)
  const pLo = Math.max(0, lo - 1 - o.delay), pHi = hi - 1 - o.delay
  const placeboSharpes: number[] = []
  for (let d = 0; d < o.placeboDraws; d++) {
    const shuffled: Record<string, number[]> = {}
    for (const s of panel.symbols) shuffled[s] = shufflePositions(pos[s] ?? [], pLo, pHi, rng)
    const sp = simulate(panel, shuffled, { delay: o.delay, from: o.from, to: o.to, costs: o.costs, funding: o.funding, maxGross: Infinity })
    placeboSharpes.push(summarize(day(sp.net)).sharpe)
  }
  const summary = summarize(daily)
  const sortedP = [...placeboSharpes].sort((a, b) => a - b)
  const q = (f: number): number => (sortedP.length > 0 ? sortedP[Math.min(sortedP.length - 1, Math.floor(f * sortedP.length))] : NaN)

  return {
    variantId: variant.id,
    params: variant.params,
    dates,
    daily,
    metrics: {
      summary,
      sharpeCI: sharpeCI(daily, { reps: o.bootstrapReps, meanBlock: o.meanBlock, seed: o.seed }),
      positions: ps,
      perYear: perYear(dates, daily),
      long: summarize(day(sim.long)),
      short: summarize(day(sim.short)),
      costPaid: sim.costPaid,
      fundingPaid: sim.fundingPaid,
    },
    benchmarks: { buyHold, exposureMatched, volMatched },
    placebo: {
      draws: o.placeboDraws,
      percentile: percentileOf(summary.sharpe, placeboSharpes),
      sharpes: { p5: q(0.05), p50: q(0.5), p95: q(0.95) },
    },
  }
}
