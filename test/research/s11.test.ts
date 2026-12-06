import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  S11_COSTS, SLOT_MS, applyDelay, circularShift, decide, decisionGrid, eventsKnownBy, fundingMean, k7Shifts, legCosts, prepareSlots,
  simulateSleeve, sleeveDaily,
} from '../../scripts/research/carry.ts'
import type { Plan, SleeveData, Slot } from '../../scripts/research/carry.ts'
import { DAY_MS, HOLDOUT_TS, HOUR_MS, loadFundingSourced, loadFundingTs, loadSpot1hTs } from '../../scripts/research/data.ts'
import type { SourcedFundingEvent } from '../../scripts/research/data.ts'
import { openSpotDb } from '../../scripts/research/fetch-spot.ts'
import { makeRng } from '../../scripts/research/stats.ts'
import { CARRY_STRATEGIES } from '../../scripts/research/strategies/index.ts'
import {
  checkCarryLookahead, carryCuts, makePlan, okxMonthCoverage, runS11, s11Variants, signalParams, spotCoverageFrom, startMonth,
} from '../../scripts/research/strategies/s11-carry.ts'

const BTC = 'BTC-USDT-SWAP'
const ETH = 'ETH-USDT-SWAP'
const T = Date.UTC(2022, 1, 1) // ilk karar anı (A)
const H = (k: number): number => T - HOUR_MS + k * HOUR_MS // k. saatin açılışı (k = 0: A − 1h mumu)
const close = (k: number): number => H(k) + HOUR_MS
const C = legCosts(BTC, S11_COSTS)
const SIDE = C.spot + C.perp // 0.0012 + 0.0007

function sleeve(n: number, s: (k: number) => number, f: (k: number) => number = s, h: (k: number) => number = f, slots = new Map<number, Slot>()): SleeveData {
  const a = (g: (k: number) => number): Float64Array => Float64Array.from({ length: n }, (_, k) => g(k))
  return { symbol: BTC, t0: H(0), spotC: a(s), perpC: a(f), perpH: a(h), slots }
}
/** Her karar anında aynı hedef; zorunlu çıkış verilen kapanışta. */
function plan(n: number, state: (i: number, d: number) => number, forceExitAt = close(n - 1)): Plan {
  const grid = decisionGrid(T, close(n - 1))
  return { grid, state: Uint8Array.from(grid.map((d, i) => state(i, d))), forceExitAt }
}
const slot = (rate: number, source: 'okx' | 'binance' = 'okx', knowTs?: number): Slot => ({ rate, source, knowTs: knowTs ?? 0 })
const always = (): number => 1

describe('S11 kayıt', () => {
  it('8 deneme + 2 AO kıyası (trial: false), CLI adıyla bulunur', () => {
    const v = s11Variants()
    expect(v.filter((x) => x.trial).map((x) => x.id)).toEqual(Array.from({ length: 8 }, (_, i) => `S11-0${i + 1}`))
    expect(v.filter((x) => !x.trial).map((x) => x.id)).toEqual(['AO-U2', 'AO-U12'])
    expect(v.find((x) => x.id === 'S11-06')?.params).toEqual({ universe: 'U12', l: 3, xIn: 0.0003, xOut: 0 })
    expect(v.find((x) => x.id === 'S11-03')?.params).toEqual({ universe: 'U2', l: 21, xIn: 0.0001, xOut: 0 })
    expect(CARRY_STRATEGIES['s11-carry']?.variants().length).toBe(10)
    expect(C.spot).toBeCloseTo(0.0012, 15)
    expect(C.perp).toBeCloseTo(0.0007, 15)
    expect(legCosts('DOGE-USDT-SWAP', S11_COSTS).spot).toBeCloseTo(0.0015, 15)
  })
})

describe('saatlik PnL miktar biçimi', () => {
  it('sabit baz ve sıfır funding: fiyat hareketi iki bacakta birbirini götürür, PnL = −maliyet', () => {
    const rng = makeRng(3)
    const px: number[] = [100]
    for (let k = 1; k < 60; k++) px.push(px[k - 1] * (1 + 0.01 * (rng() - 0.5)))
    const r = simulateSleeve(sleeve(60, (k) => px[k]), plan(60, always), S11_COSTS)
    const q = 0.5 / 100
    expect(r.trades).toHaveLength(1)
    expect(r.eq[0]).toBeCloseTo(1 - 0.5 * SIDE, 14) // giriş: N = E/2 maliyetten önce
    for (let k = 1; k < 59; k++) expect(r.eq[k]).toBeCloseTo(1 - 0.5 * SIDE, 13)
    expect(r.eq[59]).toBeCloseTo(1 - 0.5 * SIDE - q * px[59] * SIDE, 13)
    expect(r.basis.reduce((a, b) => a + b, 0)).toBeCloseTo(0, 13)
    expect(r.rebalances).toEqual([])
  })

  it('baz değişimi: PnL = Q·ΔS − Q·ΔF', () => {
    const f = (k: number): number => (k === 5 ? 102 : 100)
    const r = simulateSleeve(sleeve(10, () => 100, f, f), plan(10, always), S11_COSTS)
    const q = 0.005
    expect(r.basis[5]).toBeCloseTo(-q * 2, 14)
    expect(r.basis[6]).toBeCloseTo(q * 2, 14)
    expect(r.eq[5] - r.eq[4]).toBeCloseTo(-q * 2, 14)
  })
})

describe('funding (§1, §3)', () => {
  it('işaret, mark vekili, eksik yuvada 0, giriş anındaki yuva alınmaz, çıkış anındaki alınır; hepsi marj kovasına', () => {
    const slots = new Map<number, Slot>([
      [T, slot(0.5)], // giriş kapanışı: alınmaz
      [T + SLOT_MS, slot(0.0001)],
      [T + 2 * SLOT_MS, slot(-0.0002, 'binance')],
      // T + 24h eksik
      [T + 4 * SLOT_MS, slot(0.0003)], // çıkış kapanışı: alınır
    ])
    const px = (k: number): number => (close(k) === T + SLOT_MS ? 101 : 100)
    const n = 33
    const r = simulateSleeve(sleeve(n, px, px, px, slots), plan(n, always, T + 4 * SLOT_MS), S11_COSTS)
    const q = 0.005
    const at = (ts: number): number => (ts - H(0)) / HOUR_MS - 1
    expect(r.funding[0]).toBe(0)
    expect(r.funding[at(T + SLOT_MS)]).toBeCloseTo(0.0001 * q * 101, 16) // pozitif oranda short alır, mark = yerleşim mumunun perp kapanışı
    expect(r.funding[at(T + 2 * SLOT_MS)]).toBeCloseTo(-0.0002 * q * 100, 16) // negatif oranda öder (Binance vekili)
    expect(r.funding[at(T + 3 * SLOT_MS)]).toBe(0)
    expect(r.funding[at(T + 4 * SLOT_MS)]).toBeCloseTo(0.0003 * q * 100, 16)
    expect(r.fundingHits.map((x) => [x.ts, x.src])).toEqual([[T + SLOT_MS, 0], [T + 2 * SLOT_MS, 1], [T + 3 * SLOT_MS, 2], [T + 4 * SLOT_MS, 0]])
    const fsum = (0.0001 * 101 - 0.0002 * 100 + 0.0003 * 100) * q
    expect(r.trades[0].funding).toBeCloseTo(fsum, 16)
    expect(r.trades[0].eqExit).toBeCloseTo(1 - 0.5 * SIDE + fsum - q * 100 * SIDE, 14)
  })

  it('yuva kuralı: OKX önce, yoksa Binance; yuvada ilk kayıt; yalnız-OKX kipi; bilinme anı dakikaya yuvarlanır', () => {
    const ev: SourcedFundingEvent[] = [
      { ts: T + SLOT_MS + 20 * 60_000, rate: 9, source: 'okx' }, // aynı yuvada sonraki kayıt: yok sayılır
      { ts: T + SLOT_MS, rate: 1, source: 'okx' },
      { ts: T + SLOT_MS + 3, rate: 2, source: 'binance' },
      { ts: T + 2 * SLOT_MS + 3, rate: 3, source: 'binance' },
      { ts: T + 3 * SLOT_MS + 3 * HOUR_MS, rate: 4, source: 'okx' }, // geç kayıt: yuva T+24h, bilinme 03:00 sonra
    ]
    const s = prepareSlots(ev)
    expect(s.get(T + SLOT_MS)).toEqual({ rate: 1, source: 'okx', knowTs: T + SLOT_MS })
    expect(s.get(T + 2 * SLOT_MS)).toEqual({ rate: 3, source: 'binance', knowTs: T + 2 * SLOT_MS })
    expect(s.get(T + 3 * SLOT_MS)?.knowTs).toBe(T + 3 * SLOT_MS + 3 * HOUR_MS)
    expect(s.size).toBe(3)
    const okx = prepareSlots(ev, true)
    expect([...okx.keys()]).toEqual([T + SLOT_MS, T + 3 * SLOT_MS])
    // Geç kayıt karar anında bilinmez: F_L tanımsız; 3 saat sonra bilinir.
    expect(fundingMean(s, T + 3 * SLOT_MS, 1)).toBeNaN()
    expect(fundingMean(s, T + 4 * SLOT_MS, 2)).toBeNaN() // T+32h eksik
    expect(eventsKnownBy(ev, T + SLOT_MS).map((e) => e.rate)).toEqual([1, 2]) // ms sapması dakikaya yuvarlanır
  })

  it('eksik perp kapanışında funding bir sonraki mevcut perp kapanışıyla işlenir', () => {
    const slots = new Map<number, Slot>([[T + SLOT_MS, slot(0.001)]])
    const k8 = (T + SLOT_MS - H(0)) / HOUR_MS - 1
    const f = (k: number): number => (k === k8 ? NaN : k === k8 + 1 ? 110 : 100)
    const r = simulateSleeve(sleeve(20, f, f, f, slots), plan(20, always), S11_COSTS)
    expect(r.funding[k8]).toBe(0)
    expect(r.funding[k8 + 1]).toBeCloseTo(0.001 * 0.005 * 110, 16)
  })
})

describe('F_L sinyali (§4)', () => {
  const grid = decisionGrid(T, T + 12 * SLOT_MS)
  const mk = (rates: (number | null)[]): Map<number, Slot> => {
    const m = new Map<number, Slot>()
    rates.forEach((r, i) => { if (r !== null) m.set(T + (i - 2) * SLOT_MS, slot(r, 'okx', T + (i - 2) * SLOT_MS)) })
    return m
  }
  it('eşitlik girişe izin verir, histerezis, tanımsızken tutar, F_L ≤ 0 çıkar', () => {
    // Yuvalar T−16h, T−8h, T, ...: ilk üçü 0.0001 (ortalama kayan noktada eşik çevresinde).
    const rates = [0.0001, 0.0001, 0.0001, 0.00005, 0.00005, 0.00005, null, 0.00005, 0.00005, 0, 0, 0, 0.00005, 0.00005, 0.00005]
    const { fl, state } = decide(mk(rates), grid, 3, 0.0001, 0)
    expect(state[0]).toBe(1) // F_L ≈ 0.0001 = X_in
    expect(Array.from(state.slice(0, 4))).toEqual([1, 1, 1, 1]) // 0 < F_L < X_in: korunur
    expect(fl[4]).toBeNaN() // eksik yuva (T+32h) -> tanımsız, pozisyon tutulur
    expect(state[4]).toBe(1)
    expect(fl[5]).toBeNaN()
    expect(fl[6]).toBeNaN()
    expect(Number.isFinite(fl[7])).toBe(true)
    expect(state[9]).toBe(0) // son 3 yuva 0 -> F_L = 0 ≤ X_out
    expect(state[12]).toBe(0) // düzken F_L < X_in: düz kalır
  })
  it('eşik toleransı: yalnızca 1e−10 içinde', () => {
    const s = (x: number): number => decide(mk([x, x, x]), [T], 3, 0.0003, 0).state[0]
    expect(s(0.0003)).toBe(1)
    expect(s(0.0003 - 5e-11)).toBe(1)
    expect(s(0.0003 - 2e-10)).toBe(0)
    const ex = (x: number): number => decide(mk([0.001, 0.001, 0.001, x, x, x]), [T, T + 3 * SLOT_MS], 3, 0.0003, 0).state[1]
    expect(ex(5e-11)).toBe(0)
    expect(ex(2e-10)).toBe(1)
  })
  it('8 saat gecikme (d1): kararlar bir karar aralığı sonra uygulanır', () => {
    const st = Uint8Array.from([1, 1, 0, 0, 1])
    expect(Array.from(applyDelay(st, 1))).toEqual([0, 1, 1, 0, 0])
    expect(Array.from(applyDelay(st, 0))).toEqual(Array.from(st))
    const n = 40
    const p0 = plan(n, (i) => (i >= 1 ? 1 : 0))
    const p1 = { ...p0, state: applyDelay(p0.state, 1) }
    const r0 = simulateSleeve(sleeve(n, () => 100), p0, S11_COSTS)
    const r1 = simulateSleeve(sleeve(n, () => 100), p1, S11_COSTS)
    expect(r0.trades[0].entryTs).toBe(T + SLOT_MS)
    expect(r1.trades[0].entryTs).toBe(T + 2 * SLOT_MS)
  })
})

describe('muhasebe ve yeniden dengeleme (§3)', () => {
  const q = 0.005
  const m0 = 0.5 - 0.5 * SIDE
  it('giriş: maliyet öncesi bölme, spot ücreti Q’yu değiştirmez, maliyet marj kovasından', () => {
    const r = simulateSleeve(sleeve(5, () => 100), plan(5, always), S11_COSTS)
    expect(r.notional[0]).toBeCloseTo(q * 100, 15) // Q = (E/2)/S, maliyet düşülmeden
    expect(r.spotCost[0]).toBeCloseTo(0.5 * C.spot, 15)
    expect(r.perpCost[0]).toBeCloseTo(0.5 * C.perp, 15)
    expect(r.eq[0]).toBeCloseTo(q * 100 + m0, 15)
  })

  it('u tetiği: perp high ve payda M_{t−1} (bu saatin funding’i öncesi); eşiğin altında tetik yok', () => {
    const run = (hi: number, rate: number): ReturnType<typeof simulateSleeve> => {
      const k8 = (T + SLOT_MS - H(0)) / HOUR_MS - 1
      const slots = new Map<number, Slot>([[T + SLOT_MS, slot(rate)]])
      return simulateSleeve(sleeve(20, (k) => (k >= k8 ? 101 : 100), (k) => (k >= k8 ? 101 : 100), (k) => (k === k8 ? hi : 100), slots), plan(20, always), S11_COSTS)
    }
    // u = Q·(150 − 100)/M_{t−1} = 0.25/0.49905 ≥ 0.5. Bu saatin funding'i (0.01·Q·101) paydaya katılsaydı u < 0.5 olurdu.
    const a = run(150, 0.01)
    expect(a.rebalances).toEqual([{ ts: T + SLOT_MS, kind: 'u' }])
    expect(a.trades[0].maxU).toBeCloseTo(0.25 / m0, 12)
    const b = run(149.8, 0)
    expect(b.rebalances).toEqual([])
    expect(b.uHigh.every((x) => x === 0)).toBe(true)
  })

  it('|Q − Q′| maliyeti, M = E_t − Q′S_t − c_r, M’ye katlamada çift sayım yok', () => {
    const k8 = (T + SLOT_MS - H(0)) / HOUR_MS - 1
    const rate = 0.01
    const slots = new Map<number, Slot>([[T + SLOT_MS, slot(rate)], [T + 2 * SLOT_MS, slot(0.001)]])
    const px = (k: number): number => (k >= k8 ? 101 : 100)
    const n = 30
    const r = simulateSleeve(sleeve(n, px, px, (k) => (k === k8 ? 150 : px(k)), slots), plan(n, always), S11_COSTS)
    const fund1 = rate * q * 101
    const eT = q * 101 + m0 + fund1 - q * (101 - 100) // maliyet öncesi E_t
    const q2 = eT / 2 / 101
    const cr = Math.abs(q - q2) * 101 * SIDE
    expect(r.rebalCost[k8]).toBeCloseTo(cr, 15)
    expect(r.eq[k8]).toBeCloseTo(eT - cr, 14)
    expect(r.notional[k8]).toBeCloseTo(q2 * 101, 14)
    // Sonraki saatlerde fiyat sabit: E değişmez; yeni funding yalnızca bir kez ve yeni Q ile işler.
    for (let k = k8 + 1; k < k8 + 8; k++) expect(r.eq[k]).toBeCloseTo(eT - cr, 14)
    expect(r.eq[k8 + 8] - r.eq[k8 + 7]).toBeCloseTo(0.001 * q2 * 101, 15)
    expect(r.trades[0].rebalances).toBe(1)
  })

  it('spot ağırlığı tetiği: Q·S/E < 0.25 kapanışta', () => {
    const px = (k: number): number => (k >= 3 ? 40 : 100)
    const r = simulateSleeve(sleeve(10, px), plan(10, always), S11_COSTS)
    expect(r.rebalances).toEqual([{ ts: close(3), kind: 'w' }])
    expect(r.notional[3]).toBeCloseTo((r.eq[3] + r.rebalCost[3]) / 2, 14) // N' = E_t/2 maliyet öncesi
    const ok = simulateSleeve(sleeve(10, (k) => (k >= 3 ? 52 : 100)), plan(10, always), S11_COSTS)
    expect(ok.rebalances).toEqual([])
  })
})

describe('eksik mumlar ve zorunlu çıkış', () => {
  it('eksik spot kapanışında PnL ertelenir (aynı uç noktalar), giriş ve çıkış ilk geçerli saate kayar', () => {
    const s = (k: number): number => (k === 0 || k === 5 || k === 18 ? NaN : k >= 5 ? 110 : 100)
    const f = (k: number): number => (k >= 4 ? 112 : 100)
    const n = 25
    const r = simulateSleeve(sleeve(n, s, f, f), plan(n, (i) => (i < 2 ? 1 : 0)), S11_COSTS)
    expect(r.trades[0].entryTs).toBe(close(1)) // A kapanışında spot yok -> sonraki geçerli saat
    expect(r.basis[4]).toBeCloseTo(-0.005 * 12, 14) // perp hareketi, spot aynı
    expect(r.basis[5]).toBe(0) // spot eksik: ertelendi
    expect(r.basis[6]).toBeCloseTo(0.005 * 10, 14) // spot 100 -> 110 boşluk üzerinden
    // Çıkış kararı T+16h (k = 16); kapanış geçerli -> çıkış orada. Saat 18 eksik ama düzken önemsiz.
    expect(r.trades[0].exitTs).toBe(T + 2 * SLOT_MS)
    const r2 = simulateSleeve(sleeve(n, (k) => (k === 16 ? NaN : 100), () => 100), plan(n, (i) => (i < 2 ? 1 : 0)), S11_COSTS)
    expect(r2.trades[0].exitTs).toBe(close(17))
  })

  it('zorunlu çıkış: forceExitAt kapanışında hedef 0, çıkış maliyeti alınır', () => {
    const n = 30
    const r = simulateSleeve(sleeve(n, () => 100), plan(n, always, close(20)), S11_COSTS)
    expect(r.trades[0].exitTs).toBe(close(20))
    expect(r.spotCost[20]).toBeGreaterThan(0)
    expect(r.held[21]).toBe(0)
    // Karar ızgarası sonraki anda yeniden 1 dese de çıkış anından sonra yeni giriş olabilir; tam koşuda zorunlu çıkış son kapanıştır.
  })
})

describe('günlük seriler ve ayrıştırma', () => {
  it('ilk işlem mumu (A − 1h) ilk güne sayılır; bileşenlerin toplamı günlük değişime eşit', () => {
    const rng = makeRng(9)
    const n = 24 * 10 + 1
    const s: number[] = [], f: number[] = [], hh: number[] = []
    let p = 100
    for (let k = 0; k < n; k++) {
      p *= 1 + 0.02 * (rng() - 0.5)
      s.push(k === 50 ? NaN : p)
      const fp = p * (1 + 0.001 * (rng() - 0.5))
      f.push(fp)
      hh.push(fp * (1 + 0.01 * rng()))
    }
    const slots = new Map<number, Slot>()
    for (let t = T - 3 * SLOT_MS; t < T + 12 * DAY_MS; t += SLOT_MS) slots.set(t, slot(0.0004 * (rng() - 0.3), 'okx', t))
    const data = sleeve(n, (k) => s[k], (k) => f[k], (k) => hh[k], slots)
    const grid = decisionGrid(T, close(n - 1))
    const { plan: pl } = makePlan(slots, grid, signalParams({ l: 3, xIn: 0.0001, xOut: 0 }), 0, close(n - 1))
    const r = simulateSleeve(data, pl, S11_COSTS)
    expect(r.trades.length).toBeGreaterThan(0)
    const d = sleeveDaily(r, T)
    expect(d.eqEnd.length).toBe(10)
    for (let i = 0; i < 10; i++) {
      const prev = i === 0 ? 1 : d.eqEnd[i - 1]
      expect(d.funding[i] + d.basis[i] - d.spotCost[i] - d.perpCost[i] - d.rebalCost[i]).toBeCloseTo(d.eqEnd[i] - prev, 13)
    }
    expect(d.hours[0]).toBe(24) // A − 1h mumu maruziyet sayımına girmez
  })
})

describe('kırpma değişmezliği', () => {
  it('rastgele veride 5 kesimde F_L, karar ve pozisyon değişmez (geç kayıtlar dahil)', () => {
    const rng = makeRng(21)
    const n = 24 * 40
    const px: number[] = []
    let p = 100
    for (let k = 0; k < n; k++) { p *= 1 + 0.01 * (rng() - 0.5); px.push(p) }
    const ev: SourcedFundingEvent[] = []
    for (let t = T - 8 * DAY_MS; t < T + 45 * DAY_MS; t += SLOT_MS) {
      if (rng() < 0.05) continue
      const late = rng() < 0.05 ? 2 * HOUR_MS + 17 * 60_000 : 2
      const regime = Math.floor((t - T) / (6 * DAY_MS)) % 2 === 0 ? 0.0003 : -0.0001
      ev.push({ ts: t + late, rate: regime + 0.0002 * (rng() - 0.5), source: rng() < 0.8 ? 'okx' : 'binance' })
    }
    const data = sleeve(n, (k) => px[k], (k) => px[k] * 1.0005, (k) => px[k] * 1.003, prepareSlots(ev))
    const grid = decisionGrid(T, close(n - 1))
    for (const delay of [0, 1] as const) {
      for (const l of [3, 21]) {
        const sp = signalParams({ l, xIn: 0.0001, xOut: 0 })
        const st = makePlan(data.slots, grid, sp, delay, close(n - 1)).plan.state
        expect(st.some((x) => x === 1) && st.some((x, i) => i > 0 && x === 0 && st[i - 1] === 1)).toBe(true)
        expect(checkCarryLookahead({ data, events: ev }, sp, delay, false, grid, close(n - 1), carryCuts(grid), S11_COSTS)).toEqual([])
        // Yoğun kesimler (her karar anı + ara saatler): geç kayıtların yuvasında kesim mutlaka var.
        const dense = grid.filter((_, i) => i % 2 === 0).flatMap((d) => [d, d + 3 * HOUR_MS])
        expect(checkCarryLookahead({ data, events: ev }, sp, delay, false, grid, close(n - 1), dense, S11_COSTS)).toEqual([])
      }
    }
  })
})

describe('K7 dairesel kaydırma', () => {
  it('maruziyet korunur, aç-kapa sayısı ek noktası dışında korunur; kaydırmalar 1..n−1 ve tohumla belirli', () => {
    const st = Uint8Array.from([0, 1, 1, 0, 0, 1, 1, 1, 0, 0])
    const sum = (a: Uint8Array): number => a.reduce((x, y) => x + y, 0)
    const entries = (a: Uint8Array): number => a.reduce((x, y, i) => x + (y === 1 && (i === 0 ? 0 : a[i - 1]) === 0 ? 1 : 0), 0)
    for (let s = 1; s < st.length; s++) {
      const sh = circularShift(st, s)
      expect(sum(sh)).toBe(sum(st))
      expect(Math.abs(entries(sh) - entries(st))).toBeLessThanOrEqual(1)
      expect(sh[s]).toBe(st[0])
    }
    const a = k7Shifts(12, 2193, 200, 20261205)
    expect(a).toHaveLength(200)
    expect(a.every((r) => r.length === 12 && r.every((x) => Number.isInteger(x) && x >= 1 && x <= 2192))).toBe(true)
    expect(k7Shifts(12, 2193, 200, 20261205)).toEqual(a)
    expect(new Set(a.map((r) => r[0])).size).toBeGreaterThan(150) // kollar bağımsız, çekilişler farklı
    expect(a[0][0]).not.toBe(a[0][1])
  })
})

describe('başlangıç ayı ve evren kuralları (§1)', () => {
  it('A: BTC ve ETH’de OKX ≥ %95 ve spot ≥ %95 + ilk mum ≤ A', () => {
    const end = Date.UTC(2023, 0, 1)
    const okx = (from: number): SourcedFundingEvent[] => {
      const out: SourcedFundingEvent[] = []
      for (let t = from; t < end; t += SLOT_MS) out.push({ ts: t, rate: 0, source: 'okx' })
      return out
    }
    const spot = (from: number): number[] => { const o: number[] = []; for (let t = from; t < end; t += HOUR_MS) o.push(t); return o }
    const jan16 = Date.UTC(2022, 0, 16)
    expect(okxMonthCoverage(okx(jan16), Date.UTC(2022, 0, 1))).toBeCloseTo(48 / 93, 12)
    const a = startMonth({ [BTC]: okx(jan16), [ETH]: okx(jan16) }, { [BTC]: spot(Date.UTC(2021, 0, 1)), [ETH]: spot(Date.UTC(2021, 0, 1)) }, end)
    expect(new Date(a).toISOString()).toBe('2022-02-01T00:00:00.000Z')
    // Spot geç başlarsa (2022-03-10) A ilk mumun sonraki tam ayı.
    const b = startMonth({ [BTC]: okx(jan16), [ETH]: okx(jan16) }, { [BTC]: spot(Date.UTC(2021, 0, 1)), [ETH]: spot(Date.UTC(2022, 2, 10)) }, end)
    expect(new Date(b).toISOString()).toBe('2022-04-01T00:00:00.000Z')
    expect(spotCoverageFrom(spot(Date.UTC(2022, 2, 10)), Date.UTC(2022, 2, 1), end).firstOk).toBe(false)
  })
})

// ---------------------------------------------------------------- uçtan uca koşu (geçici DB'ler)

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

type Dbs = { dir: string; opts: { researchDbPath: string; spotDbPath: string; fundingDbPath: string } }
let shared: Dbs | null = null
/** Sentetik DB'ler bir kez kurulur (salt okunur kullanılır); her test kendi çıktı dizinini alır. */
function setupDbs(): Dbs {
  shared ??= buildDbs()
  const dir = mkdtempSync(join(tmpdir(), 's11-out-'))
  dirs.push(dir)
  return { dir, opts: shared.opts }
}

function buildDbs(): Dbs {
  const dir = mkdtempSync(join(tmpdir(), 's11-test-'))
  dirs.push(dir)
  const researchDbPath = join(dir, 'candles1h.db'), spotDbPath = join(dir, 'spot1h.db'), fundingDbPath = join(dir, 'funding.db')
  const perp = new DatabaseSync(researchDbPath)
  perp.exec('CREATE TABLE candles_1h_research (symbol TEXT, ts INTEGER, o REAL, h REAL, l REAL, c REAL, vol REAL, PRIMARY KEY (symbol, ts))')
  const spot = openSpotDb(spotDbPath)
  const fund = new DatabaseSync(fundingDbPath)
  fund.exec('CREATE TABLE funding_research (symbol TEXT, ts INTEGER, rate REAL, source TEXT, PRIMARY KEY (symbol, ts))')
  const rng = makeRng(77)
  const from = Date.UTC(2021, 11, 1), to = Date.UTC(2026, 1, 1) // 2026 satırları DB'de var (mühürlü)
  for (const db of [perp, spot, fund]) db.exec('BEGIN')
  const ip = perp.prepare('INSERT INTO candles_1h_research VALUES (?, ?, ?, ?, ?, ?, ?)')
  const is = spot.prepare('INSERT INTO candles_1h_spot (symbol, ts, o, h, l, c, vol) VALUES (?, ?, ?, ?, ?, ?, ?)')
  const iff = fund.prepare('INSERT INTO funding_research VALUES (?, ?, ?, ?)')
  for (const sym of [BTC, ETH]) {
    let p = sym === BTC ? 40000 : 3000
    for (let t = from; t < to; t += HOUR_MS) {
      const o = p
      p *= 1 + 0.01 * (rng() - 0.5)
      const bad = t >= HOLDOUT_TS ? 1e6 : 1 // 2026 verisi okunursa sonuçlar bozulur
      const fp = p * (1 + 0.0004 * (rng() - 0.5)) * bad
      ip.run(sym, t, o, Math.max(o, fp) * 1.002, Math.min(o, fp) * 0.998, fp, 1)
      if (rng() > 0.001) is.run(sym.replace('-SWAP', ''), t, o, p * 1.002, p * 0.998, p * bad, 1)
    }
    for (let t = from; t < to; t += SLOT_MS) {
      const r = 0.0004 * (rng() - 0.3)
      if (t >= Date.UTC(2022, 0, 16)) iff.run(sym, t, t >= HOLDOUT_TS ? -1 : r, 'okx')
      else iff.run(sym, t + 3, r, 'binance')
    }
  }
  for (const db of [perp, spot, fund]) { db.exec('COMMIT'); db.close() }
  return { dir, opts: { researchDbPath, spotDbPath, fundingDbPath } }
}

describe('S11 koşucu (uçtan uca, sentetik)', () => {
  const git = { commit: null, dirty: null }
  it('A = 2022-02, tek simülasyon dilimleri, duman = tam koşunun eğitim dilimi, dosya adları, deneme günlüğü, mühür', () => {
    const { dir, opts } = setupDbs()
    const base = { ...opts, delay: 0 as const, seed: 1, outDir: dir, symbols12: [BTC, ETH], log: () => {} }
    const [tv] = runS11({ ...base, split: 'trainval', variantIds: ['S11-01'] }, git) // 5 kesimli kırpma denetimiyle
    const fast = { ...base, lookaheadCuts: 0 }
    expect(tv.report.dates[0]).toBe('2022-02-01')
    expect(tv.report.dates.length).toBe(1430)
    expect(tv.report.dates[tv.report.dates.length - 1]).toBe('2025-12-31')
    expect(tv.report.daily.every(Number.isFinite)).toBe(true)
    expect(tv.report.metrics.trades.n).toBeGreaterThan(0)
    expect(tv.report.tradeList.every((t) => t.exit !== null && Date.parse(t.exit) <= HOLDOUT_TS)).toBe(true)
    expect(tv.report.metrics.fundingSources.binance).toBe(0)
    const [va] = runS11({ ...fast, split: 'validate', variantIds: ['S11-01'] }, git)
    expect(va.report.daily).toEqual(tv.report.daily.slice(tv.report.dates.indexOf('2024-01-01')))
    const [tr] = runS11({ ...fast, split: 'train', variantIds: ['S11-01'] }, git)
    const [sm] = runS11({ ...fast, split: 'train', variantIds: ['S11-01'], smoke: true }, git)
    // Duman verisi ts < 2024-01-01: 2024-01-01 00:00 yuvası (son eğitim mumunun kapanışında ödenen/karar verilen) yok;
    // bu yüzden yalnızca son gün farklı olabilir.
    expect(sm.report.daily.slice(0, -1)).toEqual(tr.report.daily.slice(0, -1))
    expect(sm.report.dates[sm.report.dates.length - 1]).toBe('2023-12-31')
    runS11({ ...fast, split: 'trainval', variantIds: ['AO-U2'] }, git)
    runS11({ ...fast, split: 'trainval', variantIds: ['S11-01'], okxOnly: true }, git)
    runS11({ ...fast, split: 'trainval', variantIds: ['S11-01'], costCase: 'spot2x' }, git)
    const [k7] = runS11({ ...fast, split: 'validate', variantIds: ['S11-01'], k7Draws: 5 }, git)
    expect(k7.k7?.draws).toHaveLength(5)
    expect(k7.k7?.slots).toBe(2193)
    expect(Number.isFinite(k7.k7?.shift0)).toBe(true)
    const res = join(dir, 'results', 's11-carry')
    for (const f of ['S11-01.trainval.d0.json', 'S11-01.validate.d0.json', 'AO-U2.trainval.d0.bench.json', 'S11-01.trainval.d0.okx.json', 'S11-01.trainval.d0.spot2x.json', 'S11-01.validate.d0.k7.json']) {
      expect(existsSync(join(res, f)), f).toBe(true)
    }
    expect(existsSync(join(dir, 'scratch', 'results', 's11-carry', 'S11-01.train.d0.json'))).toBe(true)
    const rows = (p: string): { variantId: string; trial: boolean; smoke?: boolean }[] => readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(rows(join(dir, 'trials.jsonl')).map((r) => [r.variantId, r.trial])).toEqual([
      ['S11-01', true], ['S11-01', true], ['S11-01', true], ['AO-U2', false], ['S11-01', false], ['S11-01', false], ['S11-01', false],
    ])
    const k7Row = rows(join(dir, 'trials.jsonl')).at(-1) as unknown as { control: string; metrics: { draws: number; p95: number; pass: boolean } }
    expect(k7Row.control).toBe('k7')
    expect(k7Row.metrics.draws).toBe(5)
    expect(rows(join(dir, 'trials-scratch.jsonl')).map((r) => [r.trial, r.smoke])).toEqual([[false, true]])
    const saved = JSON.parse(readFileSync(join(res, 'S11-01.trainval.d0.json'), 'utf8')) as { dates: string[]; daily: number[]; A: string }
    expect(saved.daily).toEqual(tv.report.daily)
    expect(saved.A).toBe('2022-02-01')
  }, 60_000)

  it('reddedilenler: U12 < 6 sembol, doğrulamada duman, hold-out, K7 yanlış bölümde', () => {
    const { dir, opts } = setupDbs()
    const base = { ...opts, delay: 0 as const, seed: 1, outDir: dir, symbols12: [BTC, ETH], log: () => {} }
    expect(() => runS11({ ...base, split: 'trainval', variantIds: ['S11-05'] }, git)).toThrow(/U12 varyantları çalıştırılmaz/)
    expect(() => runS11({ ...base, split: 'validate', smoke: true }, git)).toThrow(/duman/)
    expect(() => runS11({ ...base, split: 'trainval', holdout: true }, git)).toThrow(/hold-out/)
    expect(() => runS11({ ...base, split: 'trainval', k7Draws: 5 }, git)).toThrow(/K7/)
    // Elle A (Sapma kaydı için): mekanik A ayrıca kaydedilir.
    const [o] = runS11({ ...base, split: 'train', variantIds: ['S11-02'], startMonth: Date.UTC(2022, 2, 1), lookaheadCuts: 0 }, git)
    expect(o.report.dates[0]).toBe('2022-03-01')
    const saved = JSON.parse(readFileSync(join(dir, 'results', 's11-carry', 'S11-02.train.d0.json'), 'utf8')) as { A: string; aRule: string; startOverride?: boolean }
    expect([saved.A, saved.aRule, saved.startOverride]).toEqual(['2022-03-01', '2022-02-01', true])
    expect(() => runS11({ ...base, split: 'train', startMonth: Date.UTC(2022, 2, 2) }, git)).toThrow(/ay başı/)
  }, 60_000)

  it('mühür: spot zaman damgası ve kaynaklı funding yükleyicileri 2026’yı bayraksız döndürmez', () => {
    const { opts } = setupDbs()
    expect(() => loadSpot1hTs(BTC, 0, HOLDOUT_TS + HOUR_MS, opts)).toThrow(/hold-out/)
    expect(loadSpot1hTs(BTC, HOLDOUT_TS - 2 * HOUR_MS, HOLDOUT_TS, opts).every((t) => t < HOLDOUT_TS)).toBe(true)
    expect(loadSpot1hTs(BTC, HOLDOUT_TS - HOUR_MS, HOLDOUT_TS + 2 * HOUR_MS, { ...opts, holdout: true }).length).toBeGreaterThanOrEqual(2)
    expect(() => loadFundingSourced(BTC, 0, HOLDOUT_TS + 1, opts)).toThrow(/hold-out/)
    const f = loadFundingSourced(BTC, HOLDOUT_TS - DAY_MS, HOLDOUT_TS, opts)
    expect(f.length).toBe(3)
    expect(f.every((e) => e.source === 'okx' && e.ts < HOLDOUT_TS)).toBe(true)
    expect(() => loadFundingTs(BTC, 0, HOLDOUT_TS + 1, opts)).toThrow(/hold-out/)
    expect(loadFundingTs(BTC, HOLDOUT_TS - DAY_MS, HOLDOUT_TS, opts)).toEqual(f.map((e) => ({ ts: e.ts, source: e.source })))
  }, 60_000)
})
