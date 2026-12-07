import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { getCandles, upsertCandles } from '../../../src/server/db/candles.ts'
import { kvSet } from '../../../src/server/db/kv.ts'
import { addManualLevel } from '../../../src/server/db/levels.ts'
import { getSignal, listSignals } from '../../../src/server/db/signals.ts'
import { ohlcRange, queryTfCandles } from '../../../src/server/db/tf.ts'
import { Bus } from '../../../src/server/bus.ts'
import { LevelEngine, DEFAULT_LEVEL_SETTINGS } from '../../../src/server/levels/engine.ts'
import { atr1hAt } from '../../../src/server/levels/compose.ts'
import { computeStaticLevels } from '../../../src/server/levels/sources.ts'
import { buildZones } from '../../../src/server/levels/confluence.ts'
import { atrWilder } from '../../../src/server/market/indicators.ts'
import { SignalEngine } from '../../../src/server/signals/engine.ts'
import { crtStep, detectReaction } from '../../../src/server/signals/triggers.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { DAY, HOUR, MIN } from '../../../src/shared/time.ts'
import type { Candle } from '../../../src/shared/types.ts'
import type { Signal, Trigger } from '../../../src/shared/signals.ts'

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
  kvSet(db, 'signalSettings', { triggers: ['reaction'] }) // varsayılan tetik listesi boş; bu dosya tepki tetiğini sınar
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

  it('(5b) brüt R(TP1) ≥ 1,5 ama net < 1,5 (ücret %0,05) → filtered; ücret 0 ise geçer', () => {
    const run = (feePct: number | null) => {
      const { db, closeAt, all } = setup()
      if (feePct !== null) kvSet(db, 'positionSettings', { balance: null, riskPct: 1, feePct })
      history(db)
      reactionBar(db, T1)
      addManualLevel(db, SYM, 95, 'destek')
      const atr = atrWilder(queryTfCandles(db, SYM, '1h', END1 - 100 * HOUR, END1), 14)!
      const risk = 96 - (94.9 - 0.25 * atr)
      const tp1 = Math.round((96 + 1.55 * risk) * 1e4) / 1e4 // brüt R ≈ 1,55; ücret ≈ 0,096/risk R düşer
      addManualLevel(db, SYM, tp1, 'hedef')
      closeAt(END1)
      const rows = all()
      expect(rows).toHaveLength(1)
      expect(rows[0]!.tp1).toBe(tp1)
      expect((tp1 - 96) / risk).toBeGreaterThanOrEqual(1.5)
      expect((tp1 - 96) / risk - (2 * 0.0005 * 96) / risk).toBeLessThan(1.5)
      return rows[0]!
    }
    expect(run(null)).toMatchObject({ sent: false, reasons: ['filtered'], primaryState: 'filtered' }) // varsayılan %0,05
    expect(run(0)).toMatchObject({ sent: true, reasons: [], primaryState: null })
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

describe('SignalEngine: 1m ve 5m', () => {
  it('timeframes [1m, 5m]: tepki adayı hem 1m hem 5m kapanışında üretilir', () => {
    const { db, closeAt, all } = setup()
    kvSet(db, 'signalSettings', { triggers: ['reaction'], timeframes: ['1m', '5m'], crtTimeframes: [] })
    history(db)
    addManualLevel(db, SYM, 95, 'destek')
    // 1m: tek dakikalık mum 97'de açılır, 94,9'a fitil atar, 96'da kapanır
    const m1 = T1 + 20 * MIN
    fill(db, T1, m1, 97)
    put(db, m1, { o: 97, h: 97.25, l: 94.9, c: 96, volCoin: 100 })
    fill(db, m1 + MIN, T1 + HOUR, 96)
    closeAt(m1 + MIN)
    expect(all().map(s => [s.tf, s.trigger, s.direction, s.ts])).toEqual([['1m', 'reaction', 'long', m1 + MIN]])

    // 5m: aynı fitil 5m kovasının (T1+20dk) ilk dakikasında; kova 96'da kapanır
    closeAt(m1 + 5 * MIN)
    expect(all().map(s => [s.tf, s.trigger, s.direction, s.ts])).toEqual([
      ['1m', 'reaction', 'long', m1 + MIN],
      ['5m', 'reaction', 'long', m1 + 5 * MIN],
    ])
    expect(all()[1]).toMatchObject({ entry: 96 })
  })

  it('5m kapanışı olmayan dakikada yalnızca 1m değerlendirilir; 15m kapalıyken 15m adayı yok', () => {
    const { db, closeAt, all } = setup()
    kvSet(db, 'signalSettings', { triggers: ['reaction'], timeframes: ['5m'], crtTimeframes: [] })
    history(db)
    addManualLevel(db, SYM, 95, 'destek')
    const m1 = T1 + 20 * MIN
    fill(db, T1, m1, 97)
    put(db, m1, { o: 97, h: 97.25, l: 94.9, c: 96, volCoin: 100 })
    fill(db, m1 + MIN, T1 + HOUR, 96)
    closeAt(m1 + MIN) // 1m seçili değil, 5m kapanışı değil
    expect(all()).toHaveLength(0)
    closeAt(m1 + 5 * MIN)
    expect(all().map(s => s.tf)).toEqual(['5m'])
  })
})

describe('SignalEngine: lookahead', () => {
  it('(8) 00:00 UTC\'de kapanan 1h mum kendi yükseğiyle PDH süpürmesi sayılmaz', () => {
    const { db, closeAt, all } = setup()
    // CRT kapalı: bu mum önceki mumun yükseğini meşru biçimde süpürür; test yalnızca PDH anlık görüntüsünü sınar.
    kvSet(db, 'signalSettings', { triggers: ['reaction'], timeframes: ['1h'], crtTimeframes: [] })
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

/** Kırılım + geri test senaryosu (15m); `triggers` verilmezse varsayılan tetikler. */
function breakoutScenario(triggers?: Trigger[]) {
  const { db, closeAt, all } = setup()
  kvSet(db, 'signalSettings', { triggers: triggers ?? ['reaction'], timeframes: ['15m'], crtTimeframes: [] })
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
  return { id, closeTs: B + HOUR, rows: all() }
}

describe('SignalEngine: kırılım', () => {
  it('live: false mumlar kurulumu ilerletir; canlı geri test mumu kırılım adayı üretir', () => {
    const { id, closeTs, rows } = breakoutScenario(['reaction', 'breakout'])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ ts: closeTs, tf: '15m', trigger: 'breakout', direction: 'long', entry: 98.5 })
    expect(rows[0]!.zoneMembers).toEqual([`MANUAL:${id}`])
  })

  it('varsayılan ayarlarda (yalnızca tepki) aynı senaryoda kırılım adayı üretilmez', () => {
    expect(breakoutScenario().rows).toEqual([])
  })
})

describe('SignalEngine: kırılım gün dönümü', () => {
  it('22:00 kırılımı, 00:00 sonrası geri test: dondurulmuş üyeler ve aileler korunur, gönderilir', () => {
    const { db, closeAt, all } = setup()
    kvSet(db, 'signalSettings', { triggers: ['reaction', 'breakout'], timeframes: ['1h'], crtTimeframes: [] })
    // 7 Ara (Pzt) yükseği 101 → 8 Ara'da PDH:7Ara = MONH = 101; manuel 101
    fill(db, DEC7, DEC7 + 6 * HOUR, 100)
    put(db, DEC7 + 6 * HOUR, { ...flat(100), h: 101 })
    fill(db, DEC7 + 6 * HOUR + MIN, DEC8 + 22 * HOUR, 100)
    const manual = addManualLevel(db, SYM, 101, 'direnç')
    const tight = (p: number): P => ({ o: p, h: p + 0.05, l: p - 0.05, c: p, volCoin: 1, volQuote: p })
    const tightFill = (from: number, to: number, p: number) =>
      upsertCandles(db, SYM, makeCandles(from, (to - from) / MIN, () => tight(p)))
    // 22:00 kırılım mumu: 100'de açılır, 101,5'te kapanır
    const B = DEC8 + 22 * HOUR
    fill(db, B, B + 30 * MIN, 100)
    put(db, B + 30 * MIN, { o: 100, h: 101.6, l: 99.75, c: 101.5 })
    tightFill(B + 31 * MIN, B + 3 * HOUR, 101.5) // kırılımın kalanı + 23:00 ve 00:00 kabul mumları
    // 01:00 (9 Ara) geri test: 101,1'e iner, 101,5'te kapanır
    const R = DEC9 + HOUR
    tightFill(R, R + 20 * MIN, 101.5)
    put(db, R + 20 * MIN, { o: 101.5, h: 101.55, l: 101.1, c: 101.5 })
    tightFill(R + 21 * MIN, R + HOUR, 101.5)
    addManualLevel(db, SYM, 104, 'hedef')

    closeAt(B + HOUR, { live: false })
    closeAt(DEC9, { live: false })
    closeAt(DEC9 + HOUR, { live: false })
    closeAt(R + HOUR)
    const rows = all()
    expect(rows).toHaveLength(1)
    const s = rows[0]!
    expect(s).toMatchObject({ trigger: 'breakout', tf: '1h', direction: 'long', entry: 101.5, tp1: 104, sent: true, reasons: [] })
    expect([...s.zoneMembers].sort()).toEqual([`MANUAL:${manual}`, `MONH:${DEC7}`, `PDH:${DEC7}`].sort())
    expect([...s.families].sort()).toEqual(['daily', 'manual', 'weekly'])
    expect(s.scoreParts.find(p => p.key === 'families')?.points).toBe(16)
    expect(s.scoreParts.find(p => p.key === 'htf')?.points).toBe(10)
    expect(s.levelsSnapshot.some(l => l.id === `PDH:${DEC7}`)).toBe(true)
  })
})

describe('SignalEngine: çakışmaya katılım', () => {
  it('(a) aynı kapanışta zıt yönlü iki aday → ikisi de conflict, gönderilmez', () => {
    const { db, closeAt, all } = setup()
    kvSet(db, 'levelSettings', {
      ...DEFAULT_LEVEL_SETTINGS,
      sources: { daily: false, weekly: false, monthly: false, npoc: false, vwap: false, va: false, manual: true },
    })
    addManualLevel(db, SYM, 95.1, 'destek')
    addManualLevel(db, SYM, 96.5, 'direnç')
    fill(db, T1 - 110 * HOUR, T1, 97)
    // 1h: 97'de açılır, 95,0'a fitil (95,1 desteğine LONG tepki), 96,2'de kapanır
    fill(db, T1, T1 + 20 * MIN, 97)
    put(db, T1 + 20 * MIN, { o: 97, h: 97.25, l: 95, c: 96.2 })
    upsertCandles(db, SYM, makeCandles(T1 + 21 * MIN, 39, () => ({ o: 96.2, h: 96.3, l: 96.1, c: 96.2, volCoin: 1, volQuote: 96.2 })))
    // son 15m: 96,55'e fitil (96,5 direncine SHORT tepki), 96,2'de kapanır
    put(db, T1 + 50 * MIN, { o: 96.2, h: 96.55, l: 96.1, c: 96.2 })
    closeAt(END1)
    const rows = all()
    expect(rows.map(r => `${r.tf}:${r.direction}`).sort()).toEqual(['15m:short', '1h:long'])
    for (const r of rows) {
      expect(r.reasons).toContain('conflict')
      expect(r.sent).toBe(false)
      expect(r.primaryState).not.toBeNull()
    }
  })

  it('(b) 1h no_target LONG + işlem yapılabilir 15m LONG → 15m kalır ve gönderilir, 1h yalnızca no_target', () => {
    const { db, closeAt, all } = setup()
    kvSet(db, 'signalSettings', { triggers: ['reaction'], minScore: 0 })
    kvSet(db, 'levelSettings', {
      ...DEFAULT_LEVEL_SETTINGS,
      sources: { daily: false, weekly: false, monthly: false, npoc: false, vwap: false, va: false, manual: true },
    })
    // Testere geçmiş: saatlik 94↔98 düzgün hareket → ATR(1h) ≈ 4, ATR(15m) ≈ 1
    const S = T1 - 110 * HOUR
    upsertCandles(db, SYM, makeCandles(S, 110 * 60, i => {
      const up = Math.floor(i / 60) % 2 === 0
      const j = i % 60
      const p0 = up ? 94 + (4 * j) / 60 : 98 - (4 * j) / 60
      const p1 = up ? 94 + (4 * (j + 1)) / 60 : 98 - (4 * (j + 1)) / 60
      return { o: p0, c: p1, h: Math.max(p0, p1) + 0.02, l: Math.min(p0, p1) - 0.02, volCoin: 1, volQuote: p0 }
    }))
    // tetik saati: 96'da yatay, son 15m'de destek altına fitil, 95,9'da kapanış
    const tiny = (p: number): P => ({ o: p, h: p + 0.02, l: p - 0.02, c: p, volCoin: 1, volQuote: p })
    upsertCandles(db, SYM, makeCandles(T1, 60, () => tiny(96)))
    upsertCandles(db, SYM, makeCandles(T1 + 51 * MIN, 9, () => tiny(95.9)))
    // 1h tetik mumunun TR'si fitilden bağımsız (|h − önceki kapanış 94|): toleranslar fitilden önce hesaplanabilir
    const tolZone = Math.max(0.0015 * 96, 0.25 * atr1hAt(db, SYM, T1 - MIN)!)
    const tol1h = Math.max(0.0015 * 95.9, 0.25 * atrWilder(queryTfCandles(db, SYM, '1h', END1 - 100 * HOUR, END1), 14)!)
    const support = 95.9 - 0.15 * tol1h
    const d = (Math.max(tolZone - 0.15 * tol1h, 0.0015 * 95.9) + tol1h) / 2 // tol15 ≤ d < tol1h ve bölgeler ayrı
    const target = 95.9 + d
    put(db, T1 + 50 * MIN, { o: 96, h: 96.02, l: support - 0.02, c: 95.9 })
    addManualLevel(db, SYM, support, 'destek')
    addManualLevel(db, SYM, target, 'hedef')
    const tol15 = Math.max(0.0015 * 95.9, 0.25 * atrWilder(queryTfCandles(db, SYM, '15m', END1 - 25 * HOUR, END1), 14)!)
    expect(tol15).toBeLessThan(d)
    expect(target - support).toBeGreaterThan(tolZone)

    closeAt(END1)
    const rows = all()
    const r15 = rows.find(r => r.tf === '15m')
    const r1h = rows.find(r => r.tf === '1h')
    expect(rows).toHaveLength(2)
    expect(r15).toMatchObject({ direction: 'long', tp1: target, reasons: [], sent: true })
    expect(r15!.notes.some(n => n.includes('ayrıca'))).toBe(false)
    expect(r1h).toMatchObject({ direction: 'long', reasons: ['no_target'], primaryState: 'no_target', sent: false })
  })
})

/** (9) senaryosu: warmUp sonrası 1h tetik mumunda anne yüksekliğinin süpürülmesi; `ss` kv'ye yazılan sinyal ayarları. */
function crtScenario(ss: object | null) {
  const { db, engine, closeAt, all } = setup()
  kvSet(db, 'signalSettings', ss ?? { triggers: ['reaction'] })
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
  return { db, rows: all() }
}

describe('SignalEngine: CRT', () => {
  it('(9) warmUp sonrası CRT süpürmesi doğru anneyle sinyal üretir', () => {
    const { db, rows } = crtScenario({ triggers: ['reaction', 'crt', 'breakout'] })
    expect(rows).toHaveLength(1)
    const atr = atrWilder(queryTfCandles(db, SYM, '1h', END1 - 100 * HOUR, END1), 14)!
    expect(rows[0]).toMatchObject({
      tf: '1h', trigger: 'crt', direction: 'short', entry: 101.7, tp1: 100, tp2: 98, sent: true, reasons: [],
    })
    expect(rows[0]!.sl).toBeCloseTo(102.05 + 0.25 * atr, 9)
  })

  it('(9b) varsayılan ayarlarda (yalnızca tepki) aynı senaryoda CRT adayı üretilmez', () => {
    expect(crtScenario(null).rows).toEqual([])
    expect(crtScenario({ triggers: ['reaction', 'breakout'] }).rows).toEqual([])
  })
})
