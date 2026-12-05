// Günlük getiri metrikleri ve pozisyon serisi istatistikleri.
import { sharpe, std, mean } from './stats.ts'

export interface Summary {
  days: number
  sharpe: number
  cagr: number
  maxDrawdown: number
  totalReturn: number
  /** Yıllık oynaklık. */
  vol: number
  meanDaily: number
}

export function maxDrawdown(daily: number[]): number {
  let eq = 1, peak = 1, dd = 0
  for (const r of daily) {
    eq *= 1 + r
    if (eq > peak) peak = eq
    dd = Math.max(dd, 1 - eq / peak)
  }
  return dd
}

export function summarize(daily: number[]): Summary {
  let eq = 1
  for (const r of daily) eq *= 1 + r
  const n = daily.length
  return {
    days: n,
    sharpe: sharpe(daily),
    cagr: n > 0 ? (eq > 0 ? eq ** (365 / n) - 1 : -1) : 0,
    maxDrawdown: maxDrawdown(daily),
    totalReturn: eq - 1,
    vol: std(daily) * Math.sqrt(365),
    meanDaily: mean(daily),
  }
}

/** UTC yılı bazında özet. */
export function perYear(dates: string[], daily: number[]): Record<string, Summary> {
  const by = new Map<string, number[]>()
  dates.forEach((d, i) => {
    const y = d.slice(0, 4)
    let arr = by.get(y)
    if (!arr) by.set(y, (arr = []))
    arr.push(daily[i])
  })
  return Object.fromEntries([...by].map(([y, arr]) => [y, summarize(arr)]))
}

export interface PositionStats {
  /** Girişler: 0'dan ya da ters yönden sıfır olmayan pozisyona geçiş (sembol başına toplam). */
  trades: number
  /** Herhangi bir sembolde pozisyon tutulan mumların oranı. */
  exposure: number
  /** Ortalama brüt |pozisyon| toplamı. */
  avgGross: number
  /** Toplam |Δpozisyon|. */
  turnover: number
}

export function positionStats(held: Record<string, number[]>): PositionStats {
  const syms = Object.keys(held)
  const n = syms.length > 0 ? held[syms[0]].length : 0
  let trades = 0, turnover = 0, exposed = 0, gross = 0
  for (const s of syms) {
    let prev = 0
    for (const h of held[s]) {
      if (h !== 0 && Math.sign(h) !== Math.sign(prev)) trades++
      turnover += Math.abs(h - prev)
      prev = h
    }
  }
  for (let i = 0; i < n; i++) {
    let g = 0
    for (const s of syms) g += Math.abs(held[s][i])
    if (g > 0) exposed++
    gross += g
  }
  return { trades, exposure: n > 0 ? exposed / n : 0, avgGross: n > 0 ? gross / n : 0, turnover }
}
