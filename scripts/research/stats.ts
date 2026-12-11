// Tohumlu rastgelelik, durağan blok bootstrap (Politis-Romano), White'ın Reality Check'i ve plasebo.
export type Rng = () => number

/** mulberry32: [0, 1) tohumlu üreteç. */
export function makeRng(seed: number): Rng {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Durağan bootstrap indisleri: ortalama blok boyu meanBlock (geometrik), dairesel sarma. */
export function stationaryIndices(n: number, meanBlock: number, rng: Rng): Int32Array {
  const out = new Int32Array(n)
  const p = 1 / meanBlock
  let idx = Math.floor(rng() * n)
  for (let t = 0; t < n; t++) {
    if (t > 0) idx = rng() < p ? Math.floor(rng() * n) : (idx + 1) % n
    out[t] = idx
  }
  return out
}

export function mean(x: ArrayLike<number>): number {
  let s = 0
  for (let i = 0; i < x.length; i++) s += x[i]
  return x.length > 0 ? s / x.length : 0
}

export function std(x: ArrayLike<number>): number {
  if (x.length < 2) return 0
  const m = mean(x)
  let s = 0
  for (let i = 0; i < x.length; i++) s += (x[i] - m) ** 2
  return Math.sqrt(s / (x.length - 1))
}

/** Günlük getiriden yıllık Sharpe (365); oynaklık 0 ise 0. */
export function sharpe(x: ArrayLike<number>): number {
  const sd = std(x)
  return sd > 0 ? (mean(x) / sd) * Math.sqrt(365) : 0
}

/** Sıralı dizide q (0..1) yüzdeliği, doğrusal ara değer. */
export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return NaN
  const pos = (sorted.length - 1) * q
  const a = Math.floor(pos), b = Math.ceil(pos)
  return sorted[a] + (sorted[b] - sorted[a]) * (pos - a)
}

/** Gerçek değerin örneklem içindeki yüzdeliği; eşitlikler yarım sayılır (hepsi eşitse 50). */
export function percentileOf(value: number, sample: number[]): number {
  if (sample.length === 0) return NaN
  let below = 0, equal = 0
  for (const v of sample) {
    if (Math.abs(v - value) <= 1e-12 * Math.max(1, Math.abs(value))) equal++
    else if (v < value) below++
  }
  return ((below + 0.5 * equal) / sample.length) * 100
}

/**
 * Alt küme plasebosu (S10 akış plasebosu, §10): havuzdan yerine koymadan n öğe düzgün rastgele çekilir (ilk n konumu
 * rastgele takasla karıştırma), ortalaması alınır; draws kez. Gerçek değerin yüzdeliği (percentileOf) ve dağılımın 95. yüzdeliği
 * (quantile, doğrusal ara değer) döner. n geçersizse NaN.
 */
export function subsetMeanPlacebo(real: number, pool: number[], n: number, draws: number, seed: number):
  { percentile: number; p95: number; draws: number[] } {
  if (!(n > 0) || n > pool.length) return { percentile: NaN, p95: NaN, draws: [] }
  const rng = makeRng(seed)
  const idx = pool.map((_, i) => i)
  const out: number[] = []
  for (let d = 0; d < draws; d++) {
    let s = 0
    for (let i = 0; i < n; i++) {
      const j = i + Math.floor(rng() * (idx.length - i))
      const tmp = idx[i]
      idx[i] = idx[j]
      idx[j] = tmp
      s += pool[idx[i]]
    }
    out.push(s / n)
  }
  return { percentile: percentileOf(real, out), p95: quantile(out.slice().sort((a, b) => a - b), 0.95), draws: out }
}

export interface BootstrapOptions {
  reps: number
  meanBlock: number
  seed: number
}

/** Günlük getirilerin Sharpe'ı için durağan bootstrap %95 güven aralığı. */
export function sharpeCI(x: number[], o: BootstrapOptions): { lo: number; hi: number } {
  if (x.length < 2) return { lo: NaN, hi: NaN }
  const rng = makeRng(o.seed)
  const vals: number[] = []
  const buf = new Array<number>(x.length)
  for (let b = 0; b < o.reps; b++) {
    const idx = stationaryIndices(x.length, o.meanBlock, rng)
    for (let t = 0; t < x.length; t++) buf[t] = x[idx[t]]
    vals.push(sharpe(buf))
  }
  vals.sort((a, b) => a - b)
  return { lo: quantile(vals, 0.025), hi: quantile(vals, 0.975) }
}

export interface RealityCheckOptions extends BootstrapOptions {
  stat: 'mean' | 'sharpe'
}

export interface RealityCheckResult {
  pValue: number
  /** Gözlenen max istatistik (sqrt(T) ölçekli). */
  stat: number
  /** En iyi varyantın satır indisi. */
  best: number
}

/**
 * White's Reality Check (sıfır kıyaslı): H0 = hiçbir varyantın beklenen getirisi/Sharpe'ı > 0 değil.
 * matrix[k] = k. varyantın hizalı günlük net getirileri. Bootstrap indisleri her tekrarda TÜM varyantlarca paylaşılır.
 */
export function realityCheck(matrix: number[][], o: RealityCheckOptions): RealityCheckResult {
  const K = matrix.length
  if (K === 0) throw new Error('Reality Check: boş matris')
  const T = matrix[0].length
  for (const row of matrix) if (row.length !== T) throw new Error('Reality Check: satır uzunlukları farklı')
  const f = o.stat === 'mean' ? mean : (x: ArrayLike<number>) => sharpe(x) / Math.sqrt(365)
  const base = matrix.map((row) => f(row))
  const scale = Math.sqrt(T)
  let stat = -Infinity, best = 0
  base.forEach((v, k) => {
    if (scale * v > stat) { stat = scale * v; best = k }
  })
  const rng = makeRng(o.seed)
  const buf = new Float64Array(T)
  let exceed = 0
  for (let b = 0; b < o.reps; b++) {
    const idx = stationaryIndices(T, o.meanBlock, rng)
    let vmax = -Infinity
    for (let k = 0; k < K; k++) {
      const row = matrix[k]
      for (let t = 0; t < T; t++) buf[t] = row[idx[t]]
      const v = scale * (f(buf) - base[k])
      if (v > vmax) vmax = v
    }
    if (vmax >= stat) exceed++
  }
  return { pValue: exceed / o.reps, stat, best }
}

/**
 * Plasebo: [lo, hi] aralığındaki pozisyon serisini aynı-yönlü kesintisiz segmentlere ayırır,
 * segmentleri karıştırıp boş mumları rastgele boşluklara dağıtır. Yön karışımı, tutma süreleri ve
 * maruziyet birebir korunur; yalnızca giriş zamanlaması rastgeledir.
 */
export function shufflePositions(p: number[], lo: number, hi: number, rng: Rng): number[] {
  const out = new Array<number>(p.length).fill(0)
  const segs: number[][] = []
  let flat = 0
  let cur: number[] | null = null
  let curSign = 0
  for (let i = lo; i <= hi; i++) {
    const v = Number.isFinite(p[i]) ? p[i] : 0
    const sg = Math.sign(v)
    if (sg === 0) {
      flat++
      cur = null
      curSign = 0
      continue
    }
    if (cur === null || sg !== curSign) {
      cur = []
      segs.push(cur)
      curSign = sg
    }
    cur.push(v)
  }
  for (let i = segs.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[segs[i], segs[j]] = [segs[j], segs[i]]
  }
  const cuts = segs.map(() => Math.floor(rng() * (flat + 1))).sort((a, b) => a - b)
  let i = lo
  let prevCut = 0
  segs.forEach((seg, k) => {
    i += cuts[k] - prevCut
    prevCut = cuts[k]
    for (const v of seg) out[i++] = v
  })
  return out
}

/** Sıfır kıyaslı max-istatistik bootstrap'ının özeti: satır istatistikleri, V* dağılımı (sıralı), c95 ve p(T). */
export interface MaxStatResult {
  /** Satır başına gözlenen istatistik T_k. */
  stats: number[]
  /** En büyük T_k ve satırı. */
  max: number
  best: number
  /** Sıralı V*_b = max_k (yeniden örneklenmiş − gözlenen) / ölçek_k. */
  dist: number[]
  /** dist'in 0.95 yüzdeliği (doğrusal ara değer, quantile). */
  c95: number
  /** p(T) = P(V* ≥ T); K1'de T = T_{v*} (en büyük T değil). */
  pValueOf: (t: number) => number
}

function maxStatSummary(stats: number[], vmax: Float64Array): MaxStatResult {
  let max = -Infinity, best = 0
  stats.forEach((v, k) => { if (v > max) { max = v; best = k } })
  const dist = Array.from(vmax).sort((a, b) => a - b)
  return {
    stats, max, best, dist, c95: quantile(dist, 0.95),
    pValueOf: (t: number) => dist.filter((v) => v >= t).length / dist.length,
  }
}

/**
 * Geleneksel Reality Check (2026-12-05 .. S11 ayarı): satırlar σ̂_k'ya (tam örneklem std, n − 1) bölünür, stat 'mean'
 * (T_k = √n · ort(d_k) / σ̂_k). realityCheck ile aynı çekilişler; p(max T) realityCheck'in p'sine eşittir. Ek olarak c95 verir.
 */
export function scaledRealityCheck(matrix: number[][], o: BootstrapOptions): MaxStatResult {
  const K = matrix.length
  if (K === 0) throw new Error('Reality Check: boş matris')
  const T = matrix[0].length
  const scaled = matrix.map((row, k) => {
    if (row.length !== T) throw new Error('Reality Check: satır uzunlukları farklı')
    const sd = std(row)
    if (!(sd > 0)) throw new Error(`Reality Check: ${k}. satırın oynaklığı 0`)
    return row.map((x) => x / sd)
  })
  const base = scaled.map((row) => mean(row))
  const scale = Math.sqrt(T)
  const rng = makeRng(o.seed)
  const vmax = new Float64Array(o.reps)
  for (let b = 0; b < o.reps; b++) {
    const idx = stationaryIndices(T, o.meanBlock, rng)
    let v = -Infinity
    for (let k = 0; k < K; k++) {
      const row = scaled[k]
      let s = 0
      for (let t = 0; t < T; t++) s += row[idx[t]]
      const x = scale * (s / T - base[k])
      if (x > v) v = x
    }
    vmax[b] = v
  }
  return maxStatSummary(base.map((m) => scale * m), vmax)
}

/**
 * Studentize Reality Check (S12 §11, K1): ŝe_k = aynı durağan bootstrap çekilişlerinde d_k'nın yeniden örneklenmiş
 * ortalamalarının standart sapması (B − 1 paydalı); T_k = ort(d_k) / ŝe_k; V*_b = max_k (ort*_k,b − ort(d_k)) / ŝe_k.
 * Tüm satırlar her çekilişte aynı indislerle. ŝe_k = 0 olan satır hata verir (işlemsiz seri dışlanmalı).
 */
export function studentizedRealityCheck(matrix: number[][], o: BootstrapOptions): MaxStatResult & { se: number[] } {
  const K = matrix.length
  if (K === 0) throw new Error('Reality Check: boş matris')
  const T = matrix[0].length
  for (const row of matrix) if (row.length !== T) throw new Error('Reality Check: satır uzunlukları farklı')
  const base = matrix.map((row) => mean(row))
  const rng = makeRng(o.seed)
  const means = matrix.map(() => new Float64Array(o.reps))
  for (let b = 0; b < o.reps; b++) {
    const idx = stationaryIndices(T, o.meanBlock, rng)
    for (let k = 0; k < K; k++) {
      const row = matrix[k]
      let s = 0
      for (let t = 0; t < T; t++) s += row[idx[t]]
      means[k][b] = s / T
    }
  }
  const se = means.map((m) => std(m))
  se.forEach((s, k) => { if (!(s > 0)) throw new Error(`Reality Check: ${k}. satırın bootstrap standart hatası 0`) })
  const vmax = new Float64Array(o.reps).fill(-Infinity)
  for (let k = 0; k < K; k++) {
    for (let b = 0; b < o.reps; b++) {
      const v = (means[k][b] - base[k]) / se[k]
      if (v > vmax[b]) vmax[b] = v
    }
  }
  return { ...maxStatSummary(base.map((m, k) => m / se[k]), vmax), se }
}
