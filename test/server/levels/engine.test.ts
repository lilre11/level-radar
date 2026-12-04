import { afterEach, describe, it, expect, vi } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { upsertCandles1h } from '../../../src/server/db/candles1h.ts'
import { kvSet } from '../../../src/server/db/kv.ts'
import { addManualLevel, listProfiles, upsertProfile } from '../../../src/server/db/levels.ts'
import { Bus } from '../../../src/server/bus.ts'
import { LevelEngine, DEFAULT_LEVEL_SETTINGS } from '../../../src/server/levels/engine.ts'
import { deepReadyKey } from '../../../src/server/levels/deep.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { hourlyFlat, seedDeep } from '../../helpers/deep.ts'
import { DAY, HOUR, MIN } from '../../../src/shared/time.ts'
import type { Candle, LevelsPayload } from '../../../src/shared/types.ts'

const SYM = 'BTC-USDT-SWAP'
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const d1 = Date.UTC(2026, 11, 1) // Salı
const d2 = d1 + DAY
const d3 = d2 + DAY
const NOW = d3 + 10 * HOUR

function setup(opts: { upto?: number } = {}) {
  const db = openDb(':memory:')
  const bus = new Bus()
  let now = NOW
  upsertCandles(db, SYM, makeCandles(d1, 1440, i => (i === 10 ? { h: 101.5, l: 99 } : {})))
  upsertCandles(db, SYM, makeCandles(d2, 1440, i => (i === 20 ? { h: 105, l: 95 } : {})))
  upsertCandles(db, SYM, makeCandles(d3, opts.upto ?? 600))
  const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => now })
  return { db, bus, engine, setNow: (t: number) => { now = t } }
}
const tick = (bus: Bus, last: number) => bus.emit('ticker', { symbol: SYM, last, open24h: last, ts: NOW })
const kinds = (p: LevelsPayload) => p.levels.map(l => l.kind)
afterEach(() => { vi.restoreAllMocks() })

describe('LevelEngine', () => {
  it('init + ticker: statik, VWAP ve bölgeler', () => {
    const { bus, engine } = setup()
    engine.start()
    engine.init()
    tick(bus, 100)
    engine.recompute(SYM)
    const p = engine.get(SYM)
    expect(kinds(p)).toEqual(expect.arrayContaining(['PDH', 'PDL', 'DO', 'VWAP_D', 'VWAP_W']))
    expect(p.levels.find(l => l.id === `VWAP_D:${d3}`)).toBeDefined()
    expect(p.zones.length).toBeGreaterThan(0)
    expect(p.price).toBe(100)
    expect(p.tol).toBeCloseTo(0.15, 9) // 1h mum var ama ATR=0 → pct·fiyat
  })

  it('candle1m:stored → levels:update bir kez', () => {
    const { bus, engine } = setup()
    engine.init()
    engine.start()
    const got: LevelsPayload[] = []
    bus.on('levels:update', p => got.push(p))
    const candle: Candle = makeCandles(d3 + 600 * MIN, 1)[0]!
    bus.emit('candle1m:stored', { symbol: SYM, candle, live: true })
    expect(got).toHaveLength(1)
    expect(got[0]!.symbol).toBe(SYM)
  })

  it('ticker yeniden hesap yapmaz ama fiyatı günceller', () => {
    const { bus, engine } = setup()
    engine.init()
    engine.start()
    let n = 0
    bus.on('levels:update', () => { n++ })
    tick(bus, 123)
    expect(n).toBe(0)
    engine.recompute(SYM)
    expect(engine.get(SYM).price).toBe(123)
    expect(n).toBe(1)
  })

  it('ticker yoksa fiyat = son 1m kapanış', () => {
    const { engine } = setup()
    engine.recompute(SYM)
    expect(engine.get(SYM).price).toBe(100)
  })

  it('kapalı aile süzülür', () => {
    const { db, bus, engine } = setup()
    tick(bus, 100)
    engine.start()
    kvSet(db, 'levelSettings', { ...DEFAULT_LEVEL_SETTINGS, sources: { ...DEFAULT_LEVEL_SETTINGS.sources, vwap: false } })
    engine.recompute(SYM)
    expect(kinds(engine.get(SYM)).some(k => k.startsWith('VWAP'))).toBe(false)
    expect(kinds(engine.get(SYM))).toContain('PDH')
  })

  it('manuel seviye MANUAL:id', () => {
    const { db, engine } = setup()
    const id = addManualLevel(db, SYM, 110, 'benim')
    engine.recompute(SYM)
    const l = engine.get(SYM).levels.find(x => x.id === `MANUAL:${id}`)
    expect(l).toMatchObject({ kind: 'MANUAL', family: 'manual', price: 110, label: 'benim' })
  })

  it('PDH’yi kesen forming mum aynı dakikada iki kez → tek touch; yeni dakikada yeniden', () => {
    const { bus, engine } = setup()
    engine.init()
    engine.start()
    tick(bus, 100)
    engine.recompute(SYM)
    const pdh = engine.get(SYM).levels.find(l => l.kind === 'PDH')!
    expect(pdh.price).toBe(105)
    const touches: Array<{ id: string; ts: number; price: number }> = []
    bus.on('level:touch', t => touches.push({ id: t.level.id, ts: t.ts, price: t.price }))
    const ts = NOW
    const c = { ...makeCandles(ts, 1)[0]!, h: 106, l: 99, c: 104 }
    bus.emit('candle1m:forming', { symbol: SYM, candle: c })
    bus.emit('candle1m:forming', { symbol: SYM, candle: { ...c, c: 105.5 } })
    expect(touches.filter(t => t.id === pdh.id)).toEqual([{ id: pdh.id, ts, price: 104 }])
    bus.emit('candle1m:forming', { symbol: SYM, candle: { ...c, ts: ts + MIN } })
    expect(touches.filter(t => t.id === pdh.id)).toHaveLength(2)
  })

  it('nPOC dokunuşu level:touch olarak yayınlanır', () => {
    const db = openDb(':memory:')
    const bus = new Bus()
    upsertCandles(db, SYM, makeCandles(d1, 1440))
    upsertCandles(db, SYM, makeCandles(d2, 1440, () => ({ o: 120, h: 120, l: 120, c: 120 })))
    upsertCandles(db, SYM, makeCandles(d3, 600, () => ({ o: 120, h: 120, l: 120, c: 120 })))
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => NOW })
    engine.init()
    engine.start()
    tick(bus, 101)
    engine.recompute(SYM)
    const npoc = engine.get(SYM).levels.find(l => l.id === `NPOC_D:${d1}`)!
    expect(npoc).toBeDefined()
    const ids: string[] = []
    bus.on('level:touch', t => ids.push(t.level.id))
    bus.emit('candle1m:forming', { symbol: SYM, candle: { ...makeCandles(NOW, 1)[0]!, h: 101, l: 99 } })
    expect(ids).toContain(npoc.id)
    engine.recompute(SYM)
    expect(engine.get(SYM).levels.some(l => l.id === npoc.id)).toBe(false)
  })

  it('1h mum yokken (ATR null) tol = 0.0015·fiyat, çökme yok', () => {
    const db = openDb(':memory:')
    const bus = new Bus()
    upsertCandles(db, SYM, makeCandles(d3, 30))
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => d3 + 30 * MIN })
    tick(bus, 100)
    engine.start()
    engine.recompute(SYM)
    expect(engine.get(SYM).tol).toBeCloseTo(0.15, 9)
  })

  it('mum yok → boş payload, çökmez', () => {
    const db = openDb(':memory:')
    const bus = new Bus()
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => NOW })
    engine.init()
    expect(engine.get(SYM)).toEqual({ symbol: SYM, levels: [], zones: [], tol: 0, price: null })
  })

  it('gün sınırında ensureProfiles: yeni günün önceki-gün VA seviyeleri yeniden başlatmadan çıkar', () => {
    const db = openDb(':memory:')
    const bus = new Bus()
    upsertCandles(db, SYM, makeCandles(d1, 1440))
    upsertCandles(db, SYM, makeCandles(d2, 1440))
    let now = d2 - MIN // gün-1 henüz tamamlanmadı sayılır... init'te profil yok
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => now })
    engine.init()
    expect(kinds(engine.get(SYM))).not.toContain('VAH')
    engine.start()
    // Gün-2 başlıyor: gün-1'in son mumu depolandı
    now = d2 + MIN
    bus.emit('candle1m:stored', { symbol: SYM, candle: makeCandles(d2 - MIN, 1)[0]!, live: true })
    const p = engine.get(SYM)
    expect(kinds(p)).toEqual(expect.arrayContaining(['VAH', 'VAL']))
    expect(p.levels.find(l => l.kind === 'VAH')!.id).toBe(`VAH:${d1}`)
  })

  it('candle1m:stored: kayıtlı mumun H/L\'si değen nPOC işaretlenir (forming olmadan)', () => {
    const db = openDb(':memory:')
    const bus = new Bus()
    upsertCandles(db, SYM, makeCandles(d1, 1440))
    upsertCandles(db, SYM, makeCandles(d2, 1440, () => ({ o: 120, h: 120, l: 120, c: 120 })))
    upsertCandles(db, SYM, makeCandles(d3, 600, () => ({ o: 120, h: 120, l: 120, c: 120 })))
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => NOW })
    engine.init()
    engine.start()
    tick(bus, 101)
    engine.recompute(SYM)
    expect(engine.get(SYM).levels.some(l => l.id === `NPOC_D:${d1}`)).toBe(true)
    const candle = { ...makeCandles(NOW, 1)[0]!, h: 101, l: 99 }
    bus.emit('candle1m:stored', { symbol: SYM, candle, live: true })
    expect(listProfiles(db, SYM, 'D', 0).find(p => p.sessionStart === d1)!.touchedAt).toBe(NOW)
    expect(engine.get(SYM).levels.some(l => l.id === `NPOC_D:${d1}`)).toBe(false)
  })

  it('trackerFor ve settings public; bilinmeyen sembol hata', () => {
    const { engine } = setup()
    expect(engine.trackerFor(SYM)).toBeDefined()
    expect(engine.settings()).toEqual(DEFAULT_LEVEL_SETTINGS)
    expect(() => engine.trackerFor('XYZ')).toThrow(/XYZ/)
  })

  it('stop() sonrası olaylar işlenmez', () => {
    const { bus, engine } = setup()
    engine.start()
    engine.stop()
    let n = 0
    bus.on('levels:update', () => { n++ })
    bus.emit('candle1m:stored', { symbol: SYM, candle: makeCandles(NOW, 1)[0]!, live: true })
    expect(n).toBe(0)
  })
})

describe('LevelEngine: derin seviyeler', () => {
  const NML_OCT = `NML:${Date.UTC(2026, 9, 1)}`
  const NML_AUG = `NML:${Date.UTC(2026, 7, 1)}`
  /** seedDeep + asOf'ta 55.000'de tek 1m mum (fiyat; derin düşükleri kesmez). */
  function deepSetup() {
    const db = openDb(':memory:')
    const bus = new Bus()
    const { asOf } = seedDeep(db, SYM)
    upsertCandles(db, SYM, makeCandles(asOf, 1, () => ({ o: 55000, h: 55000, l: 55000, c: 55000 })))
    let now = asOf + MIN
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => now })
    engine.start()
    return { db, bus, engine, asOf, setNow: (t: number) => { now = t } }
  }
  const ids = (p: LevelsPayload) => p.levels.map(l => l.id)

  it('derin seviye yükte ve bölgede', () => {
    const { engine } = deepSetup()
    engine.init()
    const p = engine.get(SYM)
    expect(p.price).toBe(55000)
    expect(p.levels.find(l => l.id === NML_OCT)).toMatchObject({ kind: 'NML', family: 'monthly', price: 51500 })
    expect(ids(p)).toContain(NML_AUG)
    expect(p.zones.some(z => z.members.some(m => m.id === NML_OCT))).toBe(true)
  })

  it('derin seviyeye dokunuş bir kez level:touch yayar', () => {
    const { bus, engine, asOf } = deepSetup()
    engine.init()
    const touches: Array<{ id: string; label: string }> = []
    bus.on('level:touch', t => touches.push({ id: t.level.id, label: t.level.label }))
    const c = { ...makeCandles(asOf + MIN, 1)[0]!, o: 55000, h: 55000, l: 51400, c: 51600 }
    bus.emit('candle1m:forming', { symbol: SYM, candle: c })
    bus.emit('candle1m:forming', { symbol: SYM, candle: { ...c, c: 51450 } })
    expect(touches.filter(t => t.id === NML_OCT)).toEqual([{ id: NML_OCT, label: 'Ay D 2026-10' }])
    engine.recompute(SYM) // now aynı
    expect(ids(engine.get(SYM))).not.toContain(NML_OCT)
    expect(ids(engine.get(SYM))).toContain(NML_AUG)
  })

  it('yaşlanmış 1m H oturumu canlıda dokunulunca emekli olur', () => {
    const { db, bus, engine, asOf } = deepSetup()
    const start = Date.UTC(2026, 2, 2) // pazartesi; 182 günden eski
    upsertProfile(db, { symbol: SYM, session: 'W', sessionStart: start, rowSize: 10, poc: 48000, vah: 48100, val: 47900, touchedAt: null }, '1m')
    engine.init()
    const id = `NPOC_W:${start}`
    expect(engine.get(SYM).levels.find(l => l.id === id)).toMatchObject({ kind: 'NPOC_W', family: 'npoc', price: 48000 })
    const touched: string[] = []
    bus.on('level:touch', t => touched.push(t.level.id))
    const c = { ...makeCandles(asOf + MIN, 1)[0]!, o: 55000, h: 55000, l: 47900, c: 48500 }
    bus.emit('candle1m:forming', { symbol: SYM, candle: c })
    bus.emit('candle1m:forming', { symbol: SYM, candle: { ...c, c: 48200 } })
    expect(touched.filter(x => x === id)).toHaveLength(1)
    expect(listProfiles(db, SYM, 'W', start).find(p => p.sessionStart === start)!.touchedAt).toBe(asOf + MIN)
    engine.recompute(SYM)
    expect(ids(engine.get(SYM))).not.toContain(id)
  })

  it("kapalıyken gelen dokunuş init'te işlenir", () => {
    const { db, engine, asOf, setNow } = deepSetup()
    engine.init()
    expect(ids(engine.get(SYM))).toContain(NML_OCT)
    upsertCandles(db, SYM, makeCandles(asOf + 5 * MIN, 1, () => ({ o: 55000, h: 55000, l: 51400, c: 55000 })))
    setNow(asOf + 10 * MIN)
    engine.init()
    expect(ids(engine.get(SYM))).not.toContain(NML_OCT)
    expect(ids(engine.get(SYM))).toContain(NML_AUG)
  })

  it("derin kurulum hatası init'i durdurmaz: yeniden hesap yapılır, hata loglanır", () => {
    const { bus, engine } = deepSetup()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(engine.deepFor(SYM), 'ensure').mockImplementation(() => { throw new Error('disk dolu') })
    let n = 0
    bus.on('levels:update', () => { n++ })
    expect(() => engine.init()).not.toThrow()
    expect(n).toBe(1)
    expect(engine.get(SYM).price).toBe(55000)
    expect(err).toHaveBeenCalledWith(`[derin] ${SYM} derin seviyeler kurulamadı: disk dolu`)
  })

  it('ensure sonrası izleme listesi yenilenir: yeni kurulan yıllık POC tek kez dokunulur ve yükten düşer', () => {
    const db = openDb(':memory:')
    const bus = new Bus()
    const Y25 = Date.UTC(2025, 0, 1)
    const Y26 = Date.UTC(2026, 0, 1)
    // 1H deposu 2025'in son saatinden önce biter: yıl dönemi henüz kurulamaz.
    upsertCandles1h(db, SYM, hourlyFlat(Y25, Y26 - HOUR, 100))
    kvSet(db, deepReadyKey(SYM), true)
    upsertCandles(db, SYM, makeCandles(Y26, 7, () => ({ o: 110, h: 110, l: 110, c: 110 })))
    let now = Y26 + 7 * MIN
    const engine = new LevelEngine({ db, bus, instruments: [inst], now: () => now })
    engine.init()
    engine.start()
    const id = `NPOC_Y:${Y25}`
    const touches: string[] = []
    bus.on('level:touch', t => touches.push(t.level.id))
    // Yıl açıkken gelen oluşan mum izleme listesini yükler (Y satırı yok).
    bus.emit('candle1m:forming', { symbol: SYM, candle: makeCandles(Y26 + 6 * MIN, 1, () => ({ o: 110, h: 110, l: 110, c: 110 }))[0]! })
    expect(engine.get(SYM).levels.map(l => l.id)).not.toContain(id)
    // Kapanış saati gelir, derin seviyeler tazelenir: 2025 yıllık POC'u kurulur.
    upsertCandles1h(db, SYM, hourlyFlat(Y26 - HOUR, Y26, 100))
    engine.refreshDeep(SYM)
    expect(engine.get(SYM).levels.map(l => l.id)).toContain(id)
    // İki ayrı dakikada POC'u kesen mumlar: dokunuş bir kez, sonra yükte yok.
    const cross = (ts: number) => makeCandles(ts, 1, () => ({ o: 110, h: 111, l: 99, c: 105 }))[0]!
    bus.emit('candle1m:forming', { symbol: SYM, candle: cross(Y26 + 7 * MIN) })
    upsertCandles(db, SYM, [cross(Y26 + 7 * MIN)])
    now = Y26 + 8 * MIN
    bus.emit('candle1m:stored', { symbol: SYM, candle: cross(Y26 + 7 * MIN), live: true })
    bus.emit('candle1m:forming', { symbol: SYM, candle: cross(Y26 + 8 * MIN) })
    expect(touches.filter(x => x === id)).toHaveLength(1)
    expect(listProfiles(db, SYM, 'Y', 0)[0]!.touchedAt).toBe(Y26 + 7 * MIN)
    expect(engine.get(SYM).levels.map(l => l.id)).not.toContain(id)
  })

  it("yaş sınırını kapalıyken geçen H oturumunun kapalıyken gelen dokunuşu init'te işlenir", () => {
    const { db, engine, asOf, setNow } = deepSetup()
    const start = Date.UTC(2026, 5, 8) // pazartesi; asOf + 1 dk'da 182 günün hemen içinde
    expect(start).toBeGreaterThanOrEqual(asOf + MIN - DEFAULT_LEVEL_SETTINGS.npoc.maxAgeDays.W * DAY)
    upsertProfile(db, { symbol: SYM, session: 'W', sessionStart: start, rowSize: 10, poc: 48000, vah: 48100, val: 47900, touchedAt: null }, '1m')
    engine.init()
    const id = `NPOC_W:${start}`
    // Kapalıyken: sınır geçilir ve POC'u kesen 1m mumu olaysız yazılır.
    const ts = asOf + 2 * DAY
    upsertCandles(db, SYM, makeCandles(ts, 1, () => ({ o: 55000, h: 55000, l: 47900, c: 55000 })))
    const later = start + DEFAULT_LEVEL_SETTINGS.npoc.maxAgeDays.W * DAY + HOUR
    expect(later).toBeGreaterThan(ts)
    setNow(later)
    engine.init()
    expect(listProfiles(db, SYM, 'W', start).find(p => p.sessionStart === start)!.touchedAt).toBe(ts)
    expect(ids(engine.get(SYM))).not.toContain(id)
  })

  it('deep içermeyen kayıtlı ayar varsayılanla birleşir', () => {
    const { db, engine } = deepSetup()
    kvSet(db, 'levelSettings', { ...DEFAULT_LEVEL_SETTINGS, deep: undefined })
    expect(engine.settings().deep.maxDistancePct).toBe(15)
    engine.init()
    expect(ids(engine.get(SYM))).toContain(NML_OCT)
  })

  it('sources.monthly kapalıyken NML yok', () => {
    const { db, engine } = deepSetup()
    kvSet(db, 'levelSettings', { ...DEFAULT_LEVEL_SETTINGS, sources: { ...DEFAULT_LEVEL_SETTINGS.sources, monthly: false } })
    engine.init()
    expect(engine.get(SYM).levels.some(l => l.kind === 'NML')).toBe(false)
  })

  it('refreshDeep: hazır olunca kurar ve yeniden hesaplar; deepFor bilinmeyen sembolde hata', () => {
    const { db, bus, engine } = deepSetup()
    kvSet(db, deepReadyKey(SYM), false)
    engine.init()
    expect(ids(engine.get(SYM))).not.toContain(NML_OCT)
    kvSet(db, deepReadyKey(SYM), true)
    let n = 0
    bus.on('levels:update', () => { n++ })
    engine.refreshDeep(SYM)
    expect(n).toBe(1)
    expect(ids(engine.get(SYM))).toContain(NML_OCT)
    expect(engine.deepFor(SYM)).toBeDefined()
    expect(engine.deepFor(SYM)).toBe(engine.deepFor(SYM)) // tek örnek: izleme listesi çağrılar arasında korunur
    expect(() => engine.deepFor('XYZ')).toThrow(/XYZ/)
  })
})
