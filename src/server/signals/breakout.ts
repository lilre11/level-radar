import type { Candle, Level, Zone } from '../../shared/types.ts'
import type { Direction } from '../../shared/signals.ts'
import { gte, lte } from './num.ts'
import type { TriggerHit } from './triggers.ts'

export interface BreakoutSetup {
  key: string // bölge üye kimlikleri (sıralı, '|' ile)
  direction: Direction
  low: number
  high: number // kırılım mumunda dondurulmuş
  breakIdx: number
  members: Level[] // kırılım mumunda dondurulmuş (spec §10.2(c)); gün/hafta dönünce kimlikler değişse de korunur
}
/** barIdx: bir sonraki işlenecek mumun sırası (başlangıç 0). */
export interface BreakoutBook { setups: BreakoutSetup[]; barIdx: number }

const BREAK_PCT = 0.001
const ACCEPT_BARS = 2
const LAST_RETEST_BAR = 14

const keyOf = (z: Zone): string => z.members.map(m => m.id).sort().join('|')

/** Kırılım mumunda dondurulmuş sınır ve üyelerden bölge; puan = farklı aile sayısı (buildZones ile aynı). */
function frozenZone(s: BreakoutSetup): Zone {
  return { low: s.low, high: s.high, mid: (s.low + s.high) / 2, score: new Set(s.members.map(m => m.family)).size, members: s.members }
}

/**
 * Spec §10.2(c): kırılım kabulü. Kırılım eşiği bu mumda geçilmiş olmalı (mum eşiğin öbür yanında açılıp ötesinde kapanır);
 * aksi halde fiyatın hiç aşmadığı her bölge için kurulum açılırdı.
 */
export function breakoutStep(book: BreakoutBook, bar: Candle, staticZones: Zone[], tolTf: number): { book: BreakoutBook; hits: TriggerHit[] } {
  const idx = book.barIdx
  const hits: TriggerHit[] = []
  const kept: BreakoutSetup[] = []
  const signaled = new Set<string>()

  for (const s of book.setups) {
    const k = idx - s.breakIdx // kırılımdan sonraki mum sırası (1 tabanlı)
    if (k > LAST_RETEST_BAR) continue
    const long = s.direction === 'long'
    const backClose = long ? lte(bar.c, s.high) : gte(bar.c, s.low)
    if (backClose) continue
    if (k > ACCEPT_BARS) {
      const touched = long ? lte(bar.l, s.high + tolTf) : gte(bar.h, s.low - tolTf)
      if (touched) {
        signaled.add(s.key)
        hits.push({
          trigger: 'breakout', direction: s.direction, zone: frozenZone(s), entry: bar.c,
          slBase: long ? Math.min(s.low, bar.l) : Math.max(s.high, bar.h),
        })
        continue
      }
    }
    kept.push(s)
  }

  const taken = new Set([...kept.map(s => s.key), ...signaled])
  for (const z of staticZones) {
    const key = keyOf(z)
    if (taken.has(key)) continue
    const up = z.high * (1 + BREAK_PCT)
    const dn = z.low * (1 - BREAK_PCT)
    let direction: Direction | null = null
    if (gte(bar.c, up) && bar.o < up) direction = 'long'
    else if (lte(bar.c, dn) && bar.o > dn) direction = 'short'
    if (direction === null) continue
    taken.add(key)
    kept.push({ key, direction, low: z.low, high: z.high, breakIdx: idx, members: [...z.members] })
  }

  return { book: { setups: kept, barIdx: idx + 1 }, hits }
}
