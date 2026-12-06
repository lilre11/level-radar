// S10 birleşim bölgeleri ve süpürme (ön kayıt §3). Bölgeler yöne göre ayrı, yalnızca o yönde taze seviyelerden kurulur:
// her seviye p_i bir pencere [p_i, p_i × (1 + w)] başlatır; pencerede en az M farklı aile varsa pencere uygundur;
// örtüşen uygun pencereler birleştirilir, bölge = birleşimdeki seviyelerin [min, max] aralığı; genişliği
// (max/min − 1) 2w'yi aşan bölge atılır ve sayılır.

/** Seviye: fiyat, aile (1..7 = A1..A7) ve örnek kimliği (aile + oturum + seviye türü; tüketim bununla). */
export interface Level {
  price: number
  family: number
  id: number
}

export interface Zone {
  lo: number
  hi: number
  /** Farklı aile sayısı. */
  families: number
  /** Bölgedeki seviye örnekleri. */
  ids: number[]
}

function popcount(x: number): number {
  let n = 0
  for (let y = x; y !== 0; y &= y - 1) n++
  return n
}

/**
 * Fiyata göre sıralı seviyelerden bölgeler. discarded: 2w genişlik sınırı yüzünden atılan bölge sayısı.
 * Girdi sıralı olmalı (artan fiyat).
 */
export function buildZones(sorted: Level[], minFamilies: number, w: number): { zones: Zone[]; discarded: number } {
  const n = sorted.length
  const zones: Zone[] = []
  let discarded = 0
  let a = -1, b = -1
  const flush = (): void => {
    if (a < 0) return
    let mask = 0
    const ids: number[] = []
    for (let k = a; k <= b; k++) { mask |= 1 << sorted[k].family; ids.push(sorted[k].id) }
    const lo = sorted[a].price, hi = sorted[b].price
    if (hi / lo - 1 > 2 * w) discarded++
    else zones.push({ lo, hi, families: popcount(mask), ids })
  }
  let e = 0
  for (let i = 0; i < n; i++) {
    const top = sorted[i].price * (1 + w)
    if (e < i) e = i
    while (e + 1 < n && sorted[e + 1].price <= top) e++
    let mask = 0
    for (let k = i; k <= e; k++) mask |= 1 << sorted[k].family
    if (popcount(mask) < minFamilies) continue
    // Uygun pencere [i, e]: açık birleşimle örtüşüyorsa (p_i birleşimin son penceresi içinde) genişlet.
    if (a >= 0 && i <= b) b = Math.max(b, e)
    else { flush(); a = i; b = e }
  }
  flush()
  return { zones, discarded }
}

export type SweepSide = 1 | -1

/** TF mumu fiyatları (t−1 kapanışı, t'nin yüksek/düşük/kapanışı). */
export interface SweepBar {
  cPrev: number
  h: number
  l: number
  c: number
}

/**
 * Süpürme koşulu. Long: C_{t−1} ≥ Z.alt, L_t ≤ Z.alt × (1 − ε), C_t ≥ Z.alt. Short: C_{t−1} ≤ Z.üst,
 * H_t ≥ Z.üst × (1 + ε), C_t ≤ Z.üst.
 */
export function isSweep(z: Zone, side: SweepSide, b: SweepBar, eps: number): boolean {
  return side > 0
    ? b.cPrev >= z.lo && b.l <= z.lo * (1 - eps) && b.c >= z.lo
    : b.cPrev <= z.hi && b.h >= z.hi * (1 + eps) && b.c <= z.hi
}

/**
 * Bir TF mumunun süpürme çözümü (§3): her yönde koşulu sağlayan tüm bölgelerin seviyeleri o yönde tüketilir (sinyal
 * çıksın ya da çıkmasın). Aynı mumda iki yön de sağlanırsa sinyal yoktur (side null). Tek yönde: o yönün seçilen bölgesi.
 */
export function resolveSweep(longZones: Zone[], shortZones: Zone[], b: SweepBar, eps: number):
  { side: SweepSide | null; chosen: Zone | null; hits: number; consumeLong: number[]; consumeShort: number[] } {
  const long = pickSweep(longZones, 1, b, eps)
  const short = pickSweep(shortZones, -1, b, eps)
  const consumeLong = long.hit.flatMap((z) => z.ids)
  const consumeShort = short.hit.flatMap((z) => z.ids)
  const both = long.hit.length > 0 && short.hit.length > 0
  const side: SweepSide | null = both ? null : long.hit.length > 0 ? 1 : short.hit.length > 0 ? -1 : null
  const pick = side === 1 ? long : side === -1 ? short : null
  return { side, chosen: pick ? pick.chosen : null, hits: pick ? pick.hit.length : 0, consumeLong, consumeShort }
}

/**
 * Bir yöndeki koşulu sağlayan bölgeler içinden seçim: en çok aileli; eşitlikte long'da Z.alt'ı en düşük, short'ta
 * Z.üst'ü en yüksek. Koşulu sağlayan tüm bölgeler (tüketim için) ve seçilen bölge döner.
 */
export function pickSweep(zones: Zone[], side: SweepSide, b: SweepBar, eps: number): { hit: Zone[]; chosen: Zone | null } {
  const hit = zones.filter((z) => isSweep(z, side, b, eps))
  let chosen: Zone | null = null
  for (const z of hit) {
    if (chosen === null || z.families > chosen.families) chosen = z
    else if (z.families === chosen.families && (side > 0 ? z.lo < chosen.lo : z.hi > chosen.hi)) chosen = z
  }
  return { hit, chosen }
}
