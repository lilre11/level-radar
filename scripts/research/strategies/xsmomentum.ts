// S6: kesitsel momentum (ön kayıt docs/research/2026-12-05-on-kayit.md §3). Izgara: L {7,14,28,56} gün x {haftalık, aylık}.
// Yeniden dengeleme anı τ (pazartesi / ayın 1'i 00:00 UTC) = o günün öncesindeki 1D mumun kapanışı; sinyal o mumda hesaplanır.
// Uygun: L+1 günlük verisi olan coin (c[i] ve c[i-L] sonlu). N<6 düz; 6..8 için k=2; >=9 için k=3.
// En iyi k coin +0.5/k, en kötü k coin -0.5/k (dolar-nötr, brüt 1). Pozisyon bir sonraki τ'ye kadar taşınır.
// Dolum/gecikme motorda: pos[i] mum i kapanışında hesaplanır, t+1 açılışında (gecikmeli: t+2) tutulur.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DAY_MS } from '../data.ts'
import type { Panel } from '../data.ts'
import type { Params, Strategy, Variant } from '../strategy.ts'

export type RebalanceFreq = 'weekly' | 'monthly'
export const LOOKBACKS = [7, 14, 28, 56]
export const FREQS: RebalanceFreq[] = ['weekly', 'monthly']

export interface Candidate {
  symbol: string
  /** τ'ye kadarki L günlük getiri. */
  ret: number
}
/** Adayları en iyiden en kötüye sıralar (placebo bunu rastgele sıralamayla değiştirir). */
export type Ranker = (cands: Candidate[]) => string[]

/** Varsayılan sıralama: getiri azalan, eşitlikte sembol alfabetik. */
export const rankByReturn: Ranker = (cands) =>
  [...cands].sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0)).map((c) => c.symbol)

/** i. 1D mumun kapanışı bir yeniden dengeleme anı mı (ts mum açılışı). */
export function isRebalanceClose(openTs: number, freq: RebalanceFreq): boolean {
  const close = new Date(openTs + DAY_MS)
  return freq === 'weekly' ? close.getUTCDay() === 1 : close.getUTCDate() === 1
}

/** Sepet büyüklüğü: N<6 düz (0), 6..8 için 2, >=9 için 3. */
export function basketSize(n: number): number {
  return n < 6 ? 0 : n <= 8 ? 2 : 3
}

export function xsPositions(panel: Panel, lookbackDays: number, freq: RebalanceFreq, ranker: Ranker = rankByReturn): Record<string, number[]> {
  const n = panel.ts.length
  const out: Record<string, number[]> = {}
  for (const s of panel.symbols) out[s] = new Array<number>(n).fill(0)
  let weights: Record<string, number> = {}
  for (let i = 0; i < n; i++) {
    if (isRebalanceClose(panel.ts[i], freq)) {
      const j = i - lookbackDays
      const cands: Candidate[] = []
      // Panel günlük ve bitişikse i-L tam L gün öncesidir; delik varsa coin uygunsuz sayılır.
      if (j >= 0 && panel.ts[j] === panel.ts[i] - lookbackDays * DAY_MS) {
        for (const s of panel.symbols) {
          const c1 = panel.c[s][i], c0 = panel.c[s][j]
          if (Number.isFinite(c1) && Number.isFinite(c0) && c0 > 0) cands.push({ symbol: s, ret: c1 / c0 - 1 })
        }
      }
      weights = {}
      const k = basketSize(cands.length)
      if (k > 0) {
        const order = ranker(cands)
        for (const s of order.slice(0, k)) weights[s] = 0.5 / k
        for (const s of order.slice(-k)) weights[s] = -0.5 / k
      }
    }
    for (const s in weights) out[s][i] = weights[s]
  }
  return out
}

let cachedSymbols: string[] | null = null
/** Dondurulmuş evren (data/research/universe.json, mekanik üretim). */
function universeSymbols(): string[] {
  if (!cachedSymbols) {
    const path = fileURLToPath(new URL('../../../data/research/universe.json', import.meta.url))
    const u = JSON.parse(readFileSync(path, 'utf8')) as { universe: { instId: string }[] }
    cachedSymbols = u.universe.map((x) => x.instId)
  }
  return cachedSymbols
}

export const xsMomentum: Strategy = {
  name: 'xsmomentum',
  tf: '1d',
  get symbols(): string[] {
    return universeSymbols()
  },
  // En uzun geri bakış 56 gün + aylık dengeleme en çok 31 gün: pencere başındaki pozisyon için 100 gün yeter.
  warmupDays: 100,
  variants: (): Variant[] =>
    LOOKBACKS.flatMap((L) => FREQS.map((freq) => ({ id: `L${L}-${freq}`, params: { L, freq } as Params }))),
  positions: (panel: Panel, params: Params): Record<string, number[]> =>
    xsPositions(panel, Number(params.L), params.freq as RebalanceFreq),
}
