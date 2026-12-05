import { describe, expect, it } from 'vitest'
import { checkLookahead } from '../../scripts/research/backtest.ts'
import { DAY_MS, HOUR_MS, buildPanel, resample } from '../../scripts/research/data.ts'
import type { Bar, Panel, ResearchTf } from '../../scripts/research/data.ts'
import { makeRng } from '../../scripts/research/stats.ts'
import { breakoutPositions, dailySigma } from '../../scripts/research/strategies/breakout.ts'

const BTC = 'BTC-USDT-SWAP'
const D0 = Date.UTC(2021, 0, 1)

function bars(closes: number[], start = D0): Bar[] {
  return closes.map((c, i) => ({ ts: start + i * HOUR_MS, o: c, h: c, l: c, c, vol: 1 }))
}

function panelOf(closes: number[], tf: ResearchTf = '1h'): Panel {
  return buildPanel({ [BTC]: resample(bars(closes), tf) }, tf)
}

// Elle kurulan seri (1H): 0..799 gürültülü (100 ± 1, BBW 0.04), 800+ sessiz (100 ± 0.1, BBW 0.004).
// Tek sıkışık pencere j >= 819 için pct(j) = (j-818)/500*100 (aynı BBW'li eşit sayılar), yani j<=868'de pct <= 10.
function quietSeries(n: number, jumpAt: number, jumpTo: number, jumpDown = false): number[] {
  const c = Array.from({ length: n }, (_, i) => {
    const amp = i < 800 ? 1 : 0.1
    return 100 + (i % 2 === 1 ? amp : -amp)
  })
  c[jumpAt] = jumpTo
  for (let i = jumpAt + 1; i < n; i++) c[i] = jumpTo + (i % 2 === 1 ? 0.1 : -0.1)
  return jumpDown ? c.map((v) => 200 - v) : c
}

describe('S2 kırılım: elle kontrol', () => {
  it('dailySigma: 100/110 dönüşümlü günlük kapanış -> L·√(30/29)·√365', () => {
    const closes: number[] = []
    for (let d = 0; d < 32; d++) for (let h = 0; h < 24; h++) closes.push(d % 2 === 0 ? 100 : 110)
    const p = panelOf(closes)
    const L = Math.log(1.1)
    const want = L * Math.sqrt(30 / 29) * Math.sqrt(365)
    const m = dailySigma(p.ts, p.c[BTC], p.tfMs)
    const d0 = D0 / DAY_MS
    expect(m.has(d0 + 29)).toBe(false) // 31 kapanış yok
    expect(m.get(d0 + 30)).toBeCloseTo(want, 12)
    expect(m.get(d0 + 31)).toBeCloseTo(want, 12)
    // w = min(1, 0.4/σ̂) = 0.4/(L·√(30/29)·√365) ≈ 0.216
    expect(0.4 / want).toBeCloseTo(0.2160, 3)
  })

  it('800 mumda sessiz dönem, 840 mumunda kapanış 101 > üst bant (100.530): giriş, 48 saat sonra çıkış (w=1, N=1)', () => {
    // Elle: 821..839 penceresi (19 sessiz + 101): ort 100.055, pop. std 0.23764, üst bant 100.530 < 101.
    // 834..839'da pct = 3.2..4.2 <= 10: kurulu. Günlük kapanışlar sabit 101 -> σ̂ = 0 -> w = 1.
    const p = panelOf(quietSeries(900, 840, 101))
    const pos = breakoutPositions(p, { p: 10, h: 48 })[BTC]
    expect(pos.slice(0, 840).every((v) => v === 0)).toBe(true)
    // t=840 sinyal kapanışı; 841..888 arası 48 mum tutulur (hedef pozisyon 840..887), 888'de çıkış kararı.
    for (let i = 840; i <= 887; i++) expect(pos[i]).toBe(1)
    for (let i = 888; i < 900; i++) expect(pos[i]).toBe(0)
  })

  it('kısa yön simetrik: aşağı kırılım -1', () => {
    const p = panelOf(quietSeries(900, 840, 101, true))
    const pos = breakoutPositions(p, { p: 10, h: 48 })[BTC]
    expect(pos[839]).toBe(0)
    expect(pos[840]).toBe(-1)
    expect(pos[887]).toBe(-1)
    expect(pos[888]).toBe(0)
  })

  it('kurulu penceresi: 880 kırılımında pct(874..879) = 11.2..12.2 -> p=10 düz, p=20 uzun', () => {
    const p = panelOf(quietSeries(960, 880, 101))
    expect(breakoutPositions(p, { p: 10, h: 48 })[BTC].every((v) => v === 0)).toBe(true)
    const pos20 = breakoutPositions(p, { p: 20, h: 48 })[BTC]
    expect(pos20[879]).toBe(0)
    expect(pos20[880]).toBe(1)
  })

  it('stop: kapanış dolum ∓ 2×ATR aşılınca çıkış kararı o mumun kapanışında', () => {
    const c = quietSeries(900, 840, 101)
    c[850] = 95 // dolum ≈ 101.1, 2×ATR << 6
    const pos = breakoutPositions(panelOf(c), { p: 10, h: 120 })[BTC]
    expect(pos[849]).toBe(1)
    expect(pos[850]).toBe(0)
    // Pozisyon açıkken gelen sinyal yok sayılır; çıkış mumunda yeni giriş yok.
    expect(pos[851]).toBe(0)
  })
})

describe('S2 kırılım: kırpma değişmezliği', () => {
  // Gürültü genliği yavaşça dalgalanır: sıkışma + kırılım üretir. İkinci sembol geç başlar (N_aktif değişir).
  function noisyPanel(tf: ResearchTf): Panel {
    const rng = makeRng(7)
    const gauss = (): number => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng())
    const n = 3600
    const mk = (offset: number): Bar[] => {
      let price = 100
      return Array.from({ length: n }, (_, i) => {
        const vol = 0.0005 + 0.006 * (1 + Math.sin(i / 90 + offset)) / 2
        const o = price
        price *= 1 + vol * gauss()
        return { ts: D0 + i * HOUR_MS, o, h: Math.max(o, price) * 1.0005, l: Math.min(o, price) * 0.9995, c: price, vol: 1 }
      })
    }
    const late = mk(2).slice(1200)
    return buildPanel({ [BTC]: resample(mk(0), tf), 'ETH-USDT-SWAP': resample(late, tf) }, tf)
  }

  for (const tf of ['1h', '4h'] as const) {
    it(`${tf}: t'den sonraki mumlar kaldırılınca 0..t pozisyonları değişmez, pozisyon üretir`, () => {
      const panel = noisyPanel(tf)
      const strat = { name: 'x', tf, symbols: panel.symbols, warmupDays: 0, variants: () => [], positions: breakoutPositions }
      const params = { p: 20, h: 48 }
      const n = panel.ts.length
      const cuts = [600, 700, Math.floor(n / 3), Math.floor(n / 2), n - 50, n - 1].filter((k) => k < n)
      expect(checkLookahead(strat, panel, params, cuts)).toEqual([])
      const pos = breakoutPositions(panel, params)
      const nonzero = panel.symbols.reduce((a, s) => a + pos[s].filter((v) => v !== 0).length, 0)
      expect(nonzero).toBeGreaterThan(0)
      const gross = panel.ts.map((_, i) => panel.symbols.reduce((a, s) => a + Math.abs(pos[s][i]), 0))
      expect(Math.max(...gross)).toBeLessThanOrEqual(1 + 1e-9)
    })
  }
})
