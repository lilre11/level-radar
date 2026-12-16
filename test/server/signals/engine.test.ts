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
const NOV30 = Date.UTC(2026, 10, 30) // Monday
const DEC6 = NOV30 + 6 * DAY // Sunday
const DEC7 = DEC6 + DAY // Monday
const DEC8 = DEC7 + DAY
const DEC9 = DEC8 + DAY

type Db = ReturnType<typeof openDb>
type P = Partial<Candle>

/** Flat price: o=c=p, h/l ±0.25, 1 coin of volume per minute. */
const flat = (p: number): P => ({ o: p, h: p + 0.25, l: p - 0.25, c: p, volCoin: 1, volQuote: p })
function fill(db: Db, from: number, to: number, price: number): void {
  upsertCandles(db, SYM, makeCandles(from, (to - from) / MIN, () => flat(price)))
}
function put(db: Db, ts: number, p: P): void {
  upsertCandles(db, SYM, makeCandles(ts, 1, () => ({ volCoin: 1, volQuote: 1, ...p })))
}

/** Only daily, weekly and manual levels (so VWAP/nPOC/VA/monthly do not disturb the fixture). */
const LEVELS = {
  ...DEFAULT_LEVEL_SETTINGS,
  sources: { daily: true, weekly: true, monthly: false, npoc: false, vwap: false, va: false, manual: true },
}

function setup() {
  const db = openDb(':memory:')
  const bus = new Bus()
  kvSet(db, 'levelSettings', LEVELS)
  kvSet(db, 'signalSettings', { triggers: ['reaction'] }) // the default trigger list is empty; this file tests the reaction trigger
  let now = 0
  const levels = new LevelEngine({ db, bus, instruments: [inst], now: () => now })
  const engine = new SignalEngine({ db, bus, instruments: [inst], levels, now: () => now })
  const emitted: Signal[] = []
  bus.on('signal:new', s => emitted.push(s))
  engine.start()
  /** The candle1m:stored event of the last 1m candle ending at endTs; now = endTs + delay. */
  const closeAt = (endTs: number, o: { live?: boolean; delay?: number } = {}) => {
    now = endTs + (o.delay ?? 1000)
    const candle = getCandles(db, SYM, endTs - MIN, endTs)[0]!
    bus.emit('candle1m:stored', { symbol: SYM, candle, live: o.live ?? true })
  }
  const all = () => listSignals(db, { limit: 100 }).reverse()
  return { db, bus, engine, emitted, closeAt, all }
}

/**
 * Previous week/day: flat at 100; the 6 Dec 06:00 high is 101 (PDH = PWH), the 12:00 low is 95 (PDL = PWL), then 97.
 * 7 Dec: 00:00 open 100 (DO = WO), then 97 until 10:00.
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

/** 1h trigger candle: opens at 97, wicks to 94.9 in minute `wickMin` (volume 100), closes at 96. */
function reactionBar(db: Db, open: number, wickMin = 20): void {
  fill(db, open, open + wickMin * MIN, 97)
  put(db, open + wickMin * MIN, { o: 97, h: 97.25, l: 94.9, c: 96, volCoin: 100 })
  fill(db, open + (wickMin + 1) * MIN, open + HOUR, 96)
}

const T1 = DEC7 + 10 * HOUR // trigger candle open
const END1 = T1 + HOUR

describe('SignalEngine: level reaction', () => {
  it('(1) PDL sweep → a sent LONG reaction signal', () => {
    const { db, emitted, closeAt, all } = setup()
    history(db)
    reactionBar(db, T1)
    const manualPdl = addManualLevel(db, SYM, 95, 'support')
    addManualLevel(db, SYM, 120, 'far') // the zone after TP2: does not enter levelsSnapshot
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
    // trigger zone + target zones (DO/WO 100, PDH/PWH 101); the manual level at 120 is absent
    expect(s.levelsSnapshot.map(l => l.id).sort()).toEqual([
      `DO:${DEC7}`, `MANUAL:${manualPdl}`, `PDH:${DEC6}`, `PDL:${DEC6}`, `PWH:${NOV30}`, `PWL:${NOV30}`, `WO:${DEC7}`,
    ].sort())
    expect(s.paramVersion).toBeGreaterThan(0)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toEqual(getSignal(db, s.id))
  })

  it('(2) live: false → no candidate', () => {
    const { db, emitted, closeAt, all } = setup()
    history(db)
    reactionBar(db, T1)
    addManualLevel(db, SYM, 95, 'support')
    closeAt(END1, { live: false })
    expect(all()).toHaveLength(0)
    expect(emitted).toHaveLength(0)
  })

  it('(3) a close processed 61 s late → no candidate; exactly 60 s → a candidate', () => {
    const late = setup()
    history(late.db)
    reactionBar(late.db, T1)
    addManualLevel(late.db, SYM, 95, 'support')
    late.closeAt(END1, { delay: 61_000 })
    expect(late.all()).toHaveLength(0)

    const edge = setup()
    history(edge.db)
    reactionBar(edge.db, T1)
    addManualLevel(edge.db, SYM, 95, 'support')
    edge.closeAt(END1, { delay: 60_000 })
    expect(edge.all()).toHaveLength(1)
  })

  it('(4) a 1m gap in the trigger candle → data_gap', () => {
    const { db, closeAt, all } = setup()
    history(db)
    reactionBar(db, T1)
    addManualLevel(db, SYM, 95, 'support')
    db.prepare('DELETE FROM candles_1m WHERE symbol = ? AND ts = ?').run(SYM, T1 + 30 * MIN)
    closeAt(END1)
    const rows = all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ tf: '1h', direction: 'long', sent: false, reasons: ['data_gap'], primaryState: 'data_gap' })
  })

  it('(5) R(TP1) < 1.5 → filtered', () => {
    const { db, closeAt, all } = setup()
    history(db)
    reactionBar(db, T1)
    addManualLevel(db, SYM, 95, 'support')
    addManualLevel(db, SYM, 96.8, 'near resistance') // TP1 = 96.8 → R ≈ 0.6
    closeAt(END1)
    const rows = all()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.score).toBeGreaterThanOrEqual(50)
    expect(rows[0]).toMatchObject({ tp1: 96.8, sent: false, reasons: ['filtered'], primaryState: 'filtered' })
  })

  it('(5b) gross R(TP1) ≥ 1.5 but net < 1.5 (fee 0.05%) → filtered; passes if the fee is 0', () => {
    const run = (feePct: number | null) => {
      const { db, closeAt, all } = setup()
      if (feePct !== null) kvSet(db, 'positionSettings', { balance: null, riskPct: 1, feePct })
      history(db)
      reactionBar(db, T1)
      addManualLevel(db, SYM, 95, 'support')
      const atr = atrWilder(queryTfCandles(db, SYM, '1h', END1 - 100 * HOUR, END1), 14)!
      const risk = 96 - (94.9 - 0.25 * atr)
      const tp1 = Math.round((96 + 1.55 * risk) * 1e4) / 1e4 // gross R ≈ 1.55; the fee takes off ≈ 0.096/risk R
      addManualLevel(db, SYM, tp1, 'target')
      closeAt(END1)
      const rows = all()
      expect(rows).toHaveLength(1)
      expect(rows[0]!.tp1).toBe(tp1)
      expect((tp1 - 96) / risk).toBeGreaterThanOrEqual(1.5)
      expect((tp1 - 96) / risk - (2 * 0.0005 * 96) / risk).toBeLessThan(1.5)
      return rows[0]!
    }
    expect(run(null)).toMatchObject({ sent: false, reasons: ['filtered'], primaryState: 'filtered' }) // default 0.05%
    expect(run(0)).toMatchObject({ sent: true, reasons: [], primaryState: null })
  })

  it('(6) a second signal with the same member within 4 h → dedup', () => {
    const { db, closeAt, all } = setup()
    history(db)
    reactionBar(db, T1)
    addManualLevel(db, SYM, 95, 'support')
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

  it('(7) 15m long + 1h long at the same close → only 1h, notes contain "also on 15m"', () => {
    const { db, closeAt, all } = setup()
    history(db)
    reactionBar(db, T1, 50) // the wick is in the last 15 minutes: the 15m candle triggers too
    addManualLevel(db, SYM, 95, 'support')
    // check: the 15m candle on its own also gives a LONG reaction
    const bar15 = queryTfCandles(db, SYM, '15m', END1 - 15 * MIN, END1)[0]!
    expect(bar15).toMatchObject({ o: 97, l: 94.9, c: 96 })
    closeAt(END1)
    const rows = all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ tf: '1h', direction: 'long', sent: true })
    expect(rows[0]!.notes.some(n => n.includes("also on 15m"))).toBe(true)
  })
})

describe('SignalEngine: 1m and 5m', () => {
  it('timeframes [1m, 5m]: a reaction candidate is produced at both the 1m and the 5m close', () => {
    const { db, closeAt, all } = setup()
    kvSet(db, 'signalSettings', { triggers: ['reaction'], timeframes: ['1m', '5m'], crtTimeframes: [] })
    history(db)
    addManualLevel(db, SYM, 95, 'support')
    // 1m: a one-minute candle opens at 97, wicks to 94.9, closes at 96
    const m1 = T1 + 20 * MIN
    fill(db, T1, m1, 97)
    put(db, m1, { o: 97, h: 97.25, l: 94.9, c: 96, volCoin: 100 })
    fill(db, m1 + MIN, T1 + HOUR, 96)
    closeAt(m1 + MIN)
    expect(all().map(s => [s.tf, s.trigger, s.direction, s.ts])).toEqual([['1m', 'reaction', 'long', m1 + MIN]])

    // 5m: the same wick is in the first minute of the 5m bucket (T1+20min); the bucket closes at 96
    closeAt(m1 + 5 * MIN)
    expect(all().map(s => [s.tf, s.trigger, s.direction, s.ts])).toEqual([
      ['1m', 'reaction', 'long', m1 + MIN],
      ['5m', 'reaction', 'long', m1 + 5 * MIN],
    ])
    expect(all()[1]).toMatchObject({ entry: 96 })
  })

  it('on a minute without a 5m close only 1m is evaluated; no 15m candidate while 15m is off', () => {
    const { db, closeAt, all } = setup()
    kvSet(db, 'signalSettings', { triggers: ['reaction'], timeframes: ['5m'], crtTimeframes: [] })
    history(db)
    addManualLevel(db, SYM, 95, 'support')
    const m1 = T1 + 20 * MIN
    fill(db, T1, m1, 97)
    put(db, m1, { o: 97, h: 97.25, l: 94.9, c: 96, volCoin: 100 })
    fill(db, m1 + MIN, T1 + HOUR, 96)
    closeAt(m1 + MIN) // 1m is not selected, and it is not a 5m close
    expect(all()).toHaveLength(0)
    closeAt(m1 + 5 * MIN)
    expect(all().map(s => s.tf)).toEqual(['5m'])
  })
})

describe('SignalEngine: lookahead', () => {
  it('(8) a 1h candle closing at 00:00 UTC does not count as a PDH sweep by its own high', () => {
    const { db, closeAt, all } = setup()
    // CRT is off: this candle legitimately sweeps the previous candle's high; the test only exercises the PDH snapshot.
    kvSet(db, 'signalSettings', { triggers: ['reaction'], timeframes: ['1h'], crtTimeframes: [] })
    fill(db, DEC7, DEC8, 99) // PDH(8 Dec) = 99.25
    fill(db, DEC8, DEC9 - HOUR, 100)
    const open = DEC9 - HOUR
    fill(db, open, open + 30 * MIN, 100)
    put(db, open + 30 * MIN, { o: 100, h: 103, l: 99.75, c: 100 })
    fill(db, open + 31 * MIN, DEC9, 100)

    // counterfactual: if built as of the close, PDH = 103 and the candle would look like it swept it
    const bar = queryTfCandles(db, SYM, '1h', open, DEC9)[0]!
    const closeLevels = computeStaticLevels(SYM, DEC9, (f, t) => ohlcRange(db, SYM, f, t))
    expect(closeLevels.find(l => l.id === `PDH:${DEC8}`)?.price).toBe(103)
    const hits = detectReaction(bar, buildZones(closeLevels, 0.15), 0.15)
    expect(hits.some(h => h.direction === 'short' && h.zone.members.some(m => m.id === `PDH:${DEC8}`))).toBe(true)

    closeAt(DEC9)
    expect(all()).toHaveLength(0)
  })
})

/** Breakout + retest scenario (15m); the default triggers if `triggers` is not given. */
function breakoutScenario(triggers?: Trigger[]) {
  const { db, closeAt, all } = setup()
  kvSet(db, 'signalSettings', { triggers: triggers ?? ['reaction'], timeframes: ['15m'], crtTimeframes: [] })
  kvSet(db, 'levelSettings', {
    ...DEFAULT_LEVEL_SETTINGS,
    sources: { daily: false, weekly: false, monthly: false, npoc: false, vwap: false, va: false, manual: true },
  })
  const id = addManualLevel(db, SYM, 98, 'resistance') // a single static zone [98, 98]
  const B = DEC7 + 6 * HOUR
  fill(db, DEC7, B + 10 * MIN, 97)
  // breakout: opens at 97 (below the 98.098 threshold), closes at 98.5
  put(db, B + 10 * MIN, { o: 97, h: 98.6, l: 96.75, c: 98.5 })
  fill(db, B + 11 * MIN, B + 50 * MIN, 98.5) // the rest of the breakout candle + 2 acceptance candles (low 98.25)
  // 3rd candle retest: drops to 98.05 (does not touch the zone, within tolTf), closes at 98.5
  put(db, B + 50 * MIN, { o: 98.5, h: 98.6, l: 98.05, c: 98.5 })
  fill(db, B + 51 * MIN, B + HOUR, 98.5)

  closeAt(B + 15 * MIN, { live: false })
  closeAt(B + 30 * MIN, { live: false })
  closeAt(B + 45 * MIN, { live: false })
  expect(all()).toHaveLength(0)
  closeAt(B + HOUR)
  return { id, closeTs: B + HOUR, rows: all() }
}

describe('SignalEngine: breakout', () => {
  it('live: false candles advance the setup; a live retest candle produces a breakout candidate', () => {
    const { id, closeTs, rows } = breakoutScenario(['reaction', 'breakout'])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ ts: closeTs, tf: '15m', trigger: 'breakout', direction: 'long', entry: 98.5 })
    expect(rows[0]!.zoneMembers).toEqual([`MANUAL:${id}`])
  })

  it('with the default settings (reaction only) the same scenario produces no breakout candidate', () => {
    expect(breakoutScenario().rows).toEqual([])
  })
})

describe('SignalEngine: breakout across the day rollover', () => {
  it('22:00 breakout, retest after 00:00: frozen members and families are kept, and it is sent', () => {
    const { db, closeAt, all } = setup()
    kvSet(db, 'signalSettings', { triggers: ['reaction', 'breakout'], timeframes: ['1h'], crtTimeframes: [] })
    // the 7 Dec (Mon) high is 101 → on 8 Dec PDH:7Dec = MONH = 101; manual 101
    fill(db, DEC7, DEC7 + 6 * HOUR, 100)
    put(db, DEC7 + 6 * HOUR, { ...flat(100), h: 101 })
    fill(db, DEC7 + 6 * HOUR + MIN, DEC8 + 22 * HOUR, 100)
    const manual = addManualLevel(db, SYM, 101, 'resistance')
    const tight = (p: number): P => ({ o: p, h: p + 0.05, l: p - 0.05, c: p, volCoin: 1, volQuote: p })
    const tightFill = (from: number, to: number, p: number) =>
      upsertCandles(db, SYM, makeCandles(from, (to - from) / MIN, () => tight(p)))
    // 22:00 breakout candle: opens at 100, closes at 101.5
    const B = DEC8 + 22 * HOUR
    fill(db, B, B + 30 * MIN, 100)
    put(db, B + 30 * MIN, { o: 100, h: 101.6, l: 99.75, c: 101.5 })
    tightFill(B + 31 * MIN, B + 3 * HOUR, 101.5) // the rest of the breakout + the 23:00 and 00:00 acceptance candles
    // 01:00 (9 Dec) retest: drops to 101.1, closes at 101.5
    const R = DEC9 + HOUR
    tightFill(R, R + 20 * MIN, 101.5)
    put(db, R + 20 * MIN, { o: 101.5, h: 101.55, l: 101.1, c: 101.5 })
    tightFill(R + 21 * MIN, R + HOUR, 101.5)
    addManualLevel(db, SYM, 104, 'target')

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

describe('SignalEngine: participation in conflicts', () => {
  it('(a) two opposite-direction candidates at the same close → both are conflict, not sent', () => {
    const { db, closeAt, all } = setup()
    kvSet(db, 'levelSettings', {
      ...DEFAULT_LEVEL_SETTINGS,
      sources: { daily: false, weekly: false, monthly: false, npoc: false, vwap: false, va: false, manual: true },
    })
    addManualLevel(db, SYM, 95.1, 'support')
    addManualLevel(db, SYM, 96.5, 'resistance')
    fill(db, T1 - 110 * HOUR, T1, 97)
    // 1h: opens at 97, wicks to 95.0 (LONG reaction to the 95.1 support), closes at 96.2
    fill(db, T1, T1 + 20 * MIN, 97)
    put(db, T1 + 20 * MIN, { o: 97, h: 97.25, l: 95, c: 96.2 })
    upsertCandles(db, SYM, makeCandles(T1 + 21 * MIN, 39, () => ({ o: 96.2, h: 96.3, l: 96.1, c: 96.2, volCoin: 1, volQuote: 96.2 })))
    // last 15m: wicks to 96.55 (SHORT reaction to the 96.5 resistance), closes at 96.2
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

  it('(b) 1h no_target LONG + a tradable 15m LONG → 15m stays and is sent, 1h is only no_target', () => {
    const { db, closeAt, all } = setup()
    kvSet(db, 'signalSettings', { triggers: ['reaction'], minScore: 0 })
    kvSet(db, 'levelSettings', {
      ...DEFAULT_LEVEL_SETTINGS,
      sources: { daily: false, weekly: false, monthly: false, npoc: false, vwap: false, va: false, manual: true },
    })
    // Sawtooth history: hourly 94↔98 smooth moves → ATR(1h) ≈ 4, ATR(15m) ≈ 1
    const S = T1 - 110 * HOUR
    upsertCandles(db, SYM, makeCandles(S, 110 * 60, i => {
      const up = Math.floor(i / 60) % 2 === 0
      const j = i % 60
      const p0 = up ? 94 + (4 * j) / 60 : 98 - (4 * j) / 60
      const p1 = up ? 94 + (4 * (j + 1)) / 60 : 98 - (4 * (j + 1)) / 60
      return { o: p0, c: p1, h: Math.max(p0, p1) + 0.02, l: Math.min(p0, p1) - 0.02, volCoin: 1, volQuote: p0 }
    }))
    // trigger hour: flat at 96, a wick below the support in the last 15m, close at 95.9
    const tiny = (p: number): P => ({ o: p, h: p + 0.02, l: p - 0.02, c: p, volCoin: 1, volQuote: p })
    upsertCandles(db, SYM, makeCandles(T1, 60, () => tiny(96)))
    upsertCandles(db, SYM, makeCandles(T1 + 51 * MIN, 9, () => tiny(95.9)))
    // the TR of the 1h trigger candle is independent of the wick (|h − previous close 94|): tolerances can be computed before the wick
    const tolZone = Math.max(0.0015 * 96, 0.25 * atr1hAt(db, SYM, T1 - MIN)!)
    const tol1h = Math.max(0.0015 * 95.9, 0.25 * atrWilder(queryTfCandles(db, SYM, '1h', END1 - 100 * HOUR, END1), 14)!)
    const support = 95.9 - 0.15 * tol1h
    const d = (Math.max(tolZone - 0.15 * tol1h, 0.0015 * 95.9) + tol1h) / 2 // tol15 ≤ d < tol1h and the zones are separate
    const target = 95.9 + d
    put(db, T1 + 50 * MIN, { o: 96, h: 96.02, l: support - 0.02, c: 95.9 })
    addManualLevel(db, SYM, support, 'support')
    addManualLevel(db, SYM, target, 'target')
    const tol15 = Math.max(0.0015 * 95.9, 0.25 * atrWilder(queryTfCandles(db, SYM, '15m', END1 - 25 * HOUR, END1), 14)!)
    expect(tol15).toBeLessThan(d)
    expect(target - support).toBeGreaterThan(tolZone)

    closeAt(END1)
    const rows = all()
    const r15 = rows.find(r => r.tf === '15m')
    const r1h = rows.find(r => r.tf === '1h')
    expect(rows).toHaveLength(2)
    expect(r15).toMatchObject({ direction: 'long', tp1: target, reasons: [], sent: true })
    expect(r15!.notes.some(n => n.includes('also on'))).toBe(false)
    expect(r1h).toMatchObject({ direction: 'long', reasons: ['no_target'], primaryState: 'no_target', sent: false })
  })
})

/** Scenario (9): after warmUp, the 1h trigger candle sweeps the mother candle's high; `ss` is the signal settings written to kv. */
function crtScenario(ss: object | null) {
  const { db, engine, closeAt, all } = setup()
  kvSet(db, 'signalSettings', ss ?? { triggers: ['reaction'] })
  // 6 Dec: high 102.1 (PDH = PWH), low 99 (PDL = PWL); manual 102.1
  fill(db, NOV30, DEC6 + 6 * HOUR, 100)
  put(db, DEC6 + 6 * HOUR, { ...flat(100), h: 102.1 })
  put(db, DEC6 + 6 * HOUR + MIN, { ...flat(100), l: 99 })
  fill(db, DEC6 + 6 * HOUR + 2 * MIN, DEC7 + 5 * HOUR, 100)
  addManualLevel(db, SYM, 102.1, 'resistance')
  // the 05:00 mother candle 98–102; 06:00–09:00 inside
  const M = DEC7 + 5 * HOUR
  fill(db, M, M + HOUR, 100)
  put(db, M + 10 * MIN, { o: 100, h: 102, l: 99.75, c: 100 })
  put(db, M + 40 * MIN, { o: 100, h: 100.25, l: 98, c: 100 })
  fill(db, M + HOUR, T1, 100)

  engine.warmUp()
  expect(all()).toHaveLength(0)

  // trigger: wicks to 102.05 (sweeps the mother high, does not touch the 102.1 zone), closes at 101.7
  fill(db, T1, T1 + 30 * MIN, 100)
  put(db, T1 + 30 * MIN, { o: 100, h: 102.05, l: 99.75, c: 101.7 })
  fill(db, T1 + 31 * MIN, END1, 101.7)

  // counterfactual: if the previous candle counted as the mother there would be no sweep
  const [prev, bar] = queryTfCandles(db, SYM, '1h', T1 - HOUR, END1)
  expect(crtStep({ mother: prev! }, bar!).sweep).toBeNull()

  closeAt(END1)
  return { db, rows: all() }
}

describe('SignalEngine: CRT', () => {
  it('(9) after warmUp a CRT sweep produces a signal with the correct mother', () => {
    const { db, rows } = crtScenario({ triggers: ['reaction', 'crt', 'breakout'] })
    expect(rows).toHaveLength(1)
    const atr = atrWilder(queryTfCandles(db, SYM, '1h', END1 - 100 * HOUR, END1), 14)!
    expect(rows[0]).toMatchObject({
      tf: '1h', trigger: 'crt', direction: 'short', entry: 101.7, tp1: 100, tp2: 98, sent: true, reasons: [],
    })
    expect(rows[0]!.sl).toBeCloseTo(102.05 + 0.25 * atr, 9)
  })

  it('(9b) with the default settings (reaction only) the same scenario produces no CRT candidate', () => {
    expect(crtScenario(null).rows).toEqual([])
    expect(crtScenario({ triggers: ['reaction', 'breakout'] }).rows).toEqual([])
  })
})
