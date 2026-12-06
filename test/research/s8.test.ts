import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DAY_MS, HOLDOUT_TS, HOUR_MS, loadHourly } from '../../scripts/research/data.ts'
import type { Bar } from '../../scripts/research/data.ts'
import { makeRng } from '../../scripts/research/stats.ts'
import type { Params } from '../../scripts/research/strategy.ts'
import { S8_FIXED, s8Signals, s8Variants, wilderAtr } from '../../scripts/research/strategies/s8-breakout.ts'
import { TRADE_STRATEGIES } from '../../scripts/research/strategies/index.ts'
import { runTradeResearch, simWindow } from '../../scripts/research/trade-run.ts'
import { checkTradeLookahead, runSleeve } from '../../scripts/research/trades.ts'
import type { SignalOutput, TradeStrategy } from '../../scripts/research/trades.ts'

const BTC = 'BTC-USDT-SWAP'
const COST = 0.0005 + 0.0002
const ctx = { symbol: BTC, costPerSide: COST, levelShift: 0 }
const D0 = Date.UTC(2021, 0, 4) // pazartesi
const H = (k: number): number => D0 + k * HOUR_MS
const JAN11 = 7 * 24
const P = (id: string): Params => (s8Variants().find((v) => v.id === id) as { params: Params }).params

function b(k: number, o: number, h: number, l: number, c: number): Bar {
  return { ts: H(k), o, h, l, c, vol: 1 }
}
/** 1. hafta düz (o=c=100, h/l verilen), ardından 11 Ocak mumları. */
function week1(hi: (k: number) => number, lo: (k: number) => number): Bar[] {
  return Array.from({ length: JAN11 }, (_, k) => b(k, 100, hi(k), lo(k), 100))
}
function day(closes: number[], k0 = JAN11, prev = 100): Bar[] {
  return closes.map((c, i) => {
    const o = i === 0 ? prev : closes[i - 1]
    return b(k0 + i, o, Math.max(o, c) + 0.2, Math.min(o, c) - 0.1, c)
  })
}

describe('S8 sinyali', () => {
  // 1. hafta: PWH 120 (5 Ocak 10:00), PWL 80 (5 Ocak 14:00), 10 Ocak: PDH 100.5, PDL 99.5.
  const w1 = week1((k) => (k === 34 ? 120 : 100.5), (k) => (k === 38 ? 80 : 99.5))
  const closes = [...new Array(10).fill(100), 101, 100, 101, 100.8, 99, ...new Array(9).fill(99)]
  const bars = [...w1, ...day(closes)]

  it('kesişim, tazelik (yön başına tek sinyal), LVL hedefi, asgari R geçidi', () => {
    const out = s8Signals(bars, P('S8-01'), ctx)
    expect(out.activeFrom).toBe(D0 + DAY_MS)
    const atr = wilderAtr(bars, 14)
    expect(out.intents.map((x) => [x.signalTs, x.side, x.info?.L])).toEqual([[H(JAN11 + 10), 1, 100.5], [H(JAN11 + 14), -1, 99.5]])
    const [l, s] = out.intents
    expect(l.entry).toBe('market')
    expect(l.planEntry).toBe(101)
    expect(l.stop).toBeCloseTo(100.5 - 0.4 * atr[JAN11 + 10], 12)
    expect(l.target).toBe(120) // max(L*, C_t)=101'in üstündeki en yakın seviye (PWH)
    expect(s.target).toBe(80) // 99'un altındaki en yakın: PWL (PDL 99.5 kesilen seviye, üstte)
    // 11:00 aşağı kesişim 100.5: hedef 99.5, R_plan < 1 -> atlanır; 12:00 yukarı kesişim: tüketilmiş, kayıt yok.
    expect(out.skips).toEqual([{ signalTs: H(JAN11 + 11), side: -1, reason: 'minR' }])
  })

  it('E2: limit L*, E = L*, stop = L* - tampon; PCT tamponu', () => {
    const e2 = s8Signals(bars, P('S8-08'), ctx).intents[0]
    expect([e2.entry, e2.limitPrice, e2.planEntry, e2.limitBars]).toEqual(['limit', 100.5, 100.5, 6])
    expect(e2.stop).toBeCloseTo(100.5 * (1 - 0.0015), 12)
  })

  it('kaydırılmış seviyeler: tüm seviyeler çarpılır', () => {
    const out = s8Signals(bars, P('S8-01'), { ...ctx, levelShift: 0.002 })
    // 100.5*1.002 = 100.701 < 101: 10:00 yine kesişim; hedef 120*1.002.
    expect(out.intents[0].info?.L).toBeCloseTo(100.701, 9)
    expect(out.intents[0].target).toBeCloseTo(120.24, 9)
  })

  it('stop tavanı: |E-S| > 3 ATR ise atlanır (kırpılmaz)', () => {
    const big = [...w1, ...day([...new Array(10).fill(100), 110, 110])]
    const out = s8Signals(big, P('S8-03'), ctx)
    expect(out.intents).toEqual([])
    expect(out.skips).toEqual([{ signalTs: H(JAN11 + 10), side: 1, reason: 'stopCap' }])
  })

  it('bir mumda birden çok seviye: L* C_t\'ye en yakın, hepsi tüketilir', () => {
    // 4-9 Ocak h=101 (PWH 101), 10 Ocak h=100.5 (PDH 100.5).
    const w = week1((k) => (k >= 144 ? 100.5 : 101), () => 99.5)
    const s = [...w, ...day([...new Array(10).fill(100), 102, 100, 102, 102])]
    const out = s8Signals(s, P('S8-03'), ctx)
    // 10:00 uzun L*=101; 11:00 kısa (her iki seviye aşağı yönde taze) L*=100.5; 12:00 yukarı: ikisi de tüketilmiş.
    expect(out.intents.map((x) => [x.signalTs, x.side, x.info?.L])).toEqual([[H(JAN11 + 10), 1, 101], [H(JAN11 + 11), -1, 100.5]])
  })

  it('çakışan seviyeler tek seviye; tüketilen örnek sonraki günlerde de tüketilmiş; hedef yok geçidi', () => {
    // PDH = PWH = 100.5.
    const w = week1(() => 100.5, () => 99.5)
    const s = [...w, ...day([...new Array(10).fill(100), 101, ...new Array(13).fill(100.9)]), ...day([100.4, 100.6, 100.6], JAN11 + 24, 100.9)]
    const r3 = s8Signals(s, P('S8-03'), ctx)
    // 12 Ocak 01:00: 100.5 yukarı kesişimi yalnızca W örneği (D artık 11 Ocak'ın seviyeleri) ve o tüketilmiş.
    expect(r3.intents.map((x) => [x.signalTs, x.side])).toEqual([[H(JAN11 + 10), 1], [H(JAN11 + 24), -1]])
    // LVL: 101'in üstünde seviye yok -> hedef yok.
    expect(s8Signals(s, P('S8-01'), ctx).skips[0]).toEqual({ signalTs: H(JAN11 + 10), side: 1, reason: 'noTarget' })
  })

  it('WMQ kümesi D seviyelerini kullanmaz', () => {
    expect(s8Signals(bars, P('S8-05'), ctx).intents).toEqual([])
  })
})

/** Tohumlu rastgele yürüyüş, isteğe bağlı boşluklarla. */
function walk(start: number, hours: number, seed: number, gapEvery = 0): Bar[] {
  const rng = makeRng(seed)
  const g = (): number => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng())
  const out: Bar[] = []
  let c = 100
  for (let k = 0; k < hours; k++) {
    const o = c
    c = o * Math.exp(0.006 * g())
    if (gapEvery > 0 && k % gapEvery === gapEvery - 1) continue
    out.push({ ts: start + k * HOUR_MS, o, h: Math.max(o, c) * (1 + 0.002 * Math.abs(g())), l: Math.min(o, c) * (1 - 0.002 * Math.abs(g())), c, vol: 1 })
  }
  return out
}

describe('S8 ileriye bakma', () => {
  const bars = walk(D0, 24 * 140, 7, 997)

  it('kırpma değişmezliği: tüm ızgara ve kaydırılmış seviyeler', () => {
    const cuts = [500, 1500, 2400, 3000, bars.length - 1]
    for (const v of s8Variants()) {
      for (const shift of [0, -0.02]) {
        const sig = (x: Bar[]): SignalOutput => s8Signals(x, v.params, { ...ctx, levelShift: shift })
        expect(checkTradeLookahead(sig, bars, cuts)).toEqual([])
      }
    }
    expect(s8Signals(bars, P('S8-01'), ctx).intents.length).toBeGreaterThan(20)
  })

  it('bir sonraki mumun kapanışına bakan sinyal yakalanır (kesimler karar mumlarına kayar)', () => {
    const leaky = (x: Bar[]): SignalOutput => {
      const out = s8Signals(x, P('S8-03'), ctx)
      const idx = new Map(x.map((b, i) => [b.ts, i]))
      // Hileli: niyet bir sonraki mumun kapanışını taşır (kesim mumunda tanımsız olur).
      for (const it of out.intents) it.info = { ...it.info, peek: x[(idx.get(it.signalTs) as number) + 1]?.c ?? 'yok' }
      return out
    }
    expect(checkTradeLookahead(leaky, bars, [800, 1600, 2400])).toHaveLength(3)
    const clean = (x: Bar[]): SignalOutput => s8Signals(x, P('S8-03'), ctx)
    expect(checkTradeLookahead(clean, bars, [800, 1600, 2400])).toEqual([])
  })

  it('motor: kesimden önce kapanan işlemler kesimden etkilenmez', () => {
    const intents = s8Signals(bars, P('S8-07'), ctx).intents
    const o = { symbol: BTC, from: D0, to: D0 + 140 * DAY_MS, delay: 0 as const }
    const full = runSleeve(bars, intents, o).trades
    for (const k of [1200, 2600]) {
      const cut = bars[k].ts
      const part = runSleeve(bars.slice(0, k + 1), s8Signals(bars.slice(0, k + 1), P('S8-07'), ctx).intents, o).trades
      const done = (ts: typeof full) => ts.filter((t) => t.exitTs < cut)
      expect(done(part)).toEqual(done(full))
      expect(done(full).length).toBeGreaterThan(0)
    }
  })

  it('trend filtresi: yalnızca son tam 1D kapanışın SMA50 tarafındaki yön; eksik gün varsa işlem yok', () => {
    // Boşluklu seride her 50 günlük pencerede eksik bir gün var: SMA50 hesaplanamaz.
    const gappy = s8Signals(bars, P('S8-04'), ctx)
    expect(gappy.intents).toEqual([])
    expect(gappy.skips.some((s) => s.reason === 'trendNoData')).toBe(true)
    const full = walk(D0, 24 * 140, 7)
    const out = s8Signals(full, P('S8-04'), ctx)
    expect(out.intents.length).toBeGreaterThan(0)
    expect(out.activeFrom).toBeGreaterThanOrEqual(D0 + 50 * DAY_MS)
    expect(out.skips.some((s) => s.reason === 'trend')).toBe(true)
    // Bağımsız hesap: tam günlerin kapanışları.
    const daily = new Map<number, { c: number; n: number }>()
    for (const x of full) {
      const d = Math.floor(x.ts / DAY_MS)
      const e = daily.get(d) ?? { c: 0, n: 0 }
      daily.set(d, { c: x.c, n: e.n + 1 })
    }
    for (const it of out.intents) {
      const d = Math.floor(it.signalTs / DAY_MS)
      const cl: number[] = []
      for (let j = d - S8_FIXED.smaDays; j < d; j++) {
        const e = daily.get(j)
        expect(e?.n).toBe(24)
        cl.push((e as { c: number }).c)
      }
      expect(Math.sign(cl[cl.length - 1] - cl.reduce((a, x) => a + x, 0) / cl.length)).toBe(it.side)
    }
  })
})

describe('S8 koşusu ve mühür', () => {
  const tmpDirs: string[] = []
  afterEach(() => {
    while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true })
  })
  function setup(): { dir: string; db: string } {
    const dir = mkdtempSync(join(tmpdir(), 's8-'))
    tmpDirs.push(dir)
    const db = join(dir, 'c.db')
    const d = new DatabaseSync(db)
    d.exec('CREATE TABLE candles_1h_research (symbol TEXT, ts INTEGER, o REAL, h REAL, l REAL, c REAL, vol REAL, PRIMARY KEY(symbol, ts))')
    d.exec('BEGIN')
    const ins = d.prepare('INSERT INTO candles_1h_research VALUES (?, ?, ?, ?, ?, ?, ?)')
    // 2025-09-01..2026-02-01: 2026 satırları DB'de var, ama mühürlü.
    for (const x of walk(Date.UTC(2025, 8, 1), 24 * 153, 3)) ins.run(BTC, x.ts, x.o, x.h, x.l, x.c, x.vol)
    d.exec('COMMIT')
    d.close()
    return { dir, db }
  }
  const strat: TradeStrategy = { kind: 'trades', name: 's8-test', symbols: [BTC], variants: s8Variants, signals: s8Signals }
  const git = { commit: null, dirty: null }

  it('kayıtlı ve CLI adıyla bulunur', () => {
    expect(TRADE_STRATEGIES['s8-breakout']?.variants().map((v) => v.id)).toEqual(
      Array.from({ length: 12 }, (_, i) => `S8-${String(i + 1).padStart(2, '0')}`))
  })

  it('hold-out mühürlü: holdout bölümü bayraksız hata, pencere 2026 öncesinde biter, yükleyici reddeder', () => {
    const { dir, db } = setup()
    expect(() => runTradeResearch({ strategy: strat, split: 'holdout', delay: 0, levelShift: 0, seed: 1, outDir: dir, researchDbPath: db, fundingDbPath: join(dir, 'yok.db') }, git)).toThrow(/holdout/)
    expect(simWindow('train', false).to).toBe(HOLDOUT_TS)
    expect(() => loadHourly(BTC, Date.UTC(2025, 0, 1), HOLDOUT_TS + HOUR_MS, { researchDbPath: db })).toThrow(/mühürlü/)
  })

  it('tek varyant koşusu: tek simülasyon, 2192 gün, dosya adları, deneme kaydı, 2026 verisi okunmaz', () => {
    const { dir, db } = setup()
    const base = { strategy: strat, delay: 0 as const, seed: 1, outDir: dir, researchDbPath: db, fundingDbPath: join(dir, 'yok.db'), variantIds: ['S8-03'], log: () => {} }
    const [tv] = runTradeResearch({ ...base, split: 'trainval', levelShift: 0 }, git)
    expect(tv.dates.length).toBe(2192)
    expect(tv.dates[tv.dates.length - 1]).toBe('2025-12-31')
    expect(tv.tradeList.length).toBeGreaterThan(0)
    expect(tv.tradeList.every((t) => t.exitTs < HOLDOUT_TS)).toBe(true)
    // Bölüm dilimi aynı simülasyondan: doğrulama işlemleri trainval'deki aynı işlemler.
    const [va] = runTradeResearch({ ...base, split: 'validate', levelShift: 0 }, git)
    expect(va.tradeList).toEqual(tv.tradeList.filter((t) => t.entryTs >= Date.UTC(2024, 0, 1)))
    expect(va.daily).toEqual(tv.daily.slice(tv.dates.indexOf('2024-01-01')))
    runTradeResearch({ ...base, split: 'trainval', levelShift: -0.01 }, git)
    const res = join(dir, 'results', 's8-test')
    expect(existsSync(join(res, 'S8-03.trainval.d0.json'))).toBe(true)
    expect(existsSync(join(res, 'S8-03.trainval.d0.shift-0.01.json'))).toBe(true)
    const trials = readFileSync(join(dir, 'trials.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { trial: boolean; levelShift: number })
    expect(trials.map((t) => [t.levelShift, t.trial])).toEqual([[0, true], [0, true], [-0.01, false]])
    expect(() => runTradeResearch({ ...base, split: 'train', levelShift: 0, variantIds: ['S8-99'] }, git)).toThrow(/varyant yok/)
  })
})
