import { describe, it, expect, afterEach } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { fillHourlyGaps, upsertCandles1h } from '../../../src/server/db/candles1h.ts'
import { listExtremes } from '../../../src/server/db/deep.ts'
import { kvGet, kvSet } from '../../../src/server/db/kv.ts'
import { listProfiles, upsertProfile } from '../../../src/server/db/levels.ts'
import { DEEP_START, DeepTracker, deepCheckedKey, deepReadyKey } from '../../../src/server/levels/deep.ts'
import { DEFAULT_LEVEL_SETTINGS } from '../../../src/server/levels/engine.ts'
import type { Level } from '../../../src/shared/types.ts'
import { DAY, HOUR, MIN } from '../../../src/shared/time.ts'
import { makeCandles, makeHourlyCandles } from '../../helpers/candles.ts'
import { hourlyFlat, seedDeep } from '../../helpers/deep.ts'

const SYM = 'BTC-USDT-SWAP'
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const S = DEFAULT_LEVEL_SETTINGS
const limits = S.npoc
const U = Date.UTC

const ids = (ls: Level[]) => ls.map(l => l.id)
const byId = (ls: Level[], id: string) => ls.find(l => l.id === id)

function fresh(): { db: DatabaseSync; t: DeepTracker } {
  const db = openDb(':memory:')
  return { db, t: new DeepTracker(db, inst) }
}

function ready(db: DatabaseSync): void {
  kvSet(db, deepReadyKey(SYM), true)
}

describe('DeepTracker', () => {
  it('DEEP_START 2020-01-01', () => {
    expect(DEEP_START).toBe(U(2020, 0, 1))
  })

  it('empty and does not write if not ready', () => {
    const { db, t } = fresh()
    const asOf = U(2026, 11, 4)
    upsertCandles1h(db, SYM, hourlyFlat(U(2026, 0, 1), asOf, 60000, { [U(2026, 7, 12)]: { l: 49000 } }))
    t.ensure(asOf, limits)
    expect(listExtremes(db, SYM)).toEqual([])
    expect(listProfiles(db, SYM, 'W', 0)).toEqual([])
    expect(kvGet(db, deepCheckedKey(SYM))).toBeUndefined()
    expect(t.levelsAt(50000, asOf, S)).toEqual([])
  })

  it('ensure is a single transaction: if it fails midway no write remains', () => {
    const { db, t } = fresh()
    const { asOf } = seedDeep(db, SYM)
    // Profiles are written before the extremes; when the extreme write blows up, the profiles must be rolled back too.
    db.exec(`CREATE TRIGGER boz BEFORE INSERT ON deep_extremes BEGIN SELECT RAISE(ABORT, 'boz'); END`)
    expect(() => t.ensure(asOf, limits)).toThrow('boz')
    expect(db.prepare("SELECT COUNT(*) AS n FROM profiles WHERE source = '1h'").get()).toEqual({ n: 0 })
    expect(kvGet(db, deepCheckedKey(SYM))).toBeUndefined()
    // No open transaction left
    db.exec('BEGIN')
    db.exec('ROLLBACK')
    db.exec('DROP TRIGGER boz')
    t.ensure(asOf, limits)
    expect(listExtremes(db, SYM).length).toBeGreaterThan(0)
  })

  it('an untouched month low is listed, a revisited one is not', () => {
    const { db, t } = fresh()
    const { asOf, price } = seedDeep(db, SYM)
    t.ensure(asOf, limits)
    const ls = t.levelsAt(price, asOf, S)
    expect(byId(ls, `NML:${U(2026, 7, 1)}`)).toEqual({
      id: `NML:${U(2026, 7, 1)}`, symbol: SYM, kind: 'NML', family: 'monthly', price: 49000, label: 'Month L 2026-08',
    })
    expect(ids(ls)).not.toContain(`NML:${U(2026, 8, 1)}`)
    expect(ls.some(l => l.kind === 'NYL' || l.kind === 'NYH')).toBe(false)
    // The September low was touched at the close of the 51,500 candle in October
    const sep = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2026, 8, 1) && e.side === 'L')!
    expect(sep.touchedAt).toBe(U(2026, 9, 15, 7) + HOUR)
  })

  it('the previous month is not in the deep set', () => {
    const { db, t } = fresh()
    const { asOf, price } = seedDeep(db, SYM)
    t.ensure(asOf, limits)
    const ls = t.levelsAt(price, asOf, S)
    expect(ids(ls)).not.toContain(`NML:${U(2026, 10, 1)}`)
    expect(byId(ls, `NML:${U(2026, 9, 1)}`)?.price).toBe(51500)
    // The November row exists and is untouched: only the previous-month rule keeps it out
    const nov = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2026, 10, 1) && e.side === 'L')!
    expect(nov).toMatchObject({ price: 53000, touchedAt: null })
  })

  it('January rule', () => {
    const { db, t } = fresh()
    upsertCandles1h(db, SYM, hourlyFlat(U(2025, 0, 1), U(2026, 1, 10), 60000, { [U(2025, 11, 10)]: { l: 45000 } }))
    ready(db)
    t.ensure(U(2026, 1, 10), limits)
    const jan = t.levelsAt(50000, U(2026, 0, 15), S)
    expect(ids(jan)).not.toContain(`NYL:${U(2025, 0, 1)}`)
    expect(ids(jan)).not.toContain(`NML:${U(2025, 11, 1)}`)
    const feb = t.levelsAt(50000, U(2026, 1, 10), S)
    expect(byId(feb, `NYL:${U(2025, 0, 1)}`)).toMatchObject({ kind: 'NYL', family: 'monthly', price: 45000, label: 'Year L 2025' })
    expect(ids(feb)).not.toContain(`NML:${U(2025, 11, 1)}`)
  })

  it('January rule, price seen in November first', () => {
    const { db, t } = fresh()
    upsertCandles1h(db, SYM, hourlyFlat(U(2025, 0, 1), U(2026, 1, 10), 60000, {
      [U(2025, 10, 10)]: { l: 45000 },
      [U(2025, 11, 10)]: { l: 45000 },
    }))
    ready(db)
    t.ensure(U(2026, 1, 10), limits)
    const year = listExtremes(db, SYM).find(e => e.period === 'Y' && e.side === 'L')!
    expect(year).toMatchObject({ periodStart: U(2025, 0, 1), price: 45000, atTs: U(2025, 10, 10), touchedAt: null })
    const jan = t.levelsAt(50000, U(2026, 0, 15), S)
    expect(ids(jan)).not.toContain(`NYL:${U(2025, 0, 1)}`)
    expect(ids(jan)).not.toContain(`NML:${U(2025, 10, 1)}`)
  })

  it('a year extreme suppresses a month extreme at the same price', () => {
    const { db, t } = fresh()
    upsertCandles1h(db, SYM, hourlyFlat(U(2024, 0, 1), U(2025, 5, 1), 50000, {
      [U(2024, 2, 10)]: { h: 56000 },
      [U(2024, 8, 10)]: { h: 54000 },
    }))
    ready(db)
    t.ensure(U(2025, 5, 1), limits)
    const ls = t.levelsAt(50000, U(2025, 5, 1), S)
    expect(byId(ls, `NYH:${U(2024, 0, 1)}`)).toMatchObject({ kind: 'NYH', family: 'monthly', price: 56000, label: 'Year H 2024' })
    expect(ids(ls)).not.toContain(`NMH:${U(2024, 2, 1)}`)
    expect(byId(ls, `NMH:${U(2024, 8, 1)}`)).toMatchObject({ kind: 'NMH', family: 'monthly', price: 54000, label: 'Month H 2024-09' })
  })

  it("period-end guard: the extreme and POC of a year not ended at asOf are not visible, even if built later", () => {
    const { db, t } = fresh()
    upsertCandles1h(db, SYM, hourlyFlat(U(2024, 0, 1), U(2025, 5, 1), 50000, {
      [U(2024, 2, 10)]: { h: 56000 },
      [U(2024, 8, 10)]: { h: 54000 },
    }))
    ready(db)
    t.ensure(U(2025, 5, 1), limits)
    expect(ids(t.levelsAt(50000, U(2025, 5, 1), S))).toContain(`NYH:${U(2024, 0, 1)}`)
    const y = listProfiles(db, SYM, 'Y', 0)
    expect(y.map(p => p.sessionStart)).toEqual([U(2024, 0, 1)])
    expect(y[0]!.touchedAt).toBeNull() // untouched: on 15 Dec only the period-end guard hides it
    const dec = ids(t.levelsAt(50000, U(2024, 11, 15), S))
    expect(dec).not.toContain(`NYH:${U(2024, 0, 1)}`)
    expect(dec).not.toContain(`NPOC_Y:${U(2024, 0, 1)}`)
  })

  it('a double top is a single level', () => {
    const { db, t } = fresh()
    upsertCandles1h(db, SYM, hourlyFlat(U(2024, 0, 1), U(2025, 5, 1), 50000, {
      [U(2024, 2, 10)]: { h: 56000 },
      [U(2024, 6, 10)]: { h: 56000 },
    }))
    ready(db)
    t.ensure(U(2025, 5, 1), limits)
    const ls = t.levelsAt(50000, U(2025, 5, 1), S)
    expect(ids(ls)).toContain(`NYH:${U(2024, 0, 1)}`)
    expect(ids(ls)).not.toContain(`NMH:${U(2024, 2, 1)}`)
    expect(ids(ls)).not.toContain(`NMH:${U(2024, 6, 1)}`)
    // The July row is untouched: its absence is due to price merging
    const jul = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2024, 6, 1) && e.side === 'H')!
    expect(jul.touchedAt).toBeNull()
  })

  it('a 1H touch counts at the close', () => {
    const { db, t } = fresh()
    const { asOf, price } = seedDeep(db, SYM)
    const T = asOf
    upsertCandles1h(db, SYM, hourlyFlat(T, T + HOUR, 60000, { [T]: { l: 48900 } }))
    t.ensure(T + HOUR, limits)
    const id = `NML:${U(2026, 7, 1)}`
    expect(ids(t.levelsAt(price, T + 30 * MIN, S))).toContain(id)
    expect(ids(t.levelsAt(price, T + HOUR + 1, S))).not.toContain(id)
  })

  it('a synthetic gap retires the POC', () => {
    const { db, t } = fresh()
    upsertCandles1h(db, SYM, hourlyFlat(U(2024, 0, 1), U(2025, 0, 1), 95))
    upsertCandles1h(db, SYM, [
      ...makeHourlyCandles(U(2025, 0, 1), 1, () => ({ o: 100, h: 100, l: 97, c: 100 })),
      // 01:00 and 02:00 missing
      ...hourlyFlat(U(2025, 0, 1, 3), U(2025, 1, 1), 90, { [U(2025, 0, 1, 3)]: { h: 93 } }),
    ])
    ready(db)
    expect(fillHourlyGaps(db, SYM)).toBe(2)
    t.ensure(U(2025, 1, 1), limits)
    const y = listProfiles(db, SYM, 'Y', 0)
    expect(y.map(p => p.sessionStart)).toEqual([U(2024, 0, 1)])
    expect(y[0]!.poc).toBeCloseTo(95.05, 6)
    expect(y[0]!.touchedAt).toBe(U(2025, 0, 1, 1) + HOUR)
    expect(ids(t.levelsAt(90, U(2025, 1, 1), S))).not.toContain(`NPOC_Y:${U(2024, 0, 1)}`)
    // The extreme comes only from a real candle: even if the same 90 low appeared earlier in the synthetic 01:00 row, at_ts is the real 03:00 candle
    const janLow = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2025, 0, 1) && e.side === 'L')!
    expect(janLow).toMatchObject({ price: 90, atTs: U(2025, 0, 1, 3) })
  })

  describe('an extreme in the last hour of the month does not retire itself', () => {
    const lastHour = U(2026, 10, 30, 23)
    const seed = (db: DatabaseSync) => {
      upsertCandles1h(db, SYM, hourlyFlat(U(2026, 10, 1), U(2026, 11, 4), 60000, { [lastHour]: { l: 50000 } }))
      ready(db)
    }
    const novLow = (db: DatabaseSync) =>
      listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2026, 10, 1) && e.side === 'L')!

    it('new row', () => {
      const { db, t } = fresh()
      seed(db)
      kvSet(db, deepCheckedKey(SYM), lastHour)
      t.ensure(U(2026, 11, 4), limits)
      expect(novLow(db)).toMatchObject({ price: 50000, atTs: lastHour, touchedAt: null })
      expect(ids(t.levelsAt(52000, U(2027, 1, 1), S))).toContain(`NML:${U(2026, 10, 1)}`)
    })

    it('existing row: the check does not start before the period end', () => {
      const { db, t } = fresh()
      seed(db)
      t.ensure(U(2026, 11, 4), limits)
      expect(novLow(db).touchedAt).toBeNull()
      kvSet(db, deepCheckedKey(SYM), lastHour)
      t.ensure(U(2026, 11, 4), limits)
      expect(novLow(db).touchedAt).toBeNull()
      expect(ids(t.levelsAt(52000, U(2027, 1, 1), S))).toContain(`NML:${U(2026, 10, 1)}`)
    })
  })

  it('a caught-up 1m touch is processed in ensure', () => {
    const { db, t } = fresh()
    const { asOf, price } = seedDeep(db, SYM)
    t.ensure(asOf, limits)
    const id = `NML:${U(2026, 7, 1)}`
    expect(ids(t.levelsAt(price, asOf, S))).toContain(id)
    const ts = asOf + 10 * MIN
    upsertCandles(db, SYM, makeCandles(ts, 1, () => ({ o: 50000, h: 50000, l: 48900, c: 50000 })))
    t.ensure(asOf + HOUR, limits)
    const aug = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2026, 7, 1) && e.side === 'L')!
    expect(aug.touchedAt).toBe(ts)
    expect(ids(t.levelsAt(price, ts + 10 * MIN, S))).not.toContain(id)
    expect(kvGet(db, deepCheckedKey(SYM))).toBe(asOf) // end of 1H coverage
  })

  it('1m gap and stale 1H: a 1H candle arriving later does not escape the check', () => {
    const { db, t } = fresh()
    const { asOf, price } = seedDeep(db, SYM)
    const id = `NML:${U(2026, 7, 1)}`
    // The 1m store starts at asOf + 2 h (gap asOf..asOf+2 h); the 1H store ends at asOf (stale).
    upsertCandles(db, SYM, makeCandles(asOf + 2 * HOUR, 60, () => ({ o: 55000, h: 55000, l: 55000, c: 55000 })))
    const now = asOf + 3 * HOUR
    t.ensure(now, limits)
    expect(ids(t.levelsAt(price, now, S, true))).toContain(id)
    // The 1H candle that closes the gap cuts the August low (49,000).
    upsertCandles1h(db, SYM, hourlyFlat(asOf, asOf + 3 * HOUR, 55000, { [asOf]: { l: 48900 } }))
    t.ensure(now, limits)
    const aug = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2026, 7, 1) && e.side === 'L')!
    expect(aug.touchedAt).toBe(asOf + HOUR)
    expect(ids(t.levelsAt(price, now, S, true))).not.toContain(id)
  })

  describe('old W sessions', () => {
    const now = U(2025, 11, 1)
    const wA = U(2025, 3, 28) // no row, built from 1H
    const wB = U(2025, 4, 5) // built from 1m, aged row
    const seed = (db: DatabaseSync) => {
      upsertCandles1h(db, SYM, hourlyFlat(wA, wB, 100))
      upsertCandles1h(db, SYM, hourlyFlat(wB, wB + 7 * DAY, 101))
      upsertCandles1h(db, SYM, hourlyFlat(wB + 7 * DAY, now, 120))
      upsertProfile(db, { symbol: SYM, session: 'W', sessionStart: wB, rowSize: 0.1, poc: 100.05, vah: 100.1, val: 100, touchedAt: null }, '1m')
      ready(db)
    }
    const source = (db: DatabaseSync, start: number) =>
      (db.prepare("SELECT source FROM profiles WHERE symbol = ? AND session = 'W' AND session_start = ?").get(SYM, start) as { source: string }).source

    it('an aged 1m W session is not rebuilt', () => {
      const { db, t } = fresh()
      seed(db)
      t.ensure(now, limits)
      const w = new Map(listProfiles(db, SYM, 'W', 0).map(p => [p.sessionStart, p]))
      expect(w.get(wB)).toMatchObject({ poc: 100.05, touchedAt: null })
      expect(source(db, wB)).toBe('1m')
      expect(w.get(wA)!.poc).toBeCloseTo(100.05, 6)
      expect(w.get(wA)!.touchedAt).toBeNull()
      expect(source(db, wA)).toBe('1h')
      const ls = t.levelsAt(110, now, S)
      expect(byId(ls, `NPOC_W:${wB}`)).toMatchObject({ kind: 'NPOC_W', family: 'npoc', price: 100.05, label: 'nPOC-W 2025-05-05' })
      expect(byId(ls, `NPOC_W:${wA}`)).toMatchObject({ kind: 'NPOC_W', family: 'npoc', label: 'nPOC-W 2025-04-28' })
    })

    it('a W session within the age limit is not in the deep list', () => {
      const { db, t } = fresh()
      seed(db)
      const cutoff = now - limits.maxAgeDays.W * DAY
      t.ensure(now, limits)
      // ensure does not build sessions within the age limit
      expect(listProfiles(db, SYM, 'W', cutoff)).toEqual([])
      // Even if there is an untouched row built by the existing tracker, it does not enter the deep list
      const wIn = U(2025, 10, 3)
      upsertProfile(db, { symbol: SYM, session: 'W', sessionStart: wIn, rowSize: 0.1, poc: 105.05, vah: 105.1, val: 105, touchedAt: null }, '1m')
      expect(ids(t.levelsAt(110, now, S))).not.toContain(`NPOC_W:${wIn}`)
    })
  })

  it("yearly POC and last year's VA", () => {
    const { db, t } = fresh()
    upsertCandles1h(db, SYM, hourlyFlat(U(2024, 0, 1), U(2025, 0, 1), 100))
    upsertCandles1h(db, SYM, hourlyFlat(U(2025, 0, 1), U(2026, 0, 1), 120))
    upsertCandles1h(db, SYM, hourlyFlat(U(2026, 0, 1), U(2026, 1, 1), 120, {}).map(k => ({ ...k, h: 121, l: 119 })))
    ready(db)
    const asOf = U(2026, 1, 1)
    t.ensure(asOf, limits)
    const y = new Map(listProfiles(db, SYM, 'Y', 0).map(p => [p.sessionStart, p]))
    expect(y.get(U(2024, 0, 1))!.touchedAt).toBeNull()
    expect(y.get(U(2025, 0, 1))!.touchedAt).not.toBeNull()

    const ls = t.levelsAt(110, asOf, S)
    expect(byId(ls, `NPOC_Y:${U(2024, 0, 1)}`)).toMatchObject({ kind: 'NPOC_Y', family: 'npoc', label: 'nPOC-Y 2024' })
    expect(byId(ls, `NPOC_Y:${U(2024, 0, 1)}`)!.price).toBeCloseTo(100.05, 6)
    expect(ids(ls)).not.toContain(`NPOC_Y:${U(2025, 0, 1)}`)
    expect(byId(ls, `VAH_Y:${U(2025, 0, 1)}`)).toMatchObject({ kind: 'VAH_Y', family: 'va', label: 'VAH-Y 2025', price: y.get(U(2025, 0, 1))!.vah })
    expect(byId(ls, `VAL_Y:${U(2025, 0, 1)}`)).toMatchObject({ kind: 'VAL_Y', family: 'va', label: 'VAL-Y 2025', price: y.get(U(2025, 0, 1))!.val })
    expect(ids(ls)).not.toContain(`VAH_Y:${U(2024, 0, 1)}`)
    expect(ids(ls)).not.toContain(`VAL_Y:${U(2024, 0, 1)}`)

    // When touched the yearly POC disappears, last year's VA stays
    const ts = asOf + MIN
    t.onCandle(101, 99, ts)
    expect(listProfiles(db, SYM, 'Y', 0)[0]!.touchedAt).toBe(ts)
    const after = t.levelsAt(110, ts + 1, S)
    expect(ids(after)).not.toContain(`NPOC_Y:${U(2024, 0, 1)}`)
    expect(ids(after)).toContain(`VAH_Y:${U(2025, 0, 1)}`)
    expect(ids(after)).toContain(`VAL_Y:${U(2025, 0, 1)}`)
  })

  it('±15% limit', () => {
    const { db, t } = fresh()
    const { asOf, price } = seedDeep(db, SYM)
    upsertCandles1h(db, SYM, [
      ...hourlyFlat(U(2026, 2, 10), U(2026, 2, 10, 1), 60000, { [U(2026, 2, 10)]: { l: 42400 } }),
      ...hourlyFlat(U(2026, 4, 10), U(2026, 4, 10, 1), 60000, { [U(2026, 4, 10)]: { l: 42500 } }),
    ])
    t.ensure(asOf, limits)
    const mar = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2026, 2, 1) && e.side === 'L')!
    expect(mar).toMatchObject({ price: 42400, touchedAt: null })
    const ls = t.levelsAt(price, asOf, S)
    expect(byId(ls, `NML:${U(2026, 4, 1)}`)?.price).toBe(42500)
    expect(ids(ls)).not.toContain(`NML:${U(2026, 2, 1)}`)
  })

  it('onCandle and live', () => {
    const { db, t } = fresh()
    const { asOf, price } = seedDeep(db, SYM)
    t.ensure(asOf, limits)
    const id = `NML:${U(2026, 7, 1)}`
    const ts = asOf + 5 * MIN
    expect(ids(t.levelsAt(price, ts, S, true))).toContain(id)
    t.onCandle(50000, 48900, ts)
    expect(ids(t.levelsAt(price, ts, S, true))).not.toContain(id)
    expect(ids(t.levelsAt(price, ts, S))).toContain(id)
    expect(ids(t.levelsAt(price, ts + 1, S))).not.toContain(id)
  })

  describe('levelsAt read-only DB', () => {
    const dirs: string[] = []
    afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

    it('returns the same list on a read-only DB', () => {
      const dir = mkdtempSync(join(tmpdir(), 'deep-test-'))
      dirs.push(dir)
      const path = join(dir, 'deep.db')
      const db = openDb(path)
      const { asOf, price } = seedDeep(db, SYM)
      const t = new DeepTracker(db, inst)
      t.ensure(asOf, limits)
      const expected = t.levelsAt(price, asOf, S)
      expect(expected.length).toBeGreaterThan(0)
      db.close()
      const ro = new DatabaseSync(path, { readOnly: true })
      try {
        expect(new DeepTracker(ro, inst).levelsAt(price, asOf, S)).toEqual(expected)
      } finally {
        ro.close()
      }
    })
  })
})
