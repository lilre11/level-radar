import { describe, it, expect } from 'vitest'
import { computeStats } from '../../../src/server/signals/stats.ts'
import type { Signal } from '../../../src/shared/signals.ts'

let nextId = 1
/** Varsayılan: çözülmüş TP2 sinyali. */
function sig(over: Partial<Signal> = {}): Signal {
  return {
    id: nextId++, ts: 0, symbol: 'BTC-USDT-SWAP', tf: '1h', trigger: 'reaction', direction: 'long',
    entry: 100, sl: 95, tp1: 110, tp2: 120, score: 70, scoreParts: [],
    zoneMembers: [], families: ['daily'], levelsSnapshot: [], notes: [],
    paramVersion: 1, sent: true, reasons: [], primaryState: null,
    state: 'tp2', tp1Hit: true, rGross: 3, rNet: 2.9, mfeR: 4, maeR: -0.2,
    resolvedAt: 1, lastCheckedTs: 1, userAction: null, telegramMsgId: null,
    ...over,
  }
}
const sl = (o: Partial<Signal> = {}) => sig({ state: 'sl', tp1Hit: false, rGross: -1, rNet: -1.1, ...o })
const tp1 = (o: Partial<Signal> = {}) => sig({ state: 'tp1', tp2: null, rGross: 2, rNet: 1.9, ...o })
const be = (o: Partial<Signal> = {}) => sig({ state: 'be', rGross: 1, rNet: 0.9, ...o })
const ambiguous = (o: Partial<Signal> = {}) => sig({ state: 'ambiguous', tp1Hit: false, rGross: -1, rNet: -1.1, ...o })
const timeout = (o: Partial<Signal> = {}) => sig({ state: 'timeout', tp1Hit: false, rGross: 0.5, rNet: 0.4, ...o })
/** Açık: resolvedAt yok. */
const open = (o: Partial<Signal> = {}) => sig({ state: 'open', tp1Hit: false, rGross: null, rNet: null, resolvedAt: null, ...o })
/** Atlanmış (data_gap / no_target): state 'open', R yok, ama resolvedAt dolu. */
const skipped = (o: Partial<Signal> = {}) => sig({
  state: 'open', tp1Hit: false, rGross: null, rNet: null, resolvedAt: 5, reasons: ['no_target'], primaryState: 'no_target', ...o,
})

describe('computeStats', () => {
  it('boş girdi: sıfırlar ve null oranlar', () => {
    const s = computeStats([])
    expect(s.totals).toEqual({
      n: 0, decided: 0, tp1Pct: null, tp2Pct: null, slPct: null, avgRGross: null, avgRNet: null,
      ambiguous: 0, timeout: 0, open: 0,
    })
    expect(s.breakdown).toEqual([])
  })

  it('karar verilmiş = sl | tp1 (çözülmüş) | tp2 | be; yüzdeler karar verilmişe bölünür', () => {
    const s = computeStats([sl(), sl(), tp1(), sig(), be()]) // 2 sl, 1 tp1, 1 tp2, 1 be
    expect(s.totals.n).toBe(5)
    expect(s.totals.decided).toBe(5)
    expect(s.totals.slPct).toBeCloseTo(40)
    expect(s.totals.tp1Pct).toBeCloseTo(60) // TP1'e ulaşanlar: tp1 + tp2 + be
    expect(s.totals.tp2Pct).toBeCloseTo(20)
    expect(s.totals.avgRGross).toBeCloseTo((-1 - 1 + 2 + 3 + 1) / 5)
    expect(s.totals.avgRNet).toBeCloseTo((-1.1 - 1.1 + 1.9 + 2.9 + 0.9) / 5)
  })

  it('belirsiz: karar sayısı ve isabet paydası dışında, ortalama R\'de -1', () => {
    const s = computeStats([tp1(), ambiguous()])
    expect(s.totals.ambiguous).toBe(1)
    expect(s.totals.decided).toBe(1)
    expect(s.totals.tp1Pct).toBeCloseTo(100)
    expect(s.totals.avgRGross).toBeCloseTo((2 - 1) / 2)
    expect(s.totals.avgRNet).toBeCloseTo((1.9 - 1.1) / 2)
  })

  it('belirsiz satırda R yoksa -1 sayılır', () => {
    const s = computeStats([ambiguous({ rGross: null, rNet: null })])
    expect(s.totals.avgRGross).toBe(-1)
    expect(s.totals.avgRNet).toBe(-1)
  })

  it('zaman aşımı: karar sayısı ve hitRate dışında, ortalama R\'ye girer; TP1 % (§10.7) TP1 sonrası zaman aşımını sayar', () => {
    const s = computeStats([sl(), timeout(), timeout({ tp1Hit: true, rGross: 1.5, rNet: 1.4 })])
    expect(s.totals.timeout).toBe(2)
    expect(s.totals.decided).toBe(1)
    expect(s.totals.tp1Pct).toBeCloseTo(100 / 3) // sl + 2 zaman aşımı içinde 1'i TP1'e ulaştı
    expect(s.breakdown[0]!.hitRate).toBe(0) // hitRate yalnız karar verilmişler içinde
    expect(s.totals.slPct).toBe(100)
    expect(s.totals.avgRGross).toBeCloseTo((-1 + 0.5 + 1.5) / 3)
  })

  it('açık = resolvedAt boş; ara TP1 (R yok) açık sayılır, ortalamaya girmez', () => {
    const mid = open({ state: 'tp1', tp1Hit: true })
    const s = computeStats([open(), mid, sl()])
    expect(s.totals.open).toBe(2)
    expect(s.totals.decided).toBe(1)
    expect(s.totals.avgRGross).toBe(-1)
  })

  it('atlanmış (resolvedAt dolu, state open, R yok): açık değil, karar değil, ortalamada yok', () => {
    const s = computeStats([skipped(), tp1()])
    expect(s.totals.open).toBe(0)
    expect(s.totals.decided).toBe(1)
    expect(s.totals.avgRGross).toBe(2)
    expect(s.totals.avgRNet).toBe(1.9)
  })

  it('TP1 % paydası: belirsiz, atlanmış ve açık satırlar hariç', () => {
    const s = computeStats([tp1(), ambiguous(), skipped(), open(), open({ state: 'tp1', tp1Hit: true })])
    expect(s.totals.tp1Pct).toBe(100)
    expect(computeStats([ambiguous(), skipped(), open()]).totals.tp1Pct).toBeNull()
  })

  it('karar verilmiş yokken tp2/sl oranları null; ortalama yalnız R\'si olanlardan', () => {
    const s = computeStats([open(), timeout()])
    expect(s.totals.decided).toBe(0)
    expect(s.totals.tp1Pct).toBe(0) // payda: zaman aşımı
    expect(s.totals.tp2Pct).toBeNull()
    expect(s.totals.slPct).toBeNull()
    expect(s.totals.avgRGross).toBe(0.5)
    expect(computeStats([open()]).totals.avgRGross).toBeNull()
  })

  it('kırılım: (tetik, tf, aile) başına; çok aileli sinyal her ailesinde sayılır', () => {
    const s = computeStats([
      tp1({ families: ['daily', 'weekly'] }),
      sl({ families: ['daily'] }),
      sl({ trigger: 'crt', tf: '4h', families: ['npoc'] }),
    ])
    const row = (trigger: string, tf: string, family: string) =>
      s.breakdown.find(b => b.trigger === trigger && b.tf === tf && b.family === family)
    const daily = row('reaction', '1h', 'daily')!
    expect(daily.n).toBe(2)
    expect(daily.decided).toBe(2)
    expect(daily.hitRate).toBeCloseTo(50)
    expect(daily.avgRGross).toBeCloseTo(0.5)
    expect(daily.familyCountAvg).toBeCloseTo(1.5) // 2 ve 1 aile
    const weekly = row('reaction', '1h', 'weekly')!
    expect(weekly.n).toBe(1)
    expect(weekly.hitRate).toBeCloseTo(100)
    expect(weekly.familyCountAvg).toBe(2)
    expect(row('crt', '4h', 'npoc')!.hitRate).toBe(0)
    expect(s.breakdown).toHaveLength(3)
    // toplamlar sinyal başına bir kez sayar
    expect(s.totals.n).toBe(3)
  })

  it('kırılımda belirsiz/zaman aşımı/atlanmış: hitRate payı dışında, R\'ye göre', () => {
    const s = computeStats([tp1(), ambiguous(), timeout(), skipped()])
    const b = s.breakdown[0]!
    expect(b.n).toBe(4)
    expect(b.decided).toBe(1)
    expect(b.hitRate).toBeCloseTo(100)
    expect(b.avgRGross).toBeCloseTo((2 - 1 + 0.5) / 3)
    expect(b.avgRNet).toBeCloseTo((1.9 - 1.1 + 0.4) / 3)
  })

  it('kırılımda karar yoksa hitRate null', () => {
    expect(computeStats([open()]).breakdown[0]!.hitRate).toBeNull()
  })

  it('lowSample = karar verilmiş < 100', () => {
    const many = (n: number) => Array.from({ length: n }, () => sl())
    expect(computeStats(many(99)).breakdown[0]!.lowSample).toBe(true)
    expect(computeStats(many(100)).breakdown[0]!.lowSample).toBe(false)
    // belirsiz/açık satırlar karar sayısını şişirmez
    expect(computeStats([...many(99), open(), ambiguous(), timeout()]).breakdown[0]!.lowSample).toBe(true)
  })

  it('ailesi olmayan sinyal kırılıma girmez ama toplamlara girer', () => {
    const s = computeStats([sl({ families: [] })])
    expect(s.breakdown).toEqual([])
    expect(s.totals.n).toBe(1)
  })

  it('kırılım sırası deterministik (tetik, tf, aile)', () => {
    const s = computeStats([
      sl({ trigger: 'reaction', tf: '4h', families: ['weekly', 'daily'] }),
      sl({ trigger: 'breakout', tf: '15m', families: ['vwap'] }),
    ])
    expect(s.breakdown.map(b => `${b.trigger}/${b.tf}/${b.family}`)).toEqual([
      'breakout/15m/vwap', 'reaction/4h/daily', 'reaction/4h/weekly',
    ])
  })
})
