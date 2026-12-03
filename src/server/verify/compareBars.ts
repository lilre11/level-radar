import type { Candle } from '../../shared/types.ts'

export interface BarMismatch {
  ts: number
  field: 'o' | 'h' | 'l' | 'c' | 'missing'
  local: number | null
  remote: number | null
}

const FIELDS = ['o', 'h', 'l', 'c'] as const

/** ts'e göre eşleştirir; |a − b| < tickSz/2 eşit sayılır; yerelde olmayan uzak kova 'missing' olur. */
export function compareBars(local: Candle[], remote: Candle[], tickSz: number): { matched: number; mismatches: BarMismatch[] } {
  const localByTs = new Map(local.map(c => [c.ts, c]))
  const mismatches: BarMismatch[] = []
  let matched = 0
  for (const r of remote) {
    const l = localByTs.get(r.ts)
    if (!l) {
      mismatches.push({ ts: r.ts, field: 'missing', local: null, remote: null })
      continue
    }
    const bad = FIELDS.filter(f => !(Math.abs(l[f] - r[f]) < tickSz / 2))
    if (bad.length === 0) matched++
    else for (const f of bad) mismatches.push({ ts: r.ts, field: f, local: l[f], remote: r[f] })
  }
  return { matched, mismatches }
}
