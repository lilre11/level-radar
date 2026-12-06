// S10 emir akışı ölçüleri (ön kayıt §1 veri kalitesi, §3 akış onayı). Yalnızca karar anında kapanmış mumlar ve
// kullanılabilir OI kayıtları kullanılır.
// - Bar delta Δ = 2 × taker_alış − hacim; TF mumunda bileşen 1m toplamları. Hacmi 0 ya da taker_alış > hacim olan 1m
//   mumunu içeren akış koşulları yanlıştır.
// - ABS: r_t = Δ_t / V_t, t'den önceki 1440 dakikanın TF mumlarına göre z-skoru (en az %80 geçerli ve hacimli).
// - OI: tutucu hizalama (5 dk damgalı değer s + 5 dk <= karar anı ise kullanılabilir), ΔOI = OI_k(τ) / OI_k(τ − 30 dk) − 1,
//   önceki 7 günün 5 dk ızgara noktalarındaki ΔOI'ye göre z-skoru (en az %80 hesaplanabilir).
// - FLIP: τ'dan sonraki üç 1m mumu: Δ toplamı yönde, yeni uç yok, üçüncü kapanış bölgede.
import { DAY_MS, MINUTE_MS } from './data.ts'
import type { OiPoint } from './data.ts'

export const FIVE_MIN_MS = 5 * MINUTE_MS
/** z penceresinde asgari kapsam. */
export const MIN_Z_COVERAGE = 0.8
/** ABS penceresi (dakika). */
export const ABS_WINDOW_MIN = 1440
/** OI değişim penceresi ve z penceresi. */
export const OI_CHANGE_MS = 30 * MINUTE_MS
export const OI_Z_WINDOW_MS = 7 * DAY_MS
/** FLIP bekleme (1m mumu). */
export const FLIP_BARS = 3

/** 1m mumunun akış geçerliliği: hacim > 0 ve taker_alış <= hacim. */
export function flowOk(vol: number, takerBuy: number): boolean {
  return vol > 0 && takerBuy <= vol
}

/** Önek toplamlarıyla pencere istatistiği (yalnızca geçerli değerler; NaN geçersiz). İleri yönde kurulur: kırpmaya kararlı. */
export class PrefixStats {
  readonly cnt: Float64Array
  readonly s: Float64Array
  readonly s2: Float64Array
  constructor(values: ArrayLike<number>) {
    const n = values.length
    this.cnt = new Float64Array(n + 1)
    this.s = new Float64Array(n + 1)
    this.s2 = new Float64Array(n + 1)
    for (let i = 0; i < n; i++) {
      const v = values[i]
      const ok = v === v
      this.cnt[i + 1] = this.cnt[i] + (ok ? 1 : 0)
      this.s[i + 1] = this.s[i] + (ok ? v : 0)
      this.s2[i + 1] = this.s2[i] + (ok ? v * v : 0)
    }
  }
  /** [i0, i1) aralığının sayısı, ortalaması ve örneklem standart sapması (n − 1). */
  window(i0: number, i1: number): { n: number; mean: number; sd: number } {
    const a = Math.max(0, i0), b = Math.min(this.cnt.length - 1, i1)
    if (b <= a) return { n: 0, mean: NaN, sd: NaN }
    const n = this.cnt[b] - this.cnt[a]
    if (n < 2) return { n, mean: NaN, sd: NaN }
    const s = this.s[b] - this.s[a]
    const s2 = this.s2[b] - this.s2[a]
    const mean = s / n
    return { n, mean, sd: Math.sqrt(Math.max(0, (s2 - s * mean) / (n - 1))) }
  }
}

/** z-skoru; sd 0 ya da tanımsızsa NaN (koşul yanlış). */
export function zOf(x: number, mean: number, sd: number): number {
  return sd > 0 && Number.isFinite(sd) ? (x - mean) / sd : NaN
}

// ---------------------------------------------------------------------------------------------------------------------
// ABS

/** İlk ts >= x olan indis (artan dizi). */
export function lowerBound(ts: ArrayLike<number>, x: number): number {
  let lo = 0, hi = ts.length
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (ts[m] < x) lo = m + 1
    else hi = m
  }
  return lo
}

/**
 * ABS ölçüsü: TF mumu t'nin r_t'si ve t'den önceki 1440 dakikanın ([ts_t − 1440 dk, ts_t)) TF mumlarına göre z-skoru.
 * r dizisinde akışı geçersiz (bileşeni eksik, hacmi 0 ya da taker > hacim bileşenli) mumlar NaN'dır. Pencerede beklenen
 * mumların en az %80'i geçerli değilse ya da r_t yoksa z NaN.
 */
export function absMeasure(tfTs: ArrayLike<number>, r: ArrayLike<number>, stats: PrefixStats, t: number, tfMs: number): { r: number; z: number; n: number } {
  const winMs = ABS_WINDOW_MIN * MINUTE_MS
  const i0 = lowerBound(tfTs, tfTs[t] - winMs)
  const w = stats.window(i0, t)
  const rt = r[t]
  if (!(rt === rt) || w.n < MIN_Z_COVERAGE * (winMs / tfMs)) return { r: rt, z: NaN, n: w.n }
  return { r: rt, z: zOf(rt, w.mean, w.sd), n: w.n }
}

// ---------------------------------------------------------------------------------------------------------------------
// FLIP

/** FLIP için gereken 1m alanları. */
export interface FlowMinute {
  ts: number
  h: number
  l: number
  c: number
  vol: number
  takerBuyVol: number
}

/**
 * τ'dan sonraki üç 1m mumu [τ, τ + 3 dk) (i, τ'da açılan mumun indisi). data: üçü de mevcut. timing (FLIP zamanlama
 * kontrolü): yeni uç yok (long: en düşük low >= W) ve üçüncü kapanış bölgede (long: >= Z.alt). flip: timing ve Δ toplamı
 * yönde (long > 0) ve üç mumun akışı geçerli. close3: üçüncü mumun kapanışı (planlanan giriş).
 */
export function flipCheck(m: FlowMinute[], i: number, tau: number, side: 1 | -1, wick: number, zoneEdge: number):
  { data: boolean; timing: boolean; flip: boolean; close3: number; delta: number } {
  const none = { data: false, timing: false, flip: false, close3: NaN, delta: NaN }
  if (i + FLIP_BARS > m.length) return none
  let delta = 0, ok = true, ext = side > 0 ? Infinity : -Infinity
  for (let k = 0; k < FLIP_BARS; k++) {
    const b = m[i + k]
    if (b.ts !== tau + k * MINUTE_MS) return none
    if (!flowOk(b.vol, b.takerBuyVol)) ok = false
    delta += 2 * b.takerBuyVol - b.vol
    ext = side > 0 ? Math.min(ext, b.l) : Math.max(ext, b.h)
  }
  const close3 = m[i + FLIP_BARS - 1].c
  const timing = side > 0 ? ext >= wick && close3 >= zoneEdge : ext <= wick && close3 <= zoneEdge
  const flip = timing && ok && (side > 0 ? delta > 0 : delta < 0)
  return { data: true, timing, flip, close3, delta }
}

// ---------------------------------------------------------------------------------------------------------------------
// OI

/**
 * 5 dk OI ızgarası: oi[g − g0] = damgası g × 5 dk olan kaydın sumOi değeri (yoksa NaN). dOi[g − g0] = floor(x / 5 dk) = g
 * olan her x anı için ΔOI(x) = OI_k(x) / OI_k(x − 30 dk) − 1 = oi[g − 1] / oi[g − 7] − 1.
 * Tutucu kural: OI_k(x) = damgası s olan ve s + 5 dk <= x sağlayan EN SON dilimin değeri; o dilimin kaydı yoksa OI_k(x)
 * yoktur (eski bir değer ileri taşınmaz).
 */
export interface OiGrid {
  g0: number
  oi: Float64Array
  dOi: Float64Array
  stats: PrefixStats
}

export function buildOiGrid(points: OiPoint[]): OiGrid {
  if (points.length === 0) return { g0: 0, oi: new Float64Array(0), dOi: new Float64Array(0), stats: new PrefixStats([]) }
  const g0 = Math.floor(points[0].ts / FIVE_MIN_MS)
  const g1 = Math.floor(points[points.length - 1].ts / FIVE_MIN_MS)
  const oi = new Float64Array(g1 - g0 + 1).fill(NaN)
  for (const p of points) {
    // Damgası ızgarada olmayan kayıt kullanılmaz (flow.db'de hepsi 5 dk katı).
    if (p.ts % FIVE_MIN_MS !== 0) continue
    if (p.sumOi > 0) oi[p.ts / FIVE_MIN_MS - g0] = p.sumOi
  }
  // dOi indisleri g0..g1+1 (g1 + 1: son kaydın kullanılabilir olduğu ilk dilim).
  const dOi = new Float64Array(oi.length + 1).fill(NaN)
  const lag = OI_CHANGE_MS / FIVE_MIN_MS
  for (let j = 0; j < dOi.length; j++) {
    const a = j - 1, b = j - 1 - lag
    if (b >= 0 && a < oi.length) dOi[j] = oi[a] / oi[b] - 1
  }
  return { g0, oi, dOi, stats: new PrefixStats(dOi) }
}

/** OI_k(x): x anında kullanılabilir en son dilimin OI'si (yoksa NaN). */
export function oiAt(grid: OiGrid, x: number): number {
  const j = Math.floor(x / FIVE_MIN_MS) - 1 - grid.g0
  return j >= 0 && j < grid.oi.length ? grid.oi[j] : NaN
}

/** ΔOI(x) (yoksa NaN). */
export function deltaOiAt(grid: OiGrid, x: number): number {
  const j = Math.floor(x / FIVE_MIN_MS) - grid.g0
  return j >= 0 && j < grid.dOi.length ? grid.dOi[j] : NaN
}

/**
 * τ anında OI ölçüsü: ΔOI(τ) ve [τ − 7 gün, τ) aralığındaki 2016 ızgara noktasının (aynı tutucu kural) ΔOI'sine göre
 * z-skoru. Noktaların en az %80'i hesaplanabilir değilse ya da ΔOI(τ) yoksa z NaN (koşul yanlış).
 */
export function oiMeasure(grid: OiGrid, tau: number): { d: number; z: number; n: number } {
  const d = deltaOiAt(grid, tau)
  // Izgara noktaları x = g × 5 dk, τ − 7 gün <= x < τ.
  const gA = Math.ceil((tau - OI_Z_WINDOW_MS) / FIVE_MIN_MS)
  const gB = Math.ceil(tau / FIVE_MIN_MS) // hariç
  const w = grid.stats.window(gA - grid.g0, gB - grid.g0)
  const need = MIN_Z_COVERAGE * (gB - gA)
  if (!(d === d) || w.n < need) return { d, z: NaN, n: w.n }
  return { d, z: zOf(d, w.mean, w.sd), n: w.n }
}

/** OI koşulu (long ve short aynı): ΔOI < 0 ve z_OI <= −1.5. */
export function oiPass(m: { d: number; z: number }, zMax: number): boolean {
  return m.d < 0 && m.z <= zMax
}
