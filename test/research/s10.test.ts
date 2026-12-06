import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DAY_MS, HOLDOUT_TS, MINUTE_MS, loadBinanceTaker1m } from '../../scripts/research/data.ts'
import type { Bar, OiPoint, TakerBar } from '../../scripts/research/data.ts'
import { openFlowDb } from '../../scripts/research/fetch-flow.ts'
import { FIVE_MIN_MS } from '../../scripts/research/flow.ts'
import { DEFAULT_COSTS } from '../../scripts/research/pnl.ts'
import { firstTouch } from '../../scripts/research/profile.ts'
import { subsetMeanPlacebo } from '../../scripts/research/stats.ts'
import type { Params } from '../../scripts/research/strategy.ts'
import { TRADE_STRATEGIES } from '../../scripts/research/strategies/index.ts'
import {
  FAMILY, S10_FIXED, SLOT, levelId, planTrade, s10BaseOf, s10Features, s10LevelsAt, s10Signals, s10SweepFlow, s10Variants,
} from '../../scripts/research/strategies/s10-sweep-flow.ts'
import { closedOi, runTradeResearch, simulateTradeVariant } from '../../scripts/research/trade-run.ts'
import { checkTradeLookahead, exitBreakdown, runSleeve, simulateIndependent } from '../../scripts/research/trades.ts'
import type { EngineOptions, SignalContext, SignalOutput, TradeIntent } from '../../scripts/research/trades.ts'
import { vwapOf } from '../../scripts/research/vwap.ts'
import type { Level } from '../../scripts/research/zones.ts'
import { synthFlow } from './s10-synth.ts'

const SYM = 'BTCUSDT'
const C = 0.0005 + 0.0002 // taker + BTC/ETH kayması
const D0 = Date.UTC(2022, 0, 3) // pazartesi
const M = (k: number): number => D0 + k * MINUTE_MS
const P = (id: string): Params => (s10Variants().find((v) => v.id === id) as { params: Params }).params

const dirs: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 's10-test-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('S10 kayıt ve ızgara (§8)', () => {
  it('CLI adıyla bulunur; yalnızca Binance akış verisi; 16 varyant ön kayıttaki gibi', () => {
    const st = TRADE_STRATEGIES['s10-sweep-flow']
    expect(st?.source).toBe('binance-flow')
    expect(st?.symbols).toEqual(['BTCUSDT', 'ETHUSDT'])
    expect(st?.simFrom).toBe(Date.UTC(2021, 11, 1))
    expect(st?.fundingSymbol).toEqual({ BTCUSDT: 'BTC-USDT-SWAP', ETHUSDT: 'ETH-USDT-SWAP' })
    expect(st?.engine).toEqual({ barMs: MINUTE_MS, marketWaitMs: 5 * MINUTE_MS, failedFill: true, riskBasis: 'plan', passiveNoData: true })
    const v = s10Variants()
    expect(v.map((x) => x.id)).toEqual(Array.from({ length: 16 }, (_, i) => `S10-${String(i + 1).padStart(2, '0')}`))
    expect(v.map((x) => x.params.tf)).toEqual([5, 5, 5, 5, 5, 15, 15, 15, 15, 15, 1, 1, 5, 5, 15, 15])
    expect(v.map((x) => x.params.flow)).toEqual(['YOK', 'ABS', 'OI', 'FLIP', 'HEPSI', 'YOK', 'ABS', 'OI', 'FLIP', 'HEPSI', 'YOK', 'HEPSI', 'YOK', 'HEPSI', 'YOK', 'HEPSI'])
    expect(v.map((x) => x.params.exit)).toEqual([...Array(12).fill('KADEME'), 'TEK', 'TEK', 'TEK', 'TEK'])
    expect(['S10-02', 'S10-05', 'S10-07', 'S10-12', 'S10-14', 'S10-16', 'S10-01'].map(s10BaseOf)).toEqual(['S10-01', 'S10-01', 'S10-06', 'S10-11', 'S10-13', 'S10-15', null])
  })

  it('sabitler ön kayıtla aynı', () => {
    const F = S10_FIXED
    expect([F.minFamilies, F.zoneWidth, F.sweepEps, F.absZ, F.oiZ, F.stopBuffer, F.minStop, F.maxStop, F.minRPlan, F.partialFraction, F.maxHoldMinutes])
      .toEqual([3, 0.002, 0.0005, 1.5, -1.5, 0.0005, 0.004, 0.015, 2, 0.5, 1440])
    expect([F.nPocFirstLag, F.nPocLastLag, F.placeboDraws, F.placeboSeed]).toEqual([2, 21, 2000, 20261205])
  })
})

describe('geçitler: stop tabanı/tavanı, TP1, T2 (§5)', () => {
  const L = (price: number, family: number): Level => ({ price, family, id: Math.round(price * 100) })
  const targets = [L(99, FAMILY.A1), L(100.5, FAMILY.A1), L(101, FAMILY.A6), L(101.3, FAMILY.A4), L(101.5, FAMILY.A2), L(101.6, FAMILY.A4), L(102, FAMILY.A5)]
  it('asgari stop: d_ham < %0.40 ise stop E_plan\'dan %0.40\'a genişler; TP1 = R_plan >= 2 olan en yakın; T2 = ötesindeki en yakın HTF', () => {
    const d = planTrade(1, 99.8, 100, () => targets, C, M(0))
    expect(d.skip).toBeNull()
    expect(d.dRaw).toBeCloseTo((100 - 99.8 * 0.9995) / 100, 12)
    expect(d.widened).toBe(true)
    expect(d.stop).toBeCloseTo(99.6, 12)
    expect(d.dPlan).toBe(0.004)
    // k = 0.14, risk = 0.54; R >= 2 için mesafe >= 1.22: 101.3 (101.0 yetmez).
    expect(d.tp1).toBe(101.3)
    expect(d.rPlan).toBeCloseTo((1.3 - 0.14) / 0.54, 12)
    expect(d.nBetween).toBe(2)
    expect(d.t2).toBe(101.5) // 101.6 (A4) HTF değil, 101.5 (A2) en yakın HTF
  })
  it('genişletme yoksa stop W ∓ %0.05; azami stop %1.50 aşılırsa atla; hedef yoksa atla; short simetrik', () => {
    const d = planTrade(1, 99.5, 100, () => targets, C, M(0))
    expect(d.widened).toBe(false)
    expect(d.stop).toBeCloseTo(99.5 * 0.9995, 12)
    expect(planTrade(1, 98.4, 100, () => { throw new Error('hedef hesaplanmamalı') }, C, M(0)).skip).toBe('stopCap')
    expect(planTrade(1, 98.6, 100, () => targets, C, M(0)).skip).toBe('noTarget') // risk büyük, 102 yetmez
    const s = planTrade(-1, 100.2, 100, () => [L(98.7, FAMILY.A1), L(98.5, FAMILY.A7), L(98, FAMILY.A2)], C, M(0))
    expect(s.stop).toBeCloseTo(100.4, 12)
    expect(s.tp1).toBe(98.7)
    expect(s.t2).toBe(98.5)
    // T2 yoksa NaN (koşucu azami tutmada çıkar).
    expect(Number.isNaN(planTrade(1, 99.8, 100, () => [L(101.3, FAMILY.A4)], C, M(0)).t2)).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------------------------------

function mb(k: number, o: number, h: number, l: number, c: number): Bar {
  return { ts: M(k), o, h, l, c, vol: 1 }
}
function flatM(k0: number, n: number, p: number): Bar[] {
  return Array.from({ length: n }, (_, i) => mb(k0 + i, p, p, p, p))
}
function intent(x: Partial<TradeIntent>): TradeIntent {
  return {
    side: 1, signalTs: M(0), entry: 'market', limitPrice: NaN, limitBars: 0, stop: 99, target: 102, maxHoldHours: 24,
    planEntry: 100, runner: { fraction: 0.5, target2: 104 }, ...x,
  }
}
const eng = (x: Partial<EngineOptions> = {}): EngineOptions => ({
  symbol: SYM, from: D0, to: D0 + 2 * DAY_MS, delay: 0, barMs: MINUTE_MS, marketWaitMs: 5 * MINUTE_MS, failedFill: true, riskBasis: 'plan', passiveNoData: true, ...x,
})

describe('motor: kademeli çıkış (§5)', () => {
  it('TP1\'de %50, koşucu T2\'de; TP1 mumunda koşucu değerlendirilmez; maliyetler parça başına; R planlanan riskle', () => {
    // M2: TP1 (102) dokunuldu, aynı mumda low 100 <= S_BE (100.14) ama koşucu bu mumda değerlendirilmez.
    const bars = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.5, 99.5, 100), mb(2, 100, 102.5, 100, 101.5), mb(3, 101.5, 104.5, 101, 104), ...flatM(4, 10, 104)]
    const r = runSleeve(bars, [intent({})], eng())
    expect(r.trades).toHaveLength(1)
    const t = r.trades[0]
    expect([t.entryTs, t.entryPrice, t.exitTs, t.exitPrice, t.reason]).toEqual([M(1), 100, M(3), 104, 'target'])
    expect(t.partial).toEqual({ tp1Ts: M(2), tp1Price: 102, fraction: 0.5, stopBE: 100 * (1 + 2 * C), target2: 104 })
    // N = 0.005 / 0.01 = 0.5; qty 0.005; parçalar 0.0025.
    expect(t.notional).toBeCloseTo(0.5, 12)
    expect(t.grossPnl).toBeCloseTo(0.0025 * 2 + 0.0025 * 4, 12)
    expect(t.fees).toBeCloseTo(C * 0.5 + C * 0.0025 * 102 + C * 0.0025 * 104, 12)
    expect(t.plannedRisk).toBeCloseTo(0.005, 12)
    expect(t.rGross).toBeCloseTo(3, 9)
    expect(t.rNet).toBeCloseTo((t.grossPnl - t.fees) / 0.005, 9)
    // Günlük değerleme: kalan miktarla; gün sonu özsermaye = 1 + net.
    expect(r.equity[0]).toBeCloseTo(1 + t.netPnl, 12)
    expect(exitBreakdown(r.trades)).toMatchObject({ tp1T2: 1 })
  })

  it('TP1 sonrası başabaş (maliyet dahil): koşucunun net sonucu ~0; aynı mumda başabaş + T2 -> başabaş', () => {
    const bars = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.5, 99.5, 100), mb(2, 100, 102.5, 100.5, 101.5), mb(3, 101.5, 104.5, 100, 102), ...flatM(4, 10, 102)]
    const t = runSleeve(bars, [intent({})], eng()).trades[0]
    const sbe = 100 * (1 + 2 * C)
    expect([t.reason, t.exitTs, t.exitPrice]).toEqual(['stop', M(3), sbe])
    expect(t.stopTargetBars).toBe(1)
    const runnerNet = 0.0025 * (sbe - 100) - C * 0.25 - C * 0.0025 * sbe
    expect(Math.abs(runnerNet)).toBeLessThan(1e-6)
    expect(t.grossPnl).toBeCloseTo(0.0025 * 2 + 0.0025 * (sbe - 100), 12)
    expect(exitBreakdown([t])).toMatchObject({ tp1BE: 1 })
    // Boşluk: koşucu mumu başabaşın altında açılırsa açılıştan.
    const gap = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.5, 99.5, 100), mb(2, 100, 102.5, 100.5, 101.5), mb(3, 99.9, 100, 99.8, 99.9), ...flatM(4, 5, 99.9)]
    expect(runSleeve(gap, [intent({})], eng()).trades[0].exitPrice).toBe(99.9)
  })

  it('TP1 öncesi aynı mumda stop + TP1: tamamı stoptan (stop önce, sayılır)', () => {
    const bars = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.5, 99.5, 100), mb(2, 100, 102.5, 98.9, 100), ...flatM(3, 5, 100)]
    const t = runSleeve(bars, [intent({})], eng()).trades[0]
    expect([t.reason, t.exitPrice, t.stopTargetBars]).toEqual(['stop', 99, 1])
    expect(Number.isNaN(t.partial?.tp1Ts)).toBe(true)
    expect(t.rGross).toBeCloseTo(-1, 9)
    expect(exitBreakdown([t])).toMatchObject({ stop: 1 })
  })

  it('T2 yoksa koşucu azami tutmada (dolum + süre sonunda biten 1m kapanışı) çıkar', () => {
    const bars = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.5, 99.5, 100), mb(2, 100, 102.5, 100.5, 101.5), mb(3, 101.5, 101.6, 101.4, 101.5), mb(4, 101.5, 101.6, 101.4, 101.55), ...flatM(5, 5, 101)]
    const t = runSleeve(bars, [intent({ maxHoldHours: 3 / 60, runner: { fraction: 0.5, target2: NaN } })], eng()).trades[0]
    // Dolum M1 açılışı; 3 dk sonra biten mum M3.
    expect([t.reason, t.exitTs, t.exitPrice]).toEqual(['time', M(3), 101.5])
    expect(exitBreakdown([t])).toMatchObject({ tp1Time: 1 })
  })

  it('fonlama: TP1 öncesi tüm notional, TP1 sonrası kalan notional üzerinden', () => {
    // Dolum M1, 08:00 yuvası (M480) TP1'den (M600) önce, 16:00 yuvası (M960) koşucu açıkken; T2 M1200.
    const bars = [mb(0, 100, 100, 100, 100), ...flatM(1, 599, 100), mb(600, 100, 102.5, 100.5, 101.5), ...flatM(601, 599, 101.5),
      mb(1200, 101.5, 104.5, 101, 104), ...flatM(1201, 10, 104)]
    const r1 = 0.0001, r2 = 0.0003
    const funding = [{ ts: D0 + 8 * 3_600_000, rate: r1 }, { ts: D0 + 16 * 3_600_000, rate: r2 }]
    const t = runSleeve(bars, [intent({})], eng({ funding })).trades[0]
    expect([t.reason, t.partial?.tp1Ts, t.exitTs]).toEqual(['target', M(600), M(1200)])
    expect(t.funding).toBeCloseTo(0.5 * r1 + 0.5 * 0.5 * r2, 15)
    expect(t.netPnl).toBeCloseTo(t.grossPnl - t.fees - t.funding, 15)
  })

  it('tek hedef (TEK): tamamı TP1\'de, partial alanı yok', () => {
    const bars = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.5, 99.5, 100), mb(2, 100, 102.5, 100, 101.5), ...flatM(3, 5, 101.5)]
    const t = runSleeve(bars, [intent({ runner: undefined })], eng()).trades[0]
    expect([t.reason, t.exitTs, t.exitPrice]).toEqual(['target', M(2), 102])
    expect(t.partial).toBeUndefined()
    expect(exitBreakdown([t])).toMatchObject({ target: 1 })
  })

  it('başarısız dolum: açılış stopta/ötesinde ya da TP1\'de/ötesinde -> aynı fiyattan kapanır; gecikme +1 dk', () => {
    const below = [mb(0, 100, 100, 100, 100), mb(1, 98.9, 99, 98.5, 98.8), ...flatM(2, 5, 98.8)]
    const t = runSleeve(below, [intent({})], eng()).trades[0]
    expect([t.reason, t.entryPrice, t.exitPrice, t.exitTs]).toEqual(['fail', 98.9, 98.9, M(1)])
    expect(t.netPnl).toBeCloseTo(-2 * C * t.notional, 12)
    expect(exitBreakdown([t])).toMatchObject({ fail: 1 })
    const above = [mb(0, 100, 100, 100, 100), mb(1, 102, 102.1, 101.9, 102), ...flatM(2, 5, 102)]
    expect(runSleeve(above, [intent({})], eng()).trades[0].reason).toBe('fail')
    // Gecikme 1: dolum M2 açılışı.
    const d1 = [mb(0, 100, 100, 100, 100), mb(1, 100, 100, 100, 100), mb(2, 100.2, 100.5, 99.5, 100), ...flatM(3, 5, 100)]
    expect(runSleeve(d1, [intent({})], eng({ delay: 1 })).trades[0].entryTs).toBe(M(2))
    // Dolum mumu yoksa 5 dk içindeki ilk mum; yoksa veri yok.
    const gap = [mb(0, 100, 100, 100, 100), ...flatM(4, 5, 100)]
    expect(runSleeve(gap, [intent({})], eng()).trades[0].entryTs).toBe(M(4))
    const gap2 = [mb(0, 100, 100, 100, 100), ...flatM(7, 5, 100)]
    const r2 = runSleeve(gap2, [intent({})], eng())
    expect(r2.trades).toHaveLength(0)
    expect(r2.busySkips.map((x) => x.reason)).toEqual(['noData'])
  })

  it('maliyet duyarlılığı (§10 K7): 4 bps kayma net R\'yi taraf başı 0.0002 × notional / P düşürür; brüt aynı', () => {
    const slip4 = { ...DEFAULT_COSTS, majorSlippageBps: 4 }
    const d = 0.0002
    // Başarısız dolum: giriş ve çıkış aynı notional -> 2 × 0.0002 × N / P.
    const below = [mb(0, 100, 100, 100, 100), mb(1, 98.9, 99, 98.5, 98.8), ...flatM(2, 5, 98.8)]
    const f2 = runSleeve(below, [intent({})], eng()).trades[0]
    const f4 = runSleeve(below, [intent({})], eng({ costs: slip4 })).trades[0]
    expect(f4.reason).toBe('fail')
    expect(f2.rNet - f4.rNet).toBeCloseTo(2 * d * f2.notional / f2.plannedRisk, 12)
    // Tek hedef: giriş notional'ı + çıkış notional'ı (qty × 102) üzerinden.
    const bars = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.5, 99.5, 100), mb(2, 100, 102.5, 100, 101.5), ...flatM(3, 5, 101.5)]
    const t2 = runSleeve(bars, [intent({ runner: undefined })], eng()).trades[0]
    const t4 = runSleeve(bars, [intent({ runner: undefined })], eng({ costs: slip4 })).trades[0]
    expect([t4.reason, t4.exitPrice, t4.rGross]).toEqual([t2.reason, t2.exitPrice, t2.rGross])
    expect(t2.rNet - t4.rNet).toBeCloseTo(d * (t2.notional + (t2.notional / 100) * 102) / t2.plannedRisk, 12)
  })

  it('bağımsız simülasyon: pozisyon doluluğu yok sayılır, çakışan niyetler ayrı ayrı', () => {
    const bars = [mb(0, 100, 100, 100, 100), mb(1, 100, 100.5, 99.5, 100), mb(2, 100, 101, 99.5, 100.5), mb(3, 100.5, 102.5, 100, 102), ...flatM(4, 10, 102)]
    const its = [intent({ runner: undefined }), intent({ signalTs: M(1), planEntry: 100, runner: undefined })]
    expect(runSleeve(bars, its, eng()).trades).toHaveLength(1)
    const ind = simulateIndependent(bars, its, eng())
    expect(ind.map((t) => [t.entryTs, t.reason])).toEqual([[M(1), 'target'], [M(2), 'target']])
  })
})

describe('akış plasebosu (§10)', () => {
  it('yerine koymadan alt küme ortalaması; tohumlu; n = havuz ise tek değer', () => {
    const pool = Array.from({ length: 10 }, (_, i) => i)
    const all = subsetMeanPlacebo(4.5, pool, 10, 50, 1)
    expect(new Set(all.draws.map((x) => x.toFixed(12)))).toEqual(new Set(['4.500000000000']))
    expect(all.percentile).toBe(50)
    const a = subsetMeanPlacebo(9, pool, 1, 200, 20261205)
    const b = subsetMeanPlacebo(9, pool, 1, 200, 20261205)
    expect(a.draws).toEqual(b.draws)
    expect(a.draws.every((x) => Number.isInteger(x) && x >= 0 && x <= 9)).toBe(true)
    expect(a.p95).toBeGreaterThanOrEqual(8)
    expect(Number.isNaN(subsetMeanPlacebo(1, pool, 0, 10, 1).percentile)).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Sentetik veriyle uçtan uca: seviyeler, adaylar, filtre eşlemesi, ileriye bakma.

const SYN = synthFlow(D0, 24, 11, 0.001)
const ctxOf = (oi: OiPoint[], shift = 0): SignalContext => ({ symbol: SYM, costPerSide: C, levelShift: shift, oi })
const withSim = (id: string, extra: Params = {}): Params => ({ ...P(id), simFrom: D0, ...extra })

describe('seviyeler (§2): nPOC, A1/A3 ayrımı, VWAP yalnızca kapanmış mumlar', () => {
  it('x anında: A1 önceki gün; A3 d−2..d−21 dokunulmamış POC\'ler; önceki günün POC\'u A3\'te değil; VWAP doğrudan hesapla aynı', () => {
    const x = D0 + 22 * DAY_MS + 13 * 60 * MINUTE_MS + 7 * MINUTE_MS
    const day = Math.floor(x / DAY_MS)
    const lv = s10LevelsAt(SYN.bars, x)
    const a1 = lv.filter((l) => l.family === FAMILY.A1)
    expect(a1.map((l) => l.id)).toEqual([SLOT.A1_POC, SLOT.A1_VAH, SLOT.A1_VAL].map((s) => levelId((day - 1) * DAY_MS, s)))
    const a3 = lv.filter((l) => l.family === FAMILY.A3)
    expect(a3.some((l) => l.id === levelId((day - 1) * DAY_MS, SLOT.A3_POC))).toBe(false)
    for (const l of a3) {
      const d = Math.floor(l.id / 32)
      expect(day - d).toBeGreaterThanOrEqual(2)
      expect(day - d).toBeLessThanOrEqual(21)
      // Dokunulmamış: oturum sonundan x'e kadar kapanmış hiçbir mum POC'u kesmedi.
      const touched = SYN.bars.some((b) => b.ts >= (d + 1) * DAY_MS && b.ts + MINUTE_MS <= x && b.l <= l.price && l.price <= b.h)
      expect(touched).toBe(false)
    }
    // VWAP_D: günün x'ten önce kapanmış mumları.
    const i0 = SYN.bars.findIndex((b) => b.ts >= day * DAY_MS)
    const i1 = SYN.bars.findIndex((b) => b.ts >= x)
    const v = vwapOf(SYN.bars, i0, i1)
    const a6 = lv.filter((l) => l.family === FAMILY.A6).map((l) => l.price)
    expect(a6[0]).toBeCloseTo(v?.vwap as number, 6)
    expect(a6[1]).toBeCloseTo((v?.vwap as number) + (v?.sigma as number), 6)
    expect(a6[2]).toBeCloseTo((v?.vwap as number) - (v?.sigma as number), 6)
    // Günün ilk saatinde (< 60 mum) A6 yok; haftalık aileler önceki tam haftadan.
    expect(s10LevelsAt(SYN.bars, day * DAY_MS + 59 * MINUTE_MS).some((l) => l.family === FAMILY.A6)).toBe(false)
    expect(lv.some((l) => l.family === FAMILY.A2)).toBe(true)
    expect(lv.some((l) => l.family === FAMILY.A7)).toBe(true)
  })

  it('nPOC dokunan mum kapanınca (touch + 1 dk) kalıcı olarak düşer', () => {
    const x = D0 + 10 * DAY_MS
    const a3 = s10LevelsAt(SYN.bars, x).filter((l) => l.family === FAMILY.A3)
    expect(a3.length).toBeGreaterThan(0)
    let checked = 0
    for (const l of a3) {
      const d = Math.floor(l.id / 32)
      const i0 = SYN.bars.findIndex((b) => b.ts >= x)
      const T = firstTouch(SYN.bars, i0, l.price, (d + 22) * DAY_MS)
      if (!Number.isFinite(T)) continue
      expect(s10LevelsAt(SYN.bars, T).some((y) => y.id === l.id)).toBe(true)
      expect(s10LevelsAt(SYN.bars, T + MINUTE_MS).some((y) => y.id === l.id)).toBe(false)
      checked++
    }
    expect(checked).toBeGreaterThan(0)
  })

  it('seviye kaydırması tüm seviye fiyatlarını (1 + f) ile çarpar', () => {
    const x = D0 + 15 * DAY_MS + 600 * MINUTE_MS
    const a = s10LevelsAt(SYN.bars, x).filter((l) => l.family !== FAMILY.A3)
    const b = s10LevelsAt(SYN.bars, x, 0.01).filter((l) => l.family !== FAMILY.A3)
    expect(b.map((l) => l.id)).toEqual(a.map((l) => l.id))
    b.forEach((l, i) => expect(l.price).toBeCloseTo(a[i].price * 1.01, 6))
  })
})

describe('adaylar ve filtreler (§3)', () => {
  const feats = (tf: number) => s10Features(SYN.bars, SYN.oi, tf, 0, C, D0)

  it('her TF\'de aday var; bir yönde tüketilen seviye örneği o yönde başka bölgeye girmez', () => {
    for (const tf of [1, 5, 15]) {
      const f = feats(tf)
      expect(f.candidates.length).toBeGreaterThan(5)
      for (const side of [1, -1]) {
        const seen = new Set<number>()
        for (const cd of f.candidates.filter((x) => x.side === side)) {
          for (const id of cd.zone.ids) { expect(seen.has(id)).toBe(false); seen.add(id) }
          expect(cd.zone.families).toBeGreaterThanOrEqual(3)
          expect(cd.zone.hi / cd.zone.lo - 1).toBeLessThanOrEqual(0.004 + 1e-12)
          // Süpürme koşulu ve fitil.
          expect(side > 0 ? cd.wick <= cd.zone.lo * (1 - 0.0005) : cd.wick >= cd.zone.hi * (1 + 0.0005)).toBe(true)
        }
      }
    }
  })

  it('filtre eşlemesi: aynı adaylar; ABS/OI τ\'da, FLIP/HEPSİ τ + 3 dk\'da; KADEME koşuculu, TEK değil; atlama nedenleri', () => {
    const f = feats(5)
    const run = (id: string, extra: Params = {}): SignalOutput => s10Signals(SYN.bars, withSim(id, extra), ctxOf(SYN.oi))
    const key = (it: TradeIntent): string => `${it.info?.tfTs}:${it.side}`
    const ok0 = f.candidates.filter((c) => c.d0.skip === null && c.d0.signalTs >= f.activeFrom)
    const yok = run('S10-01')
    expect(yok.intents.map(key)).toEqual(ok0.map((c) => `${c.tfTs}:${c.side}`))
    expect(yok.intents.every((x) => x.signalTs === Number(x.info?.tau) - MINUTE_MS && x.runner?.fraction === 0.5)).toBe(true)
    const abs = run('S10-02')
    expect(abs.intents.length).toBeGreaterThan(0)
    expect(abs.intents.map(key)).toEqual(ok0.filter((c) => c.absPass).map((c) => `${c.tfTs}:${c.side}`))
    expect(abs.skips.filter((s) => s.reason === 'flow-ABS').length).toBe(f.candidates.filter((c) => !c.absPass && c.tau - MINUTE_MS >= f.activeFrom).length)
    const oi = run('S10-03')
    expect(oi.intents.map(key)).toEqual(ok0.filter((c) => c.oiPass).map((c) => `${c.tfTs}:${c.side}`))
    const flip = run('S10-04')
    expect(flip.intents.length).toBeGreaterThan(0)
    const ok3 = f.candidates.filter((c) => c.d3 !== null && c.d3.skip === null && c.flip)
    expect(flip.intents.map(key)).toEqual(ok3.map((c) => `${c.tfTs}:${c.side}`))
    expect(flip.intents.every((x) => x.signalTs === Number(x.info?.tau) + 2 * MINUTE_MS && x.info?.flip === 1)).toBe(true)
    const all = run('S10-05')
    expect(all.intents.map(key)).toEqual(ok3.filter((c) => c.absPass && c.oiPass).map((c) => `${c.tfTs}:${c.side}`))
    const tek = run('S10-13')
    expect(tek.intents.map(key)).toEqual(yok.intents.map(key))
    expect(tek.intents.every((x) => x.runner === undefined)).toBe(true)
    // τ kararlarında FLIP bayrağı yok (ileriye bakma olurdu).
    expect(yok.intents.every((x) => x.info?.flip === undefined)).toBe(true)
    // Kontroller: FLIPT ve havuz.
    const ft = run('S10-04', { flow: 'FLIPT' })
    expect(ft.intents.map(key)).toEqual(f.candidates.filter((c) => c.d3 !== null && c.d3.skip === null && c.flipT).map((c) => `${c.tfTs}:${c.side}`))
    const pool = run('S10-05', { pool: true })
    expect(pool.intents.map(key)).toEqual(ft.intents.map(key))
    expect(pool.intents.filter((x) => x.info?.pass === 1).map(key)).toEqual(all.intents.map(key))
    const poolAbs = run('S10-02', { pool: true })
    expect(poolAbs.intents.map(key)).toEqual(yok.intents.map(key))
    expect(poolAbs.intents.filter((x) => x.info?.pass === 1).map(key)).toEqual(abs.intents.map(key))
  })

  it('aktif kol: simülasyon başlangıcından sonraki ilk tam gün; öncesinde karar yok', () => {
    const out = s10Signals(SYN.bars, withSim('S10-01', { simFrom: D0 + 5 * DAY_MS }), ctxOf(SYN.oi))
    expect(out.activeFrom).toBe(D0 + 6 * DAY_MS)
    expect([...out.intents, ...out.skips].every((x) => x.signalTs >= D0 + 6 * DAY_MS)).toBe(true)
  })

  it('Binance mumu ve OI olmadan çalışmaz', () => {
    expect(() => s10Signals(SYN.bars.map(({ takerBuyVol: _t, ...b }) => b), P('S10-01'), ctxOf(SYN.oi))).toThrow(/takerBuyVol/)
    expect(() => s10Signals(SYN.bars, P('S10-01'), { symbol: SYM, costPerSide: C, levelShift: 0 })).toThrow(/ctx.oi/)
  })
})

describe('ileriye bakma: karar mumlarında kırpma değişmezliği (§12)', () => {
  const sig = (params: Params, oi: OiPoint[] = SYN.oi) => (x: Bar[]): SignalOutput =>
    s10Signals(x, params, ctxOf(closedOi(oi, x.length > 0 ? x[x.length - 1].ts + MINUTE_MS : -Infinity)))
  const cuts = Array.from({ length: 30 }, (_, j) => Math.floor(((SYN.bars.length - 1) * (j + 1)) / 31))

  it('tüm akış türleri, kontrol ve havuz kipinde ihlal yok (30 kesim)', () => {
    for (const p of [withSim('S10-01'), withSim('S10-02'), withSim('S10-03'), withSim('S10-04'), withSim('S10-05'), withSim('S10-12'), withSim('S10-16'),
      withSim('S10-04', { flow: 'FLIPT' }), withSim('S10-05', { pool: true }), withSim('S10-03', { pool: true })]) {
      const full = sig(p)(SYN.bars)
      expect(full.intents.length + full.skips.length).toBeGreaterThan(0)
      expect(checkTradeLookahead(sig(p), SYN.bars, cuts)).toEqual([])
    }
  })

  it('kaydırılmış seviyelerle de ihlal yok', () => {
    const p = withSim('S10-09')
    const s = (x: Bar[]): SignalOutput => s10Signals(x, p, ctxOf(closedOi(SYN.oi, x.length > 0 ? x[x.length - 1].ts + MINUTE_MS : -Infinity), -0.01))
    expect(checkTradeLookahead(s, SYN.bars, cuts)).toEqual([])
  })

  it('kanarya: OI\'yi bir dilim erken okuyan kural ihlal üretir, tutucu kural üretmez', () => {
    // Her 5 dk sınırında karar: OI_k(x) düştüyse long niyet. Kırpılmış koşu OI'yi closedOi ile (damga + 5 dk <= son kapanış) görür.
    const mk = (lagSlots: number) => (x: Bar[]): SignalOutput => {
      const end = x.length > 0 ? x[x.length - 1].ts + MINUTE_MS : -Infinity
      const oi = closedOi(SYN.oi, end)
      const byTs = new Map(oi.map((p) => [p.ts, p.sumOi]))
      const intents: TradeIntent[] = []
      for (const b of x) {
        const xT = b.ts + MINUTE_MS
        if (xT % FIVE_MIN_MS !== 0) continue
        const g = xT / FIVE_MIN_MS - lagSlots
        const a = byTs.get(g * FIVE_MIN_MS), prev = byTs.get((g - 1) * FIVE_MIN_MS)
        if (a !== undefined && prev !== undefined && a < prev) intents.push(intent({ signalTs: b.ts, runner: undefined }))
      }
      return { intents, skips: [], activeFrom: -Infinity }
    }
    const cut = Array.from({ length: 30 }, (_, j) => 5000 + j * 997 + 3)
    expect(checkTradeLookahead(mk(1), SYN.bars, cut)).toEqual([])
    expect(checkTradeLookahead(mk(0), SYN.bars, cut).length).toBeGreaterThan(0)
  })

  it('simulateTradeVariant (5 kesim, OI ctx ile) koşar ve işlem üretir', () => {
    const sl = simulateTradeVariant(s10SweepFlow, { [SYM]: SYN.bars }, { [SYM]: [] }, 'S10-11', withSim('S10-11'), {
      from: D0, to: D0 + 24 * DAY_MS, delay: 0, levelShift: 0, lookaheadCuts: 5, oi: { [SYM]: SYN.oi },
    })
    expect(sl[0].res.trades.length).toBeGreaterThan(0)
    expect(sl[0].res.trades.every((t) => t.partial !== undefined)).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------------------------------

/** fetch-flow şemasıyla küçük flow.db: iki sembol, [from, to) 1m mumları ve 5 dk OI. */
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

describe('mühür ve duman kipi (§1, §12)', () => {
  it('yalın Binance yükleyicisi 2026 mührünü uygular', () => {
    const file = join(tmp(), 'flow.db')
    flowDb(file, HOLDOUT_TS - 2 * DAY_MS, HOLDOUT_TS + DAY_MS)
    expect(() => loadBinanceTaker1m('BTCUSDT', 0, HOLDOUT_TS + 1, { flowDbPath: file })).toThrow(/mühürlü/)
    const rows = loadBinanceTaker1m('BTCUSDT', 0, HOLDOUT_TS, { flowDbPath: file })
    expect(rows).toHaveLength(2 * 1440)
    expect(rows.every((r) => r.ts < HOLDOUT_TS)).toBe(true)
    expect(Object.keys(rows[0]).sort()).toEqual(['c', 'h', 'l', 'o', 'takerBuyVol', 'ts', 'vol'])
    expect(loadBinanceTaker1m('BTCUSDT', 0, HOLDOUT_TS + 2 * DAY_MS, { flowDbPath: file, holdout: true }).some((r) => r.ts >= HOLDOUT_TS)).toBe(true)
  })

  it('duman kipi: yalnızca eğitim (ts < 2024-01-01) yüklenir ve simüle edilir; sonuç scratch/ ve trials-scratch.jsonl', () => {
    const dir = tmp()
    const file = join(dir, 'flow.db')
    const T = Date.UTC(2024, 0, 1)
    flowDb(file, T - 12 * DAY_MS, T + 4 * DAY_MS)
    const opts = {
      strategy: s10SweepFlow, split: 'train' as const, delay: 0 as const, levelShift: 0, variantIds: ['S10-11'], seed: 1, outDir: dir,
      flowDbPath: file, fundingDbPath: join(dir, 'yok.db'), smoke: true, log: () => {},
      independent: true, writeCandidates: true, placebo: { draws: 50, seed: 1 },
    }
    expect(() => runTradeResearch({ ...opts, split: 'validate' }, { commit: null, dirty: null })).toThrow(/duman/)
    const [r] = runTradeResearch(opts, { commit: 'abc', dirty: false })
    expect(r.dates[r.dates.length - 1] < '2024-01-01').toBe(true)
    expect(r.dates[0]).toBe('2021-12-01')
    expect(r.tradeList.every((t) => t.exitTs < T)).toBe(true)
    expect(existsSync(join(dir, 'scratch', 'results', 's10-sweep-flow', 'S10-11.train.d0.json'))).toBe(true)
    expect(existsSync(join(dir, 'results'))).toBe(false)
    expect(existsSync(join(dir, 'trials.jsonl'))).toBe(false)
    const line = JSON.parse(readFileSync(join(dir, 'trials-scratch.jsonl'), 'utf8').trim())
    expect([line.trial, line.smoke, line.strategy]).toEqual([false, true, 's10-sweep-flow'])
    // Bağımsız simülasyon ve aday kaydı (deneme değil).
    const base = join(dir, 'scratch', 'results', 's10-sweep-flow', 'S10-11.train.d0')
    const ind = JSON.parse(readFileSync(`${base}.indep.json`, 'utf8'))
    expect(ind.trial).toBe(false)
    expect(ind.independent.n).toBe(ind.trades.length)
    expect(ind.independent.n).toBeGreaterThanOrEqual(r.tradeList.length)
    expect(ind.independent.nPass).toBe(ind.independent.n) // YOK: hepsi geçer
    const cand = JSON.parse(readFileSync(`${base}.candidates.json`, 'utf8'))
    expect(cand.records.BTCUSDT.length).toBeGreaterThan(0)
    expect(cand.records.BTCUSDT.every((x: { ts: number }) => x.ts < T)).toBe(true)
  })

  it('maliyet ezmesi (--slippage-bps 4): sonek .slip4, trial: false, al-ve-tut ve bağımsız simülasyon aynı maliyetle', () => {
    const dir = tmp()
    const file = join(dir, 'flow.db')
    const T = Date.UTC(2024, 0, 1)
    flowDb(file, T - 12 * DAY_MS, T + 4 * DAY_MS)
    const opts = {
      strategy: s10SweepFlow, split: 'train' as const, delay: 0 as const, levelShift: 0, variantIds: ['S10-11'], seed: 1, outDir: dir,
      flowDbPath: file, fundingDbPath: join(dir, 'yok.db'), smoke: true, log: () => {}, independent: true, placebo: { draws: 10, seed: 1 },
    }
    const [a] = runTradeResearch(opts, { commit: 'abc', dirty: false })
    const [b] = runTradeResearch({ ...opts, costs: { ...DEFAULT_COSTS, majorSlippageBps: 4 } }, { commit: 'abc', dirty: false })
    const base = join(dir, 'scratch', 'results', 's10-sweep-flow', 'S10-11.train.d0')
    const res = JSON.parse(readFileSync(`${base}.slip4.json`, 'utf8'))
    expect([res.trial, res.costs.majorSlippageBps]).toEqual([false, 4])
    expect(JSON.parse(readFileSync(`${base}.json`, 'utf8')).costs).toBeUndefined()
    expect(JSON.parse(readFileSync(`${base}.slip4.indep.json`, 'utf8')).trial).toBe(false)
    const lines = readFileSync(join(dir, 'trials-scratch.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(lines.map((l) => l.trial)).toEqual([false, false])
    // Al-ve-tut da 4 bps ile: giriş maliyeti daha yüksek -> getiri daha düşük.
    expect(b.benchmarks.buyHold.summary.totalReturn).toBeLessThan(a.benchmarks.buyHold.summary.totalReturn)
  })
})
