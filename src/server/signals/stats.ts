import type { Signal, SignalTf, Trigger } from '../../shared/signals.ts'
import type { LevelFamily } from '../../shared/types.ts'

export interface StatsTotals {
  n: number
  decided: number
  /** Yüzde (0-100). tp1Pct: (karar verilmiş + zaman aşımı) içinde TP1'e ulaşanlar; tp2Pct/slPct: karar verilmişlere göre. Payda 0 ise null. */
  tp1Pct: number | null
  tp2Pct: number | null
  slPct: number | null
  avgRGross: number | null
  avgRNet: number | null
  ambiguous: number
  timeout: number
  open: number
}

export interface StatsBreakdownRow {
  trigger: Trigger
  tf: SignalTf
  family: LevelFamily
  n: number
  decided: number
  /** Yüzde (0-100): TP1'e ulaşan karar verilmişler ÷ karar verilmişler; karar yoksa null. */
  hitRate: number | null
  avgRGross: number | null
  avgRNet: number | null
  lowSample: boolean
  /** Satırdaki sinyallerin ortalama aile sayısı. */
  familyCountAvg: number
}

export interface SignalStats { totals: StatsTotals; breakdown: StatsBreakdownRow[] }

const LOW_SAMPLE = 100

/**
 * Karar verilmiş = sl | tp1 (resolvedAt dolu: tek hedefli, R'si belli) | tp2 | be.
 * Ara tp1 (TP2 beklenen, R yok) ve resolvedAt'i boş her satır açıktır. Atlanmış satırlar (data_gap/no_target:
 * resolvedAt dolu, state 'open', R yok) ne açık ne karar sayılır, R ortalamasına girmez.
 */
const isDecided = (s: Signal): boolean =>
  s.state === 'sl' || s.state === 'tp2' || s.state === 'be' || (s.state === 'tp1' && s.resolvedAt !== null)

const avg = (xs: number[]): number | null => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length)
const pct = (k: number, of: number): number | null => (of === 0 ? null : (100 * k) / of)

/** Spec §10.7: belirsiz −1R olarak, zaman aşımı kendi R'siyle ortalamaya girer; ikisi de isabet paydasında değildir. */
function rOf(s: Signal, field: 'rGross' | 'rNet'): number | null {
  if (s.state === 'ambiguous') return s[field] ?? -1
  return s[field]
}

function summarize(rows: Signal[]) {
  const decided = rows.filter(isDecided)
  const rGross = rows.map(s => rOf(s, 'rGross')).filter((r): r is number => r !== null)
  const rNet = rows.map(s => rOf(s, 'rNet')).filter((r): r is number => r !== null)
  return { decided, avgRGross: avg(rGross), avgRNet: avg(rNet) }
}

export function computeStats(rows: Signal[]): SignalStats {
  const { decided, avgRGross, avgRNet } = summarize(rows)
  // Spec §10.7: TP1 % = TP1'e ulaşan tüm sinyaller (son durum ne olursa olsun) → karar verilmiş + zaman aşımı.
  const outcomeKnown = rows.filter(s => isDecided(s) || s.state === 'timeout')
  const totals: StatsTotals = {
    n: rows.length,
    decided: decided.length,
    tp1Pct: pct(outcomeKnown.filter(s => s.tp1Hit).length, outcomeKnown.length),
    tp2Pct: pct(decided.filter(s => s.state === 'tp2').length, decided.length),
    slPct: pct(decided.filter(s => s.state === 'sl').length, decided.length),
    avgRGross,
    avgRNet,
    ambiguous: rows.filter(s => s.state === 'ambiguous').length,
    timeout: rows.filter(s => s.state === 'timeout').length,
    open: rows.filter(s => s.resolvedAt === null).length,
  }

  // Çok aileli sinyal her ailesinin satırında sayılır (toplamlarda bir kez).
  const groups = new Map<string, { trigger: Trigger; tf: SignalTf; family: LevelFamily; rows: Signal[] }>()
  for (const s of rows) {
    for (const family of new Set(s.families)) {
      const key = `${s.trigger}/${s.tf}/${family}`
      let g = groups.get(key)
      if (!g) groups.set(key, (g = { trigger: s.trigger, tf: s.tf, family, rows: [] }))
      g.rows.push(s)
    }
  }
  const breakdown = [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, g]): StatsBreakdownRow => {
      const sum = summarize(g.rows)
      return {
        trigger: g.trigger, tf: g.tf, family: g.family,
        n: g.rows.length,
        decided: sum.decided.length,
        hitRate: pct(sum.decided.filter(s => s.tp1Hit).length, sum.decided.length),
        avgRGross: sum.avgRGross,
        avgRNet: sum.avgRNet,
        lowSample: sum.decided.length < LOW_SAMPLE,
        familyCountAvg: g.rows.reduce((a, s) => a + new Set(s.families).size, 0) / g.rows.length,
      }
    })
  return { totals, breakdown }
}
