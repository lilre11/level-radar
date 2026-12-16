import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { appendTrial, controlShiftArg, copyHourlyCandles, copySecondsProfiles, minRSimulation, paramHashOf, parseSetArg, plannedRBreakdown, reasonBreakdown, replaySignals, replayWindow, reportStats, tfBreakdown } from '../../scripts/replay-signals.ts'
import type { TrialEntry } from '../../scripts/replay-signals.ts'
import { Bus } from '../../src/server/bus.ts'
import type { BusEvents } from '../../src/server/bus.ts'
import { getCandles, upsertCandles } from '../../src/server/db/candles.ts'
import { fillHourlyGaps, getCandles1h, newestCandle1hTs, upsertCandles1h } from '../../src/server/db/candles1h.ts'
import { listExtremes } from '../../src/server/db/deep.ts'
import { openDb } from '../../src/server/db/db.ts'
import { kvSet } from '../../src/server/db/kv.ts'
import { addManualLevel, listProfiles, upsertProfile } from '../../src/server/db/levels.ts'
import { OkxRest } from '../../src/server/feeds/okx/rest.ts'
import { DeepTracker, deepReadyKey } from '../../src/server/levels/deep.ts'
import { DEFAULT_LEVEL_SETTINGS } from '../../src/server/levels/engine.ts'
import { NpocTracker } from '../../src/server/levels/npoc.ts'
import { DAY, HOUR, MIN } from '../../src/shared/time.ts'
import type { Signal } from '../../src/shared/signals.ts'
import type { Candle } from '../../src/shared/types.ts'
import { makeCandles } from '../helpers/candles.ts'
import { hourlyFlat } from '../helpers/deep.ts'
import { fakeOkxFetch } from '../helpers/fakeOkx.ts'

const SYM = 'BTC-USDT-SWAP'
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const NOV30 = Date.UTC(2026, 10, 30)
const DEC6 = NOV30 + 6 * DAY
const DEC7 = DEC6 + DAY
const T1 = DEC7 + 10 * HOUR // trigger candle open
const END1 = T1 + HOUR

type Db = DatabaseSync
type P = Partial<Candle>

const flat = (p: number): P => ({ o: p, h: p + 0.25, l: p - 0.25, c: p, volCoin: 1, volQuote: p })
const fill = (db: Db, from: number, to: number, price: number) =>
  upsertCandles(db, SYM, makeCandles(from, (to - from) / MIN, () => flat(price)))
const put = (db: Db, ts: number, p: P) =>
  upsertCandles(db, SYM, makeCandles(ts, 1, () => ({ volCoin: 1, volQuote: 1, ...p })))

/** Previous week/day: PDH = PWH 101, PDL = PWL 95; 97 until Dec 7 10:00 (setup from the src/server/signals engine test). */
function history(db: Db): void {
  fill(db, NOV30, DEC6 + 6 * HOUR, 100)
  put(db, DEC6 + 6 * HOUR, { ...flat(100), h: 101 })
  fill(db, DEC6 + 6 * HOUR + MIN, DEC6 + 12 * HOUR, 100)
  put(db, DEC6 + 12 * HOUR, { o: 100, h: 100.25, l: 95, c: 97 })
  fill(db, DEC6 + 12 * HOUR + MIN, DEC7, 97)
  put(db, DEC7, { o: 100, h: 100.25, l: 96.75, c: 97 })
  fill(db, DEC7 + MIN, T1, 97)
}

/** 1h trigger candle: at minute 20 a wick to 94.9 (volume 100), closes at 96 → LONG reaction in the zone at 95. */
function reactionBar(db: Db): void {
  fill(db, T1, T1 + 20 * MIN, 97)
  put(db, T1 + 20 * MIN, { o: 97, h: 97.25, l: 94.9, c: 96, volCoin: 100 })
  fill(db, T1 + 21 * MIN, END1, 96)
}

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** Source: file-based temporary DB (opened read-only); settings and the manual level also come from the source. */
function makeSource(tail: (db: Db) => void): { path: string; open: () => DatabaseSync } {
  const dir = mkdtempSync(join(tmpdir(), 'replay-test-'))
  dirs.push(dir)
  const path = join(dir, 'source.db')
  const db = openDb(path)
  kvSet(db, 'levelSettings', {
    ...DEFAULT_LEVEL_SETTINGS,
    sources: { daily: true, weekly: true, monthly: false, npoc: false, vwap: false, va: false, manual: true },
  })
  kvSet(db, 'signalSettings', { triggers: ['reaction'], timeframes: ['1h', '4h'] }) // 15m off: a single 1h close
  history(db)
  reactionBar(db)
  addManualLevel(db, SYM, 95, 'support')
  // created_at = Date.now(); replay would treat a level added after the window end as look-ahead and drop it. In a
  // fixed-date fixture this would drop the level once the calendar passes Dec 7, 2026: the level counts as added before the window.
  db.prepare('UPDATE levels_manual SET created_at = ?').run(NOV30)
  tail(db)
  db.close()
  return { path, open: () => new DatabaseSync(path, { readOnly: true }) }
}

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const base = { symbols: [inst], warmDays: 10, fromTs: T1, toTs: END1 + 10 * MIN }

/** After END1: a candle that first touches TP1 (100), then one that touches TP2 (101); the price stays above the entry (96). */
const winTail = (db: Db) => {
  put(db, END1, { o: 96, h: 100.5, l: 96.5, c: 100 })
  put(db, END1 + MIN, { o: 100, h: 101.5, l: 100, c: 101 })
  fill(db, END1 + 2 * MIN, END1 + 10 * MIN, 101)
}
/** Both SL and TP1 in the same minute. */
const bothTail = (db: Db) => {
  put(db, END1, { o: 96, h: 100.5, l: 90, c: 95 })
  fill(db, END1 + MIN, END1 + 10 * MIN, 95)
}

describe('replaySignals', () => {
  it('synthetic reaction: produces a single signal, resolves its outcome, the source DB file does not change', async () => {
    const src = makeSource(winTail)
    const before = sha(src.path)
    const sourceDb = src.open()
    const { signals } = await replaySignals({ sourceDb, ...base })
    sourceDb.close()

    expect(signals).toHaveLength(1)
    expect(signals[0]).toMatchObject({
      ts: END1, symbol: SYM, tf: '1h', trigger: 'reaction', direction: 'long', entry: 96,
      tp1: 100, tp2: 101, sent: true, reasons: [], state: 'tp2', tp1Hit: true,
    })
    const s = signals[0]!
    expect(s.score).toBeGreaterThanOrEqual(50)
    const r1 = (100 - 96) / (96 - s.sl)
    expect(s.rGross).toBeCloseTo(0.5 * r1 + 0.5 * ((101 - 96) / (96 - s.sl)), 9)
    expect(s.rNet).not.toBeNull()
    expect(s.resolvedAt).toBe(END1 + MIN)
    expect(sha(src.path)).toBe(before)
  })

  it('produces no signal if the trigger candle falls in the warm-up range', async () => {
    const src = makeSource(winTail)
    const sourceDb = src.open()
    const { signals } = await replaySignals({ sourceDb, ...base, fromTs: END1 })
    sourceDb.close()
    expect(signals).toHaveLength(0)
  })

  it('without rest, SL+TP1 in the same minute ends up ambiguous (no network)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const src = makeSource(bothTail)
    const sourceDb = src.open()
    const { signals } = await replaySignals({ sourceDb, ...base })
    sourceDb.close()
    expect(signals).toHaveLength(1)
    expect(signals[0]).toMatchObject({ state: 'ambiguous', rGross: -1 })
  })

  it('with a rest providing 1 s candles, the ambiguous minute is resolved: TP1 first, then entry → be', async () => {
    const src = makeSource(bothTail)
    const sec = (i: number, p: P): Candle => ({
      ts: END1 + i * 1000, o: 97, h: 97, l: 97, c: 97, volCoin: 1, volQuote: 97, takerBuyCoin: null, takerCoverage: null, ...p,
    })
    const seconds = Array.from({ length: 60 }, (_, i) => sec(i, i === 5 ? { h: 100.5 } : i === 10 ? { l: 95.5 } : {}))
    let t = 0
    const rest = new OkxRest({
      fetchFn: fakeOkxFetch(new Map(), { seconds: new Map([[SYM, seconds]]) }), sleep: async () => {}, now: () => (t += 500),
    })
    const sourceDb = src.open()
    const { signals } = await replaySignals({ sourceDb, ...base, rest })
    sourceDb.close()
    expect(signals).toHaveLength(1)
    expect(signals[0]).toMatchObject({ state: 'be', tp1Hit: true })
  })
  it('copies the stored 1 s daily profiles; touched_at comes from the replay candles, not the source', async () => {
    const src = makeSource(db => {
      winTail(db)
      // The 1 s profile of Dec 6; the touched_at in the source (Dec 7 15:00) is a value replay cannot know.
      upsertProfile(db, { symbol: SYM, session: 'D', sessionStart: DEC6, rowSize: 0.1, poc: 98.55, vah: 99, val: 98, touchedAt: DEC7 + 15 * HOUR })
      db.prepare("UPDATE profiles SET source = '1s' WHERE session = 'D' AND session_start = ?").run(DEC6)
      upsertProfile(db, { symbol: SYM, session: 'D', sessionStart: NOV30, rowSize: 0.1, poc: 100.05, vah: 101, val: 99, touchedAt: null })
    })
    const sourceDb = src.open()
    const dst = openDb(':memory:')
    expect(copySecondsProfiles(sourceDb, dst)).toBe(1)
    expect(listProfiles(dst, SYM, 'D', 0)).toEqual([
      { symbol: SYM, session: 'D', sessionStart: DEC6, rowSize: 0.1, poc: 98.55, vah: 99, val: 98, touchedAt: null },
    ])
    // as at the replay start: the candles up to that moment, then ensureProfiles. The Dec 7 00:00 candle (96.75–100.25) touches 98.55.
    upsertCandles(dst, SYM, getCandles(sourceDb, SYM, NOV30, T1))
    new NpocTracker(dst, inst).ensureProfiles(T1, DEFAULT_LEVEL_SETTINGS.npoc)
    expect(listProfiles(dst, SYM, 'D', DEC6)[0]).toMatchObject({ sessionStart: DEC6, poc: 98.55, touchedAt: DEC7 })
    expect(dst.prepare("SELECT source FROM profiles WHERE session = 'D' AND session_start = ?").get(DEC6)).toEqual({ source: '1s' })
    dst.close()

    const { signals, profiles1s } = await replaySignals({ sourceDb, ...base })
    sourceDb.close()
    expect(profiles1s).toBe(1)
    expect(signals).toHaveLength(1)
  })

  it('a source without the source column (pre-T18) does not error; 1 s profiles are not copied', async () => {
    const src = makeSource(db => {
      winTail(db)
      db.exec('ALTER TABLE profiles DROP COLUMN source')
    })
    const sourceDb = src.open()
    const { signals, profiles1s } = await replaySignals({ sourceDb, ...base })
    sourceDb.close()
    expect(profiles1s).toBe(0)
    expect(signals).toHaveLength(1)
  })
})

describe('replaySignals: --set setting override', () => {
  it('the override changes only the temporary DB setting and the param JSON/paramHash value; the source stays the same', async () => {
    const src = makeSource(winTail)
    const before = sha(src.path)
    const sourceDb = src.open()
    const plain = await replaySignals({ sourceDb, ...base })
    const over = await replaySignals({ sourceDb, ...base, signalOverrides: { bufferAtr: 0.5, minSlAtr: 0.4 } })
    sourceDb.close()

    const sig = (r: { paramSettings: string[] }) => (JSON.parse(r.paramSettings[0]!) as { signal: Record<string, unknown> }).signal
    expect(sig(plain)).toMatchObject({ timeframes: ['1h', '4h'], bufferAtr: 0.25, minSlAtr: 0.3 })
    // The kv value in the source (timeframes) is kept; only the given keys are overwritten.
    expect(sig(over)).toMatchObject({ timeframes: ['1h', '4h'], bufferAtr: 0.5, minSlAtr: 0.4, minR: 1.5 })
    expect(paramHashOf(over.paramSettings)).not.toBe(paramHashOf(plain.paramSettings))
    // A wider buffer pushes SL lower: the engine really used the setting.
    expect(over.signals).toHaveLength(1)
    expect(over.signals[0]!.sl).toBeLessThan(plain.signals[0]!.sl)
    expect(sha(src.path)).toBe(before)
  })

  it('if the source has no signalSettings, the overrides are written over the defaults', async () => {
    const src = makeSource(winTail)
    const rw = new DatabaseSync(src.path)
    rw.prepare("DELETE FROM settings WHERE key = 'signalSettings'").run()
    rw.close()
    const ro = src.open()
    const { paramSettings } = await replaySignals({ sourceDb: ro, ...base, toTs: base.fromTs + MIN, signalOverrides: { minScore: 70 } })
    ro.close()
    expect(JSON.parse(paramSettings[0]!).signal).toMatchObject({ minScore: 70, bufferAtr: 0.25, timeframes: ['15m', '1h', '4h'] })
  })
})

describe('parseSetArg', () => {
  it('converts valid pairs to numbers', () => {
    expect(parseSetArg('bufferAtr=0.5,minSlAtr=0.4')).toEqual({ bufferAtr: 0.5, minSlAtr: 0.4 })
    expect(parseSetArg('minScore=60')).toEqual({ minScore: 60 })
    expect(parseSetArg(' minR = 2 , dedupHours=0 ')).toEqual({ minR: 2, dedupHours: 0 })
    expect(parseSetArg('breakoutBufferPct=1e-3')).toEqual({ breakoutBufferPct: 0.001 })
  })

  it('rejects invalid input with an error', () => {
    expect(() => parseSetArg('foo=1')).toThrow(/unknown.*foo/)
    expect(() => parseSetArg('constructor=1')).toThrow(/unknown/)
    expect(() => parseSetArg('bufferAtr=abc')).toThrow(/finite number/)
    expect(() => parseSetArg('bufferAtr=')).toThrow(/finite number/)
    expect(() => parseSetArg('bufferAtr=Infinity')).toThrow(/finite number/)
    expect(() => parseSetArg('bufferAtr=0.1,bufferAtr=0.2')).toThrow(/more than once/)
    expect(() => parseSetArg('')).toThrow(/empty part/)
    expect(() => parseSetArg('bufferAtr=0.1,')).toThrow(/empty part/)
    expect(() => parseSetArg('bufferAtr')).toThrow(/key=value/)
  })
})

describe('parseSetArg: list settings', () => {
  it("reads '/'-separated items; an empty value is an empty list; can be mixed with numeric pairs", () => {
    expect(parseSetArg('timeframes=1m/5m/15m/1h/4h')).toEqual({ timeframes: ['1m', '5m', '15m', '1h', '4h'] })
    expect(parseSetArg('triggers=reaction/crt/breakout,minR=1')).toEqual({ triggers: ['reaction', 'crt', 'breakout'], minR: 1 })
    expect(parseSetArg(' crtTimeframes = 1h / 4h ')).toEqual({ crtTimeframes: ['1h', '4h'] })
    expect(parseSetArg('crtTimeframes=')).toEqual({ crtTimeframes: [] })
    expect(parseSetArg('triggers=,minR=2')).toEqual({ triggers: [], minR: 2 })
    expect(parseSetArg('timeframes=4h')).toEqual({ timeframes: ['4h'] })
  })

  it('rejects an unknown, empty or repeated item and a repeated key with an error', () => {
    expect(() => parseSetArg('timeframes=2h')).toThrow(/unknown item "2h"/)
    expect(() => parseSetArg('timeframes=1h/1d')).toThrow(/unknown item "1d"/)
    expect(() => parseSetArg('triggers=bogus')).toThrow(/unknown item "bogus"/)
    expect(() => parseSetArg('triggers=reaction/reaction')).toThrow(/"reaction" was given more than once/)
    expect(() => parseSetArg('timeframes=1h//4h')).toThrow(/empty item/)
    expect(() => parseSetArg('timeframes=1h/')).toThrow(/empty item/)
    expect(() => parseSetArg('timeframes=1h,timeframes=4h')).toThrow(/more than once/)
  })
})

describe('controlShiftArg', () => {
  it('returns 0 if absent; accepts finite values with |f| <= 0.2', () => {
    expect(controlShiftArg(['--days', '3'])).toBe(0)
    expect(controlShiftArg(['--control-shift', '0.01'])).toBe(0.01)
    expect(controlShiftArg(['--control-shift', '-0.2'])).toBe(-0.2)
    expect(controlShiftArg(['--control-shift', '0.2'])).toBe(0.2)
    expect(controlShiftArg(['--control-shift', '0'])).toBe(0)
  })

  it('rejects an out-of-range, non-numeric, missing and repeated value', () => {
    expect(() => controlShiftArg(['--control-shift', '0.21'])).toThrow(/0\.2/)
    expect(() => controlShiftArg(['--control-shift', '-0.3'])).toThrow(/0\.2/)
    expect(() => controlShiftArg(['--control-shift', 'abc'])).toThrow(/finite/)
    expect(() => controlShiftArg(['--control-shift', 'Infinity'])).toThrow(/finite/)
    expect(() => controlShiftArg(['--control-shift'])).toThrow(/finite/)
    expect(() => controlShiftArg(['--control-shift', '0.1', '--control-shift', '0.1'])).toThrow(/only once/)
  })
})

describe('replaySignals: controlShift', () => {
  it('0 gives the same signal as the live path; a shift (f = -0.001) multiplies the level prices by (1 + f)', async () => {
    const src = makeSource(winTail)
    const sourceDb = src.open()
    const plain = await replaySignals({ sourceDb, ...base })
    const zero = await replaySignals({ sourceDb, ...base, controlShift: 0 })
    const shifted = await replaySignals({ sourceDb, ...base, controlShift: -0.001 })
    sourceDb.close()

    expect(zero.signals).toEqual(plain.signals)
    expect(plain.signals).toHaveLength(1)
    expect(shifted.signals).toHaveLength(1)
    const price = (sg: Signal, id: string) => sg.levelsSnapshot.find(l => l.id === id)?.price
    expect(plain.signals[0]!.levelsSnapshot.length).toBeGreaterThan(0)
    for (const l of plain.signals[0]!.levelsSnapshot) expect(price(shifted.signals[0]!, l.id)).toBeCloseTo(l.price * 0.999, 9)
  })
})

describe('copyHourlyCandles', () => {
  it('copies only the hours closed before beforeTs', () => {
    const src = openDb(':memory:')
    const dst = openDb(':memory:')
    const before = Date.UTC(2026, 11, 7, 12)
    upsertCandles1h(src, SYM, hourlyFlat(before - 3 * HOUR, before + 2 * HOUR, 100))
    // ts = before − HOUR closes exactly at before: copied; ts = before is still open: not copied. The fromTs lower bound is inclusive.
    expect(copyHourlyCandles(src, dst, before - 2 * HOUR, before)).toBe(2)
    expect(getCandles1h(dst, SYM, 0, Infinity).map(c => c.ts)).toEqual([before - 2 * HOUR, before - HOUR])
    src.close()
    dst.close()
  })

  it("the source's synthetic rows are not copied; gaps are filled in the temporary DB from the candles closed up to that moment", () => {
    const src = openDb(':memory:')
    const dst = openDb(':memory:')
    const D = Date.UTC(2026, 11, 7)
    // Real 10:00 (c=100), 11:00–12:00 missing, real 13:00 o=90. August low 92.
    upsertCandles1h(src, SYM, hourlyFlat(Date.UTC(2026, 0, 1), D + 11 * HOUR, 100, { [Date.UTC(2026, 7, 12)]: { l: 92 } }))
    upsertCandles1h(src, SYM, [{ ...hourlyFlat(D + 13 * HOUR, D + 14 * HOUR, 90)[0]!, h: 95, l: 89, c: 94 }])
    // The source's synthetic 11:00/12:00 rows carry the open of 13:00 (90): it cannot be known at 12:00.
    expect(fillHourlyGaps(src, SYM)).toBe(2)
    kvSet(dst, deepReadyKey(SYM), true)
    const t = new DeepTracker(dst, inst)
    const augLow = () => listExtremes(dst, SYM).find(e => e.period === 'M' && e.periodStart === Date.UTC(2026, 7, 1) && e.side === 'L')!

    copyHourlyCandles(src, dst, 0, D + 12 * HOUR)
    expect(newestCandle1hTs(dst, SYM)).toBe(D + 10 * HOUR)
    t.ensure(D + 12 * HOUR, DEFAULT_LEVEL_SETTINGS.npoc)
    expect(augLow()).toMatchObject({ price: 92, touchedAt: null })

    copyHourlyCandles(src, dst, D + 12 * HOUR, D + 14 * HOUR)
    const synth = dst.prepare('SELECT ts FROM candles_1h WHERE symbol = ? AND synthetic = 1 ORDER BY ts').all(SYM)
    expect(synth).toEqual([{ ts: D + 11 * HOUR }, { ts: D + 12 * HOUR }])
    t.ensure(D + 14 * HOUR, DEFAULT_LEVEL_SETTINGS.npoc)
    expect(augLow().touchedAt).toBe(D + 12 * HOUR) // close of the synthetic 11:00 candle
    src.close()
    dst.close()
  })

  it('copies per symbol; only symbols that leave a gap are filled (the inner gap on the first call, the boundary gap on the next)', () => {
    const src = openDb(':memory:')
    const dst = openDb(':memory:')
    const OTHER = 'ETH-USDT-SWAP'
    const D = Date.UTC(2026, 11, 7)
    upsertCandles1h(src, SYM, [...hourlyFlat(D, D + 2 * HOUR, 100), ...hourlyFlat(D + 5 * HOUR, D + 6 * HOUR, 100)]) // 02:00-04:00 missing
    upsertCandles1h(src, OTHER, hourlyFlat(D, D + 6 * HOUR, 200)) // gapless
    upsertCandles1h(src, OTHER, hourlyFlat(D + 8 * HOUR, D + 9 * HOUR, 200)) // 06:00-07:00 missing
    const synth = (symbol: string) => (dst.prepare('SELECT ts FROM candles_1h WHERE symbol = ? AND synthetic = 1 ORDER BY ts').all(symbol) as Array<{ ts: number }>).map(r => r.ts)

    expect(copyHourlyCandles(src, dst, 0, D + 6 * HOUR)).toBe(3 + 6)
    expect(synth(SYM)).toEqual([D + 2 * HOUR, D + 3 * HOUR, D + 4 * HOUR])
    expect(synth(OTHER)).toEqual([])

    // Second call: a gap between OTHER's last row in dst (05:00) and the new row (08:00); no new rows for SYM.
    expect(copyHourlyCandles(src, dst, D + 6 * HOUR, D + 9 * HOUR)).toBe(1)
    expect(synth(OTHER)).toEqual([D + 6 * HOUR, D + 7 * HOUR])
    expect(synth(SYM)).toEqual([D + 2 * HOUR, D + 3 * HOUR, D + 4 * HOUR])
    // Copying the same range again changes nothing.
    expect(copyHourlyCandles(src, dst, D + 6 * HOUR, D + 9 * HOUR)).toBe(1)
    expect(dst.prepare('SELECT COUNT(*) AS n FROM candles_1h').get()).toEqual({ n: 3 + 3 + 6 + 2 + 1 })
    src.close()
    dst.close()
  })

  it('returns 0 if the source has no table', () => {
    const src = new DatabaseSync(':memory:')
    const dst = openDb(':memory:')
    expect(copyHourlyCandles(src, dst, 0, Date.UTC(2026, 11, 7))).toBe(0)
    src.close()
    dst.close()
  })
})

describe('replaySignals: deep levels', () => {
  const NML_PRICE = 94.95 // below the 95 touches (PWL) in the 1m history: untouched before the replay
  const NML_ID = (monthStart: number) => `NML:${monthStart}`
  const snapshotIds = (signals: Array<{ ts: number; levelsSnapshot: Array<{ id: string }> }>) =>
    signals.find(s => s.ts === END1)?.levelsSnapshot.map(l => l.id) ?? []
  /** Monthly family on (NML belongs to the 'monthly' family); 1H history ready, flat at 100 up to `to`, the hours of the marks are overwritten. */
  const deepTail = (to: number, marks: Record<number, Partial<Candle>>) => (db: Db) => {
    kvSet(db, 'levelSettings', {
      ...DEFAULT_LEVEL_SETTINGS,
      sources: { daily: true, weekly: true, monthly: true, npoc: false, vwap: false, va: false, manual: true },
    })
    upsertCandles1h(db, SYM, hourlyFlat(Date.UTC(2026, 0, 1), to, 100, marks))
    kvSet(db, deepReadyKey(SYM), true)
  }

  it("the source's later 1H touch does not leak: the deep level is in the snapshot; replay never computes the levels:update payload", async () => {
    const AUG = Date.UTC(2026, 7, 1)
    // Since nobody reads the live payload (levels:update) in replay, ReplayLevelEngine does not produce it (the signals are the same).
    const updates: string[] = []
    const emit = Bus.prototype.emit
    vi.spyOn(Bus.prototype, 'emit').mockImplementation(function (this: Bus, k: keyof BusEvents, p: BusEvents[keyof BusEvents]) {
      if (k === 'levels:update') updates.push((p as BusEvents['levels:update']).symbol)
      emit.call(this, k, p)
    })
    const src = makeSource(db => {
      winTail(db)
      // August month low 94.95; the 1H candles in the trigger candle's hour (after fromTs) and later touch it.
      deepTail(T1 + 5 * HOUR, {
        [Date.UTC(2026, 7, 12, 5)]: { l: NML_PRICE },
        [T1]: { l: 94 },
        [T1 + 2 * HOUR]: { l: 90 },
      })(db)
    })
    const sourceDb = src.open()
    const { signals } = await replaySignals({ sourceDb, ...base })
    sourceDb.close()
    expect(snapshotIds(signals)).toContain(NML_ID(AUG))
    expect(updates).toEqual([])
  })

  it('a month that closes inside the window is built in replay', async () => {
    const OCT = Date.UTC(2026, 9, 1)
    const NOV1 = Date.UTC(2026, 10, 1)
    const from = NOV1 - 2 * HOUR // starts 2 hours before the October close
    const src = makeSource(db => {
      winTail(db)
      // Replay cost is per candle: the gap between October and November is left empty (the hook must catch the gap too) and
      // between Nov 1 and Dec 7 08:00 only on-the-hour candles remain (enough for PDH/PWL and ATR).
      db.prepare('DELETE FROM candles_1m WHERE ts >= ? AND ts < ? AND ts % ? != 0').run(NOV1, DEC7 + 8 * HOUR, HOUR)
      // Window start: the on-the-hour candles of Oct 31 22:00 and 23:00 and Nov 1 00:00 (triggers the hour-boundary hook).
      upsertCandles(db, SYM, [from, from + HOUR, NOV1].map(ts => makeCandles(ts, 1, () => flat(100))[0]!))
      // October month low 94.95; 1H candles exist until after the trigger. The last 2 hours of October close after fromTs.
      deepTail(T1 + 5 * HOUR, { [Date.UTC(2026, 9, 15, 5)]: { l: NML_PRICE } })(db)
    })
    const sourceDb = src.open()
    const { signals } = await replaySignals({ sourceDb, ...base, fromTs: from })
    sourceDb.close()
    // Dec 7: the previous month is November; October is now an "old month" and, since its close is in the window, it is built only via the hook.
    expect(snapshotIds(signals)).toContain(NML_ID(OCT))
  })
})

/** Only the fields that reportStats reads. */
const sig = (p: { entry: number; sl: number; rGross: number | null; rNet: number | null; sent?: boolean }): Signal =>
  ({ sent: true, ...p }) as unknown as Signal

describe('reportStats', () => {
  // Entry/SL risk: A 1, B 2, C 2. netR: 1.9, -1.1, 0.8; gross: 2, -1, 1.
  const A = sig({ entry: 100, sl: 99, rGross: 2, rNet: 1.9 })
  const B = sig({ entry: 100, sl: 98, rGross: -1, rNet: -1.1 })
  const C = sig({ entry: 200, sl: 198, rGross: 1, rNet: 0.8 })

  it('hand-computed fields; unsent and unresolved signals do not enter the set', () => {
    const st = reportStats([A, B, C, sig({ entry: 100, sl: 99, rGross: 9, rNet: 5, sent: false }), sig({ entry: 100, sl: 99, rGross: null, rNet: null })])
    expect(st.n).toBe(3)
    expect(st.winRate).toBeCloseTo(2 / 3, 12)
    expect(st.avgWin).toBeCloseTo(1.35, 12)
    expect(st.avgLoss).toBeCloseTo(-1.1, 12)
    expect(st.expectancy).toBeCloseTo(1.6 / 3, 12) // equals the average net R
    expect(st.totalNet).toBeCloseTo(1.6, 12)
    expect(st.totalNetWithoutBest).toBeCloseTo(-0.3, 12)
    // fee unit: mean(2·entry/(100·risk)) = (2 + 1 + 2) / 3; gross mean 2/3 → 0.4 (with f=0.4 the average cost = the average gross R).
    expect(st.breakEvenFeePct).toBeCloseTo(0.4, 12)
    const [lo, hi] = st.ci95!
    expect(lo).toBeLessThanOrEqual(1.6 / 3)
    expect(hi).toBeGreaterThanOrEqual(1.6 / 3)
    expect(lo).toBeGreaterThanOrEqual(-1.1)
    expect(hi).toBeLessThanOrEqual(1.9)
    expect(reportStats([A, B, C]).ci95).toEqual(st.ci95) // seeded: same input, same interval
  })

  it('n=10: the interval is within the extremes and fixed values depend on the seed (Math.random or another seed would break this)', () => {
    const xs = [-1, -1, -1, -1, -1, 2, 2.5, 1.8, -0.4, 3.1]
    const [lo, hi] = reportStats(xs.map(r => sig({ entry: 100, sl: 99, rGross: r + 0.1, rNet: r }))).ci95!
    expect(lo).toBeGreaterThan(-1)
    expect(hi).toBeLessThan(3.1)
    expect(lo).toBeCloseTo(-0.58, 9)
    expect(hi).toBeCloseTo(1.49, 9)
  })

  it('n=2, ±1: bootstrap means {-1, 0, 1}; 95% interval [-1, 1]', () => {
    const st = reportStats([sig({ entry: 100, sl: 99, rGross: 1, rNet: 1 }), sig({ entry: 100, sl: 99, rGross: -1, rNet: -1 })])
    expect(st.ci95).toEqual([-1, 1])
    expect(st.breakEvenFeePct).toBeNull() // gross mean 0
  })

  it('n=1: no ci95, the win/loss fields that are defined are filled', () => {
    const st = reportStats([sig({ entry: 100, sl: 99, rGross: 1, rNet: 0.5 })])
    expect(st).toEqual({
      n: 1, winRate: 1, avgWin: 0.5, avgLoss: null, expectancy: 0.5, totalNet: 0.5, totalNetWithoutBest: 0, ci95: null, breakEvenFeePct: 0.5,
    })
  })

  it('n=0: all null', () => {
    expect(reportStats([])).toEqual({
      n: 0, winRate: null, avgWin: null, avgLoss: null, expectancy: null, totalNet: null, totalNetWithoutBest: null, ci95: null, breakEvenFeePct: null,
    })
  })

  it('losses only: avgWin null, expectancy is the average net R, no breakeven', () => {
    const st = reportStats([sig({ entry: 100, sl: 99, rGross: -1, rNet: -1.1 }), sig({ entry: 100, sl: 99, rGross: 0, rNet: -0.1 })])
    expect(st.winRate).toBe(0)
    expect(st.avgWin).toBeNull()
    expect(st.avgLoss).toBeCloseTo(-0.6, 12)
    expect(st.expectancy).toBeCloseTo(-0.6, 12)
    expect(st.breakEvenFeePct).toBeNull()
  })
})

describe('reasonBreakdown', () => {
  /** Only the fields that reasonBreakdown reads. */
  const cand = (p: { sent?: boolean; primaryState?: string | null; reasons?: string[]; tp1Hit?: boolean; rGross: number | null; rNet: number | null }): Signal =>
    ({ sent: false, primaryState: null, reasons: [], tp1Hit: false, ...p }) as unknown as Signal

  const list = [
    cand({ sent: true, tp1Hit: true, rGross: 2, rNet: 1.9 }),
    cand({ sent: true, tp1Hit: false, rGross: -1, rNet: -1.1 }),
    cand({ sent: true, rGross: null, rNet: null }), // sent but unresolved
    cand({ primaryState: 'low_score', tp1Hit: true, rGross: 1, rNet: 0.5 }),
    cand({ primaryState: 'low_score', tp1Hit: false, rGross: 0, rNet: -0.5 }),
    cand({ primaryState: 'no_target', rGross: null, rNet: null }),
    cand({ primaryState: 'no_target', rGross: null, rNet: null }),
    cand({ primaryState: 'no_target', rGross: null, rNet: null }),
    cand({ primaryState: null, reasons: ['cooldown'], tp1Hit: true, rGross: 3, rNet: 2.5 }), // no primaryState: the first reason
    cand({ primaryState: null, reasons: [], rGross: null, rNet: null }), // none: unknown
  ]

  it('groups, counts and averages are hand-computed; order: sent, n descending, key', () => {
    const rows = reasonBreakdown(list)
    expect(rows.map(r => [r.key, r.n, r.resolved])).toEqual([
      ['sent', 3, 2],
      ['no_target', 3, 0],
      ['low_score', 2, 2],
      ['cooldown', 1, 1],
      ['unknown', 1, 0],
    ])
    const [sent, noTarget, low, cooldown] = rows
    expect(sent!.tp1Rate).toBeCloseTo(0.5, 12)
    expect(sent!.avgGross).toBeCloseTo(0.5, 12)
    expect(sent!.avgNet).toBeCloseTo(0.4, 12)
    expect(low!.tp1Rate).toBeCloseTo(0.5, 12)
    expect(low!.avgGross).toBeCloseTo(0.5, 12)
    expect(low!.avgNet).toBeCloseTo(0, 12)
    expect(noTarget).toMatchObject({ tp1Rate: null, avgGross: null, avgNet: null, ci95: null })
    expect(cooldown!.tp1Rate).toBe(1)
    expect(cooldown!.ci95).toBeNull() // resolved < 2
  })

  it('ci95: with resolved >= 2 the same bootstrap as reportStats; equal across two calls', () => {
    const a = reasonBreakdown(list)
    const b = reasonBreakdown(list)
    expect(a[0]!.ci95).toEqual(b[0]!.ci95)
    expect(a[0]!.ci95).toEqual(reportStats(list.slice(0, 2).map(s => ({ ...s, entry: 100, sl: 99 }) as Signal)).ci95)
    expect(a[2]!.ci95).toEqual([-0.5, 0.5]) // n=2: bootstrap means {-0.5, 0, 0.5}
  })

  it('empty list: empty row list', () => {
    expect(reasonBreakdown([])).toEqual([])
  })
})

/** Entry 100, SL 99 (risk 1), fee 0.05%: fee 0.1 R; planned net R = tp1 − 100 − 0.1. */
const FEE = 0.05
const rc = (p: { tp1: number; sl?: number; tf?: string; sent?: boolean; reasons?: string[]; tp1Hit?: boolean; rGross: number | null; rNet: number | null }): Signal =>
  ({ tf: '1h', sent: false, reasons: [], tp1Hit: false, direction: 'long', entry: 100, sl: 99, ...p }) as unknown as Signal

describe('tfBreakdown', () => {
  const list = [
    rc({ tf: '15m', sent: true, tp1: 102, tp1Hit: true, rGross: 2, rNet: 1.9 }),
    rc({ tf: '15m', tp1: 102, rGross: -1, rNet: -1.1 }),
    rc({ tf: '15m', sent: true, tp1: 102, rGross: null, rNet: null }), // unresolved: not counted
    rc({ tf: '1h', sent: true, tp1: 101, tp1Hit: true, rGross: 1, rNet: 0.9 }),
    rc({ tf: '1h', tp1: 103, tp1Hit: true, rGross: 3, rNet: 2.9 }),
    rc({ tf: '1h', tp1: 101, rGross: -1, rNet: -1.1 }),
    rc({ tf: '1m', tp1: 100.5, tp1Hit: true, rGross: 0.5, rNet: 0.4 }),
    rc({ tf: '4h', tp1: 101, rGross: null, rNet: null }), // only unresolved: no row
  ]

  it('TF order 1m → 4h; hand-computed counts for all and sent; no TF without a resolved candidate', () => {
    const rows = tfBreakdown(list)
    expect(rows.map(r => [r.tf, r.all.n, r.sent.n])).toEqual([['1m', 1, 0], ['15m', 2, 1], ['1h', 3, 1]])
    const [m1, m15, h1] = rows
    expect(m1!.all).toMatchObject({ tp1Rate: 1, ci95: null })
    expect(m1!.all.avgGross).toBeCloseTo(0.5, 12)
    expect(m1!.all.avgNet).toBeCloseTo(0.4, 12)
    expect(m1!.sent).toEqual({ n: 0, tp1Rate: null, avgGross: null, avgNet: null, ci95: null })
    expect(m15!.all.tp1Rate).toBeCloseTo(0.5, 12)
    expect(m15!.all.avgGross).toBeCloseTo(0.5, 12)
    expect(m15!.all.avgNet).toBeCloseTo(0.4, 12)
    expect(m15!.all.ci95).toEqual([-1.1, 1.9]) // n=2: bootstrap means {-1.1, 0.4, 1.9}
    expect(m15!.sent).toMatchObject({ n: 1, tp1Rate: 1, ci95: null })
    expect(m15!.sent.avgNet).toBeCloseTo(1.9, 12)
    expect(h1!.all.tp1Rate).toBeCloseTo(2 / 3, 12)
    expect(h1!.all.avgGross).toBeCloseTo(1, 12)
    expect(h1!.all.avgNet).toBeCloseTo(0.9, 12)
    expect(h1!.all.ci95).not.toBeNull()
    expect(h1!.sent.avgNet).toBeCloseTo(0.9, 12)
    expect(h1!.sent.avgGross).toBeCloseTo(1, 12)
  })

  it('empty list: empty', () => {
    expect(tfBreakdown([])).toEqual([])
  })
})

describe('plannedRBreakdown', () => {
  // tp1 → planned net R: 100.5 → 0.4; 100.6 → 0.5; 101 → 0.9; 101.2 → 1.1; 101.6 → 1.5; 102 → 1.9; 102.5 → 2.4; 103.1 → 3.0; 104 → 3.9.
  const list = [
    rc({ tp1: 100.5, rGross: -1, rNet: -1.1 }),
    rc({ tp1: 100.6, tp1Hit: true, rGross: 0.6, rNet: 0.5 }), // lower bound inclusive: 0.5-1
    rc({ tp1: 101, sent: true, tp1Hit: true, rGross: 1, rNet: 0.9 }),
    rc({ tp1: 101.2, rGross: -1, rNet: -1.1 }),
    rc({ tp1: 101.6, tp1Hit: true, rGross: 1.6, rNet: 1.5 }), // 1.5-2
    rc({ tp1: 102, rGross: -1, rNet: -1.1 }),
    rc({ tp1: 102.5, sent: true, tp1Hit: true, rGross: 2.5, rNet: 2.4 }),
    rc({ tp1: 103.1, rGross: -1, rNet: -1.1 }), // floating point: 2.9999999999999943 is still >=3
    rc({ tp1: 104, tp1Hit: true, rGross: 4, rNet: 3.9 }),
    rc({ tp1: 105, rGross: null, rNet: null }), // unresolved: not counted
  ]

  it('six ranges, counts and averages are hand-computed; the boundary is inclusive at the lower end', () => {
    const rows = plannedRBreakdown(list, FEE)
    expect(rows.map(r => [r.label, r.n])).toEqual([['<0.5', 1], ['0.5-1', 2], ['1-1.5', 1], ['1.5-2', 2], ['2-3', 1], ['>=3', 2]])
    const [lt, b1, , b4, , b6] = rows
    expect(lt).toMatchObject({ tp1Rate: 0, ci95: null })
    expect(lt!.avgNet).toBeCloseTo(-1.1, 12)
    expect(b1!.tp1Rate).toBe(1)
    expect(b1!.avgGross).toBeCloseTo(0.8, 12)
    expect(b1!.avgNet).toBeCloseTo(0.7, 12)
    expect(b1!.ci95![0]).toBeCloseTo(0.5, 12) // n=2: means {0.5; 0.7; 0.9}
    expect(b1!.ci95![1]).toBeCloseTo(0.9, 12)
    expect(b4!.tp1Rate).toBeCloseTo(0.5, 12)
    expect(b4!.avgGross).toBeCloseTo(0.3, 12)
    expect(b4!.avgNet).toBeCloseTo(0.2, 12)
    expect(b6!.tp1Rate).toBeCloseTo(0.5, 12)
    expect(b6!.avgGross).toBeCloseTo(1.5, 12)
    expect(b6!.avgNet).toBeCloseTo(1.4, 12)
  })

  it('the fee lowers the planned R; an empty range also becomes a row; zero risk is skipped', () => {
    const free = plannedRBreakdown(list, 0) // no fee: 100.5 → 0.5 (0.5-1), 101 → 1.0 (1-1.5), 102 → 2.0 (2-3)
    expect(free.map(r => r.n)).toEqual([0, 2, 2, 1, 2, 2])
    const rows = plannedRBreakdown([rc({ tp1: 101, rGross: 1, rNet: 0.9, sl: 100 })], FEE) // entry = SL → infinite
    expect(rows.map(r => r.n)).toEqual([0, 0, 0, 0, 0, 0])
    expect(rows[0]).toEqual({ label: '<0.5', n: 0, tp1Rate: null, avgGross: null, avgNet: null, ci95: null })
  })
})

describe('minRSimulation', () => {
  const list = [
    rc({ tp1: 100.5, sent: true, rGross: -1, rNet: -1.1 }), // 0.4: passes no threshold
    rc({ tp1: 101, reasons: ['filtered'], tp1Hit: true, rGross: 1, rNet: 0.9 }), // 0.9
    rc({ tp1: 101.1, reasons: ['dedup'], tp1Hit: true, rGross: 1.1, rNet: 1.0 }), // 1.0: included in the threshold thanks to the floating-point tolerance
    rc({ tp1: 101.3, reasons: ['conflict'], tp1Hit: true, rGross: 1.3, rNet: 1.2 }), // 1.2
    rc({ tp1: 102.5, reasons: ['filtered', 'dedup'], rGross: -1, rNet: -1.1 }), // 2.4
    rc({ tp1: 104, reasons: ['low_score'], tp1Hit: true, rGross: 4, rNet: 3.9 }), // excluded
    rc({ tp1: 104, reasons: ['filtered', 'low_score'], tp1Hit: true, rGross: 4, rNet: 3.9 }), // excluded
    rc({ tp1: 104, reasons: ['sl_too_wide'], tp1Hit: true, rGross: 4, rNet: 3.9 }), // excluded
    rc({ tp1: 100, reasons: ['no_target'], rGross: null, rNet: null }),
    rc({ tp1: 104, reasons: ['data_gap'], tp1Hit: true, rGross: 4, rNet: 3.9 }), // excluded
    rc({ tp1: 104, reasons: ['filtered'], rGross: null, rNet: null }), // unresolved
  ]

  it('default thresholds 0.5 / 1 / 1.5; hand-computed n, per day, TP1 %, gross/net R', () => {
    const rows = minRSimulation(list, FEE, 2)
    expect(rows.map(r => [r.minR, r.n, r.perDay])).toEqual([[0.5, 4, 2], [1, 3, 1.5], [1.5, 1, 0.5]])
    const [a, b, c] = rows
    expect(a!.tp1Rate).toBeCloseTo(0.75, 12) // 0.9 / 1.0 / 1.2 / 2.4 → three winners
    expect(a!.avgGross).toBeCloseTo((1 + 1.1 + 1.3 - 1) / 4, 12)
    expect(a!.avgNet).toBeCloseTo((0.9 + 1.0 + 1.2 - 1.1) / 4, 12)
    expect(a!.ci95).not.toBeNull()
    expect(b!.tp1Rate).toBeCloseTo(2 / 3, 12)
    expect(b!.avgGross).toBeCloseTo((1.1 + 1.3 - 1) / 3, 12)
    expect(b!.avgNet).toBeCloseTo((1.0 + 1.2 - 1.1) / 3, 12)
    expect(c).toMatchObject({ n: 1, tp1Rate: 0, ci95: null })
    expect(c!.avgGross).toBeCloseTo(-1, 12)
    expect(c!.avgNet).toBeCloseTo(-1.1, 12)
  })

  it('custom threshold and empty result', () => {
    expect(minRSimulation(list, FEE, 2, [2]).map(r => [r.minR, r.n])).toEqual([[2, 1]])
    expect(minRSimulation(list, FEE, 2, [5])).toEqual([{ minR: 5, perDay: 0, n: 0, tp1Rate: null, avgGross: null, avgNet: null, ci95: null }])
    expect(minRSimulation([], FEE, 2).map(r => r.n)).toEqual([0, 0, 0])
  })
})

describe('replayWindow', () => {
  const D0 = Date.UTC(2026, 0, 1)
  const END = D0 + 10 * DAY
  const w = { lasts: [END - MIN, END], firsts: [D0, D0 + DAY] }

  it('endDaysAgo 0: the end is the close of the earliest last candle', () => {
    expect(replayWindow({ ...w, days: 3, endDaysAgo: 0 })).toEqual({ fromTs: END - 3 * DAY, toTs: END, coveredDays: 3 })
  })

  it('endDaysAgo > 0 (fractions included): the window shifts back by that much', () => {
    expect(replayWindow({ ...w, days: 3, endDaysAgo: 2 })).toEqual({ fromTs: END - 5 * DAY, toTs: END - 2 * DAY, coveredDays: 3 })
    expect(replayWindow({ ...w, days: 1, endDaysAgo: 0.5 })).toEqual({ fromTs: END - 1.5 * DAY, toTs: END - 0.5 * DAY, coveredDays: 1 })
  })

  it('if the source is insufficient, the start is the latest common first candle; the covered days decrease', () => {
    expect(replayWindow({ ...w, days: 100, endDaysAgo: 2 })).toEqual({ fromTs: D0 + DAY, toTs: END - 2 * DAY, coveredDays: 7 })
  })

  it('throws if the end is before or equal to the first candle', () => {
    expect(() => replayWindow({ ...w, days: 3, endDaysAgo: 9 })).toThrow('empty window')
    expect(() => replayWindow({ ...w, days: 3, endDaysAgo: 9.5 })).toThrow('empty window')
  })
})

describe('trial log', () => {
  const entry = (paramHash: string): TrialEntry => ({
    runAt: '2026-12-05T10:00:00.000Z', fromTs: 1, toTs: 2, days: 14, endDaysAgo: 30, commit: 'abc1234', dirty: false,
    paramHash, sent: 5, resolved: 4, avgNet: 0.25, ci95: [-0.5, 0.9], breakEvenFeePct: 0.04, overrides: null, controlShift: 0.01,
  })

  it('creates the folder, appends a line; counts the same paramHash and the total lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'replay-trials-'))
    dirs.push(dir)
    const path = join(dir, 'alt', 'trials.jsonl')
    expect(appendTrial(path, entry('aaa'))).toEqual({ sameParams: 1, total: 1 })
    expect(appendTrial(path, entry('bbb'))).toEqual({ sameParams: 1, total: 2 })
    writeFileSync(path, `${readFileSync(path, 'utf8')}corrupt line\n`)
    expect(appendTrial(path, entry('aaa'))).toEqual({ sameParams: 2, total: 4 })
    const lines = readFileSync(path, 'utf8').trim().split('\n')
    expect(JSON.parse(lines[0]!)).toEqual(entry('aaa'))
  })

  it('paramHashOf: 12 hex, independent of order, dependent on content', () => {
    expect(paramHashOf(['{"a":1}', '{"b":2}'])).toMatch(/^[0-9a-f]{12}$/)
    expect(paramHashOf(['{"a":1}', '{"b":2}'])).toBe(paramHashOf(['{"b":2}', '{"a":1}']))
    expect(paramHashOf(['{"a":1}'])).not.toBe(paramHashOf(['{"a":2}']))
  })
})
