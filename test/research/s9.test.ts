import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { DAY_MS, HOLDOUT_TS, HOUR_MS, MINUTE_MS, loadHourly, loadMinute, minuteHourlyConsistency } from '../../scripts/research/data.ts'
import type { Bar } from '../../scripts/research/data.ts'
import { LEVEL_KINDS, periodLevelLookup, previousPeriodLevels } from '../../scripts/research/levels.ts'
import { makeRng } from '../../scripts/research/stats.ts'
import type { Params } from '../../scripts/research/strategy.ts'
import { wilderAtr } from '../../scripts/research/strategies/s8-breakout.ts'
import { S9_FIXED, aggregateTf, s9Signals, s9SmallTf, s9Variants } from '../../scripts/research/strategies/s9-small-tf.ts'
import { TRADE_STRATEGIES } from '../../scripts/research/strategies/index.ts'
import { runTradeResearch, simulateTradeVariant } from '../../scripts/research/trade-run.ts'
import { checkTradeLookahead, portfolioDaily, runSleeve, tradeStats } from '../../scripts/research/trades.ts'
import type { EngineOptions, SignalContext, SignalOutput, SleeveResult, TradeIntent } from '../../scripts/research/trades.ts'

const BTC = 'BTC-USDT-SWAP'
const ETH = 'ETH-USDT-SWAP'
const C = 0.0005 + 0.0002 // taker + BTC kayması
const CM = 0.0002 // maker
const D0 = Date.UTC(2021, 0, 4) // pazartesi
const M = (k: number): number => D0 + k * MINUTE_MS
const P = (id: string): Params => (s9Variants().find((v) => v.id === id) as { params: Params }).params

function mb(k: number, o: number, h: number, l: number, c: number): Bar {
  return { ts: M(k), o, h, l, c, vol: 1 }
}
function flatM(k0: number, n: number, p: number): Bar[] {
  return Array.from({ length: n }, (_, i) => mb(k0 + i, p, p, p, p))
}

describe('S9 kayıt ve ızgara', () => {
  it('CLI adıyla bulunur, 16 varyant ön kayıttaki gibi', () => {
    const st = TRADE_STRATEGIES['s9-small-tf']
    expect(st?.resolution).toBe('1m')
    expect(st?.symbols).toEqual([BTC, ETH])
    const v = s9Variants()
    expect(v.map((x) => x.id)).toEqual(Array.from({ length: 16 }, (_, i) => `S9-${String(i + 1).padStart(2, '0')}`))
    expect(v.map((x) => x.params.tf)).toEqual([1, 1, 1, 1, 3, 3, 3, 3, 5, 5, 5, 5, 15, 15, 15, 15])
    expect(v.filter((x) => x.params.entry === 'E2').map((x) => x.id)).toEqual(['S9-04', 'S9-08', 'S9-12', 'S9-16'])
    expect(v.filter((x) => x.params.buffer === 'GENIS').map((x) => x.id)).toEqual(['S9-02', 'S9-06', 'S9-10', 'S9-14'])
    expect(v.filter((x) => x.params.target === '3R').map((x) => x.id)).toEqual(['S9-03', 'S9-07', 'S9-11', 'S9-15'])
  })
})

describe('TF birleştirme', () => {
  it('UTC hizası, OHLC, eksik bileşenli kova geçersiz ve sayılır, gün sınırı aşılmaz', () => {
    // 23:50..00:19 (30 dakika), 00:07 eksik.
    const start = D0 + DAY_MS - 10 * MINUTE_MS
    const minute: Bar[] = []
    for (let i = 0; i < 30; i++) {
      const ts = start + i * MINUTE_MS
      if (ts === D0 + DAY_MS + 7 * MINUTE_MS) continue
      minute.push({ ts, o: 100 + i, h: 100.5 + i, l: 99.5 + i, c: 100.2 + i, vol: 1 })
    }
    const t5 = aggregateTf(minute, 5)
    // Kovalar: 23:50, 23:55, 00:00, 00:05 (eksik), 00:10, 00:15.
    expect(t5.bars.map((b) => (b.ts - start) / MINUTE_MS)).toEqual([0, 5, 10, 20, 25])
    expect(t5.invalid).toBe(1)
    expect(t5.bars[1]).toEqual({ ts: start + 5 * MINUTE_MS, o: 105, h: 109.5, l: 104.5, c: 109.2, vol: 5 })
    for (const b of t5.bars) expect(b.ts % (5 * MINUTE_MS)).toBe(0)
    const t15 = aggregateTf(minute, 15)
    // 23:45 kovası 23:50'den başlıyor (eksik), 00:00 kovasında 00:07 eksik, 00:15 kovası eksik.
    expect(t15.bars).toEqual([])
    expect(t15.invalid).toBe(3)
    const full = aggregateTf(flatM(0, 3 * 1440, 100), 15)
    expect(full.invalid).toBe(0)
    for (const b of full.bars) expect(Math.floor(b.ts / DAY_MS)).toBe(Math.floor((b.ts + 14 * MINUTE_MS) / DAY_MS))
    const t1 = aggregateTf(minute, 1)
    expect(t1.bars).toBe(minute)
    expect(t1.invalid).toBe(1)
    const t3 = aggregateTf(minute, 3)
    for (const b of t3.bars) expect(b.ts % (3 * MINUTE_MS)).toBe(0)
  })
})

/** Tohumlu 1m rastgele yürüyüş, isteğe bağlı boşluklarla. */
function minuteWalk(start: number, n: number, seed: number, gapEvery = 0, vol = 0.0015): Bar[] {
  const rng = makeRng(seed)
  const g = (): number => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng())
  const out: Bar[] = []
  let c = 100
  for (let k = 0; k < n; k++) {
    const o = c
    c = o * Math.exp(vol * g())
    if (gapEvery > 0 && k % gapEvery === gapEvery - 1) continue
    out.push({ ts: start + k * MINUTE_MS, o, h: Math.max(o, c) * (1 + 0.0004 * Math.abs(g())), l: Math.min(o, c) * (1 - 0.0004 * Math.abs(g())), c, vol: 1 })
  }
  return out
}
/** 1m mumlardan 1H (her saat, mevcut dakikalarla). */
function toHourly(minute: Bar[]): Bar[] {
  const out: Bar[] = []
  for (const b of minute) {
    const s = b.ts - (b.ts % HOUR_MS)
    const cur = out[out.length - 1]
    if (cur && cur.ts === s) {
      cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; cur.vol += b.vol
    } else out.push({ ts: s, o: b.o, h: b.h, l: b.l, c: b.c, vol: b.vol })
  }
  return out
}

describe('seviyeler: S8 ile aynı', () => {
  it('periodLevelLookup, her 1H mumda previousPeriodLevels ile birebir (boşluklu, kaydırmalı)', () => {
    const hourly = toHourly(minuteWalk(Date.UTC(2020, 11, 20), 120 * 1440, 5, 0, 0.0008)).filter((_, i) => i % 37 !== 5)
    for (const k of LEVEL_KINDS) {
      for (const shift of [0, 0.01]) {
        const prev = previousPeriodLevels(hourly, k, shift)
        const look = periodLevelLookup(hourly, k, shift)
        hourly.forEach((b, i) => expect(look(b.ts)).toEqual(prev[i]))
      }
    }
  })

  const h1 = fileURLToPath(new URL('../../data/research/candles1h.db', import.meta.url))
  it.skipIf(!existsSync(h1))('gerçek veri (candles1h.db, 2020–2025): BTC/ETH seviyeleri S8 ile aynı', () => {
    for (const s of [BTC, ETH]) {
      const bars = loadHourly(s, Date.UTC(2020, 0, 1), HOLDOUT_TS, { researchDbPath: h1 })
      expect(bars.length).toBeGreaterThan(40_000)
      expect(bars[bars.length - 1].ts).toBeLessThan(HOLDOUT_TS)
      for (const k of LEVEL_KINDS) {
        const prev = previousPeriodLevels(bars, k)
        const look = periodLevelLookup(bars, k)
        let n = 0
        for (let i = 0; i < bars.length; i++) {
          const a = look(bars[i].ts), b = prev[i]
          if (a?.period !== b?.period || a?.hi !== b?.hi || a?.lo !== b?.lo) throw new Error(`${s} ${k} ${new Date(bars[i].ts).toISOString()}`)
          if (b) n++
        }
        expect(n).toBeGreaterThan(bars.length * 0.9)
      }
    }
  })

  it('1m->1H tutarlılık tanısı', () => {
    const minute = minuteWalk(D0, 3 * 60, 2)
    const hourly = toHourly(minute)
    expect(minuteHourlyConsistency(minute, hourly)).toEqual({ compared: 3, mismatched: 0, maxRelDiff: 0 })
    hourly[1] = { ...hourly[1], h: hourly[1].h * 1.001 }
    const r = minuteHourlyConsistency(minute, hourly)
    expect([r.compared, r.mismatched]).toEqual([3, 1])
    expect(r.maxRelDiff).toBeCloseTo(0.001 / 1.001, 9)
    expect(minuteHourlyConsistency(minute.filter((_, i) => i !== 70), toHourly(minute)).compared).toBe(2)
  })
})

describe('S9 sinyali', () => {
  // 1H: 28 Ara..3 Oca haftası yüksek 110 / düşük 90; 4 Ocak PDH 101 / PDL 99. 5 Ocak'ta D 101/99, W 110/90; M ve Q yok.
  const W0 = D0 - 7 * DAY_MS
  const hourly: Bar[] = Array.from({ length: 8 * 24 }, (_, k) => {
    const ts = W0 + k * HOUR_MS
    const h = k === 30 ? 110 : k === 7 * 24 + 10 ? 101 : 100.5
    const l = k === 40 ? 90 : k === 7 * 24 + 14 ? 99 : 99.5
    return { ts, o: 100, h, l, c: 100, vol: 1 }
  })
  const J5 = 1440
  /** 4 Ocak 00:00'dan 5 Ocak 01:00'e düz 100 (aralık 0.4), ardından verilen kapanışlar. */
  function series(closes: number[]): Bar[] {
    const out = Array.from({ length: J5 + 60 }, (_, k) => mb(k, 100, 100.2, 99.8, 100))
    let prev = 100
    closes.forEach((c, i) => {
      out.push(mb(J5 + 60 + i, prev, Math.max(prev, c) + 0.2, Math.min(prev, c) - 0.2, c))
      prev = c
    })
    return out
  }
  const ctx: SignalContext = { symbol: BTC, costPerSide: C, makerCostPerSide: CM, levelShift: 0, hourly }
  const base = series([100.9, 101.2, 100.8, 101.1, ...new Array<number>(20).fill(101.1)])
  const atrAt = (bars: Bar[], tf: number, ts: number): number => {
    const t = aggregateTf(bars, tf).bars
    return wilderAtr(t, 14)[t.findIndex((b) => b.ts === ts)]
  }

  it('1m: kesişim, tazelik (yön başına tek sinyal), LVL hedefi, DAR tamponu, karar mumu = TF mumunun son 1m bileşeni', () => {
    const out = s9Signals(base, P('S9-01'), ctx)
    expect(out.activeFrom).toBe(D0 + DAY_MS)
    expect(out.diag).toEqual({ tfBars: base.length, invalidTfBars: 0 })
    expect(out.intents.map((x) => [x.signalTs, x.side, x.info?.L, x.target])).toEqual([[M(J5 + 61), 1, 101, 110], [M(J5 + 62), -1, 101, 99]])
    expect(out.skips).toEqual([])
    const [l, s] = out.intents
    const aL = atrAt(base, 1, M(J5 + 61))
    expect(l.entry).toBe('market')
    expect(l.planEntry).toBe(101.2)
    expect(l.stop).toBeCloseTo(101 - Math.max(0.5 * aL, 0.001 * 101), 12)
    expect(l.maxHoldHours * 60).toBe(1440)
    expect(l.info?.tfTs).toBe(M(J5 + 61))
    expect(l.info?.rPlan).toBeCloseTo((110 - 101.2 - 2 * C * 101.2) / (101.2 - l.stop + 2 * C * 101.2), 12)
    const aS = atrAt(base, 1, M(J5 + 62))
    expect(s.stop).toBeCloseTo(101 + Math.max(0.5 * aS, 0.101), 12)
    expect(s.planEntry).toBe(100.8)
  })

  it('5m: teyit TF kapanışıyla; mum içi kesişim sinyal değildir', () => {
    const out = s9Signals(base, P('S9-09'), ctx)
    // 01:00 kovası (J5+60..64) kapanışı 101.1, önceki kova 100: tek long; 1m'deki geri dönüş 5m'de görünmez.
    expect(out.intents.map((x) => [x.signalTs, x.side, x.info?.tfTs, x.planEntry])).toEqual([[M(J5 + 64), 1, M(J5 + 60), 101.1]])
    expect(out.intents[0].maxHoldHours * 60).toBe(1440)
  })

  it('GENİŞ tampon, 3R hedef', () => {
    const g = s9Signals(base, P('S9-02'), ctx).intents[0]
    expect(g.stop).toBeCloseTo(101 - Math.max(1.0 * atrAt(base, 1, M(J5 + 61)), 0.002 * 101), 12)
    const r = s9Signals(base, P('S9-03'), ctx).intents[0]
    expect(r.target).toBeCloseTo(101.2 + 3 * (101.2 - r.stop), 12)
  })

  it('E2: L*ta post-only limit, ε = max(1 bps, 1 tick), 6 TF mumu, maker+taker maliyetiyle asgari R', () => {
    const e = s9Signals(base, P('S9-04'), ctx).intents[0]
    expect([e.entry, e.limitPrice, e.planEntry, e.maker, e.limitBars]).toEqual(['limit', 101, 101, true, 6])
    expect(e.limitTrigger).toBeCloseTo(100.9, 12) // BTC tick 0.1 > 1 bps
    expect(e.info?.rPlan).toBeCloseTo((110 - 101 - (CM + C) * 101) / (101 - e.stop + (CM + C) * 101), 12)
    const eth = s9Signals(base, P('S9-04'), { ...ctx, symbol: ETH }).intents[0]
    expect(eth.limitTrigger).toBeCloseTo(101 - 0.0101, 12) // ETH tick 0.01 < 1 bps
    expect(s9Signals(base, P('S9-08'), ctx).intents.every((x) => x.limitBars === 18)).toBe(true)
    expect(s9Signals(base, P('S9-12'), ctx).intents[0].limitBars).toBe(30)
  })

  it('kovalama tavanı yalnızca E1; seviye yoksa sinyal yok; kaydırılmış seviyeler', () => {
    const jump = series([100.9, 104, ...new Array<number>(20).fill(104)])
    expect(s9Signals(jump, P('S9-01'), ctx).skips).toEqual([{ signalTs: M(J5 + 61), side: 1, reason: 'chaseCap' }])
    const e2 = s9Signals(jump, P('S9-04'), ctx).intents
    expect(e2.map((x) => [x.side, x.limitPrice, x.target])).toEqual([[1, 101, 110]])
    expect(s9Signals(base, P('S9-01'), { ...ctx, hourly: hourly.slice(0, 7 * 24) }).intents).toEqual([]) // 4 Ocak yok: D seviyesi yok
    const up = s9Signals(base, P('S9-01'), { ...ctx, levelShift: 0.01 }).intents
    expect(up).toEqual([]) // 102.01 kesilmez
  })
})

const ENGINE = s9SmallTf.engine as NonNullable<typeof s9SmallTf.engine>
const eopts = (x: Partial<EngineOptions> = {}): EngineOptions => ({ ...ENGINE, symbol: BTC, from: D0, to: D0 + 2 * DAY_MS, delay: 0, ...x })
function intent(x: Partial<TradeIntent>): TradeIntent {
  return { side: 1, signalTs: M(0), entry: 'market', limitPrice: NaN, limitBars: 6, stop: 99, target: 102, maxHoldHours: 24, planEntry: 100, ...x }
}
const e2 = (x: Partial<TradeIntent> = {}): TradeIntent =>
  intent({ entry: 'limit', limitPrice: 100, limitTrigger: 99.9, maker: true, stop: 99, target: 103, planEntry: 100, ...x })

describe('S9 motoru (1m): E1', () => {
  it('τ açılışında dolum, hedef, maliyet; R paydası planlanan risk (dolum değil)', () => {
    const bars = [mb(0, 100, 100, 100, 100), mb(1, 100.5, 101, 100.2, 100.8), mb(2, 100.8, 102.5, 100.7, 102), ...flatM(3, 5, 102)]
    const r = runSleeve(bars, [intent({})], eopts())
    expect(r.trades).toHaveLength(1)
    const t = r.trades[0]
    expect([t.entryTs, t.entryPrice, t.exitTs, t.exitPrice, t.reason, t.liquidity]).toEqual([M(1), 100.5, M(2), 102, 'target', 'taker'])
    expect(t.notional).toBeCloseTo(0.5, 12) // 0.005 / (1/100)
    expect(t.entryEquity).toBe(1)
    expect(t.plannedRisk).toBeCloseTo(0.005, 12) // 0.5 × |100 − 99| / 100
    const qty = 0.5 / 100.5
    const fees = C * 0.5 + C * qty * 102
    expect(t.grossPnl).toBeCloseTo(qty * 1.5, 12)
    expect(t.fees).toBeCloseTo(fees, 12)
    expect(t.rGross).toBeCloseTo((qty * 1.5) / 0.005, 12)
    expect(t.rNet).toBeCloseTo((qty * 1.5 - fees) / 0.005, 12)
    expect(r.net[0]).toBeCloseTo(qty * 1.5 - fees, 12)
  })

  it('başarısız dolum: açılış stopta/ötesinde ya da hedefte/ötesinde -> aynı fiyattan kapanır, zarar gidiş-dönüş maliyeti', () => {
    const below = [mb(0, 100, 100, 100, 100), mb(1, 98.9, 99.2, 98.5, 99), ...flatM(2, 5, 99)]
    const t = runSleeve(below, [intent({})], eopts()).trades[0]
    expect([t.reason, t.entryPrice, t.exitPrice, t.entryTs, t.exitTs, t.grossPnl]).toEqual(['fail', 98.9, 98.9, M(1), M(1), 0])
    expect(t.fees).toBeCloseTo(2 * C * 0.5, 12)
    expect(t.rNet).toBeCloseTo(-(2 * C * 0.5) / 0.005, 12)
    const above = [mb(0, 100, 100, 100, 100), mb(1, 102.3, 102.5, 101, 101), ...flatM(2, 5, 101)]
    const u = runSleeve(above, [intent({})], eopts()).trades[0]
    expect([u.reason, u.exitPrice]).toEqual(['fail', 102.3])
    const short = runSleeve(below, [intent({ side: -1, stop: 101, target: 99 })], eopts()).trades[0]
    expect(short.reason).toBe('fail') // short: açılış hedefin altında
    const st = tradeStats([t, u], [], [])
    expect(st.exits.fail).toBe(2)
    expect(st.failedAvgPct).toBeCloseTo(-2 * C * 0.5, 12)
  })

  it('dolum mumu yoksa τ sonrası 5 dakika içindeki ilk açılış; yoksa veri yok atlaması', () => {
    const at = (k: number): Bar[] => [mb(0, 100, 100, 100, 100), mb(k, 100.5, 100.6, 100.4, 100.5), ...flatM(k + 1, 3, 100.5)]
    const ok = runSleeve(at(6), [intent({})], eopts())
    expect(ok.trades[0]?.entryTs).toBe(M(6))
    const miss = runSleeve(at(7), [intent({})], eopts())
    expect(miss.trades).toEqual([])
    expect(miss.busySkips).toEqual([{ signalTs: M(0), side: 1, reason: 'noData' }])
  })

  it('aynı 1m mumunda stop ve hedef: stop önce, sayılır; boşlukta stop açılıştan', () => {
    const amb = [mb(0, 100, 100, 100, 100), mb(1, 100.5, 100.6, 100.4, 100.5), mb(2, 100.5, 102.5, 98.5, 100), ...flatM(3, 3, 100)]
    const t = runSleeve(amb, [intent({})], eopts()).trades[0]
    expect([t.reason, t.exitPrice, t.exitTs, t.stopTargetBars]).toEqual(['stop', 99, M(2), 1])
    expect(tradeStats([t], [], []).stopTargetBars).toBe(1)
    const gap = [mb(0, 100, 100, 100, 100), mb(1, 100.5, 100.6, 100.4, 100.5), mb(2, 98, 98.5, 97.5, 98), ...flatM(3, 3, 98)]
    const g = runSleeve(gap, [intent({})], eopts()).trades[0]
    expect([g.reason, g.exitPrice]).toEqual(['stop', 98])
    expect(g.rGross).toBeCloseTo(((0.5 / 100.5) * (98 - 100.5)) / 0.005, 12) // -1R'den kötü, olduğu gibi
  })

  it('azami tutma 1440 dakika; gecikme 1 ile dolum τ + 1m', () => {
    const bars = [mb(0, 100, 100, 100, 100), ...flatM(1, 1500, 100)]
    const t = runSleeve(bars, [intent({ stop: 50, target: 200 })], eopts()).trades[0]
    // Dolum 00:01 açılışı; 1440 tam 1m mumu -> M(1440) mumunun kapanışı.
    expect([t.entryTs, t.exitTs, t.reason]).toEqual([M(1), M(1440), 'time'])
    const d = runSleeve(bars, [intent({ stop: 50, target: 200 })], eopts({ delay: 1 })).trades[0]
    expect([d.entryTs, d.exitTs]).toEqual([M(2), M(1441)])
  })

  it('fonlama: 08:00 yuvasını geçen pozisyon öder', () => {
    const k0 = 478
    const bars = [...flatM(k0, 4, 100), mb(k0 + 4, 100, 102.5, 100, 102), ...flatM(k0 + 5, 3, 102)]
    const t = runSleeve(bars, [intent({ signalTs: M(k0) })], eopts({ funding: [{ ts: M(480), rate: 0.0001 }] })).trades[0]
    expect([t.entryTs, t.exitTs, t.reason]).toEqual([M(k0 + 1), M(k0 + 4), 'target'])
    expect(t.funding).toBeCloseTo(0.5 * 0.0001, 12)
  })
})

describe('S9 motoru (1m): E2', () => {
  const pre = mb(0, 101, 101, 101, 101)
  const touch = mb(1, 100.5, 100.6, 100, 100.4) // L'ye dokunur, ε kadar geçmez

  it('ε geçişiyle dolum L*ta, maker ücreti; hedef bir sonraki mumdan', () => {
    const bars = [pre, touch, mb(2, 100.3, 100.4, 99.85, 100.2), mb(3, 100.2, 103.2, 100.1, 103), ...flatM(4, 3, 103)]
    const r = runSleeve(bars, [e2()], eopts())
    const t = r.trades[0]
    expect([t.entryTs, t.entryPrice, t.liquidity, t.exitTs, t.exitPrice, t.reason]).toEqual([M(2), 100, 'maker', M(3), 103, 'target'])
    expect(t.fees).toBeCloseTo(CM * 0.5 + C * (0.5 / 100) * 103, 12)
    expect(t.rGross).toBeCloseTo(3, 12)
    const st = tradeStats(r.trades, r.orders, [])
    expect(st.liquidity).toEqual({ maker: 1, taker: 0 })
    expect(st.limitOrders).toEqual({ placed: 1, filled: 1, cancel: 0, expire: 0, end: 0 })
  })

  it('mum L*ta ya da ötesinde açılırsa taker (fiyat yine L*)', () => {
    const bars = [pre, touch, mb(2, 100, 100.1, 99.85, 100), ...flatM(3, 3, 100)]
    const t = runSleeve(bars, [e2()], eopts()).trades[0]
    expect([t.entryPrice, t.liquidity]).toEqual([100, 'taker'])
    expect(t.fees).toBeCloseTo(C * 0.5 + C * 0.5, 12)
  })

  it('dolumdan önce hedef -> iptal; aynı mumda hedef ve dolum -> iptal önce', () => {
    const same = runSleeve([pre, touch, mb(2, 100.3, 103.5, 99.85, 101), ...flatM(3, 3, 101)], [e2()], eopts())
    expect(same.trades).toEqual([])
    expect(same.orders.map((x) => x.outcome)).toEqual(['cancel'])
    const first = runSleeve([pre, mb(1, 101, 103.1, 100.5, 102), mb(2, 100.3, 100.4, 99.85, 100.2), ...flatM(3, 3, 100)], [e2()], eopts())
    expect(first.trades).toEqual([])
    expect(first.orders.map((x) => x.outcome)).toEqual(['cancel'])
  })

  it('dolum mumunda stop sayılır', () => {
    const t = runSleeve([pre, touch, mb(2, 100.3, 100.4, 98.9, 99.1), ...flatM(3, 3, 99.1)], [e2()], eopts()).trades[0]
    expect([t.entryTs, t.exitTs, t.reason, t.exitPrice, t.liquidity]).toEqual([M(2), M(2), 'stop', 99, 'maker'])
    expect(t.rGross).toBeCloseTo(-1, 12)
  })

  it('pencere 6 mum; gecikme 1 ile bir dakika kayar; azami tutma dolum mumunun kapanışından', () => {
    const fillAt = (k: number): Bar[] => [pre, ...Array.from({ length: k - 1 }, (_, i) => mb(1 + i, 101, 101, 101, 101)), mb(k, 100.3, 100.4, 99.85, 100.2), ...flatM(k + 1, 1500, 100.2)]
    const in6 = runSleeve(fillAt(6), [e2()], eopts())
    expect(in6.trades[0]?.entryTs).toBe(M(6))
    // Dolum mumu 00:06 kapanışından 1440 dakika: M(1446) mumunun kapanışı.
    expect([in6.trades[0]?.exitTs, in6.trades[0]?.reason]).toEqual([M(1446), 'time'])
    const out7 = runSleeve(fillAt(7), [e2()], eopts())
    expect(out7.trades).toEqual([])
    expect(out7.orders.map((x) => x.outcome)).toEqual(['expire'])
    expect(runSleeve(fillAt(7), [e2()], eopts({ delay: 1 })).trades[0]?.entryTs).toBe(M(7))
    // Gecikme 1: τ'daki ilk mum pencerede değil.
    expect(runSleeve(fillAt(1), [e2()], eopts({ delay: 1 })).trades).toEqual([])
  })
})

describe('S9 portföy: verisiz gün pasif', () => {
  it('mumu olmayan gün kol ortalamaya girmez', () => {
    const r = runSleeve(flatM(0, 10, 100), [], eopts())
    expect(r.dayHasData).toEqual([true, false])
    const fake = (net: number[], has: boolean[]): SleeveResult =>
      ({ dayTs: [D0, D0 + DAY_MS], net, gross: net, long: net, short: [0, 0], dayHasData: has }) as unknown as SleeveResult
    const pf = portfolioDaily([{ res: fake([0.01, 0.02], [true, true]), activeFrom: 0 }, { res: fake([0.03, 0], [true, false]), activeFrom: 0 }], D0, D0 + 2 * DAY_MS)
    expect(pf.net[0]).toBeCloseTo(0.02, 12)
    expect(pf.net[1]).toBeCloseTo(0.02, 12)
  })
})

describe('S9 ileriye bakma', () => {
  const minute = minuteWalk(D0 - DAY_MS, 12 * 1440, 11, 613)
  const hourly = toHourly(minute)
  const closed = (end: number): Bar[] => hourly.filter((b) => b.ts + HOUR_MS <= end)
  const ctx = { symbol: BTC, costPerSide: C, makerCostPerSide: CM, levelShift: 0 }
  const sigOf = (params: Params, shift = 0) => (x: Bar[]): SignalOutput =>
    s9Signals(x, params, { ...ctx, levelShift: shift, hourly: closed(x[x.length - 1].ts + MINUTE_MS) })
  const cuts = [2500, 5000, 7500, 10000, 12500, 15000, minute.length - 1]

  it('kırpma değişmezliği (karar mumlarına oturan kesimler): tüm ızgara ve kaydırılmış seviyeler', () => {
    let total = 0
    for (const v of s9Variants()) {
      for (const shift of [0, -0.01]) expect(checkTradeLookahead(sigOf(v.params, shift), minute, cuts)).toEqual([])
      total += sigOf(v.params)(minute).intents.length
    }
    expect(total).toBeGreaterThan(50)
    expect(sigOf(P('S9-05'))(minute).diag?.invalidTfBars).toBeGreaterThan(0)
  })

  it('bir sonraki 1m kapanışına bakan sinyal yakalanır', () => {
    const leaky = (x: Bar[]): SignalOutput => {
      const out = sigOf(P('S9-01'))(x)
      const idx = new Map(x.map((b, i) => [b.ts, i]))
      for (const it of out.intents) it.info = { ...it.info, peek: x[(idx.get(it.signalTs) as number) + 1]?.c ?? 'yok' }
      return out
    }
    const its = sigOf(P('S9-01'))(minute).intents
    expect(its.length).toBeGreaterThan(5)
    // Kesimler niyet karar mumlarında (atlama kararına oturan kesimde hile görünmez).
    const at = [1, 3, 5].map((j) => minute.findIndex((b) => b.ts === its[j].signalTs))
    expect(checkTradeLookahead(leaky, minute, at)).toHaveLength(3)
  })

  it('koşucu bağlantısı: simulateTradeVariant kesim denetimi temiz, kesimden önce kapanan işlemler aynı', () => {
    const strat = { ...s9SmallTf, symbols: [BTC] }
    const o = { from: D0, to: D0 + 11 * DAY_MS, delay: 0 as const, levelShift: 0, lookaheadCuts: 5, hourly: { [BTC]: hourly } }
    for (const id of ['S9-01', 'S9-08', 'S9-15']) {
      const [sl] = simulateTradeVariant(strat, { [BTC]: minute }, { [BTC]: [] }, id, P(id), o)
      expect(sl.res.trades.length).toBeGreaterThan(0)
      const k = 9000
      const part = minute.slice(0, k + 1)
      const [ps] = simulateTradeVariant(strat, { [BTC]: part }, { [BTC]: [] }, id, P(id), { ...o, lookaheadCuts: 0 })
      const done = (ts: typeof sl.res.trades) => ts.filter((t) => t.exitTs < minute[k].ts)
      expect(done(ps.res.trades)).toEqual(done(sl.res.trades))
    }
  })
})

describe('S9 koşusu ve mühür', () => {
  const tmpDirs: string[] = []
  afterEach(() => {
    while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true })
  })
  /** 1H araştırma DB'si ve radar şemalı 1m DB; ikisinde de 2026 satırları var. */
  function setup(minuteFrom: number): { dir: string; h: string; m: string } {
    const dir = mkdtempSync(join(tmpdir(), 's9-'))
    tmpDirs.push(dir)
    const minute = minuteWalk(Date.UTC(2025, 11, 1), 36 * 1440, 9)
    const h = join(dir, 'h.db')
    const hd = new DatabaseSync(h)
    hd.exec('CREATE TABLE candles_1h_research (symbol TEXT, ts INTEGER, o REAL, h REAL, l REAL, c REAL, vol REAL, PRIMARY KEY(symbol, ts))')
    hd.exec('BEGIN')
    const hi = hd.prepare('INSERT INTO candles_1h_research VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (const x of toHourly(minute)) hi.run(BTC, x.ts, x.o, x.h, x.l, x.c, x.vol)
    hd.exec('COMMIT')
    hd.close()
    const m = join(dir, 'm.db')
    const md = new DatabaseSync(m)
    md.exec('CREATE TABLE candles_1m (symbol TEXT, ts INTEGER, o REAL, h REAL, l REAL, c REAL, vol_coin REAL, vol_quote REAL, PRIMARY KEY(symbol, ts))')
    md.exec('BEGIN')
    const mi = md.prepare('INSERT INTO candles_1m VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    for (const x of minute) if (x.ts >= minuteFrom) mi.run(BTC, x.ts, x.o, x.h, x.l, x.c, x.vol, x.vol * x.c)
    md.exec('COMMIT')
    md.close()
    return { dir, h, m }
  }
  const strat = { ...s9SmallTf, symbols: [BTC] }
  const git = { commit: null, dirty: null }

  it('radar şemalı 1m yükleyici de mühürlü', () => {
    const { m } = setup(Date.UTC(2025, 11, 30))
    expect(() => loadMinute(BTC, 0, HOLDOUT_TS + MINUTE_MS, { minuteDbPath: m })).toThrow(/hold-out/)
    const bars = loadMinute(BTC, 0, HOLDOUT_TS, { minuteDbPath: m })
    expect(bars[bars.length - 1].ts).toBe(HOLDOUT_TS - MINUTE_MS)
    expect(bars.length).toBe(2 * 1440)
  })

  it('tek varyant: tek simülasyon, 2192 gün, verisiz günler pasif, 2026 okunmaz, dosya adı Reality Check kalıbında', () => {
    const { dir, h, m } = setup(Date.UTC(2025, 11, 10))
    const base = { strategy: strat, delay: 0 as const, seed: 1, outDir: dir, researchDbPath: h, minuteDbPath: m, fundingDbPath: join(dir, 'yok.db'), log: () => {} }
    const [tv] = runTradeResearch({ ...base, split: 'trainval', levelShift: 0, variantIds: ['S9-05'] }, git)
    expect(tv.dates.length).toBe(2192)
    expect(tv.tradeList.length).toBeGreaterThan(0)
    expect(tv.tradeList.every((t) => t.exitTs < HOLDOUT_TS && t.entryTs >= Date.UTC(2025, 11, 11))).toBe(true)
    expect(tv.daily.slice(0, tv.dates.indexOf('2025-12-11')).every((x) => x === 0)).toBe(true)
    expect(tv.diag?.[BTC]?.invalidTfBars).toBe(0)
    expect(existsSync(join(dir, 'results', 's9-small-tf', 'S9-05.trainval.d0.json'))).toBe(true)
    runTradeResearch({ ...base, split: 'trainval', levelShift: 0, delay: 1, variantIds: ['S9-05'] }, git)
    const trials = readFileSync(join(dir, 'trials.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { trial: boolean; delay: number })
    expect(trials.map((t) => [t.delay, t.trial])).toEqual([[0, true], [1, false]])
    expect(() => runTradeResearch({ ...base, split: 'holdout', levelShift: 0 }, git)).toThrow(/holdout/)
  })

  it('2026 öncesi 1m verisi yoksa koşu hata verir (sessizce pasif koşmaz)', () => {
    const { dir, h, m } = setup(HOLDOUT_TS)
    expect(() => runTradeResearch({
      strategy: strat, split: 'trainval', delay: 0, levelShift: 0, seed: 1, outDir: dir, researchDbPath: h, minuteDbPath: m,
      fundingDbPath: join(dir, 'yok.db'), variantIds: ['S9-01'], log: () => {},
    }, git)).toThrow(/1m mum yok/)
  })
})

describe('S9 sabitleri', () => {
  it('ön kayıt §8', () => {
    expect(S9_FIXED).toMatchObject({ atrPeriod: 14, chaseCapAtr: 3, minRPlan: 1, limitTfBars: 6, epsBps: 1, maxHoldMinutes: 1440, targetR: 3 })
    expect(S9_FIXED.narrow).toEqual({ atrMult: 0.5, floor: 0.001 })
    expect(S9_FIXED.wide).toEqual({ atrMult: 1.0, floor: 0.002 })
  })
})
