import type { LevelAlert, TouchSide } from '../shared/alerts.ts'
import { formatPrice } from '../shared/format.ts'
import type { LevelFamily } from '../shared/types.ts'

/** Liste satırında fiyat biçimi için tickSz bilinmiyorsa kullanılır. */
export const FALLBACK_TICK = 0.01

export const SIDE_LABEL: Record<TouchSide, string> = { from_below: '▲ Aşağıdan', from_above: '▼ Yukarıdan' }

/** '95.000,0 – 95.120,5'; alt ve üst aynı fiyatsa tek fiyat. */
export function formatZoneRange(low: number, high: number, tickSz: number): string {
  const a = formatPrice(low, tickSz)
  const b = formatPrice(high, tickSz)
  return a === b ? a : `${a} – ${b}`
}

/** Üstteki / alttaki bir sonraki bölge: fiyat ya da '—'. */
export const formatNextZone = (p: number | null, tickSz: number): string => (p === null ? '—' : formatPrice(p, tickSz))

/** Bölge üyeleri: etiket + aile (rozet rengi için). */
export function memberTags(a: Pick<LevelAlert, 'members'>): Array<{ label: string; family: LevelFamily }> {
  return a.members.map(m => ({ label: m.label, family: m.family }))
}

/** /api/alerts sorgusu; symbol instId ('' = hepsi). */
export function alertQuery(symbol: string, limit: number): URLSearchParams {
  const q = new URLSearchParams()
  if (symbol) q.set('symbol', symbol)
  q.set('limit', String(limit))
  return q
}
