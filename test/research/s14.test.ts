// S14 testleri (ön kayıt docs/research/2026-12-11-s14-on-kayit.md §12 "Testler"): yalnızca sentetik veri.
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DAY_MS, HOLDOUT_TS, MINUTE_MS } from '../../scripts/research/data.ts'
import type { Bar, TakerBar } from '../../scripts/research/data.ts'
import { openFlowDb } from '../../scripts/research/fetch-flow.ts'
import type { Params } from '../../scripts/research/strategy.ts'
import { TRADE_STRATEGIES } from '../../scripts/research/strategies/index.ts'
import {
  S14_FIXED, S14_THETA, s14BaseOf, s14Div, s14Features, s14Intent, s14Signals, s14Variants,
} from '../../scripts/research/strategies/s14-div.ts'
import { loadFlowUniverse, runTradeResearch, simulateTradeVariant } from '../../scripts/research/trade-run.ts'
import { checkTradeLookahead, runSleeve, simulateIndependent } from '../../scripts/research/trades.ts'
import type { EngineOptions, SignalContext, SignalOutput, TradeIntent } from '../../scripts/research/trades.ts'
import { synthFlow } from './s10-synth.ts'

const SYM = 'BTCUSDT'
const C = 0.0005 + 0.0002 // taker + BTC/ETH kayması
const D0 = Date.UTC(2022, 0, 3)
const M = (k: number): number => D0 + k * MINUTE_MS
const P = (id: string): Params => (s14Variants().find((v) => v.id === id) as { params: Params }).params
const withSim = (id: string, extra: Params = {}): Params => ({ ...P(id), simFrom: D0, ...extra })
const CTX: SignalContext = { symbol: SYM, costPerSide: C, levelShift: 0 }
const run = (bars: Bar[], id: string, extra: Params = {}): SignalOutput => s14Signals(bars, withSim(id, extra), CTX)

const dirs: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 's14-test-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------------------------------------------------
// TF mumu tanımından 1m bileşenleri

interface Spec { o: number; h: number; l: number; c: number; v?: number; tb?: number }
/** Taban mum: TR = 1 (ATR = 1), δ = 0, hacim 10. */
const BASE: Spec = { o: 100, h: 100.5, l: 99.5, c: 100, v: 10, tb: 5 }
const flat = (p: number): Spec => ({ o: p, h: p, l: p, c: p, v: 10, tb: 5 })

/** k. TF mumunun (D0'dan, TF biriminde) 1m bileşenleri: birleşik OHLC = spec, hacim ve taker eşit bölünür (l <= o, c <= h). */
function comps(k: number, s: Spec, tfMin: number): TakerBar[] {
  const t0 = D0 + k * tfMin * MINUTE_MS
  const vol = (s.v ?? 10) / tfMin, tb = (s.tb ?? 5) / tfMin
  if (tfMin === 1) return [{ ts: t0, o: s.o, h: s.h, l: s.l, c: s.c, vol, takerBuyVol: tb }]
  return Array.from({ length: tfMin }, (_, i) => {
    const b = i === 0 ? { o: s.o, h: s.h, l: s.o, c: s.o }
      : i === 1 ? { o: s.o, h: s.o, l: s.l, c: s.o }
      : i === tfMin - 1 ? { o: s.o, h: Math.max(s.o, s.c), l: Math.min(s.o, s.c), c: s.c }
      : { o: s.o, h: s.o, l: s.o, c: s.o }
    return { ts: t0 + i * MINUTE_MS, ...b, vol, takerBuyVol: tb }
  })
}
const build = (specs: Spec[], tfMin: number, k0 = 0): TakerBar[] => specs.flatMap((s, i) => comps(k0 + i, s, tfMin))
/** Taban mumlar (bir gün + 30 TF mumu; activeFrom = D0 + 1 gün), sonra kuyruk, sonra düz mumlar. */
const NB = (tfMin: number): number => 1440 / tfMin + 30
function scenario(tfMin: number, tail: Spec[], flatAfter = 0, flatPrice = NaN): TakerBar[] {
  const specs = [...Array<Spec>(NB(tfMin)).fill(BASE), ...tail]
  const last = tail.length > 0 ? tail[tail.length - 1].c : 100
  for (let i = 0; i < flatAfter; i++) specs.push(flat(Number.isFinite(flatPrice) ? flatPrice : last))
  return build(specs, tfMin)
}
/** Kuyruğun j. TF mumunun karar mumu (τ − 1 dk). */
const sigTs = (tfMin: number, j: number): number => D0 + (NB(tfMin) + j + 1) * tfMin * MINUTE_MS - MINUTE_MS

/** Uzun aday: yeni dip 99 < 99.5, CP = 0.8/1.2, RV = 1, δ = (2·6 − 10)/10 = 0.2; TR = 1.2. */
const LONG: Spec = { o: 100, h: 100.2, l: 99, c: 99.8, v: 10, tb: 6 }
const A_LONG = (13 * 1 + 1.2) / 14

const key = (x: { signalTs: number; side: number }): string => `${x.signalTs}:${x.side}`

// ---------------------------------------------------------------------------------------------------------------------

describe('S14 kayıt ve ızgara (§7)', () => {
  it('CLI adıyla bulunur; yalnızca Binance akış verisi; motor kuralları S10 ile aynı; 12 varyant ön kayıttaki gibi', () => {
    const st = TRADE_STRATEGIES['s14-div']
    expect(st).toBe(s14Div)
    expect(st.source).toBe('binance-flow')
    expect(st.resolution).toBe('1m')
    expect(st.symbols).toEqual(['BTCUSDT', 'ETHUSDT'])
    expect(st.simFrom).toBe(Date.UTC(2020, 8, 1))
    expect(st.fundingSymbol).toEqual({ BTCUSDT: 'BTC-USDT-SWAP', ETHUSDT: 'ETH-USDT-SWAP' })
    expect(st.engine).toEqual({ barMs: MINUTE_MS, marketWaitMs: 5 * MINUTE_MS, failedFill: true, riskBasis: 'plan', passiveNoData: true })
    const v = s14Variants()
    expect(v.map((x) => x.id)).toEqual(Array.from({ length: 12 }, (_, i) => `S14-${String(i + 1).padStart(2, '0')}`))
    expect(v.map((x) => x.params.tf)).toEqual([1, 1, 1, 1, 1, 1, 5, 5, 5, 5, 5, 5])
    expect(v.map((x) => x.params.gate)).toEqual(Array(4).fill(['FIYAT', 'DIV8', 'DIV16']).flat())
    expect(v.map((x) => x.params.m)).toEqual([1, 1, 1, 2, 2, 2, 1, 1, 1, 2, 2, 2])
    expect(v.map((x) => s14BaseOf(x.id))).toEqual([null, 'S14-01', 'S14-01', null, 'S14-04', 'S14-04', null, 'S14-07', 'S14-07', null, 'S14-10', 'S14-10'])
  })

  it('sabitler ön kayıtla aynı', () => {
    const F = S14_FIXED
    expect([F.lookback, F.cpThreshold, F.rvWindow, F.rvMin, F.cooldownBars, F.atrN, F.holdBars, F.marketWaitMinutes, F.placeboDraws, F.placeboSeed])
      .toEqual([6, 0.5, 20, 0.7, 2, 14, 10, 5, 2000, 20261205])
    expect(S14_THETA).toEqual({ DIV8: 0.08, DIV16: 0.16 })
  })
})

describe('TF mumları ve ölçüler (§2)', () => {
  it('TF birleştirme UTC hizalı; eksik bileşenli TF mumu geçersiz, seriyi keser (salınım, RV, ATR yeniden başlar)', () => {
    const specs = Array.from({ length: 40 }, (_, i) => ({ o: 100, h: 100.5 + 0.01 * i, l: 99.5 - 0.01 * i, c: 100 + 0.001 * i, v: 10, tb: 5 }))
    const m = build(specs, 5)
    const f = s14Features(m, 5)
    expect(f.tf.ts.length).toBe(40)
    expect([f.tf.ts[3], f.tf.o[3], f.tf.h[3], f.tf.l[3], f.tf.c[3]]).toEqual([D0 + 15 * MINUTE_MS, 100, 100.53, 99.47, 100.003])
    expect(f.tf.v[3]).toBeCloseTo(10, 12)
    // TF mumu 10'un bir bileşeni eksik: mum yok, sayılır.
    const cut = m.filter((b) => b.ts !== D0 + 52 * MINUTE_MS)
    const g = s14Features(cut, 5)
    expect(g.tf.ts.length).toBe(39)
    expect(g.tf.invalid).toBe(1)
    expect(g.tf.ts.includes(D0 + 50 * MINUTE_MS)).toBe(false)
    const at = (k: number): number => g.tf.ts.indexOf(D0 + k * 5 * MINUTE_MS)
    // Salınım uçları 7 kesintisiz mum (t−6..t−1 + t), ATR 15, RV 21 ister.
    expect(Number.isNaN(g.sl[at(16)])).toBe(true)
    expect(Number.isFinite(g.sl[at(17)])).toBe(true)
    expect(Number.isNaN(g.atr[at(24)])).toBe(true)
    expect(Number.isFinite(g.atr[at(25)])).toBe(true)
    expect(Number.isNaN(g.rv[at(30)])).toBe(true)
    expect(Number.isFinite(g.rv[at(31)])).toBe(true)
    // Hizasız başlangıç: ilk (eksik) TF mumu atılır.
    expect(s14Features(m.slice(2), 5).tf.ts[0]).toBe(D0 + 5 * MINUTE_MS)
  })

  it('δ TF toplamlarıyla (bileşen oranlarının ortalaması değil); bileşen hacmi 0 ya da taker > hacim -> δ tanımsız, mum geçerli', () => {
    const vols = [1, 1, 1, 1, 6], tbs = [1, 0, 0, 0, 6]
    const mk = (v: number[], tb: number[]): TakerBar[] => v.map((x, i) => ({ ts: M(i), o: 100, h: 100.5, l: 99.5, c: 100, vol: x, takerBuyVol: tb[i] }))
    const f = s14Features(mk(vols, tbs), 5)
    expect(f.tf.r[0]).toBeCloseTo((2 * 7 - 10) / 10, 12) // 0.4; oran ortalaması −0.2 olurdu
    const z = s14Features(mk([1, 0, 1, 1, 6], [1, 0, 0, 0, 6]), 5)
    expect(z.tf.ts.length).toBe(1)
    expect(Number.isNaN(z.tf.r[0])).toBe(true)
    expect(z.cp[0]).toBeCloseTo(0.5, 12)
    expect(Number.isNaN(s14Features(mk(vols, [1, 0, 0, 2, 6]), 5).tf.r[0])).toBe(true)
  })

  it('CP = (C − L)/(H − L); H = L ise tanımsız', () => {
    const f = s14Features(build([BASE, LONG, flat(100)], 1), 1)
    expect(f.cp[0]).toBeCloseTo(0.5, 12)
    expect(f.cp[1]).toBeCloseTo(0.8 / 1.2, 12)
    expect(Number.isNaN(f.cp[2])).toBe(true)
  })

  it('RV: V_t / ort(V_{t−20..t−1}), t ve t−21 hariç; pencerede eksik mum ya da ortalama 0 -> tanımsız', () => {
    const specs: Spec[] = Array.from({ length: 35 }, () => ({ ...BASE }))
    specs[4].v = 1000 // t − 21 (t = 25)
    specs[24].v = 30 // t − 1
    specs[25].v = 20 // t
    const f = s14Features(build(specs, 1), 1)
    expect(f.rv[25]).toBeCloseTo(20 / ((19 * 10 + 30) / 20), 12)
    // t'nin hacmi yalnız payda: t+1'in penceresine girer.
    expect(f.rv[26]).toBeCloseTo(10 / ((18 * 10 + 30 + 20) / 20), 12)
    const gap = build(specs, 1).filter((b) => b.ts !== M(10))
    const g = s14Features(gap, 1)
    expect(Number.isNaN(g.rv[g.tf.ts.indexOf(M(25))])).toBe(true)
    expect(Number.isFinite(g.rv[g.tf.ts.indexOf(M(31))])).toBe(true)
    const zero = s14Features(build(Array.from({ length: 22 }, () => ({ ...BASE, v: 0, tb: 0 })), 1), 1)
    expect(Number.isNaN(zero.rv[21])).toBe(true)
  })

  it('salınım uçları: min L / max H, t−6..t−1 (t ve t−7 hariç); pencerede eksik mum -> tanımsız', () => {
    const specs: Spec[] = Array.from({ length: 12 }, () => ({ ...BASE }))
    specs[3] = { ...BASE, l: 90, h: 110 } // t − 7 (t = 10)
    specs[5] = { ...BASE, l: 99.3 }
    specs[8] = { ...BASE, h: 100.9 }
    specs[10] = { ...BASE, l: 98, h: 102 } // t
    const f = s14Features(build(specs, 1), 1)
    expect([f.sl[10], f.sh[10]]).toEqual([99.3, 100.9])
    expect([f.sl[11], f.sh[11]]).toEqual([98, 102])
    const g = s14Features(build(specs, 1).filter((b) => b.ts !== M(6)), 1)
    expect(Number.isNaN(g.sl[g.tf.ts.indexOf(M(10))])).toBe(true)
  })

  it('Wilder ATR14: ilk değer ilk 14 TR\'nin ortalaması (parçanın 15. mumu), sonra (13 × önceki + TR)/14; geçersiz mum seriyi keser', () => {
    const specs: Spec[] = Array.from({ length: 45 }, (_, i) => {
      const c = 100 + Math.sin(i) * 2
      return { o: 100, h: Math.max(100, c) + 0.3 + (i % 3) * 0.1, l: Math.min(100, c) - 0.2 - (i % 4) * 0.1, c }
    })
    const tr = (i: number): number => {
      const s = specs[i], pc = specs[i - 1].c
      return Math.max(s.h - s.l, Math.abs(s.h - pc), Math.abs(s.l - pc))
    }
    const f = s14Features(build(specs, 1), 1)
    for (let i = 0; i < 14; i++) expect(Number.isNaN(f.atr[i])).toBe(true)
    let sum = 0
    for (let i = 1; i <= 14; i++) sum += tr(i)
    expect(f.atr[14]).toBeCloseTo(sum / 14, 12)
    expect(f.atr[15]).toBeCloseTo((13 * (sum / 14) + tr(15)) / 14, 12)
    expect(f.atr[16]).toBeCloseTo((13 * f.atr[15] + tr(16)) / 14, 12)
    // Mum 17 eksik: parça 18'de başlar; 18..31 tanımsız, 32'de TR19..TR32'nin ortalaması.
    const g = s14Features(build(specs, 1).filter((b) => b.ts !== M(17)), 1)
    const at = (k: number): number => g.atr[g.tf.ts.indexOf(M(k))]
    for (let k = 18; k <= 31; k++) expect(Number.isNaN(at(k))).toBe(true)
    let s2 = 0
    for (let i = 19; i <= 32; i++) s2 += tr(i)
    expect(at(32)).toBeCloseTo(s2 / 14, 12)
    expect(at(16)).toBeCloseTo(f.atr[16], 12)
  })
})

describe('geçitler ve niyetler (§2–§4)', () => {
  it('uzun aday: G1–G4; giriş C_t, stop/hedef E_plan ∓/± m × ATR_t (t dahil); karar τ − 1 dk; ufuk 10 TF mumu; info', () => {
    const bars = scenario(1, [LONG], 20)
    for (const id of ['S14-01', 'S14-02', 'S14-03', 'S14-04', 'S14-05', 'S14-06']) {
      const out = run(bars, id)
      expect(out.activeFrom).toBe(D0 + DAY_MS)
      expect(out.skips).toEqual([])
      expect(out.intents).toHaveLength(1)
      const it0 = out.intents[0]
      const m = Number(P(id).m)
      const d = m * A_LONG
      expect([it0.side, it0.signalTs, it0.entry, it0.planEntry, it0.maxHoldHours]).toEqual([1, sigTs(1, 0), 'market', 99.8, 10 / 60])
      expect(it0.stop).toBeCloseTo(99.8 - d, 12)
      expect(it0.target).toBeCloseTo(99.8 + d, 12)
      expect(it0.runner).toBeUndefined()
      const inf = it0.info as Record<string, number>
      expect(inf.tfMin).toBe(1)
      expect(inf.tfTs).toBe(sigTs(1, 0))
      expect(inf.delta).toBeCloseTo(0.2, 12)
      expect(inf.cp).toBeCloseTo(0.8 / 1.2, 12)
      expect(inf.rv).toBeCloseTo(1, 12)
      expect(inf.atr).toBeCloseTo(A_LONG, 12)
      expect(inf.dPlan).toBeCloseTo(d / 99.8, 12)
      expect(inf.pass).toBeUndefined()
      expect(out.diag).toMatchObject({ g1L: 1, g12L: 1, g123L: 1, g4_08L: 1, g4_16L: 1, rawL: 1, signalL: 1, g1S: 0, twoSidedBars: 0 })
    }
    // 5m: aynı TF mumu 1m bileşenlerinden; karar son bileşen, ufuk 50 dk.
    const out5 = run(scenario(5, [LONG], 20), 'S14-08')
    expect(out5.intents).toHaveLength(1)
    expect([out5.intents[0].signalTs, out5.intents[0].maxHoldHours, out5.intents[0].info?.tfTs]).toEqual([sigTs(5, 0), 50 / 60, sigTs(5, 0) + MINUTE_MS - 5 * MINUTE_MS])
    expect(out5.intents[0].stop).toBeCloseTo(99.8 - A_LONG, 9)
  })

  it('kısa aday simetrik: yeni tepe, CP <= 0.5, δ <= −θ', () => {
    const SHORT: Spec = { o: 100, h: 101, l: 99.8, c: 100.2, v: 10, tb: 4 }
    for (const id of ['S14-01', 'S14-02', 'S14-03']) {
      const out = run(scenario(1, [SHORT], 20), id)
      expect(out.intents).toHaveLength(1)
      const x = out.intents[0]
      expect(x.side).toBe(-1)
      expect(x.stop).toBeCloseTo(100.2 + A_LONG, 12)
      expect(x.target).toBeCloseTo(100.2 - A_LONG, 12)
      expect(out.diag).toMatchObject({ g123S: 1, rawS: 1, signalS: 1, g1L: 0 })
    }
  })

  it('kesin yeni uç; CP < 0.5 ve RV < 0.70 geçmez; δ eşikleri; ters delta ve flowOk yanlışken DIV yanlış, FİYAT doğru', () => {
    const n = (tail: Spec, id: string): number => run(scenario(1, [tail], 20), id).intents.length
    expect(n({ ...LONG, l: 99.5, c: 99.9 }, 'S14-01')).toBe(0) // L_t = SL6: yeni dip değil
    expect(run(scenario(1, [{ ...LONG, l: 99.5, c: 99.9 }], 20), 'S14-01').diag).toMatchObject({ g1L: 0 })
    expect(n({ ...LONG, l: 99.49, c: 99.9 }, 'S14-01')).toBe(1)
    expect(n({ ...LONG, c: 99.5 }, 'S14-01')).toBe(0) // CP = 0.5/1.2
    expect(run(scenario(1, [{ ...LONG, c: 99.5 }], 20), 'S14-01').diag).toMatchObject({ g1L: 1, g12L: 0 })
    expect(n({ ...LONG, h: 100.5, c: 99.75 }, 'S14-01')).toBe(1) // CP = 0.75/1.5 = 0.5 sınırı (≥)
    expect(n({ ...LONG, v: 6, tb: 3.6 }, 'S14-01')).toBe(0) // RV = 0.6
    expect(n({ ...LONG, v: 7, tb: 4.2 }, 'S14-01')).toBe(1) // RV = 0.7 sınırı (≥)
    const d10: Spec = { ...LONG, tb: 5.5 } // δ = 0.1
    expect([n(d10, 'S14-01'), n(d10, 'S14-02'), n(d10, 'S14-03')]).toEqual([1, 1, 0])
    const rev: Spec = { ...LONG, tb: 4 } // δ = −0.2 (ters delta)
    expect([n(rev, 'S14-01'), n(rev, 'S14-02'), n(rev, 'S14-03')]).toEqual([1, 0, 0])
    const bad: Spec = { ...LONG, tb: 11 } // taker > hacim: δ tanımsız
    expect([n(bad, 'S14-01'), n(bad, 'S14-02'), n(bad, 'S14-03')]).toEqual([1, 0, 0])
    const fi = run(scenario(1, [bad], 20), 'S14-01')
    expect(Number.isNaN(Number(fi.intents[0].info?.delta))).toBe(true)
    expect(fi.diag).toMatchObject({ g123DeltaNaNL: 1, g4_08L: 0 })
    // 5m: tek bileşenin hacmi 0 -> δ tanımsız, mum geçerli; FİYAT aday, DIV değil.
    const m5 = scenario(5, [LONG], 20).map((b) => (b.ts === sigTs(5, 0) - MINUTE_MS ? { ...b, vol: 0, takerBuyVol: 0 } : b))
    expect([run(m5, 'S14-07').intents.length, run(m5, 'S14-08').intents.length]).toEqual([1, 0])
  })

  it('iki yön kuralı: dış mum ve CP = 0.5 -> FİYAT\'ta sinyal yok (iki yön de sayılır); DIV\'de delta yönü seçer', () => {
    const OUT: Spec = { o: 100, h: 102, l: 98, c: 100, v: 10, tb: 6 }
    const f = run(scenario(1, [OUT], 20), 'S14-01')
    expect(f.intents).toEqual([])
    expect(f.skips).toEqual([{ signalTs: sigTs(1, 0), side: 1, reason: 'twoSided' }, { signalTs: sigTs(1, 0), side: -1, reason: 'twoSided' }])
    expect(f.diag).toMatchObject({ twoSidedBars: 1, rawL: 1, rawS: 1, signalL: 0, signalS: 0 })
    const d = run(scenario(1, [OUT], 20), 'S14-02')
    expect(d.intents.map((x) => x.side)).toEqual([1])
    expect(d.skips).toEqual([])
    // İki yönden düşen mum soğuma başlatmaz: hemen ardından gelen uzun aday sinyaldir.
    const next: Spec = { o: 100, h: 100.2, l: 97.9, c: 99.9, v: 10, tb: 6 }
    const f2 = run(scenario(1, [OUT, next], 20), 'S14-01')
    expect(f2.intents.map((x) => [x.signalTs, x.side])).toEqual([[sigTs(1, 1), 1]])
  })

  it('soğuma: aynı yönde t−1/t−2 sinyali bastırır; bastırılan aday soğumayı uzatmaz; karşı yön etkilenmez', () => {
    const seq: Spec[] = [
      LONG,
      { o: 99.8, h: 99.9, l: 98.9, c: 99.6, v: 10, tb: 6 },
      { o: 99.6, h: 99.7, l: 98.8, c: 99.4, v: 10, tb: 6 },
      { o: 99.4, h: 99.5, l: 98.7, c: 99.2, v: 10, tb: 6 },
    ]
    for (const id of ['S14-01', 'S14-02']) {
      const out = run(scenario(1, seq, 20), id)
      expect(out.intents.map((x) => x.signalTs)).toEqual([sigTs(1, 0), sigTs(1, 3)])
      expect(out.skips).toEqual([1, 2].map((j) => ({ signalTs: sigTs(1, j), side: 1, reason: 'cooldown' })))
      expect(out.diag).toMatchObject({ rawL: 4, cooldownL: 2, signalL: 2 })
    }
    // t: uzun, t+1: kısa (soğuma yok), t+2: uzun (t'den 2 mum sonra: bastırılır).
    const mix: Spec[] = [LONG, { o: 99.8, h: 100.6, l: 99.7, c: 99.8, v: 10, tb: 4 }, { o: 99.8, h: 99.9, l: 98.9, c: 99.6, v: 10, tb: 6 }]
    const o2 = run(scenario(1, mix, 20), 'S14-01')
    expect(o2.intents.map((x) => [x.signalTs, x.side])).toEqual([[sigTs(1, 0), 1], [sigTs(1, 1), -1]])
    expect(o2.skips).toEqual([{ signalTs: sigTs(1, 2), side: 1, reason: 'cooldown' }])
  })

  it('soğuma, işleme dönüşmeyen sinyalle de başlar (başarısız dolum); sinyal katmanı motordan bağımsız', () => {
    // t sinyali: stop 99.8 − A ≈ 98.79; t+1 98.5'te açılır -> başarısız dolum. t+1, t+2 soğuma; t+3 sinyal.
    const seq: Spec[] = [
      LONG,
      { o: 98.5, h: 99, l: 98.4, c: 98.9, v: 10, tb: 6 },
      { o: 98.9, h: 99, l: 98.3, c: 98.8, v: 10, tb: 6 },
      { o: 98.8, h: 98.9, l: 98.2, c: 98.7, v: 10, tb: 6 },
    ]
    const bars = scenario(1, seq, 30)
    const out = run(bars, 'S14-01')
    expect(out.skips.map((x) => [x.signalTs, x.reason])).toEqual([[sigTs(1, 1), 'cooldown'], [sigTs(1, 2), 'cooldown']])
    expect(out.intents.map((x) => x.signalTs)).toEqual([sigTs(1, 0), sigTs(1, 3)])
    const r = runSleeve(bars, out.intents, { ...s14Div.engine, symbol: SYM, from: D0, to: D0 + 2 * DAY_MS, delay: 0 })
    expect(r.trades[0].reason).toBe('fail')
    expect(r.trades[0].entryTs).toBe(sigTs(1, 0) + MINUTE_MS)
  })

  it('activeFrom: simülasyon başlangıcından sonraki ilk tam gün; öncesinde karar yok', () => {
    const out = run(synthFlow(D0, 4, 3, 0.001).bars, 'S14-01', { simFrom: D0 + 2 * DAY_MS })
    expect(out.activeFrom).toBe(D0 + 3 * DAY_MS)
    expect(out.intents.length).toBeGreaterThan(0)
    expect([...out.intents, ...out.skips].every((x) => x.signalTs >= D0 + 3 * DAY_MS)).toBe(true)
  })

  it('Binance mumu olmadan çalışmaz; OI okumaz', () => {
    const syn = synthFlow(D0, 3, 4, 0.001).bars
    expect(() => s14Signals(syn.map(({ takerBuyVol: _t, ...b }) => b), P('S14-01'), CTX)).toThrow(/takerBuyVol/)
    const a = s14Signals(syn, withSim('S14-02'), CTX)
    const b = s14Signals(syn, withSim('S14-02'), { ...CTX, oi: [] })
    expect(JSON.stringify(b)).toBe(JSON.stringify(a))
  })
})

// ---------------------------------------------------------------------------------------------------------------------

function mb(k: number, o: number, h: number, l: number, c: number): Bar {
  return { ts: M(k), o, h, l, c, vol: 1 }
}
const flatM = (k0: number, n: number, p: number): Bar[] => Array.from({ length: n }, (_, i) => mb(k0 + i, p, p, p, p))
/** Hafif dalgalı düz mumlar (stop/hedefe dokunmaz; kapanışlar ayırt edilir). */
const driftM = (k0: number, n: number): Bar[] => Array.from({ length: n }, (_, i) => {
  const o = 100 + 0.001 * i, c = 100 + 0.001 * (i + 1)
  return mb(k0 + i, o, c, o, c)
})
const eng = (x: Partial<EngineOptions> = {}): EngineOptions => ({ ...s14Div.engine, symbol: SYM, from: D0, to: D0 + 2 * DAY_MS, delay: 0, ...x })
const it1 = (tfMin = 1, d = 1, x: Partial<TradeIntent> = {}): TradeIntent => ({ ...s14Intent(1, M(0), 100, d, tfMin, {}), ...x })

describe('motor (S14 niyeti, S14 motor kuralları; §3–§6)', () => {
  it('süre çıkışı: dolum + 10 × TF\'de biten 1m mumunun kapanışı (kesirli maxHoldHours: 10/60 ve 50/60)', () => {
    const bars = [mb(0, 100, 100, 100, 100), ...driftM(1, 80)]
    for (const tf of [1, 5]) {
      const t = runSleeve(bars, [it1(tf)], eng()).trades[0]
      expect(t.entryTs).toBe(M(1))
      expect([t.reason, t.exitTs]).toEqual(['time', M(1) + (10 * tf - 1) * MINUTE_MS])
      expect(t.exitPrice).toBe((bars.find((b) => b.ts === t.exitTs) as Bar).c)
      // Gecikme 1: dolum τ + 1 dk; stop/hedef aynı.
      const d1 = runSleeve(bars, [it1(tf)], eng({ delay: 1 })).trades[0]
      expect([d1.entryTs, d1.exitTs, d1.stop, d1.target]).toEqual([M(2), M(2) + (10 * tf - 1) * MINUTE_MS, 99, 101])
      // Dolum mumu eksik: ilk mevcut mum (≤ 5 dk); süre gerçek dolumdan.
      const g = runSleeve(bars.filter((b) => b.ts !== M(1)), [it1(tf)], eng()).trades[0]
      expect([g.entryTs, g.exitTs]).toEqual([M(2), M(2) + (10 * tf - 1) * MINUTE_MS])
      // Çıkış mumu eksik: pozisyon taşınır, bir sonraki mevcut mumda kapanır.
      const end = M(1) + (10 * tf - 1) * MINUTE_MS
      const h = runSleeve(bars.filter((b) => b.ts !== end), [it1(tf)], eng()).trades[0]
      expect([h.reason, h.exitTs]).toEqual(['time', end + MINUTE_MS])
    }
  })

  it('uçtan uca 5m: sinyal -> τ açılışında dolum -> 50 dk sonra biten mumda süre çıkışı', () => {
    const bars = scenario(5, [LONG], 30, 99.8)
    const out = run(bars, 'S14-11')
    expect(out.intents).toHaveLength(1)
    const t = runSleeve(bars, out.intents, eng({ to: D0 + 3 * DAY_MS })).trades[0]
    expect([t.entryTs, t.entryPrice, t.reason, t.exitTs]).toEqual([sigTs(5, 0) + MINUTE_MS, 99.8, 'time', sigTs(5, 0) + 50 * MINUTE_MS])
  })

  it('stop önce: aynı 1m mumunda stop + hedef -> stop (sayılır); dolum mumunda da kontrol', () => {
    const both = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.2, 99.8, 100), mb(2, 100, 101.5, 98.5, 100), ...flatM(3, 20, 100)]
    const t = runSleeve(both, [it1()], eng()).trades[0]
    expect([t.reason, t.exitTs, t.exitPrice, t.stopTargetBars]).toEqual(['stop', M(2), 99, 1])
    expect(t.rGross).toBeCloseTo(-1, 9)
    const fillBar = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.2, 98.9, 99.5), ...flatM(2, 20, 99.5)]
    expect(runSleeve(fillBar, [it1()], eng()).trades[0]).toMatchObject({ reason: 'stop', exitTs: M(1), exitPrice: 99 })
  })

  it('boşlukta stop dolumu açılıştan; hedef dolumu hedef fiyatı (boşlukta daha iyi fiyat yok)', () => {
    const gapS = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.2, 99.8, 100), mb(2, 98.7, 98.8, 98.5, 98.6), ...flatM(3, 20, 98.6)]
    expect(runSleeve(gapS, [it1()], eng()).trades[0]).toMatchObject({ reason: 'stop', exitPrice: 98.7 })
    const gapT = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.2, 99.8, 100), mb(2, 101.5, 101.8, 101.4, 101.6), ...flatM(3, 20, 101.6)]
    expect(runSleeve(gapT, [it1()], eng()).trades[0]).toMatchObject({ reason: 'target', exitPrice: 101 })
    // Kısa: aynalı.
    const sh = { ...s14Intent(-1, M(0), 100, 1, 1, {}) }
    expect([sh.stop, sh.target]).toEqual([101, 99])
    const gapSS = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.2, 99.8, 100), mb(2, 101.3, 101.5, 101.2, 101.4), ...flatM(3, 20, 101.4)]
    expect(runSleeve(gapSS, [sh], eng()).trades[0]).toMatchObject({ reason: 'stop', exitPrice: 101.3 })
  })

  it('başarısız dolum: açılış stopta/ötesinde ya da hedefte/ötesinde -> aynı fiyattan kapanır, zarar gidiş-dönüş maliyeti', () => {
    const below = [mb(0, 100, 100, 100, 100), mb(1, 99, 99.2, 98.8, 99), ...flatM(2, 20, 99)]
    const t = runSleeve(below, [it1()], eng()).trades[0]
    expect([t.reason, t.entryPrice, t.exitPrice, t.exitTs]).toEqual(['fail', 99, 99, M(1)])
    expect(t.netPnl).toBeCloseTo(-2 * C * t.notional, 12)
    const above = [mb(0, 100, 100, 100, 100), mb(1, 101.2, 101.3, 101, 101.2), ...flatM(2, 20, 101.2)]
    expect(runSleeve(above, [it1()], eng()).trades[0].reason).toBe('fail')
  })

  it('notional tavanı ve P paydası: N = min(0.005 / d_plan, 2) × Ö; P = N × d_plan (E_plan ile, dolumdan bağımsız)', () => {
    // d_plan = %0.10 < %0.25: tavan bağlar, N = 2, P = 0.002.
    const bars = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.05, 99.95, 100), mb(2, 100, 100.02, 99.85, 99.9), ...flatM(3, 20, 99.9)]
    const c = runSleeve(bars, [it1(1, 0.1)], eng()).trades[0]
    expect(c.capped).toBe(true)
    expect(c.notional).toBeCloseTo(2, 12)
    expect(c.plannedRisk).toBeCloseTo(0.002, 12)
    expect([c.reason, c.exitPrice]).toEqual(['stop', 99.9])
    expect(c.rGross).toBeCloseTo(-1, 9)
    // d_plan = %1: N = 0.5, P = 0.005; dolum E_plan'dan farklı olsa da P planlanan girişle.
    const u = runSleeve([mb(0, 100, 100, 100, 100), mb(1, 100.3, 100.4, 100.2, 100.3), ...driftM(2, 20)], [it1(1, 1)], eng()).trades[0]
    expect(u.capped).toBe(false)
    expect(u.notional).toBeCloseTo(0.5, 12)
    expect(u.plannedRisk).toBeCloseTo(0.005, 12)
    expect(u.entryPrice).toBe(100.3)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Sentetik rastgele yürüyüşle: ters yön, havuz, ileriye bakma.

const SYN = synthFlow(D0, 6, 11, 0.001)

describe('ters yön kontrolü (K8) ve delta plasebosu havuzu (§9)', () => {
  it('reverse=1: aynı adaylar ve atlamalar, yön ters; stop ve hedef E_plan\'dan aynı uzaklıkta aynalanır', () => {
    for (const id of ['S14-01', 'S14-05', 'S14-11']) {
      const a = run(SYN.bars, id)
      const b = run(SYN.bars, id, { reverse: 1 })
      expect(a.intents.length).toBeGreaterThan(5)
      expect(b.intents).toHaveLength(a.intents.length)
      a.intents.forEach((x, i) => {
        const y = b.intents[i]
        expect([y.signalTs, y.side, y.planEntry, y.stop, y.target, y.maxHoldHours, y.entry]).toEqual([x.signalTs, -x.side, x.planEntry, x.target, x.stop, x.maxHoldHours, x.entry])
        expect(y.info).toEqual(x.info)
      })
      expect(b.skips.map((s) => [s.signalTs, -s.side, s.reason])).toEqual(a.skips.map((s) => [s.signalTs, s.side, s.reason]))
    }
  })

  it('havuz: soğuma ve iki yön kuralından önceki G1–G3 adayları; DIV adayları havuzun tam alt kümesi; pass = G4', () => {
    for (const [fi, d8, d16] of [['S14-01', 'S14-02', 'S14-03'], ['S14-10', 'S14-11', 'S14-12']]) {
      const pF = run(SYN.bars, fi, { pool: true })
      const p8 = run(SYN.bars, d8, { pool: true })
      const p16 = run(SYN.bars, d16, { pool: true })
      const keys = (xs: { signalTs: number; side: number }[]): string[] => xs.map(key)
      expect(pF.intents.length).toBeGreaterThan(10)
      expect(keys(p8.intents)).toEqual(keys(pF.intents))
      expect(keys(p16.intents)).toEqual(keys(pF.intents))
      expect(pF.intents.every((x) => x.info?.pass === 1)).toBe(true)
      for (const [p, th] of [[p8, 0.08], [p16, 0.16]] as const) {
        for (const x of p.intents) expect(x.info?.pass).toBe(x.side * Number(x.info?.delta) >= th ? 1 : 0)
      }
      const pass = (p: SignalOutput): Set<string> => new Set(p.intents.filter((x) => x.info?.pass === 1).map(key))
      const s8 = pass(p8), s16 = pass(p16)
      expect(s8.size).toBeGreaterThan(0)
      expect(s8.size).toBeLessThan(pF.intents.length)
      expect([...s16].every((k) => s8.has(k))).toBe(true)
      // Portföy kipindeki ham adaylar (niyet + soğuma + iki yön) = havuzun geçenleri.
      for (const [id, s] of [[fi, new Set(keys(pF.intents))], [d8, s8], [d16, s16]] as const) {
        const o = run(SYN.bars, id)
        const raw = [...keys(o.intents), ...keys(o.skips)]
        expect(new Set(raw).size).toBe(raw.length)
        expect(new Set(raw)).toEqual(s)
        // Aynı aday: aynı stop/hedef.
        const byKey = new Map(p8.intents.map((x) => [key(x), x]))
        for (const x of o.intents) expect([byKey.get(key(x))?.stop, byKey.get(key(x))?.target]).toEqual([x.stop, x.target])
      }
      expect(run(SYN.bars, d8).skips.some((x) => x.reason === 'twoSided')).toBe(false)
    }
  })

  it('havuzda dış mumun iki yönü aynı signalTs\'te: yalnızca bağımsız simülasyonla (portföy motoru reddeder)', () => {
    const bars = scenario(1, [{ o: 100, h: 102, l: 98, c: 100, v: 10, tb: 6 }], 30, 100)
    const p = run(bars, 'S14-02', { pool: true })
    expect(p.intents.map((x) => [x.signalTs, x.side, x.info?.pass])).toEqual([[sigTs(1, 0), 1, 1], [sigTs(1, 0), -1, 0]])
    expect(() => runSleeve(bars, p.intents, eng({ to: D0 + 3 * DAY_MS }))).toThrow(/iki niyet/)
    const tr = simulateIndependent(bars, p.intents, eng({ to: D0 + 3 * DAY_MS }))
    expect(tr.map((t) => [t.side, t.reason, t.exitTs - t.entryTs])).toEqual([[1, 'time', 9 * MINUTE_MS], [-1, 'time', 9 * MINUTE_MS]])
  })
})

describe('ileriye bakma: karar mumlarında kırpma değişmezliği (§12)', () => {
  const sig = (params: Params) => (x: Bar[]): SignalOutput => s14Signals(x, params, CTX)
  const cuts = Array.from({ length: 30 }, (_, j) => Math.floor(((SYN.bars.length - 1) * (j + 1)) / 31))

  it('her TF × {FİYAT, DIV8, DIV16} × {portföy, havuz, ters} ihlal yok (30 kesim)', () => {
    for (const id of ['S14-01', 'S14-02', 'S14-06', 'S14-07', 'S14-08', 'S14-12']) {
      for (const extra of [{}, { pool: true }, { reverse: 1 }] as Params[]) {
        const p = withSim(id, extra)
        const full = sig(p)(SYN.bars)
        expect(full.intents.length + full.skips.length).toBeGreaterThan(0)
        expect(checkTradeLookahead(sig(p), SYN.bars, cuts)).toEqual([])
      }
    }
  }, 60_000)

  it('kanarya: kararı TF mumunun açılışına çeken (kapanmamış mumu kullanan) kural ihlal üretir', () => {
    const p = withSim('S14-07')
    const early = (x: Bar[]): SignalOutput => {
      const o = s14Signals(x, p, CTX)
      return { ...o, intents: o.intents.map((i) => ({ ...i, signalTs: Number(i.info?.tfTs) })), skips: [] }
    }
    expect(checkTradeLookahead(early, SYN.bars, cuts).length).toBeGreaterThan(0)
  })

  it('simulateTradeVariant (5 kesim) koşar; süre çıkışları dolum + 10 × TF − 1 dk mumunda', () => {
    for (const [id, tf] of [['S14-01', 1], ['S14-10', 5]] as const) {
      const sl = simulateTradeVariant(s14Div, { [SYM]: SYN.bars }, { [SYM]: [] }, id, withSim(id), {
        from: D0, to: D0 + 6 * DAY_MS, delay: 0, levelShift: 0, lookaheadCuts: 5, oi: { [SYM]: [] },
      })
      const tr = sl[0].res.trades
      expect(tr.length).toBeGreaterThan(0)
      const time = tr.filter((t) => t.reason === 'time')
      expect(time.length).toBeGreaterThan(0)
      expect(time.every((t) => t.exitTs - t.entryTs === (10 * tf - 1) * MINUTE_MS)).toBe(true)
      expect(tr.every((t) => t.exitTs - t.entryTs <= (10 * tf - 1) * MINUTE_MS)).toBe(true)
      expect(tr.every((t) => t.entryTs === t.signalTs + MINUTE_MS)).toBe(true)
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------------

/** fetch-flow şemasıyla küçük flow.db: iki sembol, [from, to) 1m mumları ve 5 dk OI (s10.test.ts ile aynı). */
function flowDb(file: string, from: number, to: number): void {
  const db = openFlowDb(file)
  const k = db.prepare('INSERT INTO binance_1m (symbol, ts, o, h, l, c, vol, close_time, quote_vol, trades, taker_buy_vol, taker_buy_quote_vol) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const m = db.prepare('INSERT INTO binance_oi_5m (symbol, ts, sum_oi, sum_oi_value, count_toptrader_ls, sum_toptrader_ls, count_ls, sum_taker_ls_vol) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const days = Math.round((to - from) / DAY_MS)
  db.exec('BEGIN')
  for (const [sym, seed] of [['BTCUSDT', 5], ['ETHUSDT', 6]] as const) {
    const s = synthFlow(from, days, seed, 0.001)
    for (const b of s.bars) k.run(sym, b.ts, b.o, b.h, b.l, b.c, b.vol, b.ts + MINUTE_MS - 1, b.vol * b.c, 10, b.takerBuyVol, b.takerBuyVol * b.c)
    for (const p of s.oi) m.run(sym, p.ts, p.sumOi, null, null, null, null, null)
  }
  db.exec('COMMIT')
  db.close()
}

describe('mühür ve koşu yolu (sentetik flow.db; §1, §12)', () => {
  it('yükleme yolu (loadFlowUniverse) 2026 mührünü uygular; hold-out bayraksız koşulamaz', () => {
    const dir = tmp()
    const file = join(dir, 'flow.db')
    flowDb(file, HOLDOUT_TS - 2 * DAY_MS, HOLDOUT_TS + DAY_MS)
    const opts = { flowDbPath: file, fundingDbPath: join(dir, 'yok.db') }
    expect(() => loadFlowUniverse(s14Div, 0, HOLDOUT_TS + DAY_MS, opts, () => {})).toThrow(/mühürlü/)
    const u = loadFlowUniverse(s14Div, 0, HOLDOUT_TS, opts, () => {})
    expect(Object.values(u.bars).every((bs) => bs.length === 2 * 1440 && bs.every((b) => b.ts < HOLDOUT_TS))).toBe(true)
    expect(() => runTradeResearch({
      strategy: s14Div, split: 'holdout', delay: 0, levelShift: 0, seed: 1, outDir: dir, ...opts, log: () => {},
    }, { commit: null, dirty: null })).toThrow(/--holdout/)
  })

  it('duman kipi uçtan uca: d0 + bağımsız simülasyon (havuz, pass), ters yön (.reverse=1), gecikme; hepsi deneme dışı', () => {
    const dir = tmp()
    const file = join(dir, 'flow.db')
    const T = Date.UTC(2024, 0, 1)
    flowDb(file, T - 6 * DAY_MS, T + 2 * DAY_MS)
    const opts = {
      strategy: s14Div, split: 'train' as const, delay: 0 as const, levelShift: 0, variantIds: ['S14-08'], seed: 1, outDir: dir,
      flowDbPath: file, fundingDbPath: join(dir, 'yok.db'), smoke: true, log: () => {}, independent: true, placebo: { draws: 20, seed: 1 },
    }
    const [r] = runTradeResearch(opts, { commit: 'abc', dirty: false })
    expect(r.dates[0]).toBe('2020-09-01')
    expect(r.dates[r.dates.length - 1] < '2024-01-01').toBe(true)
    expect(r.tradeList.length).toBeGreaterThan(0)
    expect(r.tradeList.every((t) => t.exitTs < T)).toBe(true)
    const base = join(dir, 'scratch', 'results', 's14-div', 'S14-08.train.d0')
    const ind = JSON.parse(readFileSync(`${base}.indep.json`, 'utf8'))
    expect(ind.trial).toBe(false)
    expect(ind.independent.n).toBe(ind.trades.length)
    expect(ind.independent.nPass).toBeGreaterThan(0)
    expect(ind.independent.nPass).toBeLessThan(ind.independent.n)
    expect(ind.independent.n).toBeGreaterThanOrEqual(r.tradeList.length)
    runTradeResearch({ ...opts, independent: false, paramOverrides: { reverse: 1 } }, { commit: 'abc', dirty: false })
    runTradeResearch({ ...opts, independent: false, delay: 1 }, { commit: 'abc', dirty: false })
    expect(existsSync(`${base}.reverse=1.json`)).toBe(true)
    expect(existsSync(join(dir, 'scratch', 'results', 's14-div', 'S14-08.train.d1.json'))).toBe(true)
    expect(existsSync(join(dir, 'results'))).toBe(false)
    expect(existsSync(join(dir, 'trials.jsonl'))).toBe(false)
    const lines = readFileSync(join(dir, 'trials-scratch.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(lines.map((l) => [l.strategy, l.trial])).toEqual([['s14-div', false], ['s14-div', false], ['s14-div', false]])
    expect(lines[1].params).toMatchObject({ reverse: 1 })
  }, 60_000)
})
