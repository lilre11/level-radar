import { describe, expect, it } from 'vitest'
import { checkLookahead } from '../../scripts/research/backtest.ts'
import { DAY_MS, HOUR_MS, buildPanel } from '../../scripts/research/data.ts'
import type { Bar, Panel, ResearchTf } from '../../scripts/research/data.ts'
import { makeRng } from '../../scripts/research/stats.ts'
import { ethbtcM, ethbtcR } from '../../scripts/research/strategies/ethbtc.ts'

const BTC = 'BTC-USDT-SWAP'
const ETH = 'ETH-USDT-SWAP'
const D0 = Date.UTC(2021, 0, 1)

function mk(closes: number[], start: number, step: number): Bar[] {
  return closes.map((c, i) => ({ ts: start + i * step, o: c, h: c, l: c, c, vol: 1 }))
}

function panelOf(eth: number[], btc: number[], tf: ResearchTf, step: number): Panel {
  return buildPanel({ [BTC]: mk(btc, D0, step), [ETH]: mk(eth, D0, step) }, tf)
}

describe('S5 ETH/BTC', () => {
  it('elle hesaplanmış pozisyon: BTC sabit, x = ln(ETH) 0/0.03 sırayla değişir (M-20)', () => {
    // x_i = 0.03 (i tek), 0 (i çift). i=30'da 30 günlük Δx: 15 adet +0.03, 15 adet -0.03 → örneklem std = 0.03·√(30/29).
    const x = Array.from({ length: 40 }, (_, i) => (i % 2 === 1 ? 0.03 : 0))
    const panel = panelOf(x.map(Math.exp), x.map(() => 1), '1d', DAY_MS)
    const pos = ethbtcM.positions(panel, { kind: 'M', n: 20 })
    const leg = 0.5 * (0.4 / (0.03 * Math.sqrt(30 / 29) * Math.sqrt(365))) // ≈ 0.3431 (w < 1, LEG_SCALE 0.5)
    // Isınma: σ̂ için 31 kapanış gerekir → i < 30 düz.
    for (let i = 0; i < 30; i++) {
      expect(pos[ETH][i]).toBe(0)
      expect(pos[BTC][i]).toBe(0)
    }
    // i=30 (çift): x=0 < SMA_20=0.015 → short ETH / long BTC.
    expect(pos[ETH][30]).toBeCloseTo(-leg, 12)
    expect(pos[BTC][30]).toBeCloseTo(leg, 12)
    // i=31 (tek): x=0.03 > 0.015 → long ETH / short BTC; yön değişince w yeniden sabitlenir (σ̂ aynı).
    expect(pos[ETH][31]).toBeCloseTo(leg, 12)
    expect(pos[BTC][31]).toBeCloseTo(-leg, 12)
    expect(leg).toBeGreaterThan(0.34)
    expect(leg).toBeLessThan(0.35)
  })

  it('R-60: z ≤ -2 girişi ve |z| ≤ 0.5 çıkışı (elle kurulmuş seri)', () => {
    // 4H mumlar, 40 gün (240 mum). x küçük deterministik salınım; 200. mumda x = -0.2 (z << -2), 201'de salınıma döner.
    const n = 240
    const x = Array.from({ length: n }, (_, i) => 0.01 * Math.sin(i * 1.3))
    x[200] = -0.2
    const panel = panelOf(x.map(Math.exp), x.map(() => 1), '4h', 4 * HOUR_MS)
    const pos = ethbtcR.positions(panel, { kind: 'R', n: 60 })
    expect(pos[ETH][199]).toBe(0)
    expect(pos[ETH][200]).toBeGreaterThan(0) // yayılım long: long ETH / short BTC
    expect(pos[BTC][200]).toBe(-pos[ETH][200])
    // 201: pencerede -0.2 aykırısı var (ort ≈ -0.0034, std ≈ 0.026) ve x ≈ 0.0037 → z ≈ 0.27 ≤ 0.5 → düz.
    expect(pos[ETH][201]).toBe(0)
    expect(pos[BTC][201]).toBe(0)
  })

  it('kırpma değişmezliği: her kesim noktasında pozisyonlar değişmez (M ve R)', () => {
    const rng = makeRng(7)
    const walk = (len: number, vol: number): number[] => {
      let v = 0
      return Array.from({ length: len }, () => {
        v = 0.9 * v + vol * (rng() - 0.5) // ortalamaya dönen ratio → hem M hem R işlem açar
        return v
      })
    }
    const day = walk(260, 0.08)
    const panelD = panelOf(day.map((v) => Math.exp(v)), day.map(() => 1), '1d', DAY_MS)
    for (const n of [20, 50]) {
      const params = { kind: 'M', n }
      const pos = ethbtcM.positions(panelD, params)
      expect(pos[ETH].some((v) => v !== 0)).toBe(true)
      const cuts = panelD.ts.map((_, i) => i)
      expect(checkLookahead(ethbtcM, panelD, params, cuts)).toEqual([])
    }
    const h4 = walk(900, 0.03)
    const panelH = panelOf(h4.map((v) => Math.exp(v)), h4.map(() => 1), '4h', 4 * HOUR_MS)
    for (const n of [60, 180]) {
      const params = { kind: 'R', n }
      const pos = ethbtcR.positions(panelH, params)
      expect(pos[ETH].some((v) => v !== 0)).toBe(true)
      const cuts = panelH.ts.map((_, i) => i)
      expect(checkLookahead(ethbtcR, panelH, params, cuts)).toEqual([])
    }
  })
})
