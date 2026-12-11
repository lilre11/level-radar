// S14 K7 zaman plasebosu testleri (ön kayıt docs/research/2026-12-11-s14-on-kayit.md §10 "K7 zaman plasebosu"): yalnızca sentetik veri.
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../../scripts/research/data.ts'
import type { Bar } from '../../scripts/research/data.ts'
import { openFlowDb } from '../../scripts/research/fetch-flow.ts'
import { K7_SEED, k7Geometry, makeK7Drawer, timePlaceboStopTarget } from '../../scripts/research/s14-k7.ts'
import type { K7Geometry } from '../../scripts/research/s14-k7.ts'
import { s14Div } from '../../scripts/research/strategies/s14-div.ts'
import { makeRng } from '../../scripts/research/stats.ts'
import { runTradeResearch } from '../../scripts/research/trade-run.ts'
import { runSleeve } from '../../scripts/research/trades.ts'
import type { Side, Trade, TradeIntent } from '../../scripts/research/trades.ts'
import { synthFlow } from './s10-synth.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 's14-k7-test-'))
  dirs.push(d)
  return d
}

/** Bitişik 1m mumları; açılış her mumda ayrı (indis o'dan okunur): o = 100 + i / 1000. */
function mk(start: number, n: number, skip: number[] = []): Bar[] {
  const out: Bar[] = []
  for (let i = 0; i < n; i++) {
    if (skip.includes(i)) continue
    const o = 100 + i / 1000
    out.push({ ts: start + i * MINUTE_MS, o, h: o + 0.01, l: o - 0.01, c: o, vol: 1 })
  }
  return out
}
const geo = (symbol: string, side: Side, entryTs: number, dPlan = 0.004, minutes = 10): K7Geometry =>
  ({ symbol, side, entryTs, dPlan, maxHoldHours: minutes / 60 })
const yearOf = (ts: number): number => new Date(ts).getUTCFullYear()

describe('K7 zaman plasebosu: çekiliş çekirdeği (§10)', () => {
  const START = Date.UTC(2022, 11, 30) // 2022-12-30; pencere yıl sınırını geçer
  const W = { from: START, to: START + 3 * DAY_MS }
  const bars = { BTCUSDT: mk(START, 3 * 1440), ETHUSDT: mk(START, 3 * 1440) }
  const real = [
    geo('BTCUSDT', 1, Date.UTC(2022, 11, 30, 12)),
    geo('BTCUSDT', -1, Date.UTC(2023, 0, 1, 5), 0.01, 50),
    geo('ETHUSDT', -1, Date.UTC(2022, 11, 31, 3), 0.002, 10),
    geo('ETHUSDT', 1, Date.UTC(2023, 0, 1, 20), 0.006, 50),
  ]

  it('geometri korunur: kol, yön, d_plan (fiyat oranı), ufuk; giriş mumun açılışında, stop/hedef o açılıştan', () => {
    const draw = makeK7Drawer(real, bars, W)
    for (let seed = 1; seed <= 30; seed++) {
      const { intents, dropped } = draw(makeRng(seed))
      expect(dropped).toBe(0)
      for (const sym of ['BTCUSDT', 'ETHUSDT']) {
        const mine = real.filter((g) => g.symbol === sym)
        const got = intents[sym]
        expect(got.length).toBe(mine.length)
        // Gerçek işlem sırası zamana göre değil; eşleme: (yön, d_plan, ufuk) üçlüsü bu testte benzersiz.
        for (const g of mine) {
          const it = got.find((x) => x.side === g.side && Math.abs(Math.abs(x.planEntry - x.stop) / x.planEntry - g.dPlan) < 1e-12) as TradeIntent
          expect(it).toBeDefined()
          expect(it.entry).toBe('market')
          expect(it.maxHoldHours).toBeCloseTo(g.maxHoldHours, 12)
          const fill = bars[sym as keyof typeof bars].find((b) => b.ts === it.signalTs + MINUTE_MS)
          expect(fill).toBeDefined()
          expect(it.planEntry).toBe((fill as Bar).o)
          expect(Math.abs(it.target - it.planEntry) / it.planEntry).toBeCloseTo(g.dPlan, 12)
          expect(it.stop).toBeCloseTo(it.planEntry * (1 - g.side * g.dPlan), 9)
          expect(it.target).toBeCloseTo(it.planEntry * (1 + g.side * g.dPlan), 9)
          expect(g.side > 0 ? it.stop < it.planEntry && it.target > it.planEntry : it.stop > it.planEntry && it.target < it.planEntry).toBe(true)
        }
      }
    }
  })

  it('giriş, gerçek işlemin giriş yılı içinde kalır (2022 ve 2023 ayrı); tüm çekilişlerde', () => {
    const draw = makeK7Drawer(real, bars, W)
    const seen = new Set<number>()
    for (let seed = 1; seed <= 60; seed++) {
      const { intents } = draw(makeRng(seed))
      for (const sym of ['BTCUSDT', 'ETHUSDT']) {
        for (const it of intents[sym]) {
          const y = yearOf(it.signalTs + MINUTE_MS)
          const g = real.filter((x) => x.symbol === sym && x.side === it.side && Math.abs(Math.abs(it.planEntry - it.stop) / it.planEntry - x.dPlan) < 1e-12)[0]
          expect(y).toBe(yearOf(g.entryTs))
          seen.add(it.signalTs)
        }
      }
    }
    expect(seen.size).toBeGreaterThan(50) // gerçekten rastgele (tek bir yere yığılmaz)
  })

  it('düzgün rastgele: tek işlem, iki aday dilimde yaklaşık eşit dağılır', () => {
    const b = { BTCUSDT: mk(START, 1440 * 2) }
    const draw = makeK7Drawer([geo('BTCUSDT', 1, START + 5 * HOUR_MS)], b, { from: START, to: START + 2 * DAY_MS })
    // Yıl: 2022 -> yalnızca 12-30 ve 12-31 mumları; ikinci yarı 12-31.
    let late = 0
    const N = 2000
    const rng = makeRng(7)
    for (let k = 0; k < N; k++) late += draw(rng).intents.BTCUSDT[0].signalTs >= START + DAY_MS ? 1 : 0
    expect(late / N).toBeGreaterThan(0.45)
    expect(late / N).toBeLessThan(0.55)
  })

  it('aynı kolda çakışma: sığmayan işlem düşer ve sayılır; yerleşenler çakışmaz; farklı kollar birbirini etkilemez', () => {
    const T0 = Date.UTC(2023, 0, 1)
    const tight = { BTCUSDT: mk(T0, 60), ETHUSDT: mk(T0, 60) }
    const win = { from: T0, to: T0 + 60 * MINUTE_MS }
    // Ufuk 120 dk > pencere: kol başına en çok bir işlem sığar.
    const five = Array.from({ length: 5 }, (_, k) => geo('BTCUSDT', 1, T0 + k * MINUTE_MS, 0.004, 120))
    const d1 = makeK7Drawer(five, tight, win)
    for (let seed = 1; seed <= 20; seed++) {
      const r = d1(makeRng(seed))
      expect(r.intents.BTCUSDT.length).toBe(1)
      expect(r.dropped).toBe(4)
    }
    const two = [geo('BTCUSDT', 1, T0, 0.004, 120), geo('ETHUSDT', -1, T0, 0.004, 120)]
    const r2 = makeK7Drawer(two, tight, win)(makeRng(3))
    expect(r2.dropped).toBe(0)
    expect(r2.intents.BTCUSDT.length).toBe(1)
    expect(r2.intents.ETHUSDT.length).toBe(1)
    // Bol yer: yerleşenler birbirinden en az karar mumu + dolum + ufuk kadar uzak (kapalı aralıklar çakışmaz).
    const T1 = Date.UTC(2023, 5, 1)
    const wide = { BTCUSDT: mk(T1, 600) }
    const many = Array.from({ length: 20 }, (_, k) => geo('BTCUSDT', k % 2 === 0 ? 1 : -1, T1 + k * MINUTE_MS, 0.004, 10))
    const r3 = makeK7Drawer(many, wide, { from: T1, to: T1 + 600 * MINUTE_MS })(makeRng(11))
    const its = r3.intents.BTCUSDT
    expect(its.length + r3.dropped).toBe(20)
    for (let i = 1; i < its.length; i++) expect(its[i].signalTs).toBeGreaterThan(its[i - 1].signalTs + MINUTE_MS + 10 * MINUTE_MS)
  })

  it('yeniden çekiliş: dar bir pencerede iki işlem de sığar (ilk çekiliş çakışsa bile 100 yeniden çekilişle yerleşir)', () => {
    const T0 = Date.UTC(2023, 0, 1)
    const b = { BTCUSDT: mk(T0, 40) }
    const g2 = [geo('BTCUSDT', 1, T0, 0.004, 10), geo('BTCUSDT', -1, T0, 0.004, 10)]
    const draw = makeK7Drawer(g2, b, { from: T0, to: T0 + 40 * MINUTE_MS })
    let dropped = 0
    for (let seed = 1; seed <= 100; seed++) dropped += draw(makeRng(seed)).dropped
    expect(dropped).toBe(0)
  })

  it('eksik 1m mumu: önceki mum tam 1 dk önce olmayan mum giriş olamaz', () => {
    const T0 = Date.UTC(2023, 0, 1)
    const b = { BTCUSDT: mk(T0, 20, [10]) } // 10. mum yok: 11. mumun öncülü 9. mum
    const draw = makeK7Drawer([geo('BTCUSDT', 1, T0)], b, { from: T0, to: T0 + 20 * MINUTE_MS })
    for (let seed = 1; seed <= 300; seed++) {
      const it = draw(makeRng(seed)).intents.BTCUSDT[0]
      expect(it.signalTs + MINUTE_MS).not.toBe(T0 + 11 * MINUTE_MS)
      expect(b.BTCUSDT.some((x) => x.ts === it.signalTs)).toBe(true)
      expect(b.BTCUSDT.some((x) => x.ts === it.signalTs + MINUTE_MS)).toBe(true)
    }
  })

  it('geometri motordan geçer: dolum açılışta, d_plan ve ufuk korunur, tavan kuralı işler (d_plan < %0.25 -> tavan bağlar)', () => {
    const T0 = Date.UTC(2023, 0, 1)
    const b = { BTCUSDT: mk(T0, 300) }
    const gs = [geo('BTCUSDT', 1, T0, 0.001, 10), geo('BTCUSDT', -1, T0, 0.01, 10)]
    const { intents } = makeK7Drawer(gs, b, { from: T0, to: T0 + 300 * MINUTE_MS })(makeRng(5))
    const res = runSleeve(b.BTCUSDT, intents.BTCUSDT, { ...s14Div.engine, symbol: 'BTCUSDT', from: T0, to: T0 + 300 * MINUTE_MS, delay: 0 })
    expect(res.trades.length).toBe(2)
    for (const t of res.trades as Trade[]) {
      const g = gs.find((x) => x.side === t.side) as K7Geometry
      expect(t.entryTs).toBe(t.signalTs + MINUTE_MS)
      expect(t.plannedRisk / t.notional).toBeCloseTo(g.dPlan, 12)
      expect(t.reason).not.toBe('fail')
      expect(t.exitTs - t.entryTs).toBeLessThanOrEqual(9 * MINUTE_MS)
      expect(t.capped).toBe(g.dPlan < 0.0025)
      expect(t.notional / t.entryEquity).toBeCloseTo(g.dPlan < 0.0025 ? 2 : 0.005 / g.dPlan, 9)
    }
  })

  it('k7Geometry: niyetten d_plan, ufuk; niyeti olmayan işlem hata', () => {
    const it = (signalTs: number): TradeIntent => ({
      side: 1, signalTs, entry: 'market', limitPrice: NaN, limitBars: 0, stop: 99, target: 101, maxHoldHours: 50 / 60, planEntry: 100,
    })
    const trades = [{ symbol: 'BTCUSDT', side: 1, signalTs: 1000, entryTs: 61000 }] as Trade[]
    const g = k7Geometry(trades, { BTCUSDT: [it(1000)], ETHUSDT: [] })
    expect(g).toEqual([{ symbol: 'BTCUSDT', side: 1, entryTs: 61000, dPlan: 0.01, maxHoldHours: 50 / 60 }])
    expect(() => k7Geometry(trades, { BTCUSDT: [it(2000)] })).toThrow(/niyeti bulunamadı/)
  })
})

describe('K7: Sharpe dağılımı (belirlilik)', () => {
  it('aynı tohum aynı dağılım ve düşen sayıları; farklı tohum farklı; p95 sıralı dağılımdan', () => {
    const START = Date.UTC(2023, 2, 1)
    const days = 6
    const bars = { BTCUSDT: synthFlow(START, days, 11, 0.002).bars, ETHUSDT: synthFlow(START, days, 12, 0.002).bars }
    const w = { from: START, to: START + days * DAY_MS }
    const gs: K7Geometry[] = []
    for (const sym of ['BTCUSDT', 'ETHUSDT']) for (let k = 0; k < 12; k++) gs.push(geo(sym, k % 2 === 0 ? 1 : -1, START + (k + 1) * 6 * HOUR_MS, 0.002 + 0.001 * (k % 3), 10))
    const o = { ...w, draws: 25, seed: K7_SEED, engine: s14Div.engine ?? {} }
    const act = { BTCUSDT: START, ETHUSDT: START }
    const a = timePlaceboStopTarget(gs, bars, {}, act, o)
    const b = timePlaceboStopTarget(gs, bars, {}, act, o)
    const c = timePlaceboStopTarget(gs, bars, {}, act, { ...o, seed: 1 })
    expect(a.sharpes).toHaveLength(25)
    expect(a).toEqual(b)
    expect(c.sharpes).not.toEqual(a.sharpes)
    const s = [...a.sharpes].sort((x, y) => x - y)
    expect(a.p95).toBeGreaterThanOrEqual(s[22])
    expect(a.p95).toBeLessThanOrEqual(s[24])
    expect(a.dropped.every((d) => d === 0)).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------------------------------

function flowDb(file: string, from: number, to: number): void {
  const db = openFlowDb(file)
  const k = db.prepare('INSERT INTO binance_1m (symbol, ts, o, h, l, c, vol, close_time, quote_vol, trades, taker_buy_vol, taker_buy_quote_vol) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const m = db.prepare('INSERT INTO binance_oi_5m (symbol, ts, sum_oi, sum_oi_value, count_toptrader_ls, sum_toptrader_ls, count_ls, sum_taker_ls_vol) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const days = Math.round((to - from) / DAY_MS)
  db.exec('BEGIN')
  for (const [sym, seed] of [['BTCUSDT', 5], ['ETHUSDT', 6]] as const) {
    const s = synthFlow(from, days, seed, 0.001)
    for (const b of s.bars) k.run(sym, b.ts, b.o, b.h, b.l, b.c, b.vol, b.ts + MINUTE_MS - 1, b.vol * b.c, 10, b.takerBuyVol, b.takerBuyVol * b.c)
    for (const p of s.oi) m.run(sym, p.ts, p.sumOi, null, null, null, null, null)
  }
  db.exec('COMMIT')
  db.close()
}

describe('K7 koşu yolu (sentetik flow.db): deneme değil', () => {
  it('--k7: yalnızca <...>.k7.json; trials.jsonl satırı ve ana sonuç dosyası yok (normal koşu satır yazardı); gerçek değer ana koşunun Sharpe\'ı', () => {
    const dir = tmp()
    const file = join(dir, 'flow.db')
    flowDb(file, Date.UTC(2025, 11, 20), Date.UTC(2026, 0, 1))
    const opts = {
      strategy: s14Div, split: 'validate' as const, delay: 0 as const, levelShift: 0, variantIds: ['S14-01'], seed: 1, outDir: dir,
      flowDbPath: file, fundingDbPath: join(dir, 'yok.db'), log: () => {},
    }
    const base = join(dir, 'results', 's14-div', 'S14-01.validate.d0')
    const [r] = runTradeResearch({ ...opts, k7Draws: 6 }, { commit: 'abc', dirty: false })
    expect(r.tradeList.length).toBeGreaterThan(5)
    expect((r.extra as { regime: Record<string, unknown> }).regime).toHaveProperty('tanımsız') // rejim kırılımı (extra.regime) S14 kancasından
    expect(existsSync(join(dir, 'trials.jsonl'))).toBe(false)
    expect(existsSync(`${base}.json`)).toBe(false)
    const k7 = JSON.parse(readFileSync(`${base}.k7.json`, 'utf8'))
    expect(k7.trial).toBe(false)
    expect(k7.split).toBe('validate')
    expect(k7.k7).toMatchObject({ draws: 6, seed: K7_SEED, nTrades: r.tradeList.length })
    expect(k7.k7.sharpes).toHaveLength(6)
    expect(k7.k7.dropped).toHaveLength(6)
    expect(k7.k7.real).toBe(r.metrics.summary.sharpe)
    expect(k7.k7.pass).toBe(k7.k7.real > k7.k7.p95)
    // Aynı seçenekler K7'siz: deneme satırı yazılır ve gerçek değer aynıdır.
    const [r2] = runTradeResearch(opts, { commit: 'abc', dirty: false })
    expect(existsSync(`${base}.json`)).toBe(true)
    const lines = readFileSync(join(dir, 'trials.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(lines).toHaveLength(1)
    expect(lines[0].trial).toBe(true)
    expect(r2.metrics.summary.sharpe).toBe(k7.k7.real)
  }, 120_000)

  it('K7 yalnızca validate, d0, ezmesiz, duman değil; çekiliş sayısı pozitif tam sayı', () => {
    const dir = tmp()
    const base = { strategy: s14Div, delay: 0 as const, levelShift: 0, seed: 1, outDir: dir, flowDbPath: join(dir, 'yok.db'), log: () => {} }
    expect(() => runTradeResearch({ ...base, split: 'train', k7Draws: 5 }, { commit: null, dirty: null })).toThrow(/K7 yalnızca/)
    expect(() => runTradeResearch({ ...base, split: 'trainval', k7Draws: 5 }, { commit: null, dirty: null })).toThrow(/K7 yalnızca/)
    expect(() => runTradeResearch({ ...base, split: 'validate', delay: 1, k7Draws: 5 }, { commit: null, dirty: null })).toThrow(/K7 yalnızca/)
    expect(() => runTradeResearch({ ...base, split: 'validate', paramOverrides: { reverse: 1 }, k7Draws: 5 }, { commit: null, dirty: null })).toThrow(/K7 yalnızca/)
    expect(() => runTradeResearch({ ...base, split: 'validate', k7Draws: 0 }, { commit: null, dirty: null })).toThrow(/pozitif tam sayı/)
    expect(existsSync(join(dir, 'trials.jsonl'))).toBe(false)
  })
})
