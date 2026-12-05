// S1: zaman serisi trend/momentum (ön kayıt docs/research/2026-12-05-on-kayit.md §3 S1, §1 boyutlandırma).
// Üç tür: DC (Donchian), MA (SMA çaprazı), TS (haftalık zaman serisi momentumu). 10 varyant, iki kayıt:
//   s1-4h: DC-4H-20, DC-4H-55, MA-4H-20-100, MA-4H-50-200
//   s1-1d: DC-1D-20, DC-1D-55, MA-1D-20-100, MA-1D-50-200, TS-1D-30, TS-1D-90
// Her sembol bir "kol"dur. Pozisyon = kol yönü × w / (aktif kol sayısı); w = min(1, 0.40/σ̂) girişte sabitlenir.
// Aktif kol: göstergesi ve σ̂'sı ilk kez hesaplanabilen kol (veri başlangıcı + ısınma). Hepsi yalnızca o mumun kapanışına kadarki veriye bağlıdır.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DAY_MS } from '../data.ts'
import type { Panel } from '../data.ts'
import type { Params, Strategy, Variant } from '../strategy.ts'

const TARGET_VOL = 0.4
const VOL_DAYS = 30

/** Dondurulmuş evren (data/research/universe.json); tembel okunur, böylece dosyasız testler içe aktarabilir. */
let universeCache: string[] | null = null
function universeSymbols(): string[] {
  if (universeCache) return universeCache
  const path = fileURLToPath(new URL('../../../data/research/universe.json', import.meta.url))
  const u = JSON.parse(readFileSync(path, 'utf8')) as { universe: { instId: string }[] }
  universeCache = u.universe.map((x) => x.instId)
  return universeCache
}

/**
 * σ̂(i): i. mumun kapanışında kapanmış son 30 günlük (1D) log getirinin örnek standart sapması × √365.
 * 4H panelde günlük kapanış, günün 6 mumunun hepsi varsa 20:00 mumunun kapanışıdır; eksik gün geçersizdir (NaN).
 */
function makeSigma(panel: Panel, sym: string): (i: number) => number {
  const c = panel.c[sym]
  const perDay = DAY_MS / panel.tfMs
  const count = new Map<number, number>()
  const close = new Map<number, number>()
  for (let i = 0; i < panel.ts.length; i++) {
    if (!Number.isFinite(c[i])) continue
    const d = Math.floor(panel.ts[i] / DAY_MS)
    count.set(d, (count.get(d) ?? 0) + 1)
    if (panel.ts[i] + panel.tfMs === (d + 1) * DAY_MS) close.set(d, c[i])
  }
  const dayClose = (d: number): number => (count.get(d) === perDay ? (close.get(d) ?? NaN) : NaN)
  const cache = new Map<number, number>()
  return (i: number): number => {
    const dn = Math.floor((panel.ts[i] + panel.tfMs) / DAY_MS) - 1
    const hit = cache.get(dn)
    if (hit !== undefined) return hit
    const r: number[] = []
    let prev = dayClose(dn - VOL_DAYS)
    for (let d = dn - VOL_DAYS + 1; d <= dn; d++) {
      const cur = dayClose(d)
      r.push(Math.log(cur / prev))
      prev = cur
    }
    let v = NaN
    if (r.every(Number.isFinite)) {
      const m = r.reduce((a, b) => a + b, 0) / r.length
      v = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1)) * Math.sqrt(365)
    }
    cache.set(dn, v)
    return v
  }
}

const weightOf = (sigma: number): number => Math.min(1, TARGET_VOL / sigma)

/** [from, to] aralığının en büyüğü; aralıkta sonlu olmayan değer varsa NaN. */
function windowMax(a: number[], from: number, to: number): number {
  let m = -Infinity
  for (let j = from; j <= to; j++) {
    if (!Number.isFinite(a[j])) return NaN
    if (a[j] > m) m = a[j]
  }
  return m
}
function windowMin(a: number[], from: number, to: number): number {
  let m = Infinity
  for (let j = from; j <= to; j++) {
    if (!Number.isFinite(a[j])) return NaN
    if (a[j] < m) m = a[j]
  }
  return m
}
function windowMean(a: number[], from: number, to: number): number {
  let s = 0
  for (let j = from; j <= to; j++) {
    if (!Number.isFinite(a[j])) return NaN
    s += a[j]
  }
  return s / (to - from + 1)
}

interface Sleeve {
  /** Yön × w (düz = 0). Geçersiz mumda önceki değer taşınır. */
  base: number[]
  /** Kolun aktifleştiği ilk mum indisi (Infinity = hiç). */
  activeFrom: number
}

/** Donchian: kapanış önceki N mumun en yüksek high'ını aşarsa long, en düşük low'unun altına inerse short; çıkış ⌊N/2⌋ mumluk zıt uçta. */
function donchian(panel: Panel, sym: string, n: number): Sleeve {
  const { h, l, c } = { h: panel.h[sym], l: panel.l[sym], c: panel.c[sym] }
  const half = Math.floor(n / 2)
  const sigma = makeSigma(panel, sym)
  const base = new Array<number>(panel.ts.length).fill(0)
  let state = 0, w = 0, activeFrom = Infinity
  for (let i = 0; i < panel.ts.length; i++) {
    if (i >= n && Number.isFinite(c[i])) {
      const hi = windowMax(h, i - n, i - 1), lo = windowMin(l, i - n, i - 1)
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const sig = sigma(i)
        const canEnter = Number.isFinite(sig)
        if (canEnter && activeFrom === Infinity) activeFrom = i
        const exitLo = windowMin(l, i - half, i - 1), exitHi = windowMax(h, i - half, i - 1)
        if (c[i] > hi && state !== 1 && canEnter) { state = 1; w = weightOf(sig) }
        else if (c[i] < lo && state !== -1 && canEnter) { state = -1; w = weightOf(sig) }
        else if (state === 1 && c[i] < exitLo) state = 0
        else if (state === -1 && c[i] > exitHi) state = 0
      }
    }
    base[i] = state === 0 ? 0 : state * w
  }
  return { base, activeFrom }
}

/** SMA çaprazı: hızlı > yavaş long, hızlı < yavaş short; ısınmadan sonra sürekli pozisyonda. */
function smaCross(panel: Panel, sym: string, fast: number, slow: number): Sleeve {
  const c = panel.c[sym]
  const sigma = makeSigma(panel, sym)
  const base = new Array<number>(panel.ts.length).fill(0)
  let state = 0, w = 0, activeFrom = Infinity
  for (let i = 0; i < panel.ts.length; i++) {
    if (i >= slow - 1 && Number.isFinite(c[i])) {
      const f = windowMean(c, i - fast + 1, i), s = windowMean(c, i - slow + 1, i)
      if (Number.isFinite(f) && Number.isFinite(s)) {
        const sig = sigma(i)
        if (Number.isFinite(sig)) {
          if (activeFrom === Infinity) activeFrom = i
          const dir = f > s ? 1 : f < s ? -1 : state
          if (dir !== state) { state = dir; w = weightOf(sig) }
        }
      }
    }
    base[i] = state === 0 ? 0 : state * w
  }
  return { base, activeFrom }
}

/**
 * Haftalık TS: pazartesi 00:00 UTC kararı = pazar (1D) mumunun kapanışı; işaret son L günün log getirisinden.
 * İşaret değişmezse işlem yok (w eski girişte sabit kalır).
 */
function timeSeriesMomentum(panel: Panel, sym: string, lookback: number): Sleeve {
  if (panel.tf !== '1d') throw new Error('TS yalnızca 1D panelde çalışır')
  const c = panel.c[sym]
  const sigma = makeSigma(panel, sym)
  const base = new Array<number>(panel.ts.length).fill(0)
  let state = 0, w = 0, activeFrom = Infinity
  for (let i = 0; i < panel.ts.length; i++) {
    if (i >= lookback && Number.isFinite(c[i]) && Number.isFinite(c[i - lookback])) {
      const sig = sigma(i)
      if (Number.isFinite(sig)) {
        if (activeFrom === Infinity) activeFrom = i
        const sunday = (Math.floor(panel.ts[i] / DAY_MS) + 4) % 7 === 0 // 1970-01-01 perşembe
        const sign = Math.sign(Math.log(c[i] / c[i - lookback]))
        if (sunday && sign !== 0 && sign !== state) { state = sign; w = weightOf(sig) }
      }
    }
    base[i] = state === 0 ? 0 : state * w
  }
  return { base, activeFrom }
}

/** Kolları eşit ağırlıkla birleştirir: pos = base / (i. mumda aktif kol sayısı). Brüt toplam ≤ 1. */
function combine(panel: Panel, sleeves: Record<string, Sleeve>): Record<string, number[]> {
  const out: Record<string, number[]> = {}
  for (const s of panel.symbols) out[s] = new Array<number>(panel.ts.length).fill(0)
  for (let i = 0; i < panel.ts.length; i++) {
    let active = 0
    for (const s of panel.symbols) if (sleeves[s].activeFrom <= i) active++
    for (const s of panel.symbols) if (sleeves[s].base[i] !== 0) out[s][i] = sleeves[s].base[i] / active
  }
  return out
}

export function trendPositions(panel: Panel, params: Params): Record<string, number[]> {
  const sleeves: Record<string, Sleeve> = {}
  for (const s of panel.symbols) {
    if (params.kind === 'DC') sleeves[s] = donchian(panel, s, Number(params.n))
    else if (params.kind === 'MA') sleeves[s] = smaCross(panel, s, Number(params.fast), Number(params.slow))
    else if (params.kind === 'TS') sleeves[s] = timeSeriesMomentum(panel, s, Number(params.lookback))
    else throw new Error(`bilinmeyen tür: ${String(params.kind)}`)
  }
  return combine(panel, sleeves)
}

function make(name: string, tf: '4h' | '1d', variants: Variant[]): Strategy {
  return {
    name,
    tf,
    get symbols(): string[] {
      return universeSymbols()
    },
    // Isınma: en uzun gösterge (SMA 200 gün) + 30 günlük σ̂ + durum makinesinin başlangıç etkisini azaltan pay.
    warmupDays: 400,
    variants: () => variants,
    positions: trendPositions,
  }
}

const dc = (tf: string, n: number): Variant => ({ id: `DC-${tf}-${n}`, params: { kind: 'DC', n } })
const ma = (tf: string, fast: number, slow: number): Variant => ({ id: `MA-${tf}-${fast}-${slow}`, params: { kind: 'MA', fast, slow } })
const ts = (tf: string, lookback: number): Variant => ({ id: `TS-${tf}-${lookback}`, params: { kind: 'TS', lookback } })

export const s1_4h: Strategy = make('s1-4h', '4h', [dc('4H', 20), dc('4H', 55), ma('4H', 20, 100), ma('4H', 50, 200)])
export const s1_1d: Strategy = make('s1-1d', '1d', [
  dc('1D', 20), dc('1D', 55), ma('1D', 20, 100), ma('1D', 50, 200), ts('1D', 30), ts('1D', 90),
])
