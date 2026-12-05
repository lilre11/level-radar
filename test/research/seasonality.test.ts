import { describe, expect, it } from 'vitest'
import { checkLookahead } from '../../scripts/research/backtest.ts'
import { DAY_MS, HOUR_MS, buildPanel, resample, truncatePanel } from '../../scripts/research/data.ts'
import type { Bar, Panel } from '../../scripts/research/data.ts'
import { simulate } from '../../scripts/research/pnl.ts'
import { makeRng } from '../../scripts/research/stats.ts'
import { seasonalityD, seasonalityH } from '../../scripts/research/strategies/seasonality.ts'

const A = 'BTC-USDT-SWAP'
const B = 'ETH-USDT-SWAP'
const START = Date.UTC(2020, 0, 1)
const B_START = Date.UTC(2020, 2, 1)
const END = Date.UTC(2020, 8, 1)
const HOURS = (END - START) / HOUR_MS

/** 10. saat ve 11. saat yukarı, 15. saat aşağı eğilimli (gürültü ±0.8%) tohumlu rastgele yürüyüş. */
function series(from: number, seed: number): Bar[] {
  const rng = makeRng(seed)
  const out: Bar[] = []
  let c = 100
  for (let ts = from; ts < END; ts += HOUR_MS) {
    const hr = Math.floor(ts / HOUR_MS) % 24
    const drift = hr === 10 || hr === 11 ? 0.003 : hr === 15 ? -0.003 : 0
    const o = c
    c = c * (1 + drift + (rng() - 0.5) * 0.028)
    out.push({ ts, o, h: Math.max(o, c), l: Math.min(o, c), c, vol: 1 })
  }
  return out
}

function panelH(): Panel {
  return buildPanel({ [A]: series(START, 1), [B]: series(B_START, 2) }, '1h')
}

function panelD(): Panel {
  return buildPanel({ [A]: resample(series(START, 1), '1d'), [B]: resample(series(B_START, 2), '1d') }, '1d')
}

const idxOf = (p: Panel, ts: number): number => p.ts.indexOf(ts)

/** Bağımsız σ̂: t gününe kadar (dahil) son 31 günlük 23:00 mumu kapanışından. */
function sigmaAt(p: Panel, sym: string, lastDay: number): number {
  const cl: number[] = []
  for (let d = lastDay - 30; d <= lastDay; d++) cl.push(p.c[sym][idxOf(p, d * DAY_MS + 23 * HOUR_MS)])
  const lr = cl.slice(1).map((c, j) => Math.log(c / cl[j]))
  const m = lr.reduce((a, b) => a + b, 0) / lr.length
  return Math.sqrt(lr.reduce((a, b) => a + (b - m) ** 2, 0) / (lr.length - 1)) * Math.sqrt(365)
}

describe('S3 mevsimsellik', () => {
  const p = panelH()
  const LS = { kind: 'H', short: true }
  const pos = seasonalityH.positions(p, LS)

  it('elle hesap: 2020-07-02 09:00 kapanışında 10:00 için long, 14:00 kapanışında 15:00 için short, w/N', () => {
    const day = Date.UTC(2020, 6, 2) / DAY_MS
    const lastDay = day - 1 // 2 Temmuz'da son kapanmış gün 1 Temmuz
    const w = (s: string): number => Math.min(1, 0.4 / sigmaAt(p, s, lastDay))
    // Her iki kol da aktif (B Mart'ta başladı), N = 2.
    const iLong = idxOf(p, day * DAY_MS + 9 * HOUR_MS)
    const iShort = idxOf(p, day * DAY_MS + 14 * HOUR_MS)
    expect(w(A)).toBeLessThan(1) // gerçekten ölçekleniyor
    expect(pos[A][iLong]).toBeCloseTo(w(A) / 2, 12)
    expect(pos[B][iLong]).toBeCloseTo(w(B) / 2, 12)
    expect(pos[A][iShort]).toBeCloseTo(-w(A) / 2, 12)
    // 11:00 de seçili: bitişik saat aynı ağırlıkla taşınır (tek işlem, ek maliyet yok).
    expect(pos[A][iLong + 1]).toBe(pos[A][iLong])
    // Seçilmeyen saat düz.
    expect(pos[A][idxOf(p, day * DAY_MS + 3 * HOUR_MS)]).toBe(0)
    // Motor: i. mumun kapanışındaki hedef (i+1). mumda tutulur.
    const sim = simulate(p, pos, { delay: 0, from: START, to: END })
    expect(sim.held[A][iLong + 1]).toBeCloseTo(w(A) / 2, 12)
  })

  it('ilk 6 ayda (Temmuz 2020 öncesi) hiç pozisyon yok', () => {
    const cut = idxOf(p, Date.UTC(2020, 6, 1) - HOUR_MS)
    for (const s of [A, B]) expect(pos[s].slice(0, cut + 1).every((v) => v === 0)).toBe(true)
    expect(pos[A].slice(cut).some((v) => v !== 0)).toBe(true)
  })

  it('yalnız-long varyantta short yok; brüt toplam <= 1', () => {
    const L = seasonalityH.positions(p, { kind: 'H', short: false })
    expect(L[A].every((v) => v >= 0)).toBe(true)
    for (let i = 0; i < p.ts.length; i++) expect(Math.abs(pos[A][i]) + Math.abs(pos[B][i])).toBeLessThanOrEqual(1 + 1e-9)
  })

  it('kırpma değişmezliği: ay sınırları ve geç başlayan kolun aktifleşmesi civarındaki kesimlerde pozisyonlar aynı (H)', () => {
    const cuts = [2000, 4000, idxOf(p, Date.UTC(2020, 6, 1)) - 1, idxOf(p, Date.UTC(2020, 6, 1)), idxOf(p, Date.UTC(2020, 6, 15)), idxOf(p, Date.UTC(2020, 7, 1)) - 1, HOURS - 2]
    expect(checkLookahead(seasonalityH, p, LS, cuts)).toEqual([])
    expect(checkLookahead(seasonalityH, p, { kind: 'H', short: false }, cuts)).toEqual([])
    // Açık biçim: t sonrası mumlar silinince t'ye kadarki pozisyonlar bit bit aynı.
    const t = idxOf(p, Date.UTC(2020, 6, 20) + 9 * HOUR_MS)
    const part = seasonalityH.positions(truncatePanel(p, t), LS)
    for (const s of [A, B]) expect(part[s]).toEqual(pos[s].slice(0, t + 1))
  })

  it('kırpma değişmezliği (D, 1d panel)', () => {
    const d = panelD()
    const i = idxOf(d, Date.UTC(2020, 6, 1))
    const cuts = [100, i - 1, i, i + 20, d.ts.length - 2]
    for (const short of [true, false]) expect(checkLookahead(seasonalityD, d, { kind: 'D', short }, cuts)).toEqual([])
    const posD = seasonalityD.positions(d, { kind: 'D', short: true })
    expect(posD[A].some((v) => v > 0)).toBe(true)
    expect(posD[A].some((v) => v < 0)).toBe(true)
  })
})
