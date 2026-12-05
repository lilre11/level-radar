// S5: ETH/BTC göreli (ön kayıt §3, S5). x = ln(ETH kapanış / BTC kapanış); iki bacak eşit notional (long ETH / short BTC ya da tersi).
// İki ayrı Strategy: sinyal zaman dilimi (ve gecikme birimi) M için 1D, R için 4H olduğundan tf tek bir nesnede karıştırılamaz.
//   ethbtc-m: M-20, M-50  (1D, x > SMA_N(x) iken long ETH/short BTC, tersi durumda tersi; sürekli pozisyon)
//   ethbtc-r: R-60, R-180 (4H, z = (x - ort_N)/std_N; z <= -2 long yayılım, z >= +2 short yayılım; |z| <= 0.5 ya da N mum sonra çıkış)
// Tek ileri döngü: i. mumdaki pozisyon yalnızca <= i verisinden hesaplanır (kırpma değişmezliği kendiliğinden sağlanır).
//
// Varsayımlar (ön kayıtta açık olmayan noktalar):
//  - SMA ve z pencereleri güncel mumu (t) içerir; pencerede eksik/NaN mum varsa o mumda sinyal üretilmez, pozisyon taşınır.
//  - std örneklem standart sapmasıdır (n-1).
//  - σ̂_x: x'in son 30 kapanmış günlük log getirisinin std'si × √365 (§1). 4H panelde günlük kapanış, 00:00'da biten (20:00 açılışlı) mumdur.
//  - w girişte sabitlenir (§1): M'de yalnızca yön değişiminde, R'de girişte.
//  - R: giriş sinyali e mumundaysa en geç e+N mumunun kapanışında düz sinyali verilir; çıkış mumunda yeniden giriş yoktur.
//  - Motor sembol başına |pos| ve brüt toplamı 1 ile sınırlar; iki bacak w ile brüt 2w olacağından bacaklar w/2 alınır (LEG_SCALE).
//    Doğrusal ölçekleme Sharpe'ı değiştirmez; CAGR ve MaxDD yarım notional içindir.
import { DAY_MS } from '../data.ts'
import type { Panel } from '../data.ts'
import type { Params, Strategy } from '../strategy.ts'

const BTC = 'BTC-USDT-SWAP'
const ETH = 'ETH-USDT-SWAP'
const SYMBOLS = [BTC, ETH]
const TARGET_VOL = 0.4
const LEG_SCALE = 0.5
const SIGMA_DAYS = 30
const WARMUP_DAYS = 90

/** x = ln(ETH/BTC); biri eksikse NaN. */
function logRatio(panel: Panel): number[] {
  const e = panel.c[ETH], b = panel.c[BTC]
  return panel.ts.map((_, i) => (Number.isFinite(e[i]) && Number.isFinite(b[i]) && e[i] > 0 && b[i] > 0 ? Math.log(e[i] / b[i]) : NaN))
}

/** sig[i]: i. mumun kapanışına kadar kapanmış son 30 günlük Δx'in std'si × √365 (yoksa NaN). */
function sigmaAnn(panel: Panel, x: number[]): number[] {
  const sig = new Array<number>(panel.ts.length).fill(NaN)
  const closes: number[] = []
  let cur = NaN
  for (let i = 0; i < panel.ts.length; i++) {
    if ((panel.ts[i] + panel.tfMs) % DAY_MS === 0 && Number.isFinite(x[i])) {
      closes.push(x[i])
      if (closes.length > SIGMA_DAYS) {
        const rets: number[] = []
        for (let k = closes.length - SIGMA_DAYS; k < closes.length; k++) rets.push(closes[k] - closes[k - 1])
        cur = sampleStd(rets) * Math.sqrt(365)
      }
    }
    sig[i] = cur
  }
  return sig
}

function sampleStd(a: number[]): number {
  let m = 0
  for (const v of a) m += v
  m /= a.length
  let s = 0
  for (const v of a) s += (v - m) ** 2
  return Math.sqrt(s / (a.length - 1))
}

/** x[i-n+1..i] hepsi sonluysa o pencere; yoksa null. */
function windowOf(x: number[], i: number, n: number): number[] | null {
  if (i < n - 1) return null
  const w = x.slice(i - n + 1, i + 1)
  return w.every(Number.isFinite) ? w : null
}

/** Bacak büyüklüğü: min(1, 0.40/σ̂_x) × LEG_SCALE; σ̂ yoksa NaN. */
function legSize(sig: number): number {
  return sig > 0 ? Math.min(1, TARGET_VOL / sig) * LEG_SCALE : NaN
}

function emit(dir: number[], size: number[]): Record<string, number[]> {
  const eth = dir.map((d, i) => (d === 0 ? 0 : d * size[i]))
  const btc = eth.map((v) => (v === 0 ? 0 : -v))
  return { [BTC]: btc, [ETH]: eth }
}

function momentum(panel: Panel, params: Params): Record<string, number[]> {
  const n = Number(params.n)
  const x = logRatio(panel)
  const sig = sigmaAnn(panel, x)
  const dir = new Array<number>(x.length).fill(0)
  const size = new Array<number>(x.length).fill(0)
  let d = 0, w = 0
  for (let i = 0; i < x.length; i++) {
    const win = windowOf(x, i, n)
    const s = legSize(sig[i])
    if (win && Number.isFinite(s)) {
      let sum = 0
      for (const v of win) sum += v
      const sma = sum / n
      const want = x[i] > sma ? 1 : x[i] < sma ? -1 : d
      if (want !== d) {
        d = want
        w = s
      }
    }
    dir[i] = d
    size[i] = w
  }
  return emit(dir, size)
}

function reversion(panel: Panel, params: Params): Record<string, number[]> {
  const n = Number(params.n)
  const x = logRatio(panel)
  const sig = sigmaAnn(panel, x)
  const dir = new Array<number>(x.length).fill(0)
  const size = new Array<number>(x.length).fill(0)
  let d = 0, w = 0, entry = -1
  for (let i = 0; i < x.length; i++) {
    const win = windowOf(x, i, n)
    let z = NaN
    if (win) {
      let sum = 0
      for (const v of win) sum += v
      const sd = sampleStd(win)
      if (sd > 0) z = (x[i] - sum / n) / sd
    }
    if (d !== 0) {
      if (i - entry >= n || (Number.isFinite(z) && Math.abs(z) <= 0.5)) d = 0
    } else if (Number.isFinite(z)) {
      const s = legSize(sig[i])
      if (Number.isFinite(s) && (z <= -2 || z >= 2)) {
        d = z <= -2 ? 1 : -1
        w = s
        entry = i
      }
    }
    dir[i] = d
    size[i] = d === 0 ? 0 : w
  }
  return emit(dir, size)
}

export const ethbtcM: Strategy = {
  name: 'ethbtc-m',
  tf: '1d',
  symbols: SYMBOLS,
  warmupDays: WARMUP_DAYS,
  variants: () => [20, 50].map((n) => ({ id: `M-${n}`, params: { kind: 'M', n } })),
  positions: momentum,
}

export const ethbtcR: Strategy = {
  name: 'ethbtc-r',
  tf: '4h',
  symbols: SYMBOLS,
  warmupDays: WARMUP_DAYS,
  variants: () => [60, 180].map((n) => ({ id: `R-${n}`, params: { kind: 'R', n } })),
  positions: reversion,
}
