import type { TouchSide } from '../../shared/alerts.ts'
import type { Zone } from '../../shared/types.ts'

/** Aynı sembol + yön için bölge aralıkları kesişen (ya da üye paylaşan) iki alarm arası en az bu kadar saat. */
export const ALERT_DEDUP_HOURS = 4

/** Dokunuş sayısı/retest için bakılan pencere (saat): aynı bölgeye bu süre içindeki önceki alarmlar sayılır. */
export const TOUCH_WINDOW_HOURS = 24

export type TouchDirection = 'long' | 'short'
export type TouchReliability = 'Düşük' | 'Orta' | 'Yüksek'

/**
 * Yön ipucu (kırılım mantığı): normal dokunuşta alttan → Long, yukarıdan → Short.
 * Retest, olmuş kırılımı izler: alttan retest → Short, yukarıdan retest → Long.
 */
export function touchDirection(side: TouchSide, retest: boolean): TouchDirection {
  const short = (side === 'from_above') !== retest
  return short ? 'short' : 'long'
}

/** Güven: retest her zaman Yüksek; değilse dokunuş sayısına göre 1 → Düşük, 2 → Orta, ≥3 → Yüksek. */
export function touchReliability(touchNo: number, retest: boolean): TouchReliability {
  if (retest || touchNo >= 3) return 'Yüksek'
  return touchNo === 2 ? 'Orta' : 'Düşük'
}

/** Güvenin nedeni (mesajda gösterilir); touchReliability ile aynı kurallar. */
export function touchReliabilityReason(touchNo: number, retest: boolean, side: TouchSide): string {
  if (retest) {
    return side === 'from_below'
      ? 'seviye aşağı kırıldı, şimdi aşağıdan geri test ediliyor'
      : 'seviye yukarı kırıldı, şimdi yukarıdan geri test ediliyor'
  }
  if (touchNo === 1) return 'son 24 saatte ilk dokunma, seviye henüz sınanmadı'
  if (touchNo === 2) return 'son 24 saatte 2. dokunma'
  return `son 24 saatte ${touchNo}. dokunma, seviye sık sınanıyor ve zayıflıyor`
}

export interface ZoneTouch { zone: Zone; side: TouchSide }

/**
 * 1m mum [l, h] bölgeyle [low, high] kesişiyorsa dokunmuştur (her bölge sayılır, puan ≥ 1).
 * Yön önceki kapanışa göre: bölgenin altındaysa from_below, üstündeyse from_above; bölgenin içindeyse
 * fiyat zaten oradadır, yeni alarm yok.
 */
export function detectTouches(prevClose: number, bar: { h: number; l: number }, zones: Zone[]): ZoneTouch[] {
  const out: ZoneTouch[] = []
  for (const zone of zones) {
    if (bar.l > zone.high || bar.h < zone.low) continue
    if (prevClose < zone.low) out.push({ zone, side: 'from_below' })
    else if (prevClose > zone.high) out.push({ zone, side: 'from_above' })
  }
  return out
}

/** Dokunma fiyatı: bölgeye en yakın uç (alttan high, üstten low). */
export const touchPrice = (bar: { h: number; l: number }, side: TouchSide): number => side === 'from_below' ? bar.h : bar.l

/** Bölgenin üstündeki/altındaki en yakın diğer bölgenin orta fiyatı (kesin üst/alt); yoksa null. */
export function neighbourMids(zone: Zone, zones: Zone[]): { nextAbove: number | null; nextBelow: number | null } {
  let above: Zone | null = null
  let below: Zone | null = null
  for (const z of zones) {
    if (z.low > zone.high && (above === null || z.low < above.low)) above = z
    if (z.high < zone.low && (below === null || z.high > below.high)) below = z
  }
  return { nextAbove: above?.mid ?? null, nextBelow: below?.mid ?? null }
}
