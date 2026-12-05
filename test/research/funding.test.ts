import { describe, expect, it } from 'vitest'
import { checkLookahead } from '../../scripts/research/backtest.ts'
import { DAY_MS, buildPanel, truncatePanel } from '../../scripts/research/data.ts'
import type { Bar, FundingEvent, Panel } from '../../scripts/research/data.ts'
import { makeRng } from '../../scripts/research/stats.ts'
import type { Rng } from '../../scripts/research/stats.ts'
import { fundingFilterPositions, s7Funding, slotCoverage } from '../../scripts/research/strategies/funding.ts'
import { trendPositions } from '../../scripts/research/strategies/trend.ts'

const A = 'AAA-USDT-SWAP'
const B = 'BBB-USDT-SWAP'
const MONDAY = Date.UTC(2021, 0, 4) // pazartesi 00:00 UTC, 2021'de
const SLOT = 8 * 3_600_000

function gauss(rng: Rng): number {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng())
}

function flatBars(closes: number[], start: number): Bar[] {
  return closes.map((c, i) => ({ ts: start + i * DAY_MS, o: c, h: c, l: c, c, vol: 1 }))
}

function walkBars(n: number, start: number, rng: Rng, drift: number): Bar[] {
  const out: Bar[] = []
  let price = 100
  for (let i = 0; i < n; i++) {
    const o = price
    price *= Math.exp(drift + 0.02 * gauss(rng))
    out.push({ ts: start + i * DAY_MS, o, h: Math.max(o, price) * 1.002, l: Math.min(o, price) * 0.998, c: price, vol: 1 })
  }
  return out
}

/** [from, from + days) boyunca günde 3 olay (00/08/16 UTC); oran = rate(ts). */
function events(from: number, days: number, rate: (ts: number) => number): FundingEvent[] {
  const out: FundingEvent[] = []
  for (let k = 0; k < days * 3; k++) out.push({ ts: from + k * SLOT, rate: rate(from + k * SLOT) })
  return out
}

const VARIANT_PARAMS = s7Funding.variants().map((v) => ({ id: v.id, params: v.params }))

describe('S7 funding: kırpma değişmezliği', () => {
  const n = 700
  const rng = makeRng(11)
  const panel = buildPanel({ [A]: walkBars(n, MONDAY, rng, 0.0006), [B]: walkBars(n - 100, MONDAY + 100 * DAY_MS, rng, -0.0004) }, '1d')
  // Eşiklerin iki yanına düşen, gürültülü funding (yaklaşık ±0.0006 aralığı).
  const frng = makeRng(5)
  const fund: Record<string, FundingEvent[]> = { [A]: events(MONDAY - 30 * DAY_MS, n + 60, () => 0.0008 * gauss(frng)), [B]: events(MONDAY - 30 * DAY_MS, n + 60, () => 0.0008 * gauss(frng)) }

  for (const { id, params } of VARIANT_PARAMS) {
    it(`${id}: t sonrası mumlar ve funding olayları silinince / bozulunca 0..t pozisyonları değişmez`, () => {
      const full = fundingFilterPositions(panel, params, fund)
      let nonzero = 0
      for (const s of panel.symbols) for (const v of full[s]) if (v !== 0) nonzero++
      expect(nonzero, `${id} hiç pozisyon almadı`).toBeGreaterThan(0)
      // Filtre gerçekten bir şey değiştiriyor (tabandan farklı).
      const base = trendPositions(panel, params)
      expect(panel.symbols.some((s) => full[s].some((v, i) => v !== base[s][i])), `${id} tabanla aynı`).toBe(true)

      for (const k of [40, 150, 300, 450, n - 120, n - 1]) {
        const closeK = panel.ts[k] + panel.tfMs
        const cut = truncatePanel(panel, k)
        const futureZapped: Record<string, FundingEvent[]> = {}
        const futureDropped: Record<string, FundingEvent[]> = {}
        for (const s of panel.symbols) {
          futureZapped[s] = fund[s].map((e) => (e.ts > closeK ? { ts: e.ts, rate: 0.05 } : e))
          futureDropped[s] = fund[s].filter((e) => e.ts <= closeK)
        }
        const a = fundingFilterPositions(cut, params, futureZapped)
        const b = fundingFilterPositions(cut, params, futureDropped)
        for (const s of panel.symbols) {
          for (let i = 0; i <= k; i++) {
            expect(Object.is(a[s][i], full[s][i]), `${id} ${s} kesim=${k} i=${i} (bozuk gelecek funding)`).toBe(true)
            expect(Object.is(b[s][i], full[s][i]), `${id} ${s} kesim=${k} i=${i} (kırpık funding)`).toBe(true)
          }
        }
      }
      // Panel kırpma denetimi (backtester'ın kullandığı) de temiz.
      const strat = { ...s7Funding, positions: (p: Panel, pr: typeof params) => fundingFilterPositions(p, pr, fund) }
      expect(checkLookahead(strat, panel, params, [10, 200, 400, n - 1])).toEqual([])
    })
  }
})

describe('S7 funding: çapa ve 2020', () => {
  it('X = +∞ iken S7 pozisyonları S1 tabanıyla birebir aynı (2021 başlangıçlı panel)', () => {
    const rng = makeRng(3)
    const panel = buildPanel({ [A]: walkBars(500, MONDAY, rng, 0.0005), [B]: walkBars(400, MONDAY + 60 * DAY_MS, rng, -0.0005) }, '1d')
    const fund = { [A]: events(MONDAY - 30 * DAY_MS, 600, () => 0.0001), [B]: events(MONDAY - 30 * DAY_MS, 600, () => 0.0001) }
    for (const { params } of VARIANT_PARAMS) {
      const s7 = fundingFilterPositions(panel, { ...params, x: Infinity }, fund)
      const base = trendPositions(panel, params)
      for (const s of panel.symbols) for (let i = 0; i < panel.ts.length; i++) expect(Object.is(s7[s][i], base[s][i])).toBe(true)
    }
  })

  it('2021-01-01 öncesi mumlarda S7 düz', () => {
    const start = Date.UTC(2020, 5, 1)
    const rng = makeRng(9)
    const panel = buildPanel({ [A]: walkBars(500, start, rng, 0.001) }, '1d')
    const fund = { [A]: events(start - 30 * DAY_MS, 600, () => 0.0001) }
    const pos = fundingFilterPositions(panel, { kind: 'DC', n: 20, mode: 'skip', x: Infinity }, fund)[A]
    const base = trendPositions(panel, { kind: 'DC', n: 20 })[A]
    expect(base.some((v, i) => v !== 0 && panel.ts[i] < Date.UTC(2021, 0, 1))).toBe(true) // taban 2020'de pozisyon alıyor
    for (let i = 0; i < panel.ts.length; i++) if (panel.ts[i] < Date.UTC(2021, 0, 1)) expect(pos[i]).toBe(0)
    expect(pos.some((v) => v !== 0)).toBe(true) // 2021'de yeni girişler var
  })
})

describe('S7 funding: elle doğrulanmış pozisyonlar', () => {
  // S1 testindeki DC-3 serisi: j=31 long kırılım (w=1), 33 çıkış, 34 short (w=0.4/σ̂), 36 çıkış. Gün 0 = 2021-01-04.
  const closes: number[] = []
  for (let j = 0; j <= 30; j++) closes.push(100 + 0.1 * (j % 2))
  closes.push(110, 110, 109, 80, 80, 81)
  const panel = buildPanel({ [A]: flatBars(closes, MONDAY) }, '1d')
  const sig = (() => {
    const r: number[] = []
    for (let j = 5; j <= 34; j++) r.push(Math.log(closes[j] / closes[j - 1]))
    const m = r.reduce((a, b) => a + b, 0) / 30
    return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / 29) * Math.sqrt(365)
  })()
  const w34 = 0.4 / sig

  // j=31 kapanışı = MONDAY+32g 00:00 → son 3 olay: 31g 08:00, 31g 16:00, 32g 00:00 = 0.0004 (F=0.0004).
  // j=34 kapanışı = MONDAY+35g 00:00 → son 3 olay: 34g 08:00, 34g 16:00, 35g 00:00 = −0.0006 (F=−0.0006).
  // 32g 08:00 ve 16:00 olayları j=31 için GELECEK: −0.01 (sızarsa F negatif olur, long atlanmaz).
  const day = (ts: number): number => (ts - MONDAY) / DAY_MS
  const rate = (ts: number): number => {
    const d = day(ts)
    if (d >= 31.2 && d <= 32) return 0.0004
    if (d > 32 && d < 32.7) return -0.01
    if (d >= 34.2 && d <= 35) return -0.0006
    return 0.0001
  }
  const fund = { [A]: events(MONDAY - 40 * DAY_MS, 90, rate) }
  const run = (mode: 'skip' | 'flip', x: number): number[] => fundingFilterPositions(panel, { kind: 'DC', n: 3, mode, x }, fund)[A]

  it('taban: j=31,32 long (1), 33 düz, 34,35 short (−w), 36 düz', () => {
    const base = trendPositions(panel, { kind: 'DC', n: 3 })[A]
    expect(sig).toBeGreaterThan(0.4)
    expect([base[31], base[32], base[33]]).toEqual([1, 1, 0])
    expect(base[34]).toBeCloseTo(-w34, 9)
    expect(base[36]).toBe(0)
  })

  it('skip-0.03: F=+0.0004 long\'u, F=−0.0006 short\'u atlar; tüm işlem boyunca düz', () => {
    const p = run('skip', 0.0003)
    expect(p.slice(0, 40).every((v) => v === 0)).toBe(true)
  })

  it('skip-0.05: long (F=0.0004 ≤ 0.0005) geçer, short (F=−0.0006 < −0.0005) atlanır', () => {
    const p = run('skip', 0.0005)
    expect([p[30], p[31], p[32], p[33]]).toEqual([0, 1, 1, 0])
    expect(p.slice(34, 40).every((v) => v === 0)).toBe(true)
  })

  it('flip-0.05: long geçer, short long\'a döner (+w); çıkış tabanla aynı mumda', () => {
    const p = run('flip', 0.0005)
    expect([p[30], p[31], p[32], p[33]]).toEqual([0, 1, 1, 0])
    expect(p[34]).toBeCloseTo(w34, 9)
    expect(p[35]).toBeCloseTo(w34, 9)
    expect(p[36]).toBe(0)
  })
})

describe('S7 funding: funding yardımcıları', () => {
  it('slotCoverage: aynı 8 saatlik yuvadaki yinelenen olay iki sayılmaz', () => {
    const from = Date.UTC(2021, 0, 1)
    const ev = events(from, 1826, () => 0.0001) // 2021-01-01 .. 2025-12-31 = 1826 gün
    expect(slotCoverage(ev).coverage).toBe(1)
    const dup = [...ev, { ts: ev[10].ts + 3 * 3_600_000, rate: 0.5 }, { ts: ev[11].ts + 1, rate: 0.5 }]
    expect(slotCoverage(dup).slots).toBe(ev.length)
    expect(slotCoverage(ev.slice(0, Math.floor(ev.length * 0.5))).coverage).toBeCloseTo(0.5, 2)
  })

  it('yinelenen / yuva dışı olay F\'yi etkilemez', () => {
    const rng = makeRng(1)
    const panel = buildPanel({ [A]: walkBars(300, MONDAY, rng, 0.001) }, '1d')
    const clean = events(MONDAY - 30 * DAY_MS, 400, (t) => (t % (5 * SLOT) === 0 ? 0.0008 : -0.0001))
    const dirty = [...clean, ...clean.filter((_, i) => i % 7 === 0).map((e) => ({ ts: e.ts + 2 * 3_600_000, rate: 0.9 }))]
    const p = { kind: 'DC', n: 20, mode: 'skip', x: 0.0003 }
    expect(fundingFilterPositions(panel, p, { [A]: dirty })[A]).toEqual(fundingFilterPositions(panel, p, { [A]: clean })[A])
  })
})
