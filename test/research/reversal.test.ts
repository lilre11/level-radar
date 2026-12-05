import { describe, expect, it } from 'vitest'
import { checkLookahead } from '../../scripts/research/backtest.ts'
import { HOUR_MS, buildPanel } from '../../scripts/research/data.ts'
import type { Bar } from '../../scripts/research/data.ts'
import { makeRng } from '../../scripts/research/stats.ts'
import type { Rng } from '../../scripts/research/stats.ts'
import { reversal, reversalPositions } from '../../scripts/research/strategies/reversal.ts'

const D0 = Date.UTC(2021, 0, 1)
const A = 'AAA-USDT-SWAP'
const B = 'BBB-USDT-SWAP'
const C = 'CCC-USDT-SWAP'

function barsFromReturns(rets: number[], start: number, skip = 0): Bar[] {
  const out: Bar[] = []
  let p = 100
  for (let i = 0; i < rets.length; i++) {
    p *= Math.exp(rets[i])
    if (i >= skip) out.push({ ts: start + i * HOUR_MS, o: p, h: p, l: p, c: p, vol: 1 })
  }
  return out
}

function gauss(rng: Rng): number {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng())
}

describe('S4 dönüş stratejisi', () => {
  it('kırpma değişmezliği: t mumundaki pozisyon sonraki mumlar silinince değişmez (ön kayıt pencereleriyle)', () => {
    const rng = makeRng(42)
    // Ağır kuyruklu getiriler: Z=3 sinyalleri sık gelir. C sembolü geç başlar (aktif kol sayısı değişir).
    const make = (): number[] => Array.from({ length: 2600 }, () => 0.01 * gauss(rng) * (rng() < 0.02 ? 6 : 1))
    const panel = buildPanel(
      { [A]: barsFromReturns(make(), D0), [B]: barsFromReturns(make(), D0), [C]: barsFromReturns(make(), D0, 900) },
      '1h',
    )
    for (const v of reversal.variants()) {
      const full = reversal.positions(panel, v.params)
      // Anlamsız geçmemesi için pozisyon gerçekten açılmış olmalı.
      expect(Object.values(full).some((p) => p.some((x) => x !== 0))).toBe(true)
      const cuts = [760, 900, 1300, 1301, 1802, 2111, 2599]
      expect(checkLookahead(reversal, panel, v.params, cuts)).toEqual([])
    }
  })

  it('elle hesap: küçük seride yön, boyut, tutma süresi, açıkken sinyal yok sayma, 1/N_aktif', () => {
    // 120 saatlik seri. Taban getiri: tek i için +0.01, çift i için -0.01 (i = mum indisi, r_0 yok).
    // Pencereler küçültüldü: saatlik 4 getiri, günlük 2 getiri.
    const win = { hourly: 4, dailyDays: 2 }
    const r: number[] = Array.from({ length: 120 }, (_, i) => (i === 0 ? 0 : i % 2 === 1 ? 0.01 : -0.01))
    r[30] = 0.02 // gün 1 getirisi: r_24..r_47 toplamı 0 yerine +0.03 (gün 2 getirisi 0) -> günlük getiriler [0.03, 0]
    r[80] = -0.04 // z = -0.04 / std(-0.01,+0.01,-0.01,+0.01) = -0.04 / 0.011547 = -3.464
    r[82] = 0.1 // z = 0.10 / std(-0.01,+0.01,-0.04,+0.01) = 0.10 / 0.023629 = +4.232
    const bars = barsFromReturns(r, D0)
    // Günlük sigma = std([0.03, 0]) * sqrt(365) = 0.03/sqrt(2) * sqrt(365); w = 0.4 / sigma (< 1).
    const w = 0.4 / ((0.03 / Math.SQRT2) * Math.sqrt(365))
    expect(w).toBeGreaterThan(0.9)
    expect(w).toBeLessThan(1)

    const one = buildPanel({ [A]: bars }, '1h')
    // Z=3, H=4: 80. mumda long; 82'deki short sinyali pozisyon açıkken gelir -> yok sayılır; 84 çıkış mumu, düz.
    let p = reversalPositions(one, 3, 4, win)[A]
    p.forEach((v, i) => {
      const want = i >= 80 && i <= 83 ? w : 0
      expect(v).toBeCloseTo(want, 12)
    })
    // Z=4: 80 tetiklemez (|z| = 3.46); 82'de short, 82..85 tutulur.
    p = reversalPositions(one, 4, 4, win)[A]
    p.forEach((v, i) => {
      const want = i >= 82 && i <= 85 ? -w : 0
      expect(v).toBeCloseTo(want, 12)
    })

    // B aynı seri (80'deki şok ve 82'deki şok olmadan): iki kol aktif -> ağırlık 1/2.
    const rb = r.slice()
    rb[80] = -0.01
    rb[82] = -0.01
    const two = buildPanel({ [A]: bars, [B]: barsFromReturns(rb, D0) }, '1h')
    const q = reversalPositions(two, 3, 4, win)
    q[A].forEach((v, i) => expect(v).toBeCloseTo(i >= 80 && i <= 83 ? w / 2 : 0, 12))
    expect(q[B].every((v) => v === 0)).toBe(true)
    // H = 2: 82 çıkış mumudur, orada gelen short sinyali de yok sayılır (S2 ile aynı kural).
    const h2 = reversalPositions(one, 3, 2, win)[A]
    h2.forEach((v, i) => expect(v).toBeCloseTo(i === 80 || i === 81 ? w : 0, 12))
    // H = 1: 81 çıkış mumu; 82 çıkış mumu değil, düz -> short sinyali alınır.
    const h1 = reversalPositions(one, 3, 1, win)[A]
    h1.forEach((v, i) => expect(v).toBeCloseTo(i === 80 ? w : i === 82 ? -w : 0, 12))
  })

  it('ızgara: Z {3,4} x H {4,12,24} = 6 varyant', () => {
    expect(reversal.variants().map((v) => v.id)).toEqual(['z3-h4', 'z3-h12', 'z3-h24', 'z4-h4', 'z4-h12', 'z4-h24'])
  })
})
