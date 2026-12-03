import type { Level, Zone } from '../../shared/types.ts'

/** Bölge toleransı: max(pct·fiyat, atrMult·ATR); ATR yoksa pct·fiyat. */
export function zoneTolerance(price: number, atr1h: number | null, pct = 0.0015, atrMult = 0.25): number {
  const base = pct * price
  return atr1h === null ? base : Math.max(base, atrMult * atr1h)
}

/** Fiyata göre sıralı seviyeleri bölgelere toplar; bölge genişliği en çok 2·tol. */
export function buildZones(levels: Level[], tol: number): Zone[] {
  const sorted = [...levels].sort((a, b) => a.price - b.price)
  const groups: Level[][] = []
  for (const next of sorted) {
    const cur = groups[groups.length - 1]
    if (cur) {
      const prev = cur[cur.length - 1]!
      const eps = 1e-9 * next.price
      if (next.price - prev.price <= tol + eps && next.price - cur[0]!.price <= 2 * tol + eps) {
        cur.push(next)
        continue
      }
    }
    groups.push([next])
  }
  return groups.map(members => {
    const low = members[0]!.price
    const high = members[members.length - 1]!.price
    const mid = members.reduce((s, m) => s + m.price, 0) / members.length
    return { low, high, mid, score: new Set(members.map(m => m.family)).size, members }
  })
}
