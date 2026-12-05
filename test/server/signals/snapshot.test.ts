import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { addManualLevel } from '../../../src/server/db/levels.ts'
import { listExtremes } from '../../../src/server/db/deep.ts'
import { Bus } from '../../../src/server/bus.ts'
import { NpocTracker } from '../../../src/server/levels/npoc.ts'
import { DeepTracker } from '../../../src/server/levels/deep.ts'
import { DEFAULT_LEVEL_SETTINGS, LevelEngine } from '../../../src/server/levels/engine.ts'
import { snapshotAt } from '../../../src/server/signals/snapshot.ts'
import { vwap } from '../../../src/server/market/vwap.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { seedDeep } from '../../helpers/deep.ts'
import { DAY, MIN } from '../../../src/shared/time.ts'
import type { Candle } from '../../../src/shared/types.ts'

const SYM = 'BTC-USDT-SWAP'
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }

function deps(db: ReturnType<typeof openDb>, settings = DEFAULT_LEVEL_SETTINGS) {
  return { db, symbol: SYM, inst, tracker: new NpocTracker(db, inst), deep: new DeepTracker(db, inst), settings }
}
/** Seyrek tek mumlar: ts → kısmi alanlar. */
function put(db: ReturnType<typeof openDb>, rows: Array<[number, Partial<Candle>]>): void {
  for (const [ts, p] of rows) upsertCandles(db, SYM, makeCandles(ts, 1, () => p))
}
const price = (levels: Array<{ id: string; price: number }>, id: string) => levels.find(l => l.id === id)?.price

describe('snapshotAt: lookahead yok', () => {
  it('gün sınırı: 23:45 mumu için PDH = bir önceki günün yükseği', () => {
    const db = openDb(':memory:')
    const d1 = Date.UTC(2026, 11, 1)
    const d2 = d1 + DAY
    const openTs = d2 + 23 * 60 * MIN + 45 * MIN
    put(db, [[d1 + 12 * 60 * MIN, { h: 110 }], [openTs, {}], [openTs + 5 * MIN, { h: 130 }], [d2 + DAY, {}]])
    const s = snapshotAt(deps(db), openTs, openTs + 15 * MIN)
    expect(price(s.levels, `PDH:${d1}`)).toBe(110)
    expect(s.levels.some(l => l.kind === 'PDH' && l.price === 130)).toBe(false)
  })

  it('pazartesi 00:00 sınırı: PWH = önceki haftanın yükseği', () => {
    const db = openDb(':memory:')
    const w0 = Date.UTC(2026, 10, 23) // pazartesi
    const w1 = w0 + 7 * DAY
    const openTs = w1 + 7 * DAY - 15 * MIN // pazar 23:45
    put(db, [[w0 + 2 * DAY, { h: 120 }], [w1 + 2 * DAY, { h: 140 }], [openTs, {}], [openTs + 5 * MIN, { h: 170 }]])
    const s = snapshotAt(deps(db), openTs, openTs + 15 * MIN)
    expect(price(s.levels, `PWH:${w0}`)).toBe(120)
    expect(s.levels.some(l => l.kind === 'PWH' && l.price !== 120)).toBe(false)
  })

  it('ayın 1’i 00:00 sınırı: PMH = önceki ayın yükseği', () => {
    const db = openDb(':memory:')
    const oct = Date.UTC(2026, 9, 1)
    const openTs = Date.UTC(2026, 11, 1) - 15 * MIN // 30 Kasım 23:45
    put(db, [[oct + 14 * DAY, { h: 150 }], [Date.UTC(2026, 10, 10), { h: 140 }], [openTs, {}], [openTs + 5 * MIN, { h: 160 }]])
    const s = snapshotAt(deps(db), openTs, openTs + 15 * MIN)
    expect(price(s.levels, `PMH:${oct}`)).toBe(150)
    expect(s.levels.some(l => l.kind === 'PMH' && l.price !== 150)).toBe(false)
  })
})

describe('snapshotAt: nPOC', () => {
  const d1 = Date.UTC(2026, 11, 1)
  const d3 = d1 + 2 * DAY
  const openTs = d3 + 10 * 60 * MIN
  function seed() {
    const db = openDb(':memory:')
    upsertCandles(db, SYM, makeCandles(d1, 1440))
    upsertCandles(db, SYM, makeCandles(d1 + DAY, 1440))
    // gün 3: 101'de; 10:05 mumu gün-1 POC'una (100.05) değer
    upsertCandles(db, SYM, makeCandles(d3, 700, i => ({ o: 101, h: 101, l: 101, c: 101, ...(i === 605 ? { l: 99 } : {}) })))
    const d = deps(db)
    d.tracker.ensureProfiles(d3 + 700 * MIN, DEFAULT_LEVEL_SETTINGS.npoc)
    return { db, d }
  }

  it('tetik mumunun içinde dokunulan nPOC açılışta hâlâ dokunulmamış sayılır', () => {
    const { d } = seed()
    const s = snapshotAt(d, openTs, openTs + 15 * MIN)
    expect(s.levels.some(l => l.id === `NPOC_D:${d1}`)).toBe(true)
  })

  it('tetik mumundan sonra açılan mum için o nPOC yoktur', () => {
    const { d } = seed()
    const s = snapshotAt(d, openTs + 15 * MIN, openTs + 30 * MIN)
    expect(s.levels.some(l => l.id === `NPOC_D:${d1}`)).toBe(false)
  })
})

describe('snapshotAt: VWAP, bölgeler, ayarlar', () => {
  const d3 = Date.UTC(2026, 11, 3)
  const openTs = d3 + 10 * 60 * MIN
  const closeTs = openTs + 15 * MIN
  function seed() {
    const db = openDb(':memory:')
    upsertCandles(db, SYM, makeCandles(d3, 700, i => ({
      o: 100, h: 100 + (i % 7), l: 99, c: 100 + (i % 3), volCoin: 1 + (i % 5),
    })))
    // kapanış dakikasında (dahil olmamalı) aşırı hacim
    upsertCandles(db, SYM, makeCandles(closeTs, 1, () => ({ h: 500, l: 500, c: 500, volCoin: 1000 })))
    return db
  }

  it('VWAP_D = gün başından closeTs’ye (closeTs hariç), id çapayla', () => {
    const db = seed()
    const s = snapshotAt(deps(db), openTs, closeTs)
    const expected = vwap(db.prepare(
      'SELECT ts, o, h, l, c, vol_coin AS volCoin FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ?',
    ).all(SYM, d3, closeTs) as unknown as Candle[])!
    expect(price(s.levels, `VWAP_D:${d3}`)).toBeCloseTo(expected, 9)
    expect(s.levels.some(l => l.id === `VWAP_W:${Date.UTC(2026, 11, 3) - 3 * DAY}`)).toBe(true) // Pzt 30 Kasım
  })

  it('staticZones VWAP üyesi içermez, zones içerir', () => {
    const db = openDb(':memory:')
    upsertCandles(db, SYM, makeCandles(d3, 700)) // her şey 100: DO ≈ VWAP
    const s = snapshotAt(deps(db), openTs, closeTs)
    expect(s.zones.some(z => z.members.some(m => m.family === 'vwap'))).toBe(true)
    expect(s.staticZones.length).toBeGreaterThan(0)
    expect(s.staticZones.every(z => z.members.every(m => m.family !== 'vwap'))).toBe(true)
  })

  it('kaynak anahtarı ve manuel seviye uygulanır', () => {
    const db = seed()
    const id = addManualLevel(db, SYM, 101, 'm')
    const off = { ...DEFAULT_LEVEL_SETTINGS, sources: { ...DEFAULT_LEVEL_SETTINGS.sources, vwap: false } }
    const s = snapshotAt(deps(db, off), openTs, closeTs)
    expect(s.levels.some(l => l.family === 'vwap')).toBe(false)
    expect(s.levels.some(l => l.id === `MANUAL:${id}`)).toBe(true)
  })

  it('tol1h: açılış fiyatına göre, ATR yoksa pct·fiyat', () => {
    const db = openDb(':memory:')
    upsertCandles(db, SYM, makeCandles(d3, 700, () => ({ o: 200, h: 200, l: 200, c: 200 })))
    const s = snapshotAt(deps(db), openTs, closeTs)
    expect(s.tol1h).toBeCloseTo(0.0015 * 200, 9)
  })

  it('açılışta mum yoksa boş sonuç', () => {
    const db = openDb(':memory:')
    const s = snapshotAt(deps(db), openTs, closeTs)
    expect(s).toEqual({ levels: [], zones: [], staticZones: [], tol1h: 0 })
  })
})

describe('snapshotAt: derin seviyeler', () => {
  it('tetik mumunun içinde (stored yoluyla) dokunulan derin seviye açılışta vardır; önceden dokunulan görünmez', () => {
    const db = openDb(':memory:')
    const { asOf } = seedDeep(db, SYM)
    const bus = new Bus()
    const openTs = asOf + 15 * MIN
    const touchTs = openTs + 5 * MIN
    let now = asOf
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => now })
    engine.init()
    engine.start()
    // Canlı yol: 1m mumları kaydedilir ve candle1m:stored yayınlanır; 51.400 fitili Ekim dibini (51.500) keser.
    for (const c of makeCandles(asOf, 45, i => (asOf + i * MIN === touchTs
      ? { o: 55000, h: 55000, l: 51400, c: 55000 } : { o: 55000, h: 55000, l: 55000, c: 55000 }))) {
      upsertCandles(db, SYM, [c])
      now = c.ts + MIN
      bus.emit('candle1m:stored', { symbol: SYM, candle: c, live: true })
    }
    engine.stop()
    const oct = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === Date.UTC(2026, 9, 1) && e.side === 'L')!
    expect(oct.touchedAt).toBe(touchTs)
    const d = deps(db)
    const nmlOct = `NML:${Date.UTC(2026, 9, 1)}`
    const nmlAug = `NML:${Date.UTC(2026, 7, 1)}`
    const s = snapshotAt(d, openTs, openTs + 15 * MIN)
    expect(price(s.levels, nmlOct)).toBe(51500)
    expect(price(s.levels, nmlAug)).toBe(49000)
    const later = snapshotAt(d, openTs + 15 * MIN, openTs + 30 * MIN)
    expect(later.levels.some(l => l.id === nmlOct)).toBe(false)
    expect(price(later.levels, nmlAug)).toBe(49000)
  })
})

describe('snapshotAt: levelShift (kontrol denemesi)', () => {
  const d3 = Date.UTC(2026, 11, 3)
  const openTs = d3 + 10 * 60 * MIN
  const closeTs = openTs + 15 * MIN
  function seed() {
    const db = openDb(':memory:')
    upsertCandles(db, SYM, makeCandles(d3 - DAY, 1440, i => ({ o: 100, h: 100 + (i % 11), l: 95, c: 100, volCoin: 1 + (i % 4) })))
    upsertCandles(db, SYM, makeCandles(d3, 700, i => ({ o: 100, h: 100 + (i % 7), l: 99, c: 100 + (i % 3), volCoin: 1 + (i % 5) })))
    addManualLevel(db, SYM, 101, 'm')
    return db
  }

  it('0 ve verilmemiş: aynı sonuç; f: her seviyenin fiyatı (1 + f) ile çarpılır, kimlikler ve aileler aynı kalır', () => {
    const db = seed()
    const plain = snapshotAt(deps(db), openTs, closeTs)
    expect(snapshotAt({ ...deps(db), levelShift: 0 }, openTs, closeTs)).toEqual(plain)
    expect(plain.levels.length).toBeGreaterThan(5)
    expect(new Set(plain.levels.map(l => l.family)).size).toBeGreaterThan(2) // günlük/haftalık/vwap/manuel...
    const up = snapshotAt({ ...deps(db), levelShift: 0.02 }, openTs, closeTs)
    expect(up.levels.map(l => l.id)).toEqual(plain.levels.map(l => l.id))
    for (const [i, l] of plain.levels.entries()) expect(up.levels[i]!.price).toBeCloseTo(l.price * 1.02, 9)
    const down = snapshotAt({ ...deps(db), levelShift: -0.05 }, openTs, closeTs)
    for (const [i, l] of plain.levels.entries()) expect(down.levels[i]!.price).toBeCloseTo(l.price * 0.95, 9)
  })

  it('bölgeler kaymış seviyelerden kurulur; tol1h açılışa göre, kaymaz', () => {
    const db = seed()
    const plain = snapshotAt(deps(db), openTs, closeTs)
    const up = snapshotAt({ ...deps(db), levelShift: 0.02 }, openTs, closeTs)
    expect(up.tol1h).toBe(plain.tol1h)
    expect(up.zones.length).toBe(plain.zones.length)
    expect(up.staticZones.length).toBe(plain.staticZones.length)
    for (const [i, z] of plain.zones.entries()) {
      expect(up.zones[i]!.low).toBeCloseTo(z.low * 1.02, 9)
      expect(up.zones[i]!.high).toBeCloseTo(z.high * 1.02, 9)
      expect(up.zones[i]!.members.map(m => m.id)).toEqual(z.members.map(m => m.id))
      for (const [j, m] of z.members.entries()) expect(up.zones[i]!.members[j]!.price).toBeCloseTo(m.price * 1.02, 9)
    }
  })
})
