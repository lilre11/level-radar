import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { getCandles, upsertCandles } from '../../../src/server/db/candles.ts'
import { kvSet } from '../../../src/server/db/kv.ts'
import { addManualLevel, deleteManualLevel } from '../../../src/server/db/levels.ts'
import { listAlerts } from '../../../src/server/db/alerts.ts'
import { Bus } from '../../../src/server/bus.ts'
import { AlertEngine } from '../../../src/server/alerts/engine.ts'
import { DEFAULT_LEVEL_SETTINGS, LevelEngine } from '../../../src/server/levels/engine.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { DAY, HOUR, MIN } from '../../../src/shared/time.ts'
import type { Candle } from '../../../src/shared/types.ts'
import type { LevelAlert } from '../../../src/shared/alerts.ts'

const SYM = 'BTC-USDT-SWAP'
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const T0 = Date.UTC(2026, 11, 7) // pazartesi 00:00

/** Yalnızca manuel seviyeler. */
const LEVELS = {
  ...DEFAULT_LEVEL_SETTINGS,
  sources: { daily: false, weekly: false, monthly: false, npoc: false, vwap: false, va: false, manual: true },
}

/** Düz mum: o=c=p, h/l ±0,25. */
const flat = (p: number): Partial<Candle> => ({ o: p, h: p + 0.25, l: p - 0.25, c: p })

function setup() {
  const db = openDb(':memory:')
  const bus = new Bus()
  kvSet(db, 'levelSettings', LEVELS)
  const levels = new LevelEngine({ db, bus, instruments: [inst], now: () => T0 + DAY })
  const engine = new AlertEngine({ db, bus, instruments: [inst], levels })
  const emitted: LevelAlert[] = []
  bus.on('alert:new', a => emitted.push(a))
  engine.start()
  const put = (ts: number, p: Partial<Candle>) => upsertCandles(db, SYM, makeCandles(ts, 1, () => ({ volCoin: 1, volQuote: 1, ...p })))
  /** `ts` açılışlı mumu yazar ve candle1m:stored olayını yayar. */
  const store = (ts: number, p: Partial<Candle>, live = true) => {
    put(ts, p)
    bus.emit('candle1m:stored', { symbol: SYM, candle: getCandles(db, SYM, ts, ts + MIN)[0]!, live })
  }
  return { db, bus, engine, emitted, put, store }
}

describe('AlertEngine', () => {
  it('alttan dokunma: tek alarm, fiyat = high, komşu bölgeler, saklanır ve yayınlanır', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'destek')
    addManualLevel(db, SYM, 110, 'direnç')
    put(T0, flat(98))
    store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      ts: T0 + MIN, symbol: SYM, side: 'from_below', price: 100.5, zoneLow: 100, zoneHigh: 100, nextAbove: 110, nextBelow: null, sent: false,
    })
    expect(emitted[0]!.members.map(m => m.label)).toEqual(['destek'])
    expect(listAlerts(db, { limit: 10 })).toEqual(emitted)
  })

  it('üstten dokunma: fiyat = low; önceki kapanış bölgenin içindeyse alarm yok', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    addManualLevel(db, SYM, 100.1, 'b') // tek bölge [100, 100,1]
    put(T0, { o: 100.05, h: 100.05, l: 100.05, c: 100.05 })
    store(T0 + MIN, flat(100.05)) // zaten içinde
    expect(emitted).toHaveLength(0)
    put(T0 + MIN, flat(102))
    store(T0 + 2 * MIN, { o: 102, h: 102.1, l: 100.4, c: 100.6 }) // bölgeye ulaşmadı (low 100,4 > 100,1)
    expect(emitted).toHaveLength(0)
    store(T0 + 3 * MIN, { o: 100.6, h: 100.7, l: 100.05, c: 100.2 }) // önceki kapanış 100,6: üstte
    expect(emitted.map(a => [a.side, a.price])).toEqual([['from_above', 100.05]])
  })

  it('dedup: aynı bölge + yön 4 saat içinde tekrar etmez; sınırda yeniden; zıt yön ayrı alarm', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    put(T0, flat(98))
    store(T0 + MIN, { o: 98, h: 100, l: 97.9, c: 98 }) // 1. alttan
    put(T0 + 2 * MIN, flat(98))
    store(T0 + 3 * MIN, { o: 98, h: 100.2, l: 97.9, c: 98 }) // aynı yön, 2 dk sonra: dedup
    expect(emitted).toHaveLength(1)
    // yukarı geç, üstten dokun: zıt yön yeni alarm
    put(T0 + 4 * MIN, flat(102))
    store(T0 + 5 * MIN, { o: 102, h: 102.1, l: 99.9, c: 101 })
    expect(emitted.map(a => a.side)).toEqual(['from_below', 'from_above'])
    // 1. alarmdan 4 sa - 1 dk sonra alttan: hâlâ dedup; tam 4 sa sonra: yeniden izinli
    put(T0 + 4 * HOUR - MIN, flat(98))
    store(T0 + 4 * HOUR, { o: 98, h: 100, l: 97.9, c: 98 })
    expect(emitted).toHaveLength(2)
    store(T0 + 4 * HOUR + MIN, { o: 98, h: 100, l: 97.9, c: 98 })
    expect(emitted.map(a => a.side)).toEqual(['from_below', 'from_above', 'from_below'])
  })

  /** Dokunuş: `ts - MIN` mumu kapanışı fiyat altında/üstünde, `ts` mumu bölgeye değiyor. */
  const touchBelow = (put: (ts: number, p: Partial<Candle>) => void, store: (ts: number, p: Partial<Candle>) => void, ts: number) => {
    put(ts - MIN, flat(98))
    store(ts, { o: 98, h: 100.05, l: 97.9, c: 98 })
  }

  it('dedup: bölgeye üye katılırsa (VWAP) aralık kesişir → aynı yön 4 saat içinde yeni alarm yok', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    touchBelow(put, store, T0 + MIN) // bölge [100, 100], üye a
    expect(emitted).toHaveLength(1)
    addManualLevel(db, SYM, 100.1, 'vwap') // bölge [100, 100,1], üyeler değişti
    touchBelow(put, store, T0 + 10 * MIN)
    expect(emitted).toHaveLength(1)
    expect(listAlerts(db, { limit: 10 })).toHaveLength(1)
  })

  it('dedup: bölgeden üye düşerse (nPOC) aralık kesişir → yeni alarm yok', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    const b = addManualLevel(db, SYM, 100.1, 'npoc') // bölge [100, 100,1]
    touchBelow(put, store, T0 + MIN)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.members).toHaveLength(2)
    deleteManualLevel(db, b) // bölge [100, 100]
    touchBelow(put, store, T0 + 10 * MIN)
    expect(emitted).toHaveLength(1)
  })

  it('dedup: aralıklar yalnızca uçta buluşursa (eski high = yeni low) yeni alarm yok', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    touchBelow(put, store, T0 + MIN) // [100, 100]
    addManualLevel(db, SYM, 100.1, 'b') // [100, 100,1]: eski high = yeni low = 100
    touchBelow(put, store, T0 + 5 * MIN)
    expect(emitted).toHaveLength(1)
  })

  it('dedup: kesişmeyen bölge ayrı alarm; 4 saat sonra kesişen bölge yeniden alarm; zıt yön ayrı alarm', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    addManualLevel(db, SYM, 105, 'b')
    touchBelow(put, store, T0 + MIN) // yalnızca a'ya değer (high 100,05)
    expect(emitted).toHaveLength(1)
    put(T0 + 2 * MIN, flat(98))
    store(T0 + 3 * MIN, { o: 98, h: 105.05, l: 97.9, c: 98 }) // a dedup, b yeni
    expect(emitted.map(a => a.zoneLow)).toEqual([100, 105])
    // zıt yön: üstten a'ya dokun
    put(T0 + 4 * MIN, flat(102))
    store(T0 + 5 * MIN, { o: 102, h: 102.1, l: 99.9, c: 101 })
    expect(emitted.map(a => a.side)).toEqual(['from_below', 'from_below', 'from_above'])
    // üye katıl: ilk alarmdan (T0+1dk) 4 sa - 1 dk sonra hâlâ dedup, tam 4 sa sonra yeniden izinli
    addManualLevel(db, SYM, 100.1, 'c')
    const first = (): number => emitted.filter(a => a.side === 'from_below' && a.zoneLow === 100).length
    put(T0 + 4 * HOUR - MIN, flat(98))
    store(T0 + 4 * HOUR, { o: 98, h: 100.05, l: 97.9, c: 98 })
    expect(first()).toBe(1)
    store(T0 + 4 * HOUR + MIN, { o: 98, h: 100.05, l: 97.9, c: 98 })
    expect(first()).toBe(2)
  })

  it('bir mum birden çok bölgeye değerse bölge başına bir alarm', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    addManualLevel(db, SYM, 105, 'b')
    addManualLevel(db, SYM, 120, 'c')
    put(T0, flat(98))
    store(T0 + MIN, { o: 98, h: 106, l: 97.9, c: 105.5 })
    expect(emitted.map(a => [a.zoneLow, a.side, a.nextAbove, a.nextBelow])).toEqual([
      [100, 'from_below', 105, null],
      [105, 'from_below', 120, 100],
    ])
  })

  it('önceki mum yoksa (boşluk) alarm üretilmez; canlı olmayan mum yine saklanır', () => {
    const { db, emitted, store, put } = setup()
    addManualLevel(db, SYM, 100, 'a')
    store(T0 + 5 * MIN, { o: 98, h: 100.5, l: 97.9, c: 99 }) // T0+4dk mumu yok
    expect(emitted).toHaveLength(0)
    put(T0 + 9 * MIN, flat(98))
    store(T0 + 10 * MIN, { o: 98, h: 100.5, l: 97.9, c: 99 }, false)
    expect(emitted).toHaveLength(1)
    expect(listAlerts(db, { limit: 10 })).toHaveLength(1)
  })

  it('aynı mum yeniden işlenirse ikinci kayıt oluşmaz', () => {
    const { db, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    put(T0, flat(98))
    store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
    store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
    expect(emitted).toHaveLength(1)
  })

  it('stop() sonrası olaylar işlenmez', () => {
    const { db, engine, emitted, put, store } = setup()
    addManualLevel(db, SYM, 100, 'a')
    engine.stop()
    put(T0, flat(98))
    store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
    expect(emitted).toHaveLength(0)
  })

  describe('dokunma numarası ve retest', () => {
    // Bölge 100: iki dakika arayla alttan, sonra üstten dokunuş (aynı seviye, zıt yön).
    const above = (put: (ts: number, p: Partial<Candle>) => void, store: (ts: number, p: Partial<Candle>) => void, ts: number) => {
      put(ts - MIN, flat(102))
      store(ts, { o: 102, h: 102.1, l: 99.9, c: 101 })
    }

    it('ilk dokunuş: touchNo 1, retest yok', () => {
      const { db, emitted, put, store } = setup()
      addManualLevel(db, SYM, 100, 'a')
      touchBelow(put, store, T0 + MIN)
      expect(emitted.map(a => [a.touchNo, a.retest])).toEqual([[1, false]])
      expect(listAlerts(db, { limit: 10 })[0]).toMatchObject({ touchNo: 1, retest: false })
    })

    it('zıt yönden 1 dk sonra: 2. dokunma ve retest; ikisi de gönderilir; sonraki zıt yön yine retest, aynı yön retest değil', () => {
      const { db, emitted, put, store } = setup()
      addManualLevel(db, SYM, 100, 'a')
      touchBelow(put, store, T0 + MIN)
      above(put, store, T0 + 2 * MIN)
      expect(emitted.map(a => [a.side, a.touchNo, a.retest])).toEqual([['from_below', 1, false], ['from_above', 2, true]])
      // 4 sa sonra tekrar alttan: dedup bitti; 3. dokunma, son dokunuş zıt yönde (from_above) → retest
      touchBelow(put, store, T0 + 4 * HOUR + 3 * MIN)
      expect(emitted.at(-1)).toMatchObject({ side: 'from_below', touchNo: 3, retest: true })
      // aynı yönden hemen sonra (4 sa dedup) engellenir; 4 sa sonra alttan: son dokunuş aynı yön → retest değil, 4. dokunma
      touchBelow(put, store, T0 + 8 * HOUR + 3 * MIN)
      expect(emitted.at(-1)).toMatchObject({ side: 'from_below', touchNo: 4, retest: false })
      expect(listAlerts(db, { limit: 10 }).map(a => a.touchNo).sort()).toEqual([1, 2, 3, 4])
    })

    it('24 saat penceresi: eski dokunuşlar sayılmaz (sınırda dahil değil)', () => {
      const { db, emitted, put, store } = setup()
      addManualLevel(db, SYM, 100, 'a')
      touchBelow(put, store, T0 + MIN)
      // tam 24 sa sonra (ts > since hariç): ilk dokunuş sayılmaz
      touchBelow(put, store, T0 + MIN + 24 * HOUR)
      expect(emitted.at(-1)).toMatchObject({ touchNo: 1, retest: false })
      // 24 sa - 1 dk sonrası: bir önceki dokunuş (24 sa önce değil, 23 sa 59 dk önce) sayılır
      above(put, store, T0 + MIN + 48 * HOUR - MIN)
      expect(emitted.at(-1)).toMatchObject({ side: 'from_above', touchNo: 2, retest: true })
    })
  })

  describe('işlem planı', () => {
    it('alttan dokunuş → long: giriş = mum kapanışı, TP üstteki bölgenin ortası, SL = giriş − 2 × mesafe; alarmla saklanır', () => {
      const { db, emitted, put, store } = setup()
      addManualLevel(db, SYM, 100, 'destek')
      addManualLevel(db, SYM, 110, 'direnç')
      put(T0, flat(98))
      store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
      const plan = emitted[0]!.plan!
      expect(plan).toMatchObject({ dir: 'long', entry: 99, tp: 110, sl: 77, skip: null })
      expect((plan as { feeR: number }).feeR).toBeCloseTo(2 * 0.0005 * 99 / 22, 12) // varsayılan feePct 0,05
      expect(listAlerts(db, { limit: 10 })[0]!.plan).toEqual(plan)
      expect(emitted[0]).toMatchObject({ outcome: null, telegramMsgId: null })
    })

    it('yukarıdan dokunuş → short; retest long\'a çevirir', () => {
      const { db, emitted, put, store } = setup()
      addManualLevel(db, SYM, 90, 'alt')
      addManualLevel(db, SYM, 100, 'a')
      put(T0, flat(102))
      store(T0 + MIN, { o: 102, h: 102.1, l: 99.9, c: 101 }) // yukarıdan, ilk dokunuş
      expect(emitted[0]!.plan).toMatchObject({ dir: 'short', entry: 101, tp: 90, sl: 123, skip: null })
      put(T0 + 2 * MIN, flat(98))
      store(T0 + 3 * MIN, { o: 98, h: 100.05, l: 97.9, c: 99 }) // alttan, zıt yön = retest → short
      expect(emitted[1]).toMatchObject({ side: 'from_below', retest: true })
      expect(emitted[1]!.plan).toMatchObject({ dir: 'short', entry: 99, tp: 90 })
    })

    it('yön tarafında bölge yoksa işlem yok (no_key_level)', () => {
      const { db, emitted, put, store } = setup()
      addManualLevel(db, SYM, 100, 'a')
      put(T0, flat(98))
      store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
      expect(emitted[0]!.plan).toEqual({ dir: 'long', entry: 99, skip: 'no_key_level', feeR: null })
    })

    it('ücret yüzdesi kayıtlı pozisyon ayarından okunur: yüksekse fee_over_cap', () => {
      const { db, emitted, put, store } = setup()
      kvSet(db, 'positionSettings', { feePct: 5 })
      addManualLevel(db, SYM, 100, 'a')
      addManualLevel(db, SYM, 110, 'b')
      put(T0, flat(98))
      store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 })
      expect(emitted[0]!.plan).toMatchObject({ dir: 'long', skip: 'fee_over_cap' })
      expect(listAlerts(db, { limit: 1 })[0]!.plan).toEqual(emitted[0]!.plan)
    })
  })

  describe('levelShift (S12 kontrol denemesi)', () => {
    /** Aynı mum dizisi: verilen levelShift ile kurulan motorun alarmları. */
    function run(levelShift?: number): LevelAlert[] {
      const db = openDb(':memory:')
      const bus = new Bus()
      kvSet(db, 'levelSettings', LEVELS)
      const levels = new LevelEngine({ db, bus, instruments: [inst], now: () => T0 + DAY })
      const engine = new AlertEngine({ db, bus, instruments: [inst], levels, ...(levelShift === undefined ? {} : { levelShift }) })
      engine.start()
      addManualLevel(db, SYM, 100, 'a')
      addManualLevel(db, SYM, 110, 'b')
      const store = (ts: number, p: Partial<Candle>) => {
        upsertCandles(db, SYM, makeCandles(ts, 1, () => ({ volCoin: 1, volQuote: 1, ...p })))
        bus.emit('candle1m:stored', { symbol: SYM, candle: getCandles(db, SYM, ts, ts + MIN)[0]!, live: true })
      }
      store(T0, flat(98))
      store(T0 + MIN, { o: 98, h: 100.5, l: 97.9, c: 99 }) // 100'e alttan dokunur; 101'e (kaymış) dokunmaz
      store(T0 + 2 * MIN, { o: 99, h: 101.05, l: 98.9, c: 99 }) // 100 için dedup; 101'e alttan dokunur
      return listAlerts(db, { limit: 10 }).reverse()
    }

    it('verilmezse ve 0 iken davranış aynı', () => {
      const a = run()
      expect(a.map(x => [x.ts, x.side, x.zoneLow, x.nextAbove])).toEqual([[T0 + MIN, 'from_below', 100, 110]])
      expect(run(0)).toEqual(a)
    })

    it('0,01: seviyeler ve komşu bölge ortası (1 + f) ile çarpılır', () => {
      const a = run(0.01)
      expect(a).toHaveLength(1)
      expect(a[0]!.ts).toBe(T0 + 2 * MIN)
      expect(a[0]!.zoneLow).toBeCloseTo(101, 9)
      expect(a[0]!.nextAbove).toBeCloseTo(111.1, 9)
      expect(a[0]!.members[0]!.price).toBeCloseTo(101, 9)
    })
  })
})
