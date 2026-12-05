import { describe, expect, it } from 'vitest'
import { checkLookahead } from '../../scripts/research/backtest.ts'
import { DAY_MS, buildPanel, truncatePanel } from '../../scripts/research/data.ts'
import type { Bar, Panel } from '../../scripts/research/data.ts'
import { makeRng } from '../../scripts/research/stats.ts'
import { basketSize, isRebalanceClose, xsMomentum, xsPositions } from '../../scripts/research/strategies/xsmomentum.ts'

// 2021-01-04 pazartesi 00:00 UTC.
const MON = Date.UTC(2021, 0, 4)

/** closes[s][i] = i. günün kapanışı (NaN = o gün mum yok). */
function dailyPanel(closes: Record<string, number[]>, start = MON): Panel {
  const by: Record<string, Bar[]> = {}
  for (const [s, cs] of Object.entries(closes)) {
    by[s] = []
    cs.forEach((c, i) => {
      if (Number.isFinite(c)) by[s].push({ ts: start + i * DAY_MS, o: c, h: c, l: c, c, vol: 1 })
    })
  }
  return buildPanel(by, '1d')
}

/** Tohumlu rastgele yürüyüş; bazı semboller geç başlar (NaN önek). */
function randomPanel(nSym: number, days: number, start = MON): Panel {
  const rng = makeRng(7)
  const closes: Record<string, number[]> = {}
  for (let k = 0; k < nSym; k++) {
    let p = 100
    const late = k % 3 === 2 ? 40 : 0
    closes[`S${k}`] = Array.from({ length: days }, (_, i) => {
      p *= 1 + (rng() - 0.5) * 0.1
      return i < late ? NaN : p
    })
  }
  return dailyPanel(closes, start)
}

describe('xsmomentum: kırpma değişmezliği', () => {
  for (const [L, freq] of [[7, 'weekly'], [14, 'monthly'], [28, 'weekly'], [56, 'monthly']] as const) {
    it(`L=${L} ${freq}: t sonrası mumlar silinince t'ye kadarki pozisyonlar aynı`, () => {
      const panel = randomPanel(10, 220)
      const full = xsPositions(panel, L, freq)
      // Dengeleme günlerini ve aralarını kapsayan her kesim noktası.
      for (let k = 0; k < panel.ts.length; k += 3) {
        const part = xsPositions(truncatePanel(panel, k), L, freq)
        for (const s of panel.symbols) expect(part[s]).toEqual(full[s].slice(0, k + 1))
      }
      // Motorun kendi denetimi de temiz olmalı.
      const params = { L, freq }
      expect(checkLookahead(xsMomentum, panel, params, [20, 60, 100, 150, 219])).toEqual([])
    })
  }

  it('yalnızca kesilen sondaki mumlar değişirse önceki pozisyonlar değişmez', () => {
    const panel = randomPanel(10, 120)
    const a = xsPositions(panel, 14, 'weekly')
    const bent: Panel = { ...panel, c: Object.fromEntries(Object.entries(panel.c).map(([s, c]) => [s, c.map((v, i) => (i > 90 ? v * 3 : v))])) }
    const b = xsPositions(bent, 14, 'weekly')
    for (const s of panel.symbols) expect(b[s].slice(0, 91)).toEqual(a[s].slice(0, 91))
  })
})

describe('xsmomentum: elle doğrulanmış pozisyon', () => {
  it('dengeleme anları: pazartesi 00:00 kapanışı = pazar mumu; aylıkta ayın son günü', () => {
    expect(isRebalanceClose(Date.UTC(2021, 0, 10), 'weekly')).toBe(true) // pazar -> kapanış pazartesi 00:00
    expect(isRebalanceClose(Date.UTC(2021, 0, 9), 'weekly')).toBe(false)
    expect(isRebalanceClose(Date.UTC(2021, 0, 31), 'monthly')).toBe(true)
    expect(isRebalanceClose(Date.UTC(2021, 0, 30), 'monthly')).toBe(false)
    expect([5, 6, 8, 9, 12].map(basketSize)).toEqual([0, 2, 2, 3, 3])
  })

  it('6 coin, L=2, haftalık: ilk dengeleme i=6 (pazar 10 Oca); en iyi 2 long +0.25, en kötü 2 short -0.25', () => {
    // i=4 ve i=6 kapanışları: getiri = c[6]/c[4]-1. i=13 (17 Oca) ikinci dengeleme.
    const r6 = { S3: 0.3, S1: 0.2, S5: 0.1, S2: -0.1, S6: -0.2, S4: -0.3 } as Record<string, number>
    const closes: Record<string, number[]> = {}
    for (const s of Object.keys(r6)) {
      const c = new Array<number>(14).fill(100)
      c[6] = 100 * (1 + r6[s])
      c[13] = 100
      closes[s] = c
    }
    // İkinci dengelemede sıra tersine döner: i=11 -> i=13 getirisi = r13.
    const r13 = { S4: 0.5, S6: 0.4, S2: 0.0, S5: -0.1, S1: -0.2, S3: -0.3 } as Record<string, number>
    for (const s of Object.keys(r13)) {
      closes[s][11] = 100
      closes[s][12] = 100
      closes[s][13] = 100 * (1 + r13[s])
    }
    const pos = xsPositions(dailyPanel(closes), 2, 'weekly')
    // i=6'dan önce: düz.
    for (const s of Object.keys(r6)) for (let i = 0; i < 6; i++) expect(pos[s][i]).toBe(0)
    // i=6..12: ilk sepet taşınır.
    for (let i = 6; i <= 12; i++) {
      expect(pos.S3[i]).toBeCloseTo(0.25, 12)
      expect(pos.S1[i]).toBeCloseTo(0.25, 12)
      expect(pos.S4[i]).toBeCloseTo(-0.25, 12)
      expect(pos.S6[i]).toBeCloseTo(-0.25, 12)
      expect(pos.S5[i]).toBe(0)
      expect(pos.S2[i]).toBe(0)
    }
    // i=13: yeni sıralama (S4,S6 long; S3,S1 short).
    expect(pos.S4[13]).toBeCloseTo(0.25, 12)
    expect(pos.S6[13]).toBeCloseTo(0.25, 12)
    expect(pos.S3[13]).toBeCloseTo(-0.25, 12)
    expect(pos.S1[13]).toBeCloseTo(-0.25, 12)
    // Dolar-nötr, brüt 1.
    const net = Object.keys(pos).reduce((a, s) => a + pos[s][13], 0)
    const gross = Object.keys(pos).reduce((a, s) => a + Math.abs(pos[s][13]), 0)
    expect(net).toBeCloseTo(0, 12)
    expect(gross).toBeCloseTo(1, 12)
  })

  it('N<6 ise düz; 9 coinde k=3 (0.5/3); eşitlikte alfabetik', () => {
    const flat = (n: number, ret: (k: number) => number): Record<string, number[]> => {
      const closes: Record<string, number[]> = {}
      for (let k = 0; k < n; k++) {
        const c = new Array<number>(8).fill(100)
        c[6] = 100 * (1 + ret(k))
        closes[`C${k}`] = c
      }
      return xsPositions(dailyPanel(closes), 2, 'weekly')
    }
    const five = flat(5, (k) => k / 10)
    for (const s of Object.keys(five)) expect(five[s][6]).toBe(0)

    const nine = flat(9, (k) => k / 100) // C8 en iyi, C0 en kötü
    for (const s of ['C8', 'C7', 'C6']) expect(nine[s][6]).toBeCloseTo(0.5 / 3, 12)
    for (const s of ['C0', 'C1', 'C2']) expect(nine[s][6]).toBeCloseTo(-0.5 / 3, 12)
    for (const s of ['C3', 'C4', 'C5']) expect(nine[s][6]).toBe(0)

    // Hepsi eşit getiri: sıra alfabetik -> ilk k long (C0,C1), son k short (C4,C5); 6 coin için k=2.
    const tie = flat(6, () => 0.1)
    expect([tie.C0[6], tie.C1[6], tie.C2[6], tie.C3[6], tie.C4[6], tie.C5[6]]).toEqual([0.25, 0.25, 0, 0, -0.25, -0.25])
  })

  it('L+1 günlük verisi olmayan coin uygunsuz: 6. coin geç başlarsa N=5 -> düz, sonra uygun olunca girer', () => {
    // Geç coin 4. günden başlar; L=4 için c[i-4] gerekir: i=6'da c[2] yok (uygunsuz), i=13'te c[9] var.
    const closes: Record<string, number[]> = {}
    for (let k = 0; k < 6; k++) {
      closes[`D${k}`] = Array.from({ length: 14 }, (_, i) => (k === 5 && i < 4 ? NaN : 100 * (1 + (k + 1) * 0.01 * i)))
    }
    const pos = xsPositions(dailyPanel(closes), 4, 'weekly')
    for (const s of Object.keys(pos)) expect(pos[s][6]).toBe(0)
    expect(pos.D5[13]).toBeCloseTo(0.25, 12) // en yüksek getiri
    expect(pos.D0[13]).toBeCloseTo(-0.25, 12)
  })
})
