import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { DAY_MS, HOLDOUT_TS, HOUR_MS, MINUTE_MS, loadMinute } from '../../scripts/research/data.ts'
import type { Bar } from '../../scripts/research/data.ts'
import { copyHourlyCandles, replaySignals } from '../../scripts/replay-signals.ts'
import { compareExact, generateAlerts, matchAlerts, toS12Alert } from '../../scripts/research/s12-alerts.ts'
import type { S12Alert } from '../../scripts/research/s12-alerts.ts'
import { realityCheck, scaledRealityCheck, studentizedRealityCheck } from '../../scripts/research/stats.ts'
import { S12_ENGINE, S12_FIXED, alertSide, decideAlerts, makeS12Strategy, rHistogram, reliabilityGroup, s12ActiveFrom } from '../../scripts/research/strategies/s12-alert-trade.ts'
import { liquidationPrice, runSleeve } from '../../scripts/research/trades.ts'
import type { EngineOptions, TradeIntent } from '../../scripts/research/trades.ts'
import { getCandles, upsertCandles } from '../../src/server/db/candles.ts'
import { upsertCandles1h } from '../../src/server/db/candles1h.ts'
import { openDb } from '../../src/server/db/db.ts'
import type { Candle } from '../../src/shared/types.ts'
import { seededCandles } from '../helpers/candles.ts'

const BTC = 'BTC-USDT-SWAP'
const C = 0.0005 + 0.0002 // taker + BTC kayması
const D0 = Date.UTC(2021, 0, 4) + HOUR_MS // fonlama yuvasından uzak
const M = (k: number): number => D0 + k * MINUTE_MS
const bar = (k: number, o: number, h: number, l: number, c: number): Bar => ({ ts: M(k), o, h, l, c, vol: 1 })
const flat = (k0: number, n: number, p: number): Bar[] => Array.from({ length: n }, (_, i) => bar(k0 + i, p, p, p, p))
const LEV = (L: number) => ({ L, mmr: S12_FIXED.mmr, fLiq: S12_FIXED.fLiq })
function intent(x: Partial<TradeIntent> & { L?: number }): TradeIntent {
  const { L = 10, ...rest } = x
  return {
    side: 1, signalTs: M(0), entry: 'market', limitPrice: NaN, limitBars: 0, stop: NaN, target: 105,
    maxHoldHours: 72, planEntry: NaN, leverage: LEV(L), ...rest,
  }
}
const opts = (x: Partial<EngineOptions> = {}): EngineOptions => ({
  ...S12_ENGINE, symbol: BTC, from: Date.UTC(2021, 0, 4), to: Date.UTC(2021, 0, 8), delay: 2, funding: [], ...x,
})

describe('S12 likidasyon fiyatı (§5)', () => {
  it('formül ve ön kayıt tablosundaki mesafeler (iki yön)', () => {
    const table: Array<[number, number, number]> = [[3, 33.03, 32.74], [5, 19.64, 19.46], [10, 9.59, 9.51], [20, 4.57, 4.53], [25, 3.57, 3.53], [50, 1.56, 1.54]]
    for (const [L, lp, sp] of table) {
      const pl = liquidationPrice(1, 100, L, 0.004, 0.0005)
      const ps = liquidationPrice(-1, 100, L, 0.004, 0.0005)
      expect(pl).toBeCloseTo((100 * (1 - 1 / L)) / (1 - 0.0045), 12)
      expect(ps).toBeCloseTo((100 * (1 + 1 / L)) / (1 + 0.0045), 12)
      expect(100 - pl).toBeCloseTo(lp, 2)
      expect(ps - 100).toBeCloseTo(sp, 2)
    }
  })
})

describe('S12 işlem motoru (kaldıraçlı niyet)', () => {
  it('dolum ts + 3 dk açılışı; marj tabanlı boyut; TP; R paydası M', () => {
    const bars = [bar(0, 100, 100, 100, 100), bar(1, 100, 100, 100, 100), bar(2, 100, 100, 100, 100), bar(3, 100, 101, 99, 100), bar(4, 100, 105.5, 99.5, 105), ...flat(5, 10, 105)]
    const r = runSleeve(bars, [intent({})], opts())
    expect(r.trades).toHaveLength(1)
    const t = r.trades[0]
    expect([t.entryTs, t.entryPrice, t.exitTs, t.exitPrice, t.reason]).toEqual([M(3), 100, M(4), 105, 'target'])
    expect(t.notional).toBeCloseTo(10 * 0.005, 15)
    expect(t.plannedRisk).toBeCloseTo(0.005, 15)
    expect(t.stop).toBeCloseTo(liquidationPrice(1, 100, 10, 0.004, 0.0005), 12)
    const qty = 0.05 / 100
    const fees = C * 0.05 + C * qty * 105
    expect(t.rGross).toBeCloseTo((qty * 5) / 0.005, 12)
    expect(t.rNet).toBeCloseTo((qty * 5 - fees) / 0.005, 12)
    expect(t.capped).toBe(false)
  })

  it('G0 (gecikme 0) ts + 1 dk, G5 ts + 6 dk açılışında dolar', () => {
    const bars = flat(0, 30, 100)
    expect(runSleeve(bars, [intent({})], opts({ delay: 0 })).trades[0].entryTs).toBe(M(1))
    expect(runSleeve(bars, [intent({})], opts({ delay: 5 })).trades[0].entryTs).toBe(M(6))
  })

  it('dolum mumu yoksa 5 dk içindeki ilk mevcut açılış; sonra veri yok', () => {
    const gap = [bar(0, 100, 100, 100, 100), ...flat(8, 10, 101)] // ts+3..ts+7 yok, ts+8 = firstTs + 5 dk
    const t = runSleeve(gap, [intent({})], opts()).trades[0]
    expect([t.entryTs, t.entryPrice]).toEqual([M(8), 101])
    const far = [bar(0, 100, 100, 100, 100), ...flat(9, 10, 101)]
    const r = runSleeve(far, [intent({})], opts())
    expect(r.trades).toHaveLength(0)
    expect(r.busySkips.map((s) => s.reason)).toEqual(['noData'])
  })

  it('likidasyon: brüt tam −1R, ayrı çıkış ücreti yok; boşlukta da −1R', () => {
    const pliq = liquidationPrice(1, 100, 10, 0.004, 0.0005)
    const bars = [...flat(0, 4, 100), bar(4, 100, 100, 90, 91), ...flat(5, 5, 91)]
    const t = runSleeve(bars, [intent({})], opts()).trades[0]
    expect([t.reason, t.exitTs]).toEqual(['stop', M(4)])
    expect(t.exitPrice).toBeCloseTo(pliq, 12)
    expect(t.grossPnl).toBeCloseTo(-0.005, 15)
    expect(t.rGross).toBe(-1)
    expect(t.fees).toBeCloseTo(C * 0.05, 15)
    expect(t.rNet).toBeCloseTo(-1 - (C * 0.05) / 0.005, 12)
    const gap = [...flat(0, 4, 100), bar(4, 50, 52, 49, 51), ...flat(5, 5, 51)]
    const g = runSleeve(gap, [intent({})], opts())
    expect(g.trades[0].rGross).toBe(-1)
    // Kol özsermayesi: 1 − M − giriş maliyeti (zarar M ile sınırlı).
    expect(g.equity[0]).toBeCloseTo(1 - 0.005 - C * 0.05, 12)
  })

  it('short likidasyonu high ≥ P_liq ile', () => {
    const pliq = liquidationPrice(-1, 100, 20, 0.004, 0.0005)
    const ok = [...flat(0, 4, 100), bar(4, 100, pliq - 0.01, 99, 100), ...flat(5, 3, 100)]
    expect(runSleeve(ok, [intent({ side: -1, target: 90, L: 20 })], opts()).trades[0].reason).toBe('end')
    const hit = [...flat(0, 4, 100), bar(4, 100, pliq, 99, 100), ...flat(5, 3, 100)]
    const t = runSleeve(hit, [intent({ side: -1, target: 90, L: 20 })], opts()).trades[0]
    expect([t.reason, t.rGross]).toEqual(['stop', -1])
  })

  it('aynı mumda TP ve likidasyon: likidasyon önce ve sayılır; giriş mumunda da kontrol edilir', () => {
    const bars = [...flat(0, 3, 100), bar(3, 100, 106, 89, 100), ...flat(4, 3, 100)]
    const t = runSleeve(bars, [intent({})], opts()).trades[0]
    expect([t.entryTs, t.exitTs, t.reason, t.stopTargetBars, t.rGross]).toEqual([M(3), M(3), 'stop', 1, -1])
    const tp = [...flat(0, 3, 100), bar(3, 100, 106, 99, 100), ...flat(4, 3, 100)]
    expect(runSleeve(tp, [intent({})], opts()).trades[0].reason).toBe('target')
  })

  it('azami tutma 4320 dk: dolum + 4320 dk\'da biten mumun kapanışında taker çıkış', () => {
    const bars = flat(0, 4330, 100)
    bars[3 + 4319] = bar(3 + 4319, 100, 100.5, 99.5, 100.2)
    const t = runSleeve(bars, [intent({})], opts({ to: Date.UTC(2021, 0, 8) })).trades[0]
    expect([t.reason, t.exitTs, t.exitPrice]).toEqual(['time', M(3 + 4319), 100.2])
    expect(t.exitTs + MINUTE_MS - t.entryTs).toBe(4320 * MINUTE_MS)
  })

  it('başarısız dolum: long dolum ≥ TP -> aynı fiyattan kapanır, zarar gidiş-dönüş maliyeti', () => {
    const t = runSleeve(flat(0, 10, 100), [intent({ target: 99.5 })], opts()).trades[0]
    expect([t.reason, t.entryPrice, t.exitPrice]).toEqual(['fail', 100, 100])
    expect(t.rNet).toBeCloseTo((-2 * C * 0.05) / 0.005, 12)
    const s = runSleeve(flat(0, 10, 100), [intent({ side: -1, target: 100 })], opts()).trades[0]
    expect(s.reason).toBe('fail')
  })

  it('pozisyon kuralı: bekleyen girişte "pending", açık pozisyonda "busy"; çıkış mumu = alarm mumu ise alınır', () => {
    const bars = [...flat(0, 20, 100), bar(20, 100, 105, 100, 104), ...flat(21, 30, 104)]
    const its = [intent({}), intent({ signalTs: M(1) }), intent({ signalTs: M(10) }), intent({ signalTs: M(20), target: 110 })]
    const r = runSleeve(bars, its, opts())
    expect(r.busySkips.map((s) => [s.signalTs, s.reason])).toEqual([[M(1), 'pending'], [M(10), 'busy']])
    expect(r.trades.map((t) => [t.signalTs, t.reason])).toEqual([[M(0), 'target'], [M(20), 'end']])
    // Kaldıraçsız niyetlerde eski davranış: bekleyen emirde de 'busy'.
    const old = runSleeve(bars, its.map((x) => ({ ...x, leverage: undefined, stop: 90, planEntry: 100 })), opts())
    expect(old.busySkips.map((s) => s.reason)).toEqual(['busy', 'busy'])
  })
})

/** Sentetik alarm satırı. */
let nextId = 1
function al(x: Partial<S12Alert>): S12Alert {
  return {
    id: nextId++, ts: M(0), symbol: BTC, side: 'from_below', price: 101, zoneLow: 101, zoneHigh: 102, members: [{ id: 'PDH:1', kind: 'PDH', family: 'daily', price: 101 }],
    nextAbove: 110, nextBelow: 90, touchNo: 1, retest: false, prevClose: 100, ...x,
  }
}

describe('S12 kararları (§3)', () => {
  it('yön tablosu ve güven grubu', () => {
    expect(alertSide({ side: 'from_above', retest: false })).toBe(-1)
    expect(alertSide({ side: 'from_above', retest: true })).toBe(1)
    expect(alertSide({ side: 'from_below', retest: false })).toBe(1)
    expect(alertSide({ side: 'from_below', retest: true })).toBe(-1)
    expect([reliabilityGroup({ touchNo: 1, retest: false }), reliabilityGroup({ touchNo: 2, retest: false }), reliabilityGroup({ touchNo: 5, retest: false }), reliabilityGroup({ touchNo: 2, retest: true })])
      .toEqual(['Düşük', 'Orta', 'Yüksek', 'retest'])
  })

  it('TP: long nextAbove, short nextBelow; yoksa hedef yok; ters kontrolde yön ve TP ters', () => {
    const [a, b, c] = decideAlerts([al({ ts: M(0) }), al({ ts: M(1), side: 'from_above', zoneLow: 98, zoneHigh: 99, prevClose: 100 }), al({ ts: M(2), nextAbove: null })])
    expect([a.reason, a.side, a.target]).toEqual(['trade', 1, 110])
    expect([b.reason, b.side, b.target]).toEqual(['trade', -1, 90])
    expect([c.reason, c.side]).toEqual(['noTarget', 1])
    const [ra] = decideAlerts([al({ ts: M(0) })], true)
    expect([ra.reason, ra.side, ra.target]).toEqual(['trade', -1, 90])
  })

  it('aynı dakika: yönler çelişirse hepsi çelişkili; aynıysa önceki kapanışa en yakın bölge, diğerleri aynı dakika', () => {
    const conflict = decideAlerts([al({}), al({ side: 'from_above', zoneLow: 98, zoneHigh: 99 })])
    expect(conflict.map((d) => d.reason)).toEqual(['conflict', 'conflict'])
    const far = al({ zoneLow: 103, zoneHigh: 104 }), near = al({ zoneLow: 101, zoneHigh: 102 })
    const same = decideAlerts([far, near])
    expect(same.find((d) => d.alert === near)!.reason).toBe('trade')
    expect(same.find((d) => d.alert === far)!.reason).toBe('sameMinute')
    // Karışık dokunma yönü, aynı ipucu (short): from_above (uzaklık 1.5) ve from_below retest (uzaklık 1) -> retest seçilir.
    const above = al({ side: 'from_above', zoneLow: 97, zoneHigh: 98.5 }), retest = al({ side: 'from_below', retest: true, zoneLow: 101, zoneHigh: 102 })
    const mixed = decideAlerts([above, retest])
    expect(mixed.find((d) => d.alert === retest)!.reason).toBe('trade')
    expect(mixed.find((d) => d.alert === above)!.reason).toBe('sameMinute')
    // Seçilenin hedefi yoksa hedef yok; ikincisi yine aynı dakika (aynı dakika kuralı hedeften önce).
    const nt = decideAlerts([al({ zoneLow: 101, zoneHigh: 102, nextAbove: null }), al({ zoneLow: 103, zoneHigh: 104 })])
    expect(nt.map((d) => d.reason)).toEqual(['noTarget', 'sameMinute'])
    // Farklı sembol aynı dakikada ayrı değerlendirilir.
    expect(decideAlerts([al({}), al({ symbol: 'ETH-USDT-SWAP', side: 'from_above', zoneLow: 98, zoneHigh: 99 })]).map((d) => d.reason)).toEqual(['trade', 'trade'])
  })

  it('strateji: niyetler, atlama nedenleri, aktiflik ve bağımsız havuz', () => {
    const t0 = Date.UTC(2021, 0, 4)
    const bars: Bar[] = Array.from({ length: 3 * 1440 }, (_, i) => ({ ts: t0 + i * MINUTE_MS, o: 100, h: 100, l: 100, c: 100, vol: 1 }))
    const day2 = t0 + DAY_MS + HOUR_MS
    const list = [
      al({ ts: t0 + HOUR_MS }), // aktiflikten önce
      al({ ts: day2 }), al({ ts: day2, zoneLow: 103, zoneHigh: 104 }), // seçilen + aynı dakika
      al({ ts: day2 + MINUTE_MS, nextAbove: null }),
      al({ ts: day2 + 2 * MINUTE_MS }), al({ ts: day2 + 2 * MINUTE_MS, side: 'from_above', zoneLow: 98, zoneHigh: 99 }),
    ]
    const st = makeS12Strategy(new Map([[0, list]]), t0)
    expect(s12ActiveFrom(t0, t0)).toBe(t0 + DAY_MS)
    const out = st.signals(bars, { L: 5 }, { symbol: BTC, costPerSide: 0, levelShift: 0 })
    expect(out.activeFrom).toBe(t0 + DAY_MS)
    expect(out.intents.map((x) => [x.signalTs, x.side, x.target, x.leverage?.L])).toEqual([[day2, 1, 110, 5]])
    expect(out.skips.map((s) => s.reason).sort()).toEqual(['conflict', 'conflict', 'inactive', 'noTarget', 'sameMinute'])
    const pool = st.signals(bars, { L: 5, pool: true }, { symbol: BTC, costPerSide: 0, levelShift: 0 })
    expect(pool.intents).toHaveLength(3) // aktiflik öncesi dahil (bağımsız), aynı dakika dahil; hedef yok ve çelişkili hariç
    expect(() => st.signals(bars, { L: 5 }, { symbol: BTC, costPerSide: 0, levelShift: 0.01 })).toThrow(/levelShift/)
  })

  it('R histogram kovaları', () => {
    expect(rHistogram([-1, -1.5, -2, 0, 0.1, 3, 3.1])).toMatchObject({ '<=-1.5': 2, '(-1.5,-1]': 1, '(-0.5,0]': 1, '(0,0.5]': 1, '(2,3]': 1, '>3': 1 })
  })
})

describe('S12 mühür (2026)', () => {
  it('üretici 2026-01-01 sonrasını istemez; 1m yükleyici reddeder; 1H kopyası yalnızca kapanmış ve 2026 öncesi saatler', () => {
    const dummy = new DatabaseSync(':memory:')
    expect(() => generateAlerts({ minute: () => [], hourlyDb: dummy, fromTs: HOLDOUT_TS - DAY_MS, alertsFrom: HOLDOUT_TS - DAY_MS, toTs: HOLDOUT_TS + MINUTE_MS })).toThrow(/mühür/)
    expect(() => loadMinute(BTC, HOLDOUT_TS - DAY_MS, HOLDOUT_TS + DAY_MS, { minuteDbPath: ':memory:' })).toThrow(/mühürlü/)
    const src = openDb(':memory:'), dst = openDb(':memory:')
    const h = (ts: number): Candle => ({ ts, o: 1, h: 1, l: 1, c: 1, volCoin: 1, volQuote: 0, takerBuyCoin: null, takerCoverage: null })
    upsertCandles1h(src, BTC, [h(HOLDOUT_TS - 2 * HOUR_MS), h(HOLDOUT_TS - HOUR_MS), h(HOLDOUT_TS), h(HOLDOUT_TS + HOUR_MS)])
    copyHourlyCandles(src, dst, 0, HOLDOUT_TS)
    const got = (dst.prepare('SELECT ts FROM candles_1h ORDER BY ts').all() as Array<{ ts: number }>).map((r) => r.ts)
    expect(got).toEqual([HOLDOUT_TS - 2 * HOUR_MS, HOLDOUT_TS - HOUR_MS])
  })

  it('üretici 1m kaynağından pencere dışını istemez', () => {
    const calls: Array<[number, number]> = []
    const dummy = openDb(':memory:')
    generateAlerts({ minute: (_s, f, t) => { calls.push([f, t]); return [] }, hourlyDb: dummy, symbols: [{ instId: BTC, ctVal: 0.01, tickSz: 0.1, lotSz: 0.01 }],
      fromTs: HOLDOUT_TS - 40 * DAY_MS, alertsFrom: HOLDOUT_TS - 40 * DAY_MS, toTs: HOLDOUT_TS })
    expect(Math.max(...calls.map((c) => c[1]))).toBe(HOLDOUT_TS)
  })
})

describe('S12 alarm üreticisi (uygulama motorları)', () => {
  it('önbellekli = önbelleksiz = replaySignals alarm kipi (sentetik 2 gün, §2.1 / §2.3(a) birim düzeyi)', async () => {
    const inst = { instId: BTC, ctVal: 0.01, tickSz: 0.1, lotSz: 0.01 }
    const start = Date.UTC(2025, 2, 10)
    const src = openDb(':memory:')
    const candles = seededCandles(start, 2 * 1440, 7)
    upsertCandles(src, BTC, candles)
    const hourly: Candle[] = []
    for (let i = 0; i < candles.length; i += 60) {
      const g = candles.slice(i, i + 60)
      hourly.push({ ts: g[0].ts, o: g[0].o, h: Math.max(...g.map((x) => x.h)), l: Math.min(...g.map((x) => x.l)), c: g[g.length - 1].c, volCoin: g.reduce((a, x) => a + x.volCoin, 0), volQuote: 0, takerBuyCoin: null, takerCoverage: null })
    }
    upsertCandles1h(src, BTC, hourly)
    const minute = (s: string, f: number, t: number): Bar[] => getCandles(src, s, f, t).map((k) => ({ ts: k.ts, o: k.o, h: k.h, l: k.l, c: k.c, vol: k.volCoin }))
    const end = start + 2 * DAY_MS
    const base = { minute, hourlyDb: src, symbols: [inst], fromTs: start, alertsFrom: start, toTs: end }
    const off = generateAlerts(base)
    const on = generateAlerts({ ...base, cache: true })
    expect(off.alerts.length).toBeGreaterThan(5)
    expect(on.alerts).toEqual(off.alerts)
    expect(on.cacheStats!.mirrorHits).toBeGreaterThan(0)
    expect(on.cacheStats!.resultHits).toBeGreaterThan(0)
    expect(on.cacheStats!.rangeHits).toBeGreaterThan(0)
    // prevClose: alarm mumundan önceki 1m kapanışı.
    for (const a of off.alerts) expect(a.prevClose).toBe(candles[(a.ts - start) / MINUTE_MS - 1].c)
    const ref = await replaySignals({ sourceDb: src, symbols: [inst], fromTs: start, toTs: end, warmDays: 0, alerts: true })
    const cmp = compareExact((ref.alerts ?? []).map((a) => toS12Alert(a, NaN)), on.alerts)
    expect(cmp.diffs).toEqual([])
    expect(cmp.equal).toBe(off.alerts.length)
    // levelShift başka bir liste üretir.
    const sh = generateAlerts({ ...base, cache: true, levelShift: 0.01 })
    expect(compareExact(off.alerts, sh.alerts).equal).toBeLessThan(off.alerts.length)
    expect(matchAlerts(off.alerts, off.alerts).matchedA).toBe(off.alerts.length)
  }, 180_000)
})

describe('Reality Check (S12 §11)', () => {
  /** AR(1) benzeri, tohumlu sentetik günlük seriler. */
  function series(n: number, mu: number, seed: number): number[] {
    let s = seed >>> 0
    const r = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 - 0.5 }
    let prev = 0
    return Array.from({ length: n }, () => (prev = 0.3 * prev + r() * 0.02) + mu)
  }
  const o = { reps: 400, meanBlock: 20, seed: 20261205 }

  it('geleneksel: p(max T) realityCheck (σ̂ ile ölçeklenmiş satırlar) ile aynı', () => {
    const m = [series(500, 0, 1), series(500, 0.0005, 2), series(500, -0.001, 3)]
    const sc = scaledRealityCheck(m, o)
    const sd = (x: number[]) => { const mu = x.reduce((a, b) => a + b, 0) / x.length; return Math.sqrt(x.reduce((a, b) => a + (b - mu) ** 2, 0) / (x.length - 1)) }
    const rc = realityCheck(m.map((row) => row.map((x) => x / sd(row))), { ...o, stat: 'mean' })
    expect(sc.max).toBeCloseTo(rc.stat, 10)
    expect(sc.best).toBe(rc.best)
    expect(sc.pValueOf(sc.max)).toBe(rc.pValue)
    expect(sc.c95).toBeGreaterThan(0)
  })

  it('studentize: ölçek değişmezliği, yinelenen satır K = 1 ile aynı, güçlü pozitif satırda p ≈ 0', () => {
    const a = series(600, 0.0002, 11), b = series(600, 0.0001, 12)
    const r1 = studentizedRealityCheck([a, b], o)
    const r2 = studentizedRealityCheck([a.map((x) => 7 * x), b], o)
    expect(r2.stats[0]).toBeCloseTo(r1.stats[0], 10)
    expect(r2.c95).toBeCloseTo(r1.c95, 10)
    const one = studentizedRealityCheck([a], o)
    const dup = studentizedRealityCheck([a, a, a], o)
    expect(dup.c95).toBeCloseTo(one.c95, 12)
    expect(dup.pValueOf(dup.stats[0])).toBe(one.pValueOf(one.stats[0]))
    expect(one.stats[0]).toBeCloseTo((a.reduce((x, y) => x + y, 0) / a.length) / one.se[0], 12)
    const strong = studentizedRealityCheck([series(600, 0.01, 13), b], o)
    expect(strong.best).toBe(0)
    expect(strong.pValueOf(strong.stats[0])).toBe(0)
    expect(strong.stats[0]).toBeGreaterThan(strong.c95)
    expect(() => studentizedRealityCheck([new Array(100).fill(0)], o)).toThrow(/standart hatası 0/)
  })
})

describe('S12 koşucusu (uçtan uca, sentetik veri; duman kipi)', () => {
  it('varyantlar, muhasebe tutarlılığı, bağımsız simülasyon ve dosyalar', async () => {
    const { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { runS12 } = await import('../../scripts/research/strategies/s12-alert-trade.ts')
    const dir = mkdtempSync(join(tmpdir(), 's12-run-'))
    try {
      const t0 = Date.UTC(2020, 7, 30), n = 7 * 1440
      const mdb = new DatabaseSync(join(dir, 'm.db'))
      mdb.exec('CREATE TABLE candles_1m_research (symbol TEXT NOT NULL, ts INTEGER NOT NULL, o REAL NOT NULL, h REAL NOT NULL, l REAL NOT NULL, c REAL NOT NULL, vol REAL NOT NULL, PRIMARY KEY (symbol, ts)) WITHOUT ROWID')
      const ins = mdb.prepare('INSERT INTO candles_1m_research VALUES (?, ?, ?, ?, ?, ?, ?)')
      const series: Record<string, Candle[]> = {}
      mdb.exec('BEGIN')
      for (const [k, sym] of [BTC, 'ETH-USDT-SWAP'].entries()) {
        series[sym] = seededCandles(t0, n, 100 + k)
        for (const c of series[sym]) ins.run(sym, c.ts, c.o, c.h, c.l, c.c, c.volCoin)
      }
      mdb.exec('COMMIT')
      mdb.close()
      // Her 37 dakikada bir alarm (iki sembol), yön ve hedef sırayla; 2020-09-01'den önce de alarm var.
      const alerts: S12Alert[] = []
      let id = 1
      for (const [sym, cs] of Object.entries(series)) {
        for (let i = 60; i < n - 10; i += 37) {
          const prev = cs[i - 1].c
          const below = i % 2 === 0
          alerts.push({
            id: id++, ts: cs[i].ts, symbol: sym, side: below ? 'from_below' : 'from_above', price: prev, zoneLow: below ? prev + 1 : prev - 2, zoneHigh: below ? prev + 2 : prev - 1,
            members: [{ id: `X:${i}`, kind: 'PDH', family: 'daily', price: prev }], nextAbove: i % 5 === 0 ? null : prev + 8, nextBelow: prev - 8,
            touchNo: 1 + (i % 4), retest: i % 3 === 0, prevClose: prev,
          })
        }
      }
      mkdirSync(join(dir, 'alerts'))
      writeFileSync(join(dir, 'alerts', 'alerts.json'), JSON.stringify({ commit: 'x', dirty: false, levelShift: 0, source: 'synthetic', from: Date.UTC(2020, 0, 1), alertsFrom: Date.UTC(2020, 7, 31), to: Date.UTC(2026, 0, 1), cache: true, generatedAt: '', durationSec: 0, minutes: 0, alerts }))
      const lines: string[] = []
      const base = { split: 'train' as const, delay: 'd0' as const, levelShift: 0, reverse: false, smoke: true, independent: true, alertsDir: join(dir, 'alerts'), outDir: join(dir, 'out'), seed: 1, printTrades: 2, minuteDbPath: join(dir, 'm.db'), fundingDbPath: join(dir, 'yok.db'), log: (l: string) => lines.push(l) }
      const res = runS12({ ...base, variantIds: ['S12-01', 'S12-06'] }, { commit: 'x', dirty: false })
      expect(res.map((r) => r.variantId)).toEqual(['S12-01', 'S12-06'])
      const f = JSON.parse(readFileSync(join(dir, 'out', 'scratch', 'results', 's12-alert', 'S12-06.train.d0.json'), 'utf8'))
      expect(f.trial).toBe(false)
      expect(f.smoke).toBe(true)
      expect(f.dates[0]).toBe('2020-09-01')
      expect(f.metrics.trades.n).toBeGreaterThan(0)
      const acc = f.extra.accounting[BTC]['2020']
      const want = alerts.filter((a) => a.symbol === BTC && a.ts >= Date.UTC(2020, 8, 1)).length
      expect(acc.alerts).toBe(want)
      expect(Object.entries(acc).filter(([k]) => k !== 'alerts').reduce((s, [, v]) => s + (v as number), 0)).toBe(want)
      expect(acc.busy).toBeGreaterThan(0)
      expect(acc.inactive).toBeGreaterThan(0)
      expect(f.tradeList.every((t: { rGross: number; reason: string }) => t.reason !== 'stop' || t.rGross === -1)).toBe(true)
      expect(existsSync(join(dir, 'out', 'scratch', 'results', 's12-alert', 'S12-06.train.d0.indep.json'))).toBe(true)
      expect(readFileSync(join(dir, 'out', 'trials-scratch.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2)
      expect(lines.some((l) => /Sharpe/.test(l))).toBe(false) // duman kipi performans özeti basmaz
      runS12({ ...base, independent: false, variantIds: ['S12-03'], reverse: true, delay: 'g5' }, { commit: 'x', dirty: false })
      expect(existsSync(join(dir, 'out', 'scratch', 'results', 's12-alert', 'S12-03.train.d1.reverse.json'))).toBe(true)
      expect(() => runS12({ ...base, split: 'validate' }, { commit: 'x', dirty: false })).toThrow(/duman/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120_000)
})

describe('S12 K7 zaman plasebosu', () => {
  it('tutma süresi, kaldıraç ve yön korunur; çakışma yok; tohumlu ve tekrarlanabilir', async () => {
    const { timePlacebo } = await import('../../scripts/research/strategies/s12-alert-trade.ts')
    const from = Date.UTC(2024, 0, 1), to = from + 3 * DAY_MS
    const cs = seededCandles(from, 3 * 1440, 5)
    const bars: Record<string, Bar[]> = { [BTC]: cs.map((k) => ({ ts: k.ts, o: k.o, h: k.h, l: k.l, c: k.c, vol: k.volCoin })) }
    const its = [0, 600, 1500].map((k) => intent({ signalTs: from + k * MINUTE_MS, target: cs[k].c + 15, L: 3 }))
    const real = runSleeve(bars[BTC], its, opts({ from, to }))
    expect(real.trades.length).toBeGreaterThan(0)
    const a = timePlacebo(real.trades, bars, { [BTC]: [] }, { [BTC]: from }, { from, to, draws: 5, seed: 20261205 })
    const b = timePlacebo(real.trades, bars, { [BTC]: [] }, { [BTC]: from }, { from, to, draws: 5, seed: 20261205 })
    expect(a.sharpes).toHaveLength(5)
    expect(a.sharpes).toEqual(b.sharpes)
    expect(a.dropped.every((d) => d === 0)).toBe(true)
  })
})

describe('S12 işlem listesi kırpma değişmezliği (§12)', () => {
  it('temiz motorda ihlal yok; ileriye bakan niyet fonksiyonu yakalanır', async () => {
    const { checkTradeTruncation } = await import('../../scripts/research/strategies/s12-alert-trade.ts')
    const from = Date.UTC(2024, 0, 1)
    const cs = seededCandles(from, 2 * 1440, 9).map((k) => ({ ts: k.ts, o: k.o, h: k.h, l: k.l, c: k.c, vol: k.volCoin }))
    const all = Array.from({ length: 40 }, (_, i) => intent({ signalTs: from + (30 + i * 67) * MINUTE_MS, target: cs[30 + i * 67].c + 6, L: 20 }))
    const eng = opts({ from, to: from + 2 * DAY_MS })
    const cuts = [500, 1200, 2000, 2879]
    expect(checkTradeTruncation(cs, (x) => all.filter((it) => it.signalTs <= x[x.length - 1].ts), eng, cuts)).toEqual([])
    // İleriye bakma: hedef son mumun kapanışından türetilir.
    const peek = (x: Bar[]) => all.filter((it) => it.signalTs <= x[x.length - 1].ts).map((it) => ({ ...it, target: x[x.length - 1].c + 6 }))
    expect(checkTradeTruncation(cs, peek, eng, cuts).length).toBeGreaterThan(0)
  })
})
