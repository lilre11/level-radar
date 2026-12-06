// Önceki UTC dönemlerinin (D/W/M/Q) yüksek/düşük seviyeleri, 1H mumlardan ve YALNIZCA tamamlanmış dönemlerden.
// Bir dönemin seviyeleri o dönem bitince bilinir ve sonraki dönem boyunca geçerlidir (S8 ön kaydı §2).
import { DAY_MS, HOUR_MS } from './data.ts'
import type { Bar } from './data.ts'

export type LevelKind = 'D' | 'W' | 'M' | 'Q'
export const LEVEL_KINDS: LevelKind[] = ['D', 'W', 'M', 'Q']

/** Önceki dönemin beklenen 1H mumlarının en az bu oranı yoksa seviye yoktur. */
export const MIN_COVERAGE = 0.95

/** ts'yi içeren dönemin başlangıcı (UTC). W: ISO haftası, pazartesi 00:00. Q: Oca/Nis/Tem/Eki. */
export function periodStart(ts: number, kind: LevelKind): number {
  if (kind === 'D') return Math.floor(ts / DAY_MS) * DAY_MS
  if (kind === 'W') {
    const day = Math.floor(ts / DAY_MS)
    // 1970-01-01 perşembe: pazartesiden bu yana geçen gün = (day + 3) mod 7.
    return (day - ((day + 3) % 7)) * DAY_MS
  }
  const d = new Date(ts)
  const m = d.getUTCMonth()
  return Date.UTC(d.getUTCFullYear(), kind === 'M' ? m : m - (m % 3), 1)
}

/** start dönem başlangıcıysa bir sonraki dönemin başlangıcı. */
export function nextPeriodStart(start: number, kind: LevelKind): number {
  if (kind === 'D') return start + DAY_MS
  if (kind === 'W') return start + 7 * DAY_MS
  const d = new Date(start)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + (kind === 'M' ? 1 : 3), 1)
}

export interface PeriodLevels {
  /** Seviyelerin geçerli olduğu (içinde bulunulan) dönemin başlangıcı: seviye örneğinin kimliği. */
  period: number
  hi: number
  lo: number
}

/**
 * Her mum için, mumun bulunduğu dönemde geçerli olan önceki dönem seviyeleri; yoksa null.
 * Geçerlilik: önceki dönem sembolün ilk mumundan sonra başlamış olmalı (ısınma) ve beklenen 1H mumlarının
 * en az %95'i bulunmalı. Seviyeler (1 + shift) ile çarpılır (kaydırılmış seviye kontrolleri).
 * Yalnızca ts < dönem başlangıcı olan mumlar kullanılır: kırpma değişmezdir.
 */
export function previousPeriodLevels(bars: Bar[], kind: LevelKind, shift = 0): (PeriodLevels | null)[] {
  const out: (PeriodLevels | null)[] = new Array(bars.length).fill(null)
  if (bars.length === 0) return out
  const firstTs = bars[0].ts
  const agg = new Map<number, { hi: number; lo: number; n: number }>()
  let cur = NaN
  let curLevels: PeriodLevels | null = null
  const f = 1 + shift
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]
    const p = periodStart(b.ts, kind)
    if (p !== cur) {
      cur = p
      const prev = periodStart(p - 1, kind)
      const a = agg.get(prev)
      const expected = (p - prev) / HOUR_MS
      curLevels = a !== undefined && prev >= firstTs && a.n >= MIN_COVERAGE * expected
        ? { period: p, hi: a.hi * f, lo: a.lo * f }
        : null
    }
    out[i] = curLevels
    const a = agg.get(p)
    if (a === undefined) agg.set(p, { hi: b.h, lo: b.l, n: 1 })
    else {
      if (b.h > a.hi) a.hi = b.h
      if (b.l < a.lo) a.lo = b.l
      a.n++
    }
  }
  return out
}

/**
 * previousPeriodLevels ile aynı kural (ısınma, %95 kapsama, kaydırma), ama herhangi bir an için: ts'nin dönemindeki
 * önceki dönem seviyeleri; yoksa null. Daha küçük zaman dilimi mumlarında (S9) seviyeleri 1H mumlardan almak için.
 * Yalnızca önceki dönemin mumları kullanılır: içinde bulunulan dönemde hiç 1H mum olmasa da sonuç aynıdır.
 */
export function periodLevelLookup(bars: Bar[], kind: LevelKind, shift = 0): (ts: number) => PeriodLevels | null {
  const agg = new Map<number, { hi: number; lo: number; n: number }>()
  for (const b of bars) {
    const p = periodStart(b.ts, kind)
    const a = agg.get(p)
    if (a === undefined) agg.set(p, { hi: b.h, lo: b.l, n: 1 })
    else {
      if (b.h > a.hi) a.hi = b.h
      if (b.l < a.lo) a.lo = b.l
      a.n++
    }
  }
  const firstTs = bars.length > 0 ? bars[0].ts : Infinity
  const f = 1 + shift
  const cache = new Map<number, PeriodLevels | null>()
  return (ts) => {
    const p = periodStart(ts, kind)
    const hit = cache.get(p)
    if (hit !== undefined) return hit
    const prev = periodStart(p - 1, kind)
    const a = agg.get(prev)
    const expected = (p - prev) / HOUR_MS
    const v = a !== undefined && prev >= firstTs && a.n >= MIN_COVERAGE * expected ? { period: p, hi: a.hi * f, lo: a.lo * f } : null
    cache.set(p, v)
    return v
  }
}
