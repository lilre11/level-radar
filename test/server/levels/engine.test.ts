import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { kvSet } from '../../../src/server/db/kv.ts'
import { addManualLevel, listProfiles } from '../../../src/server/db/levels.ts'
import { Bus } from '../../../src/server/bus.ts'
import { LevelEngine, DEFAULT_LEVEL_SETTINGS } from '../../../src/server/levels/engine.ts'
import { makeCandles } from '../../helpers/candles.ts'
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
