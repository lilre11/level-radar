import { describe, expect, it } from 'vitest'
import { DAY_MS, HOUR_MS } from '../../scripts/research/data.ts'
import type { Bar } from '../../scripts/research/data.ts'
import { minuteResolver } from '../../scripts/research/s8-crosscheck-1m.ts'
import { portfolioDaily, runSleeve, tradeStats } from '../../scripts/research/trades.ts'
import type { EngineOptions, TradeIntent } from '../../scripts/research/trades.ts'

const BTC = 'BTC-USDT-SWAP'
const C = 0.0005 + 0.0002 // taker + BTC kayması
const D0 = Date.UTC(2021, 0, 4)
const H = (k: number): number => D0 + k * HOUR_MS

function bar(k: number, o: number, h: number, l: number, c: number): Bar {
  return { ts: H(k), o, h, l, c, vol: 1 }
}
/** k0'dan başlayarak n adet düz mum (fiyat p). */
function flat(k0: number, n: number, p: number): Bar[] {
  return Array.from({ length: n }, (_, i) => bar(k0 + i, p, p, p, p))
}
function intent(x: Partial<TradeIntent>): TradeIntent {
  return {
    side: 1, signalTs: H(0), entry: 'market', limitPrice: NaN, limitBars: 6, stop: 95, target: 110,
    maxHoldHours: 72, planEntry: 100, ...x,
  }
}
const opts = (x: Partial<EngineOptions> = {}): EngineOptions => ({ symbol: BTC, from: D0, to: D0 + 2 * DAY_MS, delay: 0, ...x })

describe('işlem motoru: piyasa girişi', () => {
  it('t+1 açılışında dolum, hedef, maliyet, R ve günlük değerleme', () => {
    const bars = [bar(0, 100, 101, 99, 100), bar(1, 101, 105, 100, 104), bar(2, 104, 111, 103, 110), ...flat(3, 10, 110)]
    const r = runSleeve(bars, [intent({})], opts())
    expect(r.trades).toHaveLength(1)
    const t = r.trades[0]
    expect([t.entryTs, t.entryPrice, t.exitTs, t.exitPrice, t.reason]).toEqual([H(1), 101, H(2), 110, 'target'])
    // Notional = 0.005 / (|100-95|/100) = 0.1 (tavan 2 bağlamaz).
    expect(t.notional).toBeCloseTo(0.1, 12)
    expect(t.capped).toBe(false)
    const qty = 0.1 / 101
    const fees = C * 0.1 + C * qty * 110
    expect(t.grossPnl).toBeCloseTo(qty * 9, 12)
    expect(t.fees).toBeCloseTo(fees, 12)
    expect(t.funding).toBe(0) // (01:00, 02:00] aralığında fonlama yuvası yok
    expect(t.plannedRisk).toBeCloseTo((0.1 * 6) / 101, 12)
    expect(t.rGross).toBeCloseTo(1.5, 12)
    expect(t.rNet).toBeCloseTo((qty * 9 - fees) / ((0.1 * 6) / 101), 12)
    expect(r.dayTs).toEqual([D0, D0 + DAY_MS])
    expect(r.net[0]).toBeCloseTo(qty * 9 - fees, 12)
    expect(r.long[0]).toBeCloseTo(qty * 9 - fees, 12)
    expect(r.gross[0]).toBeCloseTo(qty * 9, 12)
    expect(r.net[1]).toBe(0)
  })

  it('aynı mumda stop ve hedef: stop önce (kötümser); boşlukta stop açılıştan', () => {
    const amb = [bar(0, 100, 100, 100, 100), bar(1, 101, 101, 101, 101), bar(2, 101, 112, 94, 100), ...flat(3, 3, 100)]
    const t = runSleeve(amb, [intent({})], opts()).trades[0]
    expect([t.reason, t.exitPrice, t.ambiguousBars]).toEqual(['stop', 95, 1])
    expect(t.rGross).toBeCloseTo(-1, 12)
    const gap = [bar(0, 100, 100, 100, 100), bar(1, 101, 101, 101, 101), bar(2, 90, 92, 89, 91), ...flat(3, 3, 91)]
    const g = runSleeve(gap, [intent({})], opts()).trades[0]
    expect([g.reason, g.exitPrice]).toEqual(['stop', 90])
  })

  it('short: stop yukarıda, hedef aşağıda', () => {
    const bars = [bar(0, 100, 100, 100, 100), bar(1, 99, 99, 99, 99), bar(2, 99, 99, 89, 90), ...flat(3, 3, 90)]
    const t = runSleeve(bars, [intent({ side: -1, stop: 105, target: 90 })], opts()).trades[0]
    expect([t.reason, t.exitPrice]).toEqual(['target', 90])
    expect(t.rGross).toBeCloseTo(9 / 6, 12)
  })

  it('azami tutma: dolumdan sonraki maxHold. mumun kapanışında; gecikme 1 ile dolum t+2', () => {
    const bars = [bar(0, 100, 100, 100, 100), ...Array.from({ length: 10 }, (_, i) => bar(1 + i, 100 + i, 100 + i, 100 + i, 100.5 + i))]
    const t = runSleeve(bars, [intent({ maxHoldHours: 3, target: 200 })], opts()).trades[0]
    // Dolum 01:00 açılışı; 01, 02, 03 mumları -> 03:00 mumunun kapanışı.
    expect([t.entryTs, t.exitTs, t.exitPrice, t.reason]).toEqual([H(1), H(3), 102.5, 'time'])
    const d = runSleeve(bars, [intent({ maxHoldHours: 3, target: 200 })], opts({ delay: 1 })).trades[0]
    expect([d.entryTs, d.entryPrice, d.exitTs]).toEqual([H(2), 101, H(4)])
  })

  it('pencere sonunda açık işlem son kapanıştan kapanır', () => {
    const bars = flat(0, 48, 100)
    const t = runSleeve(bars, [intent({ signalTs: H(40) })], opts()).trades[0]
    expect([t.exitTs, t.reason]).toEqual([H(47), 'end'])
  })

  it('2x notional tavanı', () => {
    const bars = flat(0, 5, 100)
    const t = runSleeve(bars, [intent({ stop: 99.9 })], opts()).trades[0]
    expect(t.notional).toBeCloseTo(2, 12)
    expect(t.capped).toBe(true)
  })

  it('sembol başına tek pozisyon: dolu iken gelen sinyal atlanır, aynı mumda çıkış yer açar', () => {
    const bars = [bar(0, 100, 100, 100, 100), bar(1, 100, 100, 100, 100), bar(2, 100, 100, 100, 100), bar(3, 100, 100, 94, 96), ...flat(4, 5, 96)]
    const r = runSleeve(bars, [intent({}), intent({ signalTs: H(2) }), intent({ signalTs: H(3), stop: 90, target: 120, planEntry: 96 })], opts())
    expect(r.busySkips.map((s) => s.signalTs)).toEqual([H(2)])
    expect(r.trades.map((t) => [t.signalTs, t.reason])).toEqual([[H(0), 'stop'], [H(3), 'end']])
    expect(r.trades[1].entryTs).toBe(H(4))
    const st = tradeStats(r.trades, r.orders, r.busySkips)
    expect(st.exits).toEqual({ stop: 1, target: 0, time: 0, end: 1, fail: 0 })
    expect(st.skips).toEqual({ busy: 1 })
  })
})

describe('işlem motoru: limit girişi (E2)', () => {
  const lim = (x: Partial<TradeIntent> = {}): TradeIntent =>
    intent({ entry: 'limit', limitPrice: 100, planEntry: 100, stop: 99, target: 106, ...x })

  it('L*\'ta dolum (daha iyi fiyat varsayılmaz), dolum mumunda hedef sayılmaz, sonraki mumda hedef', () => {
    const bars = [bar(0, 102, 102, 102, 102), bar(1, 101.5, 102, 100.5, 101), bar(2, 101, 101, 98.5 + 1, 100.2), bar(3, 100.2, 106.5, 100, 106), ...flat(4, 3, 106)]
    // 02:00 mumu: low 99.5 <= 100 -> dolum @100; stop 99 dokunulmadı.
    const r = runSleeve(bars, [lim()], opts())
    const t = r.trades[0]
    expect([t.entryTs, t.entryPrice, t.exitTs, t.exitPrice, t.reason]).toEqual([H(2), 100, H(3), 106, 'target'])
    expect(t.ambiguousBars).toBe(0)
    expect(t.rGross).toBeCloseTo(6, 12)
    expect(r.orders.map((o) => o.outcome)).toEqual(['filled'])
  })

  it('dolum mumunda stop: dolum önce, stop sayılır', () => {
    const bars = [bar(0, 102, 102, 102, 102), bar(1, 101, 101.5, 98.5, 99.5), ...flat(2, 3, 99.5)]
    const t = runSleeve(bars, [lim()], opts()).trades[0]
    expect([t.entryTs, t.entryPrice, t.exitTs, t.exitPrice, t.reason, t.ambiguousBars]).toEqual([H(1), 100, H(1), 99, 'stop', 1])
  })

  it('aynı mumda hedef ve L*: iptal önce sayılır; dolumdan önce hedef: iptal', () => {
    const both = [bar(0, 102, 102, 102, 102), bar(1, 102, 106.5, 99.8, 101), ...flat(2, 3, 101)]
    const a = runSleeve(both, [lim()], opts())
    expect(a.trades).toEqual([])
    expect(a.orders.map((o) => o.outcome)).toEqual(['cancel'])
    const first = [bar(0, 102, 102, 102, 102), bar(1, 102, 106.5, 101, 105), bar(2, 105, 105, 99.5, 100), ...flat(3, 3, 100)]
    expect(runSleeve(first, [lim()], opts()).orders.map((o) => o.outcome)).toEqual(['cancel'])
  })

  it('N mum içinde dolmazsa süresi dolar; gecikme 1 ile pencere bir mum kayar', () => {
    const bars = [bar(0, 102, 102, 102, 102), ...flat(1, 6, 101), bar(7, 101, 101, 99.5, 100), ...flat(8, 3, 100)]
    const r = runSleeve(bars, [lim()], opts())
    expect(r.trades).toEqual([])
    expect(r.orders.map((o) => o.outcome)).toEqual(['expire'])
    // Gecikme 1: geçerlilik t+2..t+7 -> 07:00 mumunda dolar.
    const d = runSleeve(bars, [lim()], opts({ delay: 1 }))
    expect(d.trades.map((t) => [t.entryTs, t.entryPrice])).toEqual([[H(7), 100]])
  })

  it('limitte azami tutma dolum mumundan sonraki mumlarla sayılır', () => {
    const bars = [bar(0, 102, 102, 102, 102), bar(1, 101, 101, 99.5, 100), ...flat(2, 10, 100.5)]
    const t = runSleeve(bars, [lim({ maxHoldHours: 3 })], opts()).trades[0]
    // Dolum 01:00 mumunda; 02, 03, 04 mumları -> 04:00 kapanışı.
    expect([t.entryTs, t.exitTs, t.reason]).toEqual([H(1), H(4), 'time'])
  })
})

describe('işlem motoru: fonlama', () => {
  // Sinyal 05:00, dolum 06:00 açılışı, 12 saat tutma -> 17:00 mumunun kapanışı (18:00). Yuvalar: 08:00, 16:00.
  const bars = flat(0, 30, 100)
  const ev = [{ ts: H(8) + 3, rate: 0.0001 }] // 08:00 gerçek (birkaç ms sapma), 16:00 yok -> kötümser varsayılan
  const run = (side: 1 | -1, x: Partial<TradeIntent> = {}) =>
    runSleeve(bars, [intent({ side, signalTs: H(5), maxHoldHours: 12, stop: side > 0 ? 95 : 105, target: side > 0 ? 200 : 1, ...x })], opts({ funding: ev })).trades[0]

  it('uzun: gerçek oran + eksik yuvada %0.03; kısa: gerçek oranı alır, varsayılan 0', () => {
    const l = run(1)
    expect([l.entryTs, l.exitTs, l.reason]).toEqual([H(6), H(17), 'time'])
    expect(l.funding).toBeCloseTo(0.1 * (0.0001 + 0.0003), 12)
    expect(l.netPnl).toBeCloseTo(-2 * C * 0.1 - 0.1 * 0.0004, 12)
    expect(l.rNet).toBeCloseTo((-2 * C * 0.1 - 0.1 * 0.0004) / 0.005, 12)
    const s = run(-1)
    expect(s.funding).toBeCloseTo(-0.1 * 0.0001, 12)
    expect(s.netPnl).toBeCloseTo(-2 * C * 0.1 + 0.1 * 0.0001, 12)
  })

  it('mum içi çıkış: çıkış mumunun kapanışındaki yuva ödenmez, açılışındaki ödenir', () => {
    const withStop = (k: number) => {
      const b = flat(0, 30, 100)
      b[k] = bar(k, 100, 100, 94, 95)
      return runSleeve(b, [intent({ signalTs: H(5), stop: 95, target: 200 })], opts({ funding: ev })).trades[0]
    }
    // 15:00 mumunda stop: (06:00, 15:00] -> yalnız 08:00.
    expect(withStop(15).funding).toBeCloseTo(0.1 * 0.0001, 12)
    // 16:00 mumunda stop: (06:00, 16:00] -> 08:00 + 16:00 (varsayılan).
    expect(withStop(16).funding).toBeCloseTo(0.1 * 0.0004, 12)
  })
})

describe('portföy', () => {
  it('aktif kolların eşit ağırlıklı ortalaması; aktif olmayan kol dışarıda', () => {
    const bars = [bar(0, 100, 100, 100, 100), bar(1, 101, 101, 101, 101), ...flat(2, 22, 111), ...flat(24, 24, 111)]
    const a = runSleeve(bars, [intent({ target: 200 })], opts())
    const b = runSleeve(bars, [], opts())
    const p = portfolioDaily([{ res: a, activeFrom: D0 }, { res: b, activeFrom: D0 }], D0, D0 + 2 * DAY_MS)
    expect(p.dates).toEqual(['2021-01-04', '2021-01-05'])
    expect(p.net[0]).toBeCloseTo(a.net[0] / 2, 12)
    const q = portfolioDaily([{ res: a, activeFrom: D0 }, { res: b, activeFrom: D0 + DAY_MS }], D0, D0 + 2 * DAY_MS)
    expect(q.net[0]).toBeCloseTo(a.net[0], 12)
    expect(q.net[1]).toBeCloseTo(a.net[1] / 2, 12)
  })
})

describe('1m çözücü', () => {
  const MIN = 60_000
  function minutes(hourTs: number, f: (k: number) => [number, number]): Map<number, Bar> {
    const m = new Map<number, Bar>()
    for (let k = 0; k < 60; k++) {
      const [h, l] = f(k)
      m.set(hourTs + k * MIN, { ts: hourTs + k * MIN, o: 100, h, l, c: 100, vol: 1 })
    }
    return m
  }
  const amb = [bar(0, 100, 100, 100, 100), bar(1, 101, 101, 101, 101), bar(2, 101, 112, 94, 100), ...flat(3, 3, 100)]

  it('aynı 1H mumunda stop+hedef: 1m hedefi önce gösterirse hedef', () => {
    const c = { bothMinute: 0 }
    const m = new Map([[BTC, minutes(H(2), (k) => (k === 5 ? [112, 100] : k === 30 ? [100, 94] : [101, 100]))]])
    const t = runSleeve(amb, [intent({})], opts({ resolver: minuteResolver(m, c) })).trades[0]
    expect([t.reason, t.exitPrice, t.ambiguousBars, t.unresolvedBars]).toEqual(['target', 110, 1, 0])
  })

  it('aynı dakikada ikisi: stop ve sayaç; eksik dakika: çözülemedi, 1H sonucu', () => {
    const c = { bothMinute: 0 }
    const m = new Map([[BTC, minutes(H(2), (k) => (k === 5 ? [112, 94] : [101, 100]))]])
    expect(runSleeve(amb, [intent({})], opts({ resolver: minuteResolver(m, c) })).trades[0].reason).toBe('stop')
    expect(c.bothMinute).toBe(1)
    const gap = minutes(H(2), (k) => (k === 5 ? [112, 100] : [101, 100]))
    gap.delete(H(2) + 10 * MIN)
    const t = runSleeve(amb, [intent({})], opts({ resolver: minuteResolver(new Map([[BTC, gap]]), c) })).trades[0]
    expect([t.reason, t.unresolvedBars]).toEqual(['stop', 1])
  })

  it('E2: 1H\'te iptal, 1m\'de önce dolum sonra hedef', () => {
    const bars = [bar(0, 102, 102, 102, 102), bar(1, 102, 106.5, 99.8, 101), ...flat(2, 3, 101)]
    const m = new Map([[BTC, minutes(H(1), (k) => (k === 3 ? [101, 99.8] : k === 40 ? [106.5, 101] : [101.5, 100.5]))]])
    const r = runSleeve(bars, [intent({ entry: 'limit', limitPrice: 100, stop: 99, target: 106 })], opts({ resolver: minuteResolver(m, { bothMinute: 0 }) }))
    expect(r.trades.map((t) => [t.entryPrice, t.reason, t.exitPrice])).toEqual([[100, 'target', 106]])
  })
})
