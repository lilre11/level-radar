import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { getCandles, upsertCandles } from '../../../src/server/db/candles.ts'
import { kvSet } from '../../../src/server/db/kv.ts'
import { addManualLevel } from '../../../src/server/db/levels.ts'
import { getSignal, listSignals } from '../../../src/server/db/signals.ts'
import { ohlcRange, queryTfCandles } from '../../../src/server/db/tf.ts'
import { Bus } from '../../../src/server/bus.ts'
import { LevelEngine, DEFAULT_LEVEL_SETTINGS } from '../../../src/server/levels/engine.ts'
import { computeStaticLevels } from '../../../src/server/levels/sources.ts'
import { buildZones } from '../../../src/server/levels/confluence.ts'
import { atrWilder } from '../../../src/server/market/indicators.ts'
import { SignalEngine } from '../../../src/server/signals/engine.ts'
import { crtStep, detectReaction } from '../../../src/server/signals/triggers.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { DAY, HOUR, MIN } from '../../../src/shared/time.ts'
import type { Candle } from '../../../src/shared/types.ts'
import type { Signal } from '../../../src/shared/signals.ts'

const SYM = 'BTC-USDT-SWAP'
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const NOV30 = Date.UTC(2026, 10, 30) // pazartesi
const DEC6 = NOV30 + 6 * DAY // pazar
const DEC7 = DEC6 + DAY // pazartesi
const DEC8 = DEC7 + DAY
const DEC9 = DEC8 + DAY

type Db = ReturnType<typeof openDb>
type P = Partial<Candle>

/** Düz fiyat: o=c=p, h/l ±0,25, dakikada 1 coin hacim. */
const flat = (p: number): P => ({ o: p, h: p + 0.25, l: p - 0.25, c: p, volCoin: 1, volQuote: p })
function fill(db: Db, from: number, to: number, price: number): void {
  upsertCandles(db, SYM, makeCandles(from, (to - from) / MIN, () => flat(price)))
}
function put(db: Db, ts: number, p: P): void {
  upsertCandles(db, SYM, makeCandles(ts, 1, () => ({ volCoin: 1, volQuote: 1, ...p })))
}

/** Yalnızca günlük, haftalık ve manuel seviyeler (VWAP/nPOC/VA/aylık fikstürü bozmasın). */
const LEVELS = {
  ...DEFAULT_LEVEL_SETTINGS,
  sources: { daily: true, weekly: true, monthly: false, npoc: false, vwap: false, va: false, manual: true },
}

function setup() {
  const db = openDb(':memory:')
  const bus = new Bus()
  kvSet(db, 'levelSettings', LEVELS)
  let now = 0
  const levels = new LevelEngine({ db, bus, instruments: [inst], now: () => now })
  const engine = new SignalEngine({ db, bus, instruments: [inst], levels, now: () => now })
  const emitted: Signal[] = []
  bus.on('signal:new', s => emitted.push(s))
  engine.start()
  /** endTs'de biten son 1m mumunun candle1m:stored olayı; now = endTs + delay. */
  const closeAt = (endTs: number, o: { live?: boolean; delay?: number } = {}) => {
    now = endTs + (o.delay ?? 1000)
    const candle = getCandles(db, SYM, endTs - MIN, endTs)[0]!
    bus.emit('candle1m:stored', { symbol: SYM, candle, live: o.live ?? true })
  }
  const all = () => listSignals(db, { limit: 100 }).reverse()
  return { db, bus, engine, emitted, closeAt, all }
}

/**
 * Önceki hafta/gün: 100'de düz; 6 Ara 06:00 yükseği 101 (PDH = PWH), 12:00 düşüğü 95 (PDL = PWL), sonra 97.
 * 7 Ara: 00:00 açılış 100 (DO = WO), sonra 10:00'a kadar 97.
 */
function history(db: Db): void {
  fill(db, NOV30, DEC6 + 6 * HOUR, 100)
  put(db, DEC6 + 6 * HOUR, { ...flat(100), h: 101 })
  fill(db, DEC6 + 6 * HOUR + MIN, DEC6 + 12 * HOUR, 100)
  put(db, DEC6 + 12 * HOUR, { o: 100, h: 100.25, l: 95, c: 97 })
  fill(db, DEC6 + 12 * HOUR + MIN, DEC7, 97)
  put(db, DEC7, { o: 100, h: 100.25, l: 96.75, c: 97 })
  fill(db, DEC7 + MIN, DEC7 + 10 * HOUR, 97)
}

/** 1h tetik mumu: 97'de açılır, `wickMin`. dakikada 94,9'a fitil (hacim 100), 96'da kapanır. */
function reactionBar(db: Db, open: number, wickMin = 20): void {
  fill(db, open, open + wickMin * MIN, 97)
  put(db, open + wickMin * MIN, { o: 97, h: 97.25, l: 94.9, c: 96, volCoin: 100 })
  fill(db, open + (wickMin + 1) * MIN, open + HOUR, 96)
}

const T1 = DEC7 + 10 * HOUR // tetik mumu açılışı
const END1 = T1 + HOUR

describe('SignalEngine: seviye tepkisi', () => {
  it('(1) PDL süpürmesi → gönderilen LONG tepki sinyali', () => {
    const { db, emitted, closeAt, all } = setup()
    history(db)
    reactionBar(db, T1)
    const manualPdl = addManualLevel(db, SYM, 95, 'destek')
    addManualLevel(db, SYM, 120, 'uzak') // TP2'den sonraki bölge: levelsSnapshot'a girmez
    closeAt(END1)

    const rows = all()
    expect(rows).toHaveLength(1)
    const s = rows[0]!
    const atr = atrWilder(queryTfCandles(db, SYM, '1h', END1 - 100 * HOUR, END1), 14)!
    expect(s).toMatchObject({
      ts: END1, symbol: SYM, tf: '1h', trigger: 'reaction', direction: 'long', entry: 96,
      tp1: 100, tp2: 101, sent: true, reasons: [], primaryState: null, state: 'open',
    })
    expect(s.sl).toBeCloseTo(94.9 - 0.25 * atr, 9)
    expect([...s.zoneMembers].sort()).toEqual([`MANUAL:${manualPdl}`, `PDL:${DEC6}`, `PWL:${NOV30}`].sort())
    expect([...s.families].sort()).toEqual(['daily', 'manual', 'weekly'])
    expect(s.score).toBeGreaterThanOrEqual(50)
    expect(s.scoreParts.find(p => p.key === 'volume')?.points).toBe(5)
    // tetik bölgesi + hedef bölgeleri (DO/WO 100, PDH/PWH 101); 120'deki manuel yok
    expect(s.levelsSnapshot.map(l => l.id).sort()).toEqual([
      `DO:${DEC7}`, `MANUAL:${manualPdl}`, `PDH:${DEC6}`, `PDL:${DEC6}`, `PWH:${NOV30}`, `PWL:${NOV30}`, `WO:${DEC7}`,
    ].sort())
    expect(s.paramVersion).toBeGreaterThan(0)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toEqual(getSignal(db, s.id))
  })

  it('(2) live: false → aday yok', () => {
    const { db, emitted, closeAt, all } = setup()
    history(db)
    reactionBar(db, T1)
    addManualLevel(db, SYM, 95, 'destek')
    closeAt(END1, { live: false })
    expect(all()).toHaveLength(0)
    expect(emitted).toHaveLength(0)
  })

  it('(3) 61 sn gecikmeli işlenen kapanış → aday yok; tam 60 sn → aday var', () => {
    const late = setup()
    history(late.db)
    reactionBar(late.db, T1)
    addManualLevel(late.db, SYM, 95, 'destek')
    late.closeAt(END1, { delay: 61_000 })
    expect(late.all()).toHaveLength(0)

    const edge = setup()
    history(edge.db)
    reactionBar(edge.db, T1)
    addManualLevel(edge.db, SYM, 95, 'destek')
    edge.closeAt(END1, { delay: 60_000 })
    expect(edge.all()).toHaveLength(1)
  })

  it('(4) tetik mumunda 1m boşluğu → data_gap', () => {
    const { db, closeAt, all } = setup()
    history(db)
    reactionBar(db, T1)
    addManualLevel(db, SYM, 95, 'destek')
    db.prepare('DELETE FROM candles_1m WHERE symbol = ? AND ts = ?').run(SYM, T1 + 30 * MIN)
    closeAt(END1)
    const rows = all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ tf: '1h', direction: 'long', sent: false, reasons: ['data_gap'], primaryState: 'data_gap' })
  })

  it('(5) R(TP1) < 1,5 → filtered', () => {
    const { db, closeAt, all } = setup()
    history(db)
    reactionBar(db, T1)
    addManualLevel(db, SYM, 95, 'destek')
    addManualLevel(db, SYM, 96.8, 'yakın direnç') // TP1 = 96,8 → R ≈ 0,6
    closeAt(END1)
    const rows = all()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.score).toBeGreaterThanOrEqual(50)
    expect(rows[0]).toMatchObject({ tp1: 96.8, sent: false, reasons: ['filtered'], primaryState: 'filtered' })
  })

  it('(6) 4 sa içinde aynı üyeyle ikinci sinyal → dedup', () => {
    const { db, closeAt, all } = setup()
    history(db)
    reactionBar(db, T1)
    addManualLevel(db, SYM, 95, 'destek')
    closeAt(END1)
    fill(db, END1, END1 + HOUR, 97)
    reactionBar(db, END1 + HOUR)
    closeAt(END1 + 2 * HOUR)
    const rows = all()
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ sent: true, reasons: [] })
    expect(rows[1]!.score).toBeGreaterThanOrEqual(50)
    expect(rows[1]).toMatchObject({ ts: END1 + 2 * HOUR, sent: false, reasons: ['dedup'], primaryState: 'dedup' })
  })

  it('(7) aynı kapanışta 15m long + 1h long → yalnızca 1h, notlarda "ayrıca 15m\'de de"', () => {
    const { db, closeAt, all } = setup()
    history(db)
    reactionBar(db, T1, 50) // fitil son 15 dakikada: 15m mumu da tetiklenir
    addManualLevel(db, SYM, 95, 'destek')
    // kontrol: 15m mumu tek başına da LONG tepki verir
    const bar15 = queryTfCandles(db, SYM, '15m', END1 - 15 * MIN, END1)[0]!
    expect(bar15).toMatchObject({ o: 97, l: 94.9, c: 96 })
    closeAt(END1)
    const rows = all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ tf: '1h', direction: 'long', sent: true })
    expect(rows[0]!.notes.some(n => n.includes("ayrıca 15m'de de"))).toBe(true)
  })
})

describe('SignalEngine: lookahead', () => {
  it('(8) 00:00 UTC\'de kapanan 1h mum kendi yükseğiyle PDH süpürmesi sayılmaz', () => {
    const { db, closeAt, all } = setup()
    // CRT kapalı: bu mum önceki mumun yükseğini meşru biçimde süpürür; test yalnızca PDH anlık görüntüsünü sınar.
    kvSet(db, 'signalSettings', { timeframes: ['1h'], crtTimeframes: [] })
    fill(db, DEC7, DEC8, 99) // PDH(8 Ara) = 99,25
    fill(db, DEC8, DEC9 - HOUR, 100)
    const open = DEC9 - HOUR
    fill(db, open, open + 30 * MIN, 100)
    put(db, open + 30 * MIN, { o: 100, h: 103, l: 99.75, c: 100 })
    fill(db, open + 31 * MIN, DEC9, 100)

    // karşı-olgu: kapanış anına göre kurulsaydı PDH = 103 olur ve mum onu süpürmüş görünürdü
    const bar = queryTfCandles(db, SYM, '1h', open, DEC9)[0]!
    const closeLevels = computeStaticLevels(SYM, DEC9, (f, t) => ohlcRange(db, SYM, f, t))
    expect(closeLevels.find(l => l.id === `PDH:${DEC8}`)?.price).toBe(103)
    const hits = detectReaction(bar, buildZones(closeLevels, 0.15), 0.15)
    expect(hits.some(h => h.direction === 'short' && h.zone.members.some(m => m.id === `PDH:${DEC8}`))).toBe(true)

    closeAt(DEC9)
    expect(all()).toHaveLength(0)
  })
})

describe('SignalEngine: kırılım', () => {
  it('live: false mumlar kurulumu ilerletir; canlı geri test mumu kırılım adayı üretir', () => {
    const { db, closeAt, all } = setup()
    kvSet(db, 'signalSettings', { timeframes: ['15m'], crtTimeframes: [] })
    kvSet(db, 'levelSettings', {
      ...DEFAULT_LEVEL_SETTINGS,
      sources: { daily: false, weekly: false, monthly: false, npoc: false, vwap: false, va: false, manual: true },
    })
    const id = addManualLevel(db, SYM, 98, 'direnç') // tek statik bölge [98, 98]
    const B = DEC7 + 6 * HOUR
    fill(db, DEC7, B + 10 * MIN, 97)
    // kırılım: 97'de açılır (98,098 eşiğinin altında), 98,5'te kapanır
    put(db, B + 10 * MIN, { o: 97, h: 98.6, l: 96.75, c: 98.5 })
    fill(db, B + 11 * MIN, B + 50 * MIN, 98.5) // kırılım mumunun kalanı + 2 kabul mumu (düşük 98,25)
    // 3. mum geri test: 98,05'e iner (bölgeye değmez, tolTf içinde), 98,5'te kapanır
    put(db, B + 50 * MIN, { o: 98.5, h: 98.6, l: 98.05, c: 98.5 })
    fill(db, B + 51 * MIN, B + HOUR, 98.5)

    closeAt(B + 15 * MIN, { live: false })
    closeAt(B + 30 * MIN, { live: false })
    closeAt(B + 45 * MIN, { live: false })
    expect(all()).toHaveLength(0)
    closeAt(B + HOUR)
    const rows = all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ ts: B + HOUR, tf: '15m', trigger: 'breakout', direction: 'long', entry: 98.5 })
    expect(rows[0]!.zoneMembers).toEqual([`MANUAL:${id}`])
  })
})

describe('SignalEngine: CRT', () => {
  it('(9) warmUp sonrası CRT süpürmesi doğru anneyle sinyal üretir', () => {
    const { db, engine, closeAt, all } = setup()
    // 6 Ara: yüksek 102,1 (PDH = PWH), düşük 99 (PDL = PWL); manuel 102,1
    fill(db, NOV30, DEC6 + 6 * HOUR, 100)
    put(db, DEC6 + 6 * HOUR, { ...flat(100), h: 102.1 })
    put(db, DEC6 + 6 * HOUR + MIN, { ...flat(100), l: 99 })
    fill(db, DEC6 + 6 * HOUR + 2 * MIN, DEC7 + 5 * HOUR, 100)
    addManualLevel(db, SYM, 102.1, 'direnç')
    // 05:00 anne mumu 98–102; 06:00–09:00 içeride
    const M = DEC7 + 5 * HOUR
    fill(db, M, M + HOUR, 100)
    put(db, M + 10 * MIN, { o: 100, h: 102, l: 99.75, c: 100 })
    put(db, M + 40 * MIN, { o: 100, h: 100.25, l: 98, c: 100 })
    fill(db, M + HOUR, T1, 100)

    engine.warmUp()
    expect(all()).toHaveLength(0)

    // tetik: 102,05'e fitil (anne yükseğini süpürür, 102,1 bölgesine değmez), 101,7'de kapanır
    fill(db, T1, T1 + 30 * MIN, 100)
    put(db, T1 + 30 * MIN, { o: 100, h: 102.05, l: 99.75, c: 101.7 })
    fill(db, T1 + 31 * MIN, END1, 101.7)

    // karşı-olgu: bir önceki mum anne sayılsaydı süpürme olmazdı
    const [prev, bar] = queryTfCandles(db, SYM, '1h', T1 - HOUR, END1)
    expect(crtStep({ mother: prev! }, bar!).sweep).toBeNull()

    closeAt(END1)
    const rows = all()
    expect(rows).toHaveLength(1)
    const atr = atrWilder(queryTfCandles(db, SYM, '1h', END1 - 100 * HOUR, END1), 14)!
    expect(rows[0]).toMatchObject({
      tf: '1h', trigger: 'crt', direction: 'short', entry: 101.7, tp1: 100, tp2: 98, sent: true, reasons: [],
    })
    expect(rows[0]!.sl).toBeCloseTo(102.05 + 0.25 * atr, 9)
  })
})
