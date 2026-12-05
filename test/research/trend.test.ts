import { describe, expect, it } from 'vitest'
import { checkLookahead } from '../../scripts/research/backtest.ts'
import { DAY_MS, buildPanel, truncatePanel } from '../../scripts/research/data.ts'
import type { Bar, Panel, ResearchTf } from '../../scripts/research/data.ts'
import { makeRng } from '../../scripts/research/stats.ts'
import type { Rng } from '../../scripts/research/stats.ts'
import { s1_1d, s1_4h, trendPositions } from '../../scripts/research/strategies/trend.ts'

const A = 'AAA-USDT-SWAP'
const B = 'BBB-USDT-SWAP'
const MONDAY = Date.UTC(2021, 0, 4) // pazartesi 00:00 UTC

function gauss(rng: Rng): number {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng())
}

/** Kapanış dizisinden mum üretir (o=c, h=l=c). */
function flatBars(closes: number[], start: number, step: number): Bar[] {
  return closes.map((c, i) => ({ ts: start + i * step, o: c, h: c, l: c, c, vol: 1 }))
}

/** Rastgele yürüyüş mumları (gerçek high/low aralığıyla). */
function walkBars(n: number, start: number, step: number, rng: Rng, drift = 0): Bar[] {
  const out: Bar[] = []
  let price = 100
  const sd = 0.02 * Math.sqrt(step / DAY_MS)
  for (let i = 0; i < n; i++) {
    const o = price
    price *= Math.exp(drift + sd * gauss(rng))
    out.push({ ts: start + i * step, o, h: Math.max(o, price) * 1.002, l: Math.min(o, price) * 0.998, c: price, vol: 1 })
  }
  return out
}

describe('S1 trend: kırpma değişmezliği', () => {
  const cases: { strategy: typeof s1_1d; tf: ResearchTf; n: number; step: number }[] = [
    { strategy: s1_1d, tf: '1d', n: 700, step: DAY_MS },
    { strategy: s1_4h, tf: '4h', n: 1500, step: DAY_MS / 6 },
  ]
  for (const { strategy, tf, n, step } of cases) {
    it(`${strategy.name}: t sonrası mumlar silinince 0..t pozisyonları değişmez`, () => {
      const rng = makeRng(7)
      // B sembolü geç başlar (öncesi NaN): aktif kol sayısı değişir, yine de değişmez olmalı.
      const late = Math.floor(n / 3)
      const panel = buildPanel({ [A]: walkBars(n, MONDAY, step, rng, 0.0005), [B]: walkBars(n - late, MONDAY + late * step, step, rng, -0.0005) }, tf)
      const cuts = [10, 150, 400, Math.floor(n * 0.6), n - 40, n - 1]
      for (const v of strategy.variants()) {
        const full = strategy.positions(panel, v.params)
        let nonzero = 0
        for (const s of panel.symbols) for (const x of full[s]) if (x !== 0) nonzero++
        expect(nonzero, `${v.id} hiç pozisyon almadı`).toBeGreaterThan(0)
        for (const k of cuts) {
          const part = strategy.positions(truncatePanel(panel, k), v.params)
          for (const s of panel.symbols) {
            for (let i = 0; i <= k; i++) expect(Object.is(part[s][i], full[s][i]), `${v.id} ${s} kesim=${k} i=${i}`).toBe(true)
          }
        }
        expect(checkLookahead(strategy, panel, v.params, cuts)).toEqual([])
        // Brüt toplam hiçbir mumda 1'i aşmaz.
        for (let i = 0; i < panel.ts.length; i++) {
          const g = panel.symbols.reduce((a, s) => a + Math.abs(full[s][i]), 0)
          expect(g).toBeLessThanOrEqual(1 + 1e-9)
        }
      }
    })
  }
})

describe('S1 trend: elle doğrulanmış pozisyonlar', () => {
  const sigmaAlt = Math.sqrt(0.075 / 29) * Math.sqrt(365) // ±0.05 değişen 30 getiri: Σr² = 30×0.0025, ort = 0

  it('TS-3: pazar kapanışında karar, σ̂ ile ölçekli w, hafta içi sabit', () => {
    // Gün 0 = pazartesi. r_j = +0.05 (j tek), -0.05 (j çift). σ̂ ilk kez j=30'da var; ilk pazar j=34.
    const closes = [100]
    for (let j = 1; j <= 45; j++) closes.push(closes[j - 1] * Math.exp(j % 2 === 1 ? 0.05 : -0.05))
    const panel = buildPanel({ [A]: flatBars(closes, MONDAY, DAY_MS) }, '1d')
    const pos = trendPositions(panel, { kind: 'TS', lookback: 3 })[A]
    const w = 0.4 / sigmaAlt
    expect(w).toBeGreaterThan(0.41)
    expect(w).toBeLessThan(0.42)
    for (let j = 0; j <= 33; j++) expect(pos[j]).toBe(0)
    // j=34 (pazar): r32+r33+r34 = -0.05+0.05-0.05 < 0 → short. Tek kol → bölen 1.
    for (let j = 34; j <= 40; j++) expect(pos[j]).toBeCloseTo(-w, 9)
    // j=41 (pazar): r39+r40+r41 = +0.05-0.05+0.05 > 0 → long.
    for (let j = 41; j <= 45; j++) expect(pos[j]).toBeCloseTo(w, 9)
  })

  it('DC-3: breakout girişi, ⌊N/2⌋ mumluk çıkış, ters girişte yön ve w yenilenir', () => {
    // 0..30 çok dar salınım (σ̂ küçük → w=1), sonra kırılımlar.
    const closes: number[] = []
    for (let j = 0; j <= 30; j++) closes.push(100 + 0.1 * (j % 2))
    closes.push(110) // 31: > önceki 3 high (en çok 100.1) → long
    closes.push(110) // 32: 110 < önceki 1 low (110)? hayır → long sürer
    closes.push(109) // 33: 109 < 110 → çıkış (düz)
    closes.push(80) //  34: 80 < önceki 3 low'un en küçüğü (109) → short, w σ̂'dan
    closes.push(80) //  35: 80 > önceki 1 high (80)? hayır → short sürer
    closes.push(81) //  36: 81 > 80 → short çıkışı (düz); 81 > önceki 3 high? (80,80,109 → 109) hayır
    const panel = buildPanel({ [A]: flatBars(closes, MONDAY, DAY_MS) }, '1d')
    const pos = trendPositions(panel, { kind: 'DC', n: 3 })[A]
    for (let j = 0; j <= 30; j++) expect(pos[j]).toBe(0)
    // j=31: σ̂ = std(2..31 getirileri)×√365; atlama 0.0943 → σ̂ ≈ 0.34 → w = 1.
    expect(pos[31]).toBe(1)
    expect(pos[32]).toBe(1)
    expect(pos[33]).toBe(0)
    // j=34: w = 0.4/σ̂, σ̂ günlük getirilerin (j=5..34) örnek std'si × √365.
    const r: number[] = []
    for (let j = 5; j <= 34; j++) r.push(Math.log(closes[j] / closes[j - 1]))
    const m = r.reduce((a, b) => a + b, 0) / 30
    const sig = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / 29) * Math.sqrt(365)
    expect(sig).toBeGreaterThan(0.4) // w < 1 olmalı
    expect(pos[34]).toBeCloseTo(-0.4 / sig, 9)
    expect(pos[35]).toBeCloseTo(-0.4 / sig, 9)
    expect(pos[36]).toBe(0)
  })

  it('MA-2-4: kesişimde yön değişir; ısınmadan önce düz; iki kolda pozisyon yarıya bölünür', () => {
    const closes: number[] = []
    for (let j = 0; j <= 30; j++) closes.push(100 + 0.1 * (j % 2))
    for (let j = 31; j <= 37; j++) closes.push(100 + (j - 30) * 2) // yükseliş
    for (let j = 38; j <= 45; j++) closes.push(114 - (j - 37) * 4) // sert düşüş
    const panel = buildPanel({ [A]: flatBars(closes, MONDAY, DAY_MS), [B]: flatBars(closes, MONDAY, DAY_MS) }, '1d')
    const pos = trendPositions(panel, { kind: 'MA', fast: 2, slow: 4 })
    // σ̂ ilk kez j=30'da var → ondan önce düz.
    for (let j = 0; j < 30; j++) expect(pos[A][j]).toBe(0)
    // Yükselişte (j=33..37) hızlı > yavaş → long, her biri 1/2 × w(=1).
    expect(pos[A][34]).toBe(0.5)
    expect(pos[B][34]).toBe(0.5)
    // Düşüşün sonunda hızlı < yavaş → short.
    expect(pos[A][45]).toBeLessThan(0)
    expect(pos[A][45]).toBeGreaterThanOrEqual(-0.5)
  })
})
