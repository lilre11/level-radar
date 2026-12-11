// S14: "DIV · Delta Divergence" çubuk sinyalinin Binance 1m verisinde maliyetli yeniden kurulumu (ön kayıt:
// docs/research/2026-12-11-s14-on-kayit.md). Veri yalnızca Binance USD-M 1m (taker alış hacmiyle; flow.db). OI okunmaz
// (ctx.oi verilir ama kullanılmaz). TF mumları (1m/5m) 1m'den UTC hizalı kurulur (S10'un aggregateTfFlow'u); karar TF
// kapanışında (τ), yalnızca kapanmış 1m mumlarıyla. Ölçüler (§2): δ = (2ΣTB − ΣV)/ΣV, CP, RV (t hariç önceki 20 TF mumu),
// Wilder ATR14 (t dahil), salınım uçları (t hariç önceki 6 TF mumu). Geçitler G1–G4 (FİYAT'ta G4 yok), iki yön kuralı,
// aynı yönde 2 TF mumu soğuma. Giriş τ açılışında piyasa emri; stop/hedef E_plan ∓/± m × ATR, ufuk 10 TF mumu (§3–§4).
//
// Pencereler zaman damgasıyla tanımlıdır: t−k mumu ts_t − k × TF'deki mumdur ve geçerli (tüm 1m bileşenleri mevcut)
// olmalıdır. Hacmi 0 ya da taker > hacim bileşeni olan TF mumu geçerlidir; yalnızca δ tanımsızdır (DIV yanlış).
import { DAY_MS, MINUTE_MS } from '../data.ts'
import type { Bar, TakerBar } from '../data.ts'
import type { Params, Variant } from '../strategy.ts'
import { rStats } from '../trades.ts'
import type { Side, SignalContext, SignalOutput, SkipRecord, Trade, TradeIntent, TradeStrategy } from '../trades.ts'
import { aggregateTfFlow } from './s10-sweep-flow.ts'
import type { TfSeries } from './s10-sweep-flow.ts'

/** Sabit parametreler (§7). */
export const S14_FIXED = {
  /** Simülasyon ve eğitim başlangıcı (§1; OI kullanılmadığı için S10'un kayması yok). */
  simFrom: Date.UTC(2020, 8, 1),
  /** Salınım uçlarının geriye bakışı (TF mumu, t hariç). */
  lookback: 6,
  cpThreshold: 0.5,
  /** Göreli hacim penceresi (TF mumu, t hariç) ve eşiği. */
  rvWindow: 20,
  rvMin: 0.7,
  /** Aynı yönde soğuma (TF mumu). */
  cooldownBars: 2,
  atrN: 14,
  /** Ufuk (TF mumu): maxHoldHours = holdBars × TF_dk / 60. */
  holdBars: 10,
  marketWaitMinutes: 5,
  /** Delta plasebosu (§9, K11): çekiliş sayısı ve tohum (trade-run --independent). */
  placeboDraws: 2000,
  placeboSeed: 20261205,
}

export type S14Gate = 'FIYAT' | 'DIV8' | 'DIV16'
/** G4 eşikleri θ (§2, §7). */
export const S14_THETA: Record<Exclude<S14Gate, 'FIYAT'>, number> = { DIV8: 0.08, DIV16: 0.16 }

/** Ön kayıtlı ızgara (§7), birebir: [id, TF dakika, delta geçidi, m]. */
const GRID: [string, number, S14Gate, number][] = [
  ['S14-01', 1, 'FIYAT', 1],
  ['S14-02', 1, 'DIV8', 1],
  ['S14-03', 1, 'DIV16', 1],
  ['S14-04', 1, 'FIYAT', 2],
  ['S14-05', 1, 'DIV8', 2],
  ['S14-06', 1, 'DIV16', 2],
  ['S14-07', 5, 'FIYAT', 1],
  ['S14-08', 5, 'DIV8', 1],
  ['S14-09', 5, 'DIV16', 1],
  ['S14-10', 5, 'FIYAT', 2],
  ['S14-11', 5, 'DIV8', 2],
  ['S14-12', 5, 'DIV16', 2],
]

export function s14Variants(): Variant[] {
  return GRID.map(([id, tf, gate, m]) => ({ id, params: { tf, gate, m } as Params }))
}

/** Temel eş (§7): aynı TF ve m'deki FİYAT varyantı (K10, K11). */
export function s14BaseOf(id: string): string | null {
  const g = GRID.find((x) => x[0] === id)
  if (!g || g[2] === 'FIYAT') return null
  const b = GRID.find((x) => x[1] === g[1] && x[3] === g[3] && x[2] === 'FIYAT')
  return b ? b[0] : null
}

// ---------------------------------------------------------------------------------------------------------------------
// Ölçüler

/** TF mumu başına ölçüler; tanımsız olan NaN. δ = tf.r (aggregateTfFlow: bileşenlerden biri flowOk değilse ya da V = 0 ise NaN). */
export interface S14Features {
  tf: TfSeries
  cp: number[]
  rv: number[]
  atr: number[]
  /** min(L_{t−6..t−1}) ve max(H_{t−6..t−1}). */
  sl: number[]
  sh: number[]
}

/**
 * Ölçüler (§2). run = t'de biten kesintisiz geçerli TF mumu sayısı (t dahil). Salınım uçları run >= 7, RV run >= 21
 * (ortalama 0 ise tanımsız) ister. ATR: `coinflip.ts` atrSeries'in yinelemesi kesintisiz her parçada ayrı: TR yalnızca
 * önceki kapanış varken (parçanın 2. mumundan), ilk değer ilk 14 TR'nin ortalaması (parçanın 15. mumu), sonra
 * (13 × önceki + TR) / 14. Geçersiz TF mumu (eksik bileşen) seriyi keser.
 */
export function s14Features(m: TakerBar[], tfMin: number): S14Features {
  const F = S14_FIXED
  const tf = aggregateTfFlow(m, tfMin)
  const n = tf.ts.length
  const TF = tf.tfMs
  const cp = new Array<number>(n).fill(NaN)
  const rv = new Array<number>(n).fill(NaN)
  const atr = new Array<number>(n).fill(NaN)
  const sl = new Array<number>(n).fill(NaN)
  const sh = new Array<number>(n).fill(NaN)
  let run = 0
  let trSum = 0
  for (let t = 0; t < n; t++) {
    run = t > 0 && tf.ts[t] - tf.ts[t - 1] === TF ? run + 1 : 1
    if (tf.h[t] > tf.l[t]) cp[t] = (tf.c[t] - tf.l[t]) / (tf.h[t] - tf.l[t])
    if (run > F.lookback) {
      let lo = Infinity, hi = -Infinity
      for (let k = t - F.lookback; k < t; k++) {
        if (tf.l[k] < lo) lo = tf.l[k]
        if (tf.h[k] > hi) hi = tf.h[k]
      }
      sl[t] = lo
      sh[t] = hi
    }
    if (run > F.rvWindow) {
      let s = 0
      for (let k = t - F.rvWindow; k < t; k++) s += tf.v[k]
      const avg = s / F.rvWindow
      if (avg > 0) rv[t] = tf.v[t] / avg
    }
    const j = run - 1 // parçadaki konum
    if (j === 0) trSum = 0
    else {
      const pc = tf.c[t - 1]
      const tr = Math.max(tf.h[t] - tf.l[t], Math.abs(tf.h[t] - pc), Math.abs(tf.l[t] - pc))
      if (j < F.atrN) trSum += tr
      else if (j === F.atrN) atr[t] = (trSum + tr) / F.atrN
      else atr[t] = (atr[t - 1] * (F.atrN - 1) + tr) / F.atrN
    }
  }
  return { tf, cp, rv, atr, sl, sh }
}

/** S14 niyeti (§3–§4): τ açılışında piyasa emri; stop = E − s·d, hedef = E + s·d (τ'da sabit); ufuk 10 TF mumu. */
export function s14Intent(side: Side, signalTs: number, planEntry: number, d: number, tfMin: number, info: Record<string, number | string>): TradeIntent {
  return {
    side, signalTs, entry: 'market', limitPrice: NaN, limitBars: 0,
    stop: planEntry - side * d, target: planEntry + side * d,
    maxHoldHours: (S14_FIXED.holdBars * tfMin) / 60,
    planEntry, info,
  }
}

/** Veri tanıları (§1; S10 ile aynı sayım): eksik 1m, hacmi 0, taker > hacim; yıl başına da. */
function dataDiag(bars: TakerBar[], diag: Record<string, number>): void {
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]
    const y = new Date(b.ts).getUTCFullYear()
    if (i > 0 && b.ts - bars[i - 1].ts > MINUTE_MS) {
      const gap = (b.ts - bars[i - 1].ts) / MINUTE_MS - 1
      diag.missing1m += gap
      diag[`missing1m:${y}`] = (diag[`missing1m:${y}`] ?? 0) + gap
    }
    if (b.vol === 0) { diag.zeroVol++; diag[`zeroVol:${y}`] = (diag[`zeroVol:${y}`] ?? 0) + 1 }
    if (b.takerBuyVol > b.vol) { diag.takerGtVol++; diag[`takerGtVol:${y}`] = (diag[`takerGtVol:${y}`] ?? 0) + 1 }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Sinyaller

/**
 * params: tf (1/5), gate (FIYAT/DIV8/DIV16), m (1/2).
 * pool: true (bağımsız simülasyon ve delta plasebosu havuzu, §9): soğuma ve iki yön kuralından önce G1–G3'ü geçen her
 * (TF mumu, yön) niyet olur (dış mumda iki yön aynı signalTs'te: yalnızca simulateIndependent ile kullanılır);
 * info.pass = 1 yalnızca G4 varyantın θ'sıyla geçerse (FİYAT'ta hepsi 1).
 * reverse: 1 (K8 ters yön kontrolü, `--param reverse=1`): aynı adaylar ve soğuma, yön ters; stop ve hedef E_plan'dan aynı
 * uzaklıkta aynalanır.
 * simFrom: testler için simülasyon başlangıcı ezmesi.
 *
 * Karar ve atlama kayıtlarının signalTs'i TF mumunun son 1m bileşenidir (τ − 1 dk). activeFrom'dan önceki TF mumları
 * değerlendirilmez (soğuma da başlatmaz). Sıra: G1–G4 -> iki yön (iki yön de 'twoSided' sayılır) -> soğuma ('cooldown';
 * bastırılan aday soğumayı başlatmaz/uzatmaz) -> ATR ('atrUndefined'; sinyaldir, soğumayı başlatır). RV 21 kesintisiz
 * geçerli mum istediği, ATR en çok 15 istediği için G3'ü geçen mumda ATR her zaman tanımlıdır; 'atrUndefined' korunur.
 */
export function s14Signals(bars: Bar[], params: Params, _ctx: SignalContext): SignalOutput {
  const F = S14_FIXED
  const m = bars as TakerBar[]
  if (m.length > 0 && typeof m[0].takerBuyVol !== 'number') throw new Error('s14: Binance 1m mumları (takerBuyVol) gerekli')
  const tfMin = Number(params.tf)
  const gate = params.gate as S14Gate
  if (tfMin !== 1 && tfMin !== 5) throw new Error(`s14: tf 1|5 (${String(params.tf)})`)
  if (gate !== 'FIYAT' && !(gate in S14_THETA)) throw new Error(`s14: gate FIYAT|DIV8|DIV16 (${String(params.gate)})`)
  const theta = gate === 'FIYAT' ? NaN : S14_THETA[gate]
  const mult = Number(params.m)
  const pool = params.pool === true
  const reverse = params.reverse === true || Number(params.reverse) === 1
  const simFrom = typeof params.simFrom === 'number' ? params.simFrom : F.simFrom
  const diag: Record<string, number> = {
    tfBars: 0, invalidTfBars: 0, missing1m: 0, zeroVol: 0, takerGtVol: 0,
    g1L: 0, g12L: 0, g123L: 0, g123DeltaNaNL: 0, g4_08L: 0, g4_16L: 0,
    g1S: 0, g12S: 0, g123S: 0, g123DeltaNaNS: 0, g4_08S: 0, g4_16S: 0,
    rawL: 0, rawS: 0, twoSidedBars: 0, cooldownL: 0, cooldownS: 0, atrUndefined: 0, signalL: 0, signalS: 0,
  }
  dataDiag(m, diag)
  if (m.length === 0) return { intents: [], skips: [], activeFrom: Infinity, diag }
  const f = s14Features(m, tfMin)
  const tf = f.tf
  const TF = tf.tfMs
  diag.tfBars = tf.ts.length
  diag.invalidTfBars = tf.invalid
  // Aktif kol: simülasyon başlangıcından itibaren ilk tam UTC günü tamamlanmış (§6; S10 ile aynı).
  const activeFrom = Math.max(Math.ceil(m[0].ts / DAY_MS) * DAY_MS, simFrom) + DAY_MS
  const intents: TradeIntent[] = []
  const skips: SkipRecord[] = []
  const lastSignal: Record<Side, number> = { [1]: -Infinity, [-1]: -Infinity } as Record<Side, number>
  const out = (s: Side): Side => (reverse ? (-s as Side) : s)
  const suf = (s: Side): string => (s > 0 ? 'L' : 'S')

  for (let t = 0; t < tf.ts.length; t++) {
    const tsT = tf.ts[t]
    const signalTs = tsT + TF - MINUTE_MS
    if (signalTs < activeFrom) continue
    const delta = tf.r[t], cp = f.cp[t], rv = f.rv[t], atr = f.atr[t]
    // G1–G3 ve G4 (tanımsız ölçü içeren koşul yanlış: NaN karşılaştırmaları yanlıştır).
    const g123 = { [1]: false, [-1]: false } as Record<Side, boolean>
    const g4 = { [1]: false, [-1]: false } as Record<Side, boolean>
    for (const s of [1, -1] as Side[]) {
      const g1 = s > 0 ? tf.l[t] < f.sl[t] : tf.h[t] > f.sh[t]
      if (!g1) continue
      diag[`g1${suf(s)}`]++
      if (!(s > 0 ? cp >= F.cpThreshold : cp <= F.cpThreshold)) continue
      diag[`g12${suf(s)}`]++
      if (!(rv >= F.rvMin)) continue
      diag[`g123${suf(s)}`]++
      g123[s] = true
      if (!(delta === delta)) diag[`g123DeltaNaN${suf(s)}`]++
      if (s * delta >= S14_THETA.DIV8) diag[`g4_08${suf(s)}`]++
      if (s * delta >= S14_THETA.DIV16) diag[`g4_16${suf(s)}`]++
      g4[s] = gate === 'FIYAT' || s * delta >= theta
    }
    if (!g123[1] && !g123[-1]) continue
    const info = (pass?: number): Record<string, number | string> => ({
      tfMin, tfTs: tsT, delta, cp, rv, atr, dPlan: (mult * atr) / tf.c[t], ...(pass === undefined ? {} : { pass }),
    })

    if (pool) {
      // Havuz: soğuma ve iki yön kuralından önce, her (mum, yön) ayrı aday.
      for (const s of [1, -1] as Side[]) {
        if (!g123[s]) continue
        if (!(atr === atr)) { skips.push({ signalTs, side: out(s), reason: 'atrUndefined' }); continue }
        intents.push(s14Intent(out(s), signalTs, tf.c[t], mult * atr, tfMin, info(g4[s] ? 1 : 0)))
      }
      continue
    }

    const rawL = g123[1] && g4[1], rawS = g123[-1] && g4[-1]
    if (rawL) diag.rawL++
    if (rawS) diag.rawS++
    if (!rawL && !rawS) continue
    if (rawL && rawS) {
      diag.twoSidedBars++
      skips.push({ signalTs, side: out(1), reason: 'twoSided' }, { signalTs, side: out(-1), reason: 'twoSided' })
      continue
    }
    const s: Side = rawL ? 1 : -1
    if (tsT - lastSignal[s] <= F.cooldownBars * TF) {
      diag[`cooldown${suf(s)}`]++
      skips.push({ signalTs, side: out(s), reason: 'cooldown' })
      continue
    }
    lastSignal[s] = tsT
    diag[`signal${suf(s)}`]++
    if (!(atr === atr)) {
      diag.atrUndefined++
      skips.push({ signalTs, side: out(s), reason: 'atrUndefined' })
      continue
    }
    intents.push(s14Intent(out(s), signalTs, tf.c[t], mult * atr, tfMin, info()))
  }
  return { intents, skips, activeFrom, diag }
}

// ---------------------------------------------------------------------------------------------------------------------
// Rejim kırılımı (§10 kontrol 4)

/**
 * Rejim (S10 §10 tanımı, BTCUSDT Binance 1m): τ anındaki son kapanmış UTC gününün kapanışı / SMA200 (o güne kadar 200 günlük
 * kapanış); > 1.05 yükselen, < 0.95 düşen, arası yatay, hesaplanamıyorsa tanımsız. Günlük kapanış = günün son 1m mumunun kapanışı.
 */
export function s14RegimeLookup(btc1m: Bar[]): (tau: number) => string {
  const days: number[] = [], closes: number[] = []
  for (const b of btc1m) {
    const d = Math.floor(b.ts / DAY_MS) * DAY_MS
    if (days.length > 0 && days[days.length - 1] === d) closes[closes.length - 1] = b.c
    else { days.push(d); closes.push(b.c) }
  }
  const reg = closes.map((c, i) => {
    if (i < 199) return 'tanımsız'
    let s = 0
    for (let k = i - 199; k <= i; k++) s += closes[k]
    const x = c / (s / 200)
    return x > 1.05 ? 'yükselen' : x < 0.95 ? 'düşen' : 'yatay'
  })
  return (tau) => {
    const lastClosedDay = Math.floor(tau / DAY_MS) * DAY_MS - DAY_MS
    let lo = 0, hi = days.length
    while (lo < hi) { const m = (lo + hi) >> 1; if (days[m] <= lastClosedDay) lo = m + 1; else hi = m }
    return lo > 0 && days[lo - 1] === lastClosedDay ? reg[lo - 1] : 'tanımsız'
  }
}

/** Sonuç dosyasının extra.regime alanı: dilimdeki işlemlerin rejime (τ = signalTs + 1 dk) göre R istatistikleri. */
export function s14Extra(trades: Trade[], bars: Record<string, Bar[]>): Record<string, unknown> {
  const btc = bars.BTCUSDT
  if (!btc || btc.length === 0) return {}
  const reg = s14RegimeLookup(btc)
  const groups = new Map<string, Trade[]>()
  for (const t of trades) {
    const k = reg(t.signalTs + MINUTE_MS)
    const g = groups.get(k)
    if (g) g.push(t)
    else groups.set(k, [t])
  }
  return { regime: Object.fromEntries([...groups].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, rStats(v)])) }
}

export const s14Div: TradeStrategy = {
  kind: 'trades',
  name: 's14-div',
  symbols: ['BTCUSDT', 'ETHUSDT'],
  resolution: '1m',
  source: 'binance-flow',
  simFrom: S14_FIXED.simFrom,
  fundingSymbol: { BTCUSDT: 'BTC-USDT-SWAP', ETHUSDT: 'ETH-USDT-SWAP' },
  engine: {
    barMs: MINUTE_MS,
    marketWaitMs: S14_FIXED.marketWaitMinutes * MINUTE_MS,
    failedFill: true,
    riskBasis: 'plan',
    passiveNoData: true,
  },
  variants: s14Variants,
  signals: s14Signals,
  reportExtra: s14Extra,
}
