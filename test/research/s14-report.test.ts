// S14 rapor ve ölçüt mantığı testleri (ön kayıt docs/research/2026-12-11-s14-on-kayit.md §8–§10): sentetik sonuç dosyaları.
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { costPerSide, DEFAULT_COSTS } from '../../scripts/research/pnl.ts'
import {
  S14_IDS, alignWindow, buildReport, computeRc, deltaBuckets, diskStore, evaluateCriteria, extractIndep, extractRun, formatReport, gateRates, loadFamily, selectVStar, verdict,
} from '../../scripts/research/s14-report.ts'
import type { Crit, IndepSummary, K7Summary, RcSummary, RunSummary, Split3, Kind, Store } from '../../scripts/research/s14-report.ts'
import { makeRng, studentizedRealityCheck } from '../../scripts/research/stats.ts'
import { s14Div, s14Extra, s14RegimeLookup } from '../../scripts/research/strategies/s14-div.ts'
import { DAY_MS, MINUTE_MS } from '../../scripts/research/data.ts'
import type { Bar } from '../../scripts/research/data.ts'
import type { Trade } from '../../scripts/research/trades.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 's14-report-test-'))
  dirs.push(d)
  return d
}

const Q = { n: 0, mean: NaN, p5: NaN, p25: NaN, p50: NaN, p75: NaN, p95: NaN }
function run(p: Partial<RunSummary> = {}): RunSummary {
  return {
    variantId: 'X', params: {}, days: 100, sharpe: 0, cagr: 0, maxDrawdown: 0, totalReturn: 0, grossSharpe: 0, grossTotalReturn: 0, longSharpe: 0, shortSharpe: 0,
    exposure: 0, buyHoldSharpe: 0, perYear: {}, monthly: [], n: 0, expectancyNet: 0, expectancyGross: 0, hitNet: NaN, hitGross: NaN, avgWinR: NaN, avgLossR: NaN,
    longN: 0, longExpectancyNet: NaN, shortN: 0, shortExpectancyNet: NaN, exits: {}, failed: { n: 0, share: NaN, avgPct: NaN, avgR: NaN }, skips: {},
    stopTargetBars: 0, capped: 0, tradesPerMonthPerArm: {}, perSymbol: {}, dPlan: Q, costShare: { ...Q, over05: NaN }, fillSlipAtr: Q, years: {}, hours: {},
    rHistogram: {}, regime: null, diag: null, ...p,
  }
}
const indepOf = (p: Partial<IndepSummary> = {}): IndepSummary => ({
  gate: 'DIV8', n: 1000, nPass: 100, meanAll: 0, meanPass: 0, meanFail: 0, grossAll: 0, grossPass: 0, grossFail: 0,
  placebo: { draws: 2000, seed: 20261205, percentile: 50, p95: 0.05 }, placeboGross: null, reverseDelta: null,
  buckets: { long: [], short: [] }, deltaQuantiles: { long: Q, short: Q }, nanDelta: 0, ...p,
})

interface Data {
  runs?: Record<string, Partial<RunSummary>>
  indep?: Record<string, Partial<IndepSummary>>
  k7?: Record<string, K7Summary>
  rc?: RcSummary | null
}
/** Bellek içi store; anahtar `<id>|<split>|<kind>` (kind varsayılan d0), indep `<id>|<split>`. */
function memStore(d: Data): Store {
  const miss = new Set<string>()
  return {
    run: (id: string, split: Split3, kind: Kind) => {
      const k = `${id}|${split}|${kind}`
      const r = d.runs?.[k]
      if (!r) { miss.add(k); return null }
      return run({ variantId: id, ...r })
    },
    indep: (id: string, split: 'train' | 'validate') => {
      const k = `${id}|${split}`
      const r = d.indep?.[k]
      if (!r) { miss.add(`${k}|indep`); return null }
      return indepOf(r)
    },
    k7: (id: string) => d.k7?.[id] ?? null,
    rc: () => d.rc ?? null,
    missing: () => [...miss],
  }
}
/** 12 varyantın doğrulama d0 kayıtları: Sharpe ve işlem sayısı. */
function validate(sh: Record<string, [number, number]>): Record<string, Partial<RunSummary>> {
  return Object.fromEntries(S14_IDS.map((id) => [`${id}|validate|d0`, { sharpe: sh[id]?.[0] ?? 0, n: sh[id]?.[1] ?? 150 }]))
}
const crit = (cs: Crit[], id: string): Crit => cs.find((c) => c.id === id) as Crit

describe('v* seçimi (§8)', () => {
  it('doğrulamada ≥ 100 işlem; en yüksek d0 net Sharpe; eşitlikte küçük ID; < 100 işlemli en yüksek Sharpe elenir', () => {
    const s = memStore({ runs: validate({ 'S14-03': [0.4, 150], 'S14-02': [0.4, 100], 'S14-07': [2.0, 99], 'S14-05': [0.1, 500], 'S14-10': [0.4, 400] }) })
    const v = selectVStar(s)
    expect(v.id).toBe('S14-02')
    expect(v.eligible.find((e) => e.id === 'S14-07')).toBeUndefined()
    expect(v.eligible.map((e) => e.id)).toContain('S14-03')
    expect(v.missing).toEqual([])
  })
  it('uygun varyant yok -> v* yok (S14 başarısız); doğrulama dosyası eksikse v* seçilmez', () => {
    expect(selectVStar(memStore({ runs: validate(Object.fromEntries(S14_IDS.map((i) => [i, [1, 99] as [number, number]]))) })).id).toBeNull()
    const part = validate({ 'S14-01': [1, 200] })
    delete part['S14-12|validate|d0']
    const v = selectVStar(memStore({ runs: part }))
    expect(v.id).toBeNull()
    expect(v.missing).toEqual(['S14-12'])
  })
  it('başarısız dolumlar işlem sayılır (RunSummary.n tradeList uzunluğudur)', () => {
    const v = selectVStar(memStore({ runs: validate({ 'S14-04': [0.7, 100] }) }))
    expect(v.id).toBe('S14-04')
  })
})

describe('K2: 12 varyantın doğrulama net Sharpe medyanı (işlemsiz varyant 0)', () => {
  it('altı işlemsiz varyant (ham Sharpe negatif olsa da 0 sayılır) + altı pozitif: medyan (0 + 1) / 2 > 0', () => {
    const sh: Record<string, [number, number]> = {}
    S14_IDS.forEach((id, i) => { sh[id] = i < 6 ? [-5, 0] : [1, 150] })
    const c = crit(evaluateCriteria(memStore({ runs: validate(sh) }), selectVStar(memStore({ runs: validate(sh) }))), 'K2')
    expect(c.pass).toBe(true)
    expect(c.value.median).toBe(0.5)
  })
  it('yedi işlemsiz varyant: 6. ve 7. değer 0 -> medyan 0 -> geçmez (> 0 aranır)', () => {
    const sh: Record<string, [number, number]> = {}
    S14_IDS.forEach((id, i) => { sh[id] = i < 7 ? [-5, 0] : [1, 150] })
    const s = memStore({ runs: validate(sh) })
    const c = crit(evaluateCriteria(s, selectVStar(s)), 'K2')
    expect(c.value.median).toBe(0)
    expect(c.pass).toBe(false)
  })
  it('6. ve 7. değerin ortalaması: tek tek sıralı değerlerle', () => {
    const sh: Record<string, [number, number]> = {}
    const vals = [-3, -2, -1, -0.5, -0.4, 0.2, 0.4, 1, 2, 3, 4, 5]
    S14_IDS.forEach((id, i) => { sh[id] = [vals[(i * 5) % 12], 150] }) // karışık sıra
    const s = memStore({ runs: validate(sh) })
    const c = crit(evaluateCriteria(s, selectVStar(s)), 'K2')
    expect(c.value.median).toBeCloseTo(0.3, 12)
    expect(c.pass).toBe(true)
  })
  it('varyant dosyası eksik -> eksik (null)', () => {
    const part = validate({})
    delete part['S14-03|validate|d0']
    const s = memStore({ runs: part })
    expect(crit(evaluateCriteria(s, selectVStar(s)), 'K2').pass).toBeNull()
  })
})

describe('K3 yıl kuralı, K4–K9', () => {
  const base = (id: string, extra: Record<string, Partial<RunSummary>>): Store => {
    const runs = { ...validate({ [id]: [1.0, 300] }), [`${id}|validate|d0`]: { sharpe: 1.0, n: 300, expectancyNet: 0.05, buyHoldSharpe: 0.5 }, ...extra }
    return memStore({ runs })
  }
  const yrs = (pos: boolean[], zero: number[] = []): Partial<RunSummary> => {
    const years = ['2020', '2021', '2022', '2023', '2024', '2025']
    return {
      years: Object.fromEntries(years.map((y, i) => [y, { n: zero.includes(i) ? 0 : 10, expectancyNet: 0, expectancyGross: 0, capped: 0 }])),
      perYear: Object.fromEntries(years.map((y, i) => [y, { net: pos[i] ? 0.1 : -0.1, gross: 0 }])),
    }
  }
  it('K3: 6 yılın en az 4\'ü pozitif; işlemsiz yıl (net getiri pozitif görünse de) pozitif değil sayılır', () => {
    const t = (pos: boolean[], zero: number[] = []) => {
      const s = base('S14-02', { 'S14-02|trainval|d0': yrs(pos, zero) })
      return crit(evaluateCriteria(s, selectVStar(s)), 'K3')
    }
    expect(t([true, true, true, true, false, false]).pass).toBe(true)
    expect(t([true, true, true, false, false, false]).pass).toBe(false)
    expect(t([true, true, true, true, false, false], [0]).pass).toBe(false) // 2020 işlemsiz -> 3 pozitif
    expect(t([true, true, true, true, true, false], [0]).pass).toBe(true)
    expect(t([true, true, true, true, false, false]).value.positiveYears).toBe(4)
  })
  it('K4: hem tam pencerede hem doğrulamada al-ve-tutu geçmeli; K5: d1 > 0 ve ≥ %50; K6: iki kolda da işlem ve pozitif', () => {
    const run4 = (tv: [number, number], va: [number, number]) => {
      const s = base('S14-02', {
        'S14-02|trainval|d0': { sharpe: tv[0], buyHoldSharpe: tv[1] },
        'S14-02|validate|d0': { sharpe: va[0], n: 300, buyHoldSharpe: va[1] },
      })
      return crit(evaluateCriteria(s, selectVStar(s)), 'K4').pass
    }
    expect(run4([1, 0.5], [1, 0.5])).toBe(true)
    expect(run4([0.4, 0.5], [1, 0.5])).toBe(false)
    expect(run4([1, 0.5], [0.4, 0.5])).toBe(false)
    const k5 = (d1: number) => {
      const s = base('S14-02', { 'S14-02|validate|d1': { sharpe: d1 } })
      return crit(evaluateCriteria(s, selectVStar(s)), 'K5').pass
    }
    expect(k5(0.5)).toBe(true) // tam %50
    expect(k5(0.49)).toBe(false)
    expect(k5(-0.1)).toBe(false)
    expect(crit(evaluateCriteria(base('S14-02', {}), selectVStar(base('S14-02', {}))), 'K5').pass).toBeNull()
    const k6 = (btc: [number, number], eth: [number, number]) => {
      const s = base('S14-02', { 'S14-02|trainval|d0': { perSymbol: { BTCUSDT: { trades: btc[0], totalReturn: btc[1], expectancyNet: 0 }, ETHUSDT: { trades: eth[0], totalReturn: eth[1], expectancyNet: 0 } } } })
      return crit(evaluateCriteria(s, selectVStar(s)), 'K6').pass
    }
    expect(k6([5, 0.1], [5, 0.2])).toBe(true)
    expect(k6([5, 0.1], [0, 0])).toBe(false) // işlemsiz kol
    expect(k6([5, 0.1], [5, -0.01])).toBe(false)
  })
  it('K7 (200 çekiliş, tohum 20261205): gerçek > p95; dosya yok -> hesaplanmadı; parametre uyuşmazlığı -> eksik', () => {
    const k7 = (p: Partial<K7Summary>): K7Summary => ({ real: 1, percentile: 90, p95: 0.5, pass: true, draws: 200, seed: 20261205, nTrades: 300, droppedMean: 0, droppedMax: 0, noFitMean: 0, shortfallMean: 0, ...p })
    const mk = (k: K7Summary | undefined) => memStore({ runs: validate({ 'S14-02': [1, 300] }), k7: k ? { 'S14-02': k } : {} })
    const c = (k: K7Summary | undefined) => { const s = mk(k); return crit(evaluateCriteria(s, selectVStar(s)), 'K7') }
    expect(c(k7({})).pass).toBe(true)
    expect(c(k7({ p95: 1.5 })).pass).toBe(false)
    expect(c(undefined).pass).toBeNull()
    expect(c(undefined).note).toMatch(/hesaplanmadı/)
    expect(c(k7({ draws: 100 })).pass).toBeNull()
  })
  it('K8: ters yön kontrolünden büyük net E[R]; K9: eğitim ve doğrulama net E[R] > 0', () => {
    const k8 = (rev: number | null) => {
      const s = base('S14-02', rev === null ? {} : { 'S14-02|validate|reverse': { expectancyNet: rev } })
      return crit(evaluateCriteria(s, selectVStar(s)), 'K8').pass
    }
    expect(k8(-0.1)).toBe(true)
    expect(k8(0.05)).toBe(false) // eşit de geçmez
    expect(k8(null)).toBeNull()
    const k9 = (tr: number) => { const s = base('S14-02', { 'S14-02|train|d0': { expectancyNet: tr } }); return crit(evaluateCriteria(s, selectVStar(s)), 'K9').pass }
    expect(k9(0.01)).toBe(true)
    expect(k9(0)).toBe(false)
    expect(k9(-0.01)).toBe(false)
  })
})

describe('K10 ve K11: FİYAT v* kalır', () => {
  it('K10: v* FİYAT varyantı -> başarısız (temel eşi yok); DIV -> temel eşinin net E[R]\'sinden büyük olmalı', () => {
    const fiyat = memStore({ runs: { ...validate({ 'S14-01': [2, 300] }), 'S14-01|validate|d0': { sharpe: 2, n: 300, expectancyNet: 0.2 } } })
    const vF = selectVStar(fiyat)
    expect(vF.id).toBe('S14-01')
    const cF = crit(evaluateCriteria(fiyat, vF), 'K10')
    expect(cF.pass).toBe(false)
    expect(cF.note).toMatch(/FİYAT/)
    const div = (e: number) => memStore({ runs: { ...validate({ 'S14-02': [2, 300] }), 'S14-02|validate|d0': { sharpe: 2, n: 300, expectancyNet: 0.1 }, 'S14-01|validate|d0': { sharpe: 0, n: 300, expectancyNet: e } } })
    expect(crit(evaluateCriteria(div(0.05), selectVStar(div(0.05))), 'K10').pass).toBe(true)
    expect(crit(evaluateCriteria(div(0.1), selectVStar(div(0.1))), 'K10').pass).toBe(false)
    expect(crit(evaluateCriteria(div(0.2), selectVStar(div(0.2))), 'K10').pass).toBe(false)
  })
  it('K11: v* FİYAT -> değerlendirilemez ve başarısız; DIV -> G4 geçenlerin bağımsız net ortalaması > p95; parametre uyuşmazlığı -> eksik; dosya yok -> eksik', () => {
    const fiyat = memStore({ runs: validate({ 'S14-01': [2, 300] }), indep: { 'S14-01|validate': { gate: 'FIYAT' } } })
    expect(crit(evaluateCriteria(fiyat, selectVStar(fiyat)), 'K11').pass).toBe(false)
    const div = (ind: Partial<IndepSummary> | undefined) => {
      const s = memStore({ runs: validate({ 'S14-02': [2, 300] }), indep: ind ? { 'S14-02|validate': ind } : {} })
      return crit(evaluateCriteria(s, selectVStar(s)), 'K11')
    }
    expect(div({ meanPass: 0.06 }).pass).toBe(true)
    expect(div({ meanPass: 0.05 }).pass).toBe(false)
    expect(div({ meanPass: 0.01 }).pass).toBe(false)
    expect(div({ meanPass: 0.06, placebo: { draws: 1000, seed: 20261205, percentile: 99, p95: 0.05 } }).pass).toBeNull()
    expect(div({ meanPass: 0.06, placebo: { draws: 2000, seed: 1, percentile: 99, p95: 0.05 } }).pass).toBeNull()
    expect(div(undefined).pass).toBeNull()
  })
})

describe('K1 (rc.json) ve genel karar', () => {
  const rc = (vstar: string, T: number, c95: number): RcSummary => ({ vstar, K: 116, n: 1430, studentized: { c95, T, p: 0.5 } })
  it('T_{v*} > c95; rc.json başka v* için ise eksik', () => {
    const k1 = (r: RcSummary | null) => {
      const s = memStore({ runs: validate({ 'S14-02': [1, 300] }), rc: r })
      return crit(evaluateCriteria(s, selectVStar(s)), 'K1').pass
    }
    expect(k1(rc('S14-02', 3.5, 3.3))).toBe(true)
    expect(k1(rc('S14-02', 3.3, 3.3))).toBe(false)
    expect(k1(rc('S14-03', 9, 3.3))).toBeNull()
    expect(k1(null)).toBeNull()
  })
  it('karar: bir ölçüt kaldıysa KALDI; kalan yoksa ve eksik varsa EKSİK; hepsi geçtiyse GEÇTİ', () => {
    const c = (p: boolean | null): Crit => ({ id: 'K', title: '', pass: p, value: {} })
    expect(verdict([c(true), c(null), c(false)])).toBe('KALDI')
    expect(verdict([c(true), c(null)])).toBe('EKSİK')
    expect(verdict([c(true), c(true)])).toBe('GEÇTİ')
  })
  it('buildReport + formatReport boş store ile de çalışır (v* yok: tüm ölçütler eksik); eksik dosyalar sayılır', () => {
    const s = memStore({})
    const rep = buildReport(s)
    expect(rep.verdict).toBe('EKSİK')
    expect((rep.vstar as { id: string | null }).id).toBeNull()
    expect((rep.criteria as Crit[]).every((c) => c.pass === null)).toBe(true)
    expect(formatReport(rep).join('\n')).toContain('S14 rapor')
  })
  it('v* varsa kontrol bloğu ve birincil soru satırları yazılır (ters yön, gecikme, kayma, yıl, rejim)', () => {
    const years = { '2024': { n: 5, expectancyNet: 0.1, expectancyGross: 0.2, capped: 1 } }
    const s = memStore({
      runs: {
        ...validate({ 'S14-02': [1.2, 300] }),
        'S14-02|trainval|d0': { years, perYear: { '2024': { net: 0.1, gross: 0.2 } }, hours: { '5': { n: 3, expectancyNet: 0.1 } }, regime: { yatay: { n: 5 } } },
        'S14-02|validate|d1': { sharpe: 0.8 }, 'S14-02|validate|reverse': { sharpe: -1 }, 'S14-02|validate|slip4': { sharpe: 0.3 },
      },
      indep: { 'S14-02|validate': { meanPass: 0.1 } },
    })
    const txt = formatReport(buildReport(s)).join('\n')
    expect(txt).toContain('v* S14-02 kontrolleri')
    expect(txt).toContain('ters yön (K8)')
    expect(txt).toContain('gecikme d1 (K5)')
    expect(txt).toContain('4 bps kayma')
    expect(txt).toContain('S14-02 vs S14-01')
    expect(txt).toMatch(/yıl \(tam\): 2024: 5 işlem/)
  })
})

// ---------------------------------------------------------------------------------------------------------------------

describe('sonuç dosyasından özet (extractRun / extractIndep / diskStore)', () => {
  const T0 = Date.UTC(2024, 0, 2, 13)
  const mkTrade = (o: Record<string, unknown>) => ({
    symbol: 'BTCUSDT', side: 1, entryTs: T0, entryPrice: 100.1, stop: 99, target: 101, reason: 'target', capped: false, rNet: 1, rGross: 1.1,
    info: { atr: 0.5, dPlan: 0.005 }, ...o,
  })
  it('maliyet payı 2c/d_plan, dolum kayması yön × (dolum − (stop+hedef)/2)/ATR, saat/yıl kırılımı, çıkışlar', () => {
    const c = costPerSide('BTCUSDT', DEFAULT_COSTS)
    const j = {
      variantId: 'S14-02', params: { gate: 'DIV8' }, dates: ['2024-01-30', '2024-01-31', '2024-02-01'], daily: [0.1, 0.1, -0.5],
      metrics: { summary: { sharpe: 1, totalReturn: 0 }, perYear: { 2024: { totalReturn: 0.02 } }, grossPerYear: { 2024: { totalReturn: 0.03 }, }, trades: { n: 3, exits: { target: 1, fail: 1, stop: 1 }, expectancyNet: 0.1, skips: { busy: 2 }, capped: 1, stopTargetBars: 4 }, perSymbol: { BTCUSDT: { trades: 3, totalReturn: 0.01, expectancyNet: 0.1 } } },
      benchmarks: { buyHold: { summary: { sharpe: 0.7 } } },
      tradeList: [
        mkTrade({ side: 1, entryPrice: 100.1 }),
        mkTrade({ side: -1, entryPrice: 100.1, entryTs: T0 + 3600e3, reason: 'fail', rNet: -0.3, rGross: -0.2, info: { atr: 1, dPlan: 0.01 }, capped: true }),
        mkTrade({ symbol: 'ETHUSDT', side: 1, entryPrice: 100, entryTs: Date.UTC(2025, 5, 1, 13), reason: 'stop', rNet: -1, rGross: -0.9, info: { atr: 0.5, dPlan: 0.0002 } }),
      ],
    }
    const r = extractRun(j)
    expect(r.n).toBe(3)
    expect(r.exits).toEqual({ target: 1, fail: 1, stop: 1 })
    expect(r.failed).toMatchObject({ n: 1, avgR: -0.3 })
    expect(r.failed.share).toBeCloseTo(1 / 3, 12)
    expect(r.buyHoldSharpe).toBe(0.7)
    // maliyet payı: BTC 2c/0.005, BTC 2c/0.01, ETH 2c/0.0002 (> 0.5R)
    const cE = costPerSide('ETHUSDT', DEFAULT_COSTS)
    expect(r.costShare.n).toBe(3)
    expect(r.costShare.over05).toBeCloseTo(1 / 3, 12)
    expect(r.costShare.p50).toBeCloseTo((2 * c) / 0.005, 12)
    expect(r.costShare.p95).toBeGreaterThan((2 * cE) / 0.0002 * 0.9)
    // dolum kayması: long (100.1 − 100)/0.5 = +0.2; short: −1 × (100.1 − 100)/1 = −0.1; ETH long (100 − 100)/0.5 = 0
    expect(r.fillSlipAtr.n).toBe(3)
    expect(r.fillSlipAtr.mean).toBeCloseTo((0.2 - 0.1 + 0) / 3, 9)
    expect(r.years['2024']).toMatchObject({ n: 2, capped: 1 })
    expect(r.years['2025'].n).toBe(1)
    expect(r.hours['13'].n).toBe(2)
    expect(r.hours['14'].n).toBe(1)
    expect(r.perYear['2024']).toEqual({ net: 0.02, gross: 0.03 })
    expect(r.monthly).toHaveLength(2)
    expect(r.monthly[0]).toBeCloseTo(1.1 * 1.1 - 1, 12)
    expect(r.hitGross).toBeCloseTo(1 / 3, 12)
    expect(r.rHistogram['(0.5,1]']).toBe(1)
  })

  it('bağımsız havuz: geçen/geçmeyen ortalamalar, ters delta (yön × δ ≤ −θ), kovalar (5 eşit sayı), plasebo parametreleri', () => {
    const rng = makeRng(3)
    const trades = Array.from({ length: 50 }, (_, i) => ({
      symbol: 'BTCUSDT', side: i % 2 === 0 ? 1 : -1, rNet: rng() - 0.5, rGross: rng() - 0.4,
      info: { delta: ((i % 2 === 0 ? 1 : -1) * (i - 25)) / 100, pass: (i % 2 === 0 ? 1 : -1) * ((i - 25) / 100) >= 0.08 ? 1 : 0 },
    }))
    const j = { params: { gate: 'DIV8' }, independent: { n: 50, placebo: { draws: 50, seed: 20261205, percentile: 10, p95: 0.2 } }, trades }
    const x = extractIndep(j)
    const pass = trades.filter((t) => t.info.pass === 1)
    expect(x.nPass).toBe(pass.length)
    expect(x.meanPass).toBeCloseTo(pass.reduce((a, t) => a + t.rNet, 0) / pass.length, 12)
    const opp = trades.filter((t) => t.side * t.info.delta <= -0.08)
    expect(x.reverseDelta?.n).toBe(opp.length)
    expect(x.reverseDelta?.theta).toBe(0.08)
    expect(x.buckets.long.map((b) => b.n)).toEqual([5, 5, 5, 5, 5])
    expect(x.buckets.long[0].hi).toBeLessThanOrEqual(x.buckets.long[1].lo)
    expect(x.placebo).toEqual({ draws: 50, seed: 20261205, percentile: 10, p95: 0.2 })
    expect(x.placeboGross?.p95).toBeGreaterThan(-1)
    // FİYAT: ters delta ve brüt plasebo yok
    expect(extractIndep({ ...j, params: { gate: 'FIYAT' } }).reverseDelta).toBeNull()
    expect(extractIndep({ ...j, params: { gate: 'FIYAT' } }).placeboGross).toBeNull()
  })

  it('deltaBuckets: NaN δ atılır, dengesiz sayılarda kova boyları ≤ 1 fark', () => {
    const rows = Array.from({ length: 13 }, (_, i) => ({ delta: i === 3 ? NaN : i, rGross: i, rNet: i }))
    const b = deltaBuckets(rows)
    expect(b.reduce((a, x) => a + x.n, 0)).toBe(12)
    expect(Math.max(...b.map((x) => x.n)) - Math.min(...b.map((x) => x.n))).toBeLessThanOrEqual(1)
  })

  it('aday sayaçları: geçit oranları ve ayda ham aday', () => {
    const d = { tfBars: 1000, g1L: 100, g12L: 50, g123L: 25, g4_08L: 5, g4_16L: 1, rawL: 5, g1S: 0, g12S: 0, g123S: 0, g4_08S: 0, g4_16S: 0, rawS: 0 }
    const g = gateRates({ BTCUSDT: d, ETHUSDT: d }, 1 + 30.4375 * 10)
    expect(g.BTCUSDT['long.g1PerTfBar']).toBeCloseTo(0.1, 12)
    expect(g.BTCUSDT['long.g2GivenG1']).toBeCloseTo(0.5, 12)
    expect(g.BTCUSDT['long.g4_08GivenG123']).toBeCloseTo(0.2, 12)
    expect(g.BTCUSDT['long.rawPerMonth']).toBeCloseTo(0.5, 9)
    expect(g.all['long.g1PerTfBar']).toBeCloseTo(0.1, 12)
  })

  it('diskStore: dosya adları (d1, reverse=1, slip4, indep, k7), eksik dosyalar kaydedilir', () => {
    const dir = tmp()
    const w = (name: string, o: unknown) => writeFileSync(join(dir, name), JSON.stringify(o))
    const base = { variantId: 'S14-02', params: { gate: 'DIV8' }, dates: [], daily: [], metrics: { summary: { sharpe: 1.5 }, trades: { n: 7 } }, tradeList: [] }
    w('S14-02.validate.d0.json', base)
    w('S14-02.validate.d1.json', { ...base, metrics: { summary: { sharpe: 0.9 }, trades: { n: 7 } } })
    w('S14-02.validate.d0.reverse=1.json', { ...base, metrics: { summary: { sharpe: -1 }, trades: { n: 7 } } })
    w('S14-02.validate.d0.slip4.json', { ...base, metrics: { summary: { sharpe: 0.2 }, trades: { n: 7 } } })
    w('S14-02.validate.d0.indep.json', { params: { gate: 'DIV8' }, independent: { n: 0 }, trades: [] })
    w('S14-02.validate.d0.k7.json', { k7: { real: 1.5, percentile: 80, p95: 1, pass: true, draws: 200, seed: 20261205, nTrades: 7, droppedMean: 0, droppedMax: 0 } })
    const s = diskStore(dir)
    expect(s.run('S14-02', 'validate', 'd0')?.sharpe).toBe(1.5)
    expect(s.run('S14-02', 'validate', 'd1')?.sharpe).toBe(0.9)
    expect(s.run('S14-02', 'validate', 'reverse')?.sharpe).toBe(-1)
    expect(s.run('S14-02', 'validate', 'slip4')?.sharpe).toBe(0.2)
    expect(s.indep('S14-02', 'validate')?.n).toBe(0)
    expect(s.k7('S14-02')?.draws).toBe(200)
    expect(s.run('S14-02', 'train', 'd0')).toBeNull()
    expect(s.rc()).toBeNull()
    expect(s.missing()).toEqual(['S14-02.train.d0.json', 'rc.json'])
  })
})

// ---------------------------------------------------------------------------------------------------------------------

describe('rejim kırılımı (§10 kontrol 4; extra.regime)', () => {
  // Günde tek 1m mum (yalnızca günlük kapanış önemli): ilk 200 gün 100, sonra 200.
  const D0 = Date.UTC(2023, 0, 1)
  const bars: Bar[] = Array.from({ length: 260 }, (_, i) => ({ ts: D0 + i * DAY_MS + 23 * 3600e3 + 59 * MINUTE_MS, o: 1, h: 1, l: 1, c: i < 200 ? 100 : 200, vol: 1 }))
  it('τ anından önceki son kapanmış günün kapanışı / SMA200: tanımsız (< 200 gün), yatay, yükselen', () => {
    const reg = s14RegimeLookup(bars)
    expect(reg(D0 + 198 * DAY_MS + 3600e3)).toBe('tanımsız') // son kapanmış gün 197. gün
    expect(reg(D0 + 200 * DAY_MS + 3600e3)).toBe('yatay') // 199. gün: 100 / SMA 100
    expect(reg(D0 + 201 * DAY_MS + 3600e3)).toBe('yükselen') // 200. gün: 200 / 100.5
    expect(reg(D0 + 400 * DAY_MS)).toBe('tanımsız') // veri yok
  })
  it('s14Extra: işlemler τ = signalTs + 1 dk anındaki rejime göre gruplanır; strateji kancası bağlı', () => {
    const t = (signalTs: number, rNet: number) => ({ signalTs, rNet, rGross: rNet, side: 1 }) as Trade
    const ex = s14Extra([t(D0 + 200 * DAY_MS + 3600e3, 1), t(D0 + 201 * DAY_MS + 3600e3, 2), t(D0 + 202 * DAY_MS + 3600e3, 4)], { BTCUSDT: bars }) as { regime: Record<string, { n: number; expectancyNet: number }> }
    expect(ex.regime['yatay'].n).toBe(1)
    expect(ex.regime['yükselen'].n).toBe(2)
    expect(ex.regime['yükselen'].expectancyNet).toBe(3)
    expect(s14Extra([], {})).toEqual({})
    expect(s14Div.reportExtra).toBe(s14Extra)
  })
})

describe('K1: Reality Check ailesi (rc)', () => {
  const day = (s: string, i: number): string => new Date(Date.parse(`${s}T00:00:00Z`) + i * 86400e3).toISOString().slice(0, 10)
  const dates = (from: string, to: string): string[] => {
    const out: string[] = []
    for (let d = from; d <= to; d = day(d, 1)) out.push(d)
    return out
  }
  /** Aile dizini: <root>/<dizin>/<id>.trainval.d0.json (tarih ekseni dizinden dizine farklı). */
  function family(root: string): Record<string, number[]> {
    const rng = makeRng(42)
    const spec: [string, string, string, number][] = [
      ['eskiA', 'p1', '2021-12-01', 0.0004], ['eskiA', 'p2', '2021-12-01', 0], ['eskiB', 'q1-skip0.05', '2022-02-01', 0.0002],
      ['s14-div', 'S14-01', '2020-09-01', 0.0001], ['s14-div', 'S14-02', '2020-09-01', 0.0008], ['s14-div', 'S14-03', '2020-09-01', -1],
    ]
    const series: Record<string, number[]> = {}
    for (const [d, id, from, mu] of spec) {
      mkdirSync(join(root, d), { recursive: true })
      const ds = dates(from, '2025-12-31')
      const daily = ds.map(() => (mu === -1 ? 0 : mu + (rng() - 0.5) * 0.02))
      series[`${d}/${id}`] = daily
      writeFileSync(join(root, d, `${id}.trainval.d0.json`), JSON.stringify({ dates: ds, daily }))
      writeFileSync(join(root, d, `${id}.trainval.d1.json`), JSON.stringify({ dates: ds, daily: daily.map((x) => x * 0.9) }))
      // Aileye girmeyen dosyalar:
      writeFileSync(join(root, d, `${id}.trainval.d0.shift0.01.json`), JSON.stringify({ dates: ds, daily }))
      writeFileSync(join(root, d, `${id}.validate.d0.json`), JSON.stringify({ dates: ds, daily }))
      writeFileSync(join(root, d, `${id}.trainval.d0.indep.json`), '{}')
    }
    return series
  }

  it('loadFamily yalnızca <id>.trainval.<d0|d1>.json; aile sayıları beklenenden farklıysa hata (--force ile geçer)', () => {
    const root = tmp()
    family(root)
    expect(loadFamily(root, 'd0').map((s) => s.key)).toEqual(['eskiA/p1', 'eskiA/p2', 'eskiB/q1-skip0.05', 's14-div/S14-01', 's14-div/S14-02', 's14-div/S14-03'])
    expect(loadFamily(root, 'd1')).toHaveLength(6)
    const o = { vkey: 's14-div/S14-02', draws: 100, block: 20, seed: 20261205, force: false, exclude: [], expected: { eski: 3, 's14-div': 3 } }
    expect(() => computeRc(root, { ...o, expected: { eski: 46, 's14-div': 12 } })).toThrow(/aile sayıları/)
    // Tarihi eksik seri: sessizce doldurulmaz, hata.
    const s = loadFamily(root, 'd0')
    s[2] = { ...s[2], dates: s[2].dates.filter((d) => d !== '2023-03-01'), daily: s[2].daily.filter((_, i) => s[2].dates[i] !== '2023-03-01') }
    expect(() => alignWindow(s, '2022-02-01', '2025-12-31')).toThrow(/2023-03-01 günü yok/)
    expect(alignWindow(loadFamily(root, 'd0'), '2022-02-01', '2025-12-31').dates).toHaveLength(1430)
  })

  it('ortak pencere 2022-02-01..2025-12-31 (n = 1430), işlemsiz S14 varyantı dışlanır; T_{v*} ve c95 doğrudan hesapla aynı; S14-only ve d1', () => {
    const root = tmp()
    const series = family(root)
    const r = computeRc(root, { vkey: 's14-div/S14-02', draws: 200, block: 20, seed: 20261205, force: false, exclude: [], expected: { eski: 3, 's14-div': 3 } }) as Record<string, any>
    expect(r.n).toBe(1430)
    expect(r.window).toEqual(['2022-02-01', '2025-12-31'])
    expect(r.excluded).toEqual(['s14-div/S14-03'])
    expect(r.K).toBe(5)
    expect(r.vstar).toBe('S14-02')
    // Aynı pencere dilimiyle doğrudan hesap
    const keys = ['eskiA/p1', 'eskiA/p2', 'eskiB/q1-skip0.05', 's14-div/S14-01', 's14-div/S14-02']
    const cut = (k: string): number[] => { const ds = dates(k.startsWith('s14') ? '2020-09-01' : k === 'eskiB/q1-skip0.05' ? '2022-02-01' : '2021-12-01', '2025-12-31'); const i0 = ds.indexOf('2022-02-01'); return series[k].slice(i0) }
    const direct = studentizedRealityCheck(keys.map(cut), { reps: 200, meanBlock: 20, seed: 20261205 })
    expect(r.studentized.c95).toBeCloseTo(direct.c95, 12)
    expect(r.studentized.T).toBeCloseTo(direct.stats[4], 12)
    expect(r.studentized.p).toBeCloseTo(direct.pValueOf(direct.stats[4]), 12)
    expect(r.s14Only.common.studentized.K).toBe(2)
    expect(r.s14Only.full.studentized.n).toBe(series['s14-div/S14-02'].length)
    expect(r.d1.studentized.K).toBe(5)
    // K1 ölçütü rc.json'dan
    const s = memStore({ runs: validate({ 'S14-02': [1, 300] }), rc: { vstar: 'S14-02', K: r.K, n: r.n, studentized: r.studentized } })
    expect(crit(evaluateCriteria(s, selectVStar(s)), 'K1').pass).toBe(r.studentized.T > r.studentized.c95)
  })
})
