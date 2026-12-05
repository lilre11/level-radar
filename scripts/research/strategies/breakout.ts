// S2: Volatilite sıkışması kırılımı (ön kayıt docs/research/2026-12-05-on-kayit.md §3 S2). Sabit ızgara: TF {1H,4H} x p {10,20} x H {48,120}.
// Kural: Bollinger(20, 2σ) genişliği BBW'nin son 500 mumdaki yüzdelik sırası pct; t-6..t-1'de pct <= p ise "kurulu";
// kapanış üst bandın üstündeyse uzun, alt bandın altındaysa kısa. Çıkış: H saat sonra ya da kapanış, dolum ∓ 2×ATR(14) aşılırsa.
// Boyut: w = min(1, 0.40/σ̂) girişte sabit; portföy = o gün aktif kolların eşit ağırlıklı ortalaması (pos = yön·w/N_aktif).
// Yorumlar (ön kayıt sessiz): Bollinger std'si popülasyon std'si; pct = (son 500 BBW içinde ≤ güncel olanların sayısı)/500, güncel dahil;
// 500 BBW'nin hepsi geçerli değilse pct yok; ATR Wilder; σ̂ örnek std (ddof 1) son 30 kapanmış 1D log getirisi × √365.
import { readFileSync } from 'node:fs'
import { DAY_MS, HOUR_MS } from '../data.ts'
import type { Panel, ResearchTf } from '../data.ts'
import type { Params, Strategy, Variant } from '../strategy.ts'

const BB_N = 20
const BB_K = 2
const PCT_WIN = 500
const SETUP_BARS = 6
const ATR_N = 14
const STOP_ATR = 2
const VOL_DAYS = 30
const TARGET_VOL = 0.4

const PCTS = [10, 20]
const HOLDS = [48, 120]

/** Dondurulmuş evren: data/research/universe.json (git dışı) `universe[].instId`. */
function universeSymbols(): string[] {
  const u = JSON.parse(readFileSync('data/research/universe.json', 'utf8')) as { universe: { instId: string }[] }
  return u.universe.map((x) => x.instId)
}

/**
 * Gün sonu kapanışlarından (yalnızca tüm mumları geçerli, tam günler) σ̂: günün d'si için son 30 log getirinin
 * örnek std'si × √365. Anahtar: UTC gün numarası. Son 31 günün hepsi tam değilse o gün için değer yok.
 */
export function dailySigma(ts: number[], c: number[], tfMs: number): Map<number, number> {
  const perDay = DAY_MS / tfMs
  const close = new Map<number, number>()
  let day = NaN, cnt = 0, last = NaN
  const flush = (): void => {
    if (cnt === perDay) close.set(day, last)
  }
  for (let i = 0; i < ts.length; i++) {
    const d = Math.floor(ts[i] / DAY_MS)
    if (d !== day) {
      flush()
      day = d
      cnt = 0
    }
    if (Number.isFinite(c[i])) {
      cnt++
      last = c[i]
    }
  }
  flush()
  const out = new Map<number, number>()
  for (const d of close.keys()) {
    const r: number[] = []
    for (let j = d - VOL_DAYS + 1; j <= d; j++) {
      const a = close.get(j - 1), b = close.get(j)
      if (a === undefined || b === undefined) break
      r.push(Math.log(b / a))
    }
    if (r.length !== VOL_DAYS) continue
    const m = r.reduce((x, y) => x + y, 0) / VOL_DAYS
    const v = r.reduce((x, y) => x + (y - m) * (y - m), 0) / (VOL_DAYS - 1)
    out.set(d, Math.sqrt(v) * Math.sqrt(365))
  }
  return out
}

interface Indicators {
  upper: number[]
  lower: number[]
  bbw: number[]
  /** Sonu i olan ardışık geçerli BBW sayısı. */
  run: number[]
  atr: number[]
  sigma: number[]
  /** İlk "aktif" (ısınmış) mum indisi; yoksa Infinity. */
  activeFrom: number
}

function indicators(panel: Panel, s: string): Indicators {
  const n = panel.ts.length
  const { h, l, c } = { h: panel.h[s], l: panel.l[s], c: panel.c[s] }
  const upper = new Array<number>(n).fill(NaN), lower = new Array<number>(n).fill(NaN), bbw = new Array<number>(n).fill(NaN)
  const run = new Array<number>(n).fill(0)
  const atr = new Array<number>(n).fill(NaN)
  const sigma = new Array<number>(n).fill(NaN)
  const dsig = dailySigma(panel.ts, c, panel.tfMs)
  let trCnt = 0, trSum = 0, atrPrev = NaN
  for (let i = 0; i < n; i++) {
    // Bollinger
    if (i >= BB_N - 1) {
      let sum = 0, ok = true
      for (let j = i - BB_N + 1; j <= i; j++) {
        if (!Number.isFinite(c[j])) { ok = false; break }
        sum += c[j]
      }
      if (ok) {
        const mid = sum / BB_N
        let ss = 0
        for (let j = i - BB_N + 1; j <= i; j++) ss += (c[j] - mid) * (c[j] - mid)
        const sd = Math.sqrt(ss / BB_N)
        upper[i] = mid + BB_K * sd
        lower[i] = mid - BB_K * sd
        bbw[i] = (upper[i] - lower[i]) / mid
      }
    }
    run[i] = Number.isFinite(bbw[i]) ? (i > 0 ? run[i - 1] : 0) + 1 : 0
    // ATR (Wilder): geçersiz girdide yeniden tohumlanır.
    const pc = i > 0 ? c[i - 1] : NaN
    if (Number.isFinite(h[i]) && Number.isFinite(l[i]) && Number.isFinite(c[i]) && Number.isFinite(pc)) {
      const tr = Math.max(h[i] - l[i], Math.abs(h[i] - pc), Math.abs(l[i] - pc))
      if (Number.isFinite(atrPrev)) {
        atrPrev = (atrPrev * (ATR_N - 1) + tr) / ATR_N
        atr[i] = atrPrev
      } else {
        trSum += tr
        trCnt++
        if (trCnt === ATR_N) {
          atrPrev = trSum / ATR_N
          atr[i] = atrPrev
        }
      }
    } else {
      trCnt = 0
      trSum = 0
      atrPrev = NaN
    }
    // Son kapanmış gün: kapanış zamanı (ts+tf) gün sınırına dahil.
    const dLast = Math.floor((panel.ts[i] + panel.tfMs) / DAY_MS) - 1
    sigma[i] = dsig.get(dLast) ?? NaN
  }
  let activeFrom = Infinity
  for (let i = 0; i < n; i++) {
    if (run[i] >= PCT_WIN && Number.isFinite(atr[i]) && Number.isFinite(sigma[i]) && Number.isFinite(c[i])) {
      activeFrom = i
      break
    }
  }
  return { upper, lower, bbw, run, atr, sigma, activeFrom }
}

export function breakoutPositions(panel: Panel, params: Params): Record<string, number[]> {
  const p = Number(params.p), holdMs = Number(params.h) * HOUR_MS
  const n = panel.ts.length
  const ind: Record<string, Indicators> = {}
  const nActive = new Array<number>(n).fill(0)
  for (const s of panel.symbols) {
    ind[s] = indicators(panel, s)
    for (let i = ind[s].activeFrom; i < n; i++) nActive[i]++
  }
  const out: Record<string, number[]> = {}
  for (const s of panel.symbols) {
    const { upper, lower, bbw, run, atr, sigma, activeFrom } = ind[s]
    const { o, c } = { o: panel.o[s], c: panel.c[s] }
    const pos = new Array<number>(n).fill(0)
    const pctMemo = new Array<number>(n).fill(-1)
    const pctAt = (i: number): number => {
      if (run[i] < PCT_WIN) return NaN
      if (pctMemo[i] >= 0) return pctMemo[i]
      let cnt = 0
      for (let j = i - PCT_WIN + 1; j <= i; j++) if (bbw[j] <= bbw[i]) cnt++
      return (pctMemo[i] = (100 * cnt) / PCT_WIN)
    }
    const primed = (i: number): boolean => {
      for (let j = Math.max(0, i - SETUP_BARS); j < i; j++) if (pctAt(j) <= p) return true
      return false
    }
    let dir = 0, w = 0, atrLock = 0, exitCloseTs = 0, stop = NaN, needFill = false
    for (let i = 0; i < n; i++) {
      const valid = Number.isFinite(c[i]) && Number.isFinite(o[i])
      if (!valid) {
        // Geçersiz mumda sinyal yok, açık pozisyon taşınır.
        pos[i] = dir !== 0 ? (dir * w) / Math.max(1, nActive[i]) : 0
        continue
      }
      if (dir !== 0) {
        if (needFill) {
          stop = dir > 0 ? o[i] - STOP_ATR * atrLock : o[i] + STOP_ATR * atrLock
          needFill = false
        }
        const stopHit = dir > 0 ? c[i] < stop : c[i] > stop
        if (stopHit || panel.ts[i] + panel.tfMs >= exitCloseTs) dir = 0
      } else if (i >= activeFrom) {
        const side = c[i] > upper[i] ? 1 : c[i] < lower[i] ? -1 : 0
        if (side !== 0 && Number.isFinite(sigma[i]) && Number.isFinite(atr[i]) && primed(i)) {
          dir = side
          w = Math.min(1, TARGET_VOL / sigma[i])
          atrLock = atr[i]
          exitCloseTs = panel.ts[i] + panel.tfMs + holdMs
          needFill = true
        }
      }
      pos[i] = dir !== 0 ? (dir * w) / nActive[i] : 0
    }
    out[s] = pos
  }
  return out
}

function makeBreakout(tf: ResearchTf): Strategy {
  return {
    name: `breakout-${tf}`,
    tf,
    get symbols(): string[] {
      return universeSymbols()
    },
    warmupDays: 100,
    variants: (): Variant[] =>
      PCTS.flatMap((p) => HOLDS.map((h) => ({ id: `p${p}-h${h}`, params: { p, h } }))),
    positions: breakoutPositions,
  }
}

export const breakout1h = makeBreakout('1h')
export const breakout4h = makeBreakout('4h')
