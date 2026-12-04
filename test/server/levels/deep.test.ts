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

  it('hazır değilse boş ve yazmaz', () => {
    const { db, t } = fresh()
    const asOf = U(2026, 11, 4)
    upsertCandles1h(db, SYM, hourlyFlat(U(2026, 0, 1), asOf, 60000, { [U(2026, 7, 12)]: { l: 49000 } }))
    t.ensure(asOf, limits)
    expect(listExtremes(db, SYM)).toEqual([])
    expect(listProfiles(db, SYM, 'W', 0)).toEqual([])
    expect(kvGet(db, deepCheckedKey(SYM))).toBeUndefined()
    expect(t.levelsAt(50000, asOf, S)).toEqual([])
  })

  it('ensure tek işlemdir: yarıda hata verirse hiçbir yazım kalmaz', () => {
    const { db, t } = fresh()
    const { asOf } = seedDeep(db, SYM)
    // Profiller uçlardan önce yazılır; uç yazımı patlayınca profiller de geri alınmalı.
    db.exec(`CREATE TRIGGER boz BEFORE INSERT ON deep_extremes BEGIN SELECT RAISE(ABORT, 'boz'); END`)
    expect(() => t.ensure(asOf, limits)).toThrow('boz')
    expect(db.prepare("SELECT COUNT(*) AS n FROM profiles WHERE source = '1h'").get()).toEqual({ n: 0 })
    expect(kvGet(db, deepCheckedKey(SYM))).toBeUndefined()
    // Açık işlem kalmadı
    db.exec('BEGIN')
    db.exec('ROLLBACK')
    db.exec('DROP TRIGGER boz')
    t.ensure(asOf, limits)
    expect(listExtremes(db, SYM).length).toBeGreaterThan(0)
  })

  it('dokunulmamış ay dibi listelenir, tekrar ziyaret edilen listelenmez', () => {
    const { db, t } = fresh()
    const { asOf, price } = seedDeep(db, SYM)
    t.ensure(asOf, limits)
    const ls = t.levelsAt(price, asOf, S)
    expect(byId(ls, `NML:${U(2026, 7, 1)}`)).toEqual({
      id: `NML:${U(2026, 7, 1)}`, symbol: SYM, kind: 'NML', family: 'monthly', price: 49000, label: 'Ay D 2026-08',
    })
    expect(ids(ls)).not.toContain(`NML:${U(2026, 8, 1)}`)
    expect(ls.some(l => l.kind === 'NYL' || l.kind === 'NYH')).toBe(false)
    // Eylül dibi Ekim'deki 51.500 mumunun kapanışında dokunulmuş
    const sep = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2026, 8, 1) && e.side === 'L')!
    expect(sep.touchedAt).toBe(U(2026, 9, 15, 7) + HOUR)
  })

  it('önceki ay derin kümede yok', () => {
    const { db, t } = fresh()
    const { asOf, price } = seedDeep(db, SYM)
    t.ensure(asOf, limits)
    const ls = t.levelsAt(price, asOf, S)
    expect(ids(ls)).not.toContain(`NML:${U(2026, 10, 1)}`)
    expect(byId(ls, `NML:${U(2026, 9, 1)}`)?.price).toBe(51500)
    // Kasım satırı var ve dokunulmamış: yalnızca önceki ay kuralı onu dışarıda tutuyor
    const nov = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2026, 10, 1) && e.side === 'L')!
    expect(nov).toMatchObject({ price: 53000, touchedAt: null })
  })

  it('ocak kuralı', () => {
    const { db, t } = fresh()
    upsertCandles1h(db, SYM, hourlyFlat(U(2025, 0, 1), U(2026, 1, 10), 60000, { [U(2025, 11, 10)]: { l: 45000 } }))
    ready(db)
    t.ensure(U(2026, 1, 10), limits)
    const jan = t.levelsAt(50000, U(2026, 0, 15), S)
    expect(ids(jan)).not.toContain(`NYL:${U(2025, 0, 1)}`)
    expect(ids(jan)).not.toContain(`NML:${U(2025, 11, 1)}`)
    const feb = t.levelsAt(50000, U(2026, 1, 10), S)
    expect(byId(feb, `NYL:${U(2025, 0, 1)}`)).toMatchObject({ kind: 'NYL', family: 'monthly', price: 45000, label: 'Yıl D 2025' })
    expect(ids(feb)).not.toContain(`NML:${U(2025, 11, 1)}`)
  })

  it('ocak kuralı, fiyat önce kasımda görülmüş', () => {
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

  it('yıl ucu aynı fiyattaki ay ucunu bastırır', () => {
    const { db, t } = fresh()
    upsertCandles1h(db, SYM, hourlyFlat(U(2024, 0, 1), U(2025, 5, 1), 50000, {
      [U(2024, 2, 10)]: { h: 56000 },
      [U(2024, 8, 10)]: { h: 54000 },
    }))
    ready(db)
    t.ensure(U(2025, 5, 1), limits)
    const ls = t.levelsAt(50000, U(2025, 5, 1), S)
    expect(byId(ls, `NYH:${U(2024, 0, 1)}`)).toMatchObject({ kind: 'NYH', family: 'monthly', price: 56000, label: 'Yıl Y 2024' })
    expect(ids(ls)).not.toContain(`NMH:${U(2024, 2, 1)}`)
    expect(byId(ls, `NMH:${U(2024, 8, 1)}`)).toMatchObject({ kind: 'NMH', family: 'monthly', price: 54000, label: 'Ay Y 2024-09' })
  })

  it("dönem sonu koruması: asOf'ta bitmemiş yılın ucu ve POC'u, sonra kurulmuş olsa da görünmez", () => {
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
    expect(y[0]!.touchedAt).toBeNull() // dokunulmamış: 15 Ara'da onu yalnızca dönem sonu koruması gizler
    const dec = ids(t.levelsAt(50000, U(2024, 11, 15), S))
    expect(dec).not.toContain(`NYH:${U(2024, 0, 1)}`)
    expect(dec).not.toContain(`NPOC_Y:${U(2024, 0, 1)}`)
  })

  it('ikili tepe tek seviye', () => {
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
    // Temmuz satırı dokunulmamış: yok olması fiyat birleştirmesinden
    const jul = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2024, 6, 1) && e.side === 'H')!
    expect(jul.touchedAt).toBeNull()
  })

  it('1H dokunuşu kapanışta sayılır', () => {
    const { db, t } = fresh()
    const { asOf, price } = seedDeep(db, SYM)
    const T = asOf
    upsertCandles1h(db, SYM, hourlyFlat(T, T + HOUR, 60000, { [T]: { l: 48900 } }))
    t.ensure(T + HOUR, limits)
    const id = `NML:${U(2026, 7, 1)}`
    expect(ids(t.levelsAt(price, T + 30 * MIN, S))).toContain(id)
    expect(ids(t.levelsAt(price, T + HOUR + 1, S))).not.toContain(id)
  })

  it('sentetik boşluk POC\'u emekli eder', () => {
    const { db, t } = fresh()
    upsertCandles1h(db, SYM, hourlyFlat(U(2024, 0, 1), U(2025, 0, 1), 95))
    upsertCandles1h(db, SYM, [
      ...makeHourlyCandles(U(2025, 0, 1), 1, () => ({ o: 100, h: 100, l: 97, c: 100 })),
      // 01:00 ve 02:00 eksik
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
    // Uç yalnızca gerçek mumdan: aynı 90 düşüğü sentetik 01:00 satırında daha önce görünse de at_ts gerçek 03:00 mumu
    const janLow = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2025, 0, 1) && e.side === 'L')!
    expect(janLow).toMatchObject({ price: 90, atTs: U(2025, 0, 1, 3) })
  })

  describe('ayın son saatindeki uç kendini emekli etmez', () => {
    const lastHour = U(2026, 10, 30, 23)
    const seed = (db: DatabaseSync) => {
      upsertCandles1h(db, SYM, hourlyFlat(U(2026, 10, 1), U(2026, 11, 4), 60000, { [lastHour]: { l: 50000 } }))
      ready(db)
    }
    const novLow = (db: DatabaseSync) =>
      listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2026, 10, 1) && e.side === 'L')!

    it('yeni satır', () => {
      const { db, t } = fresh()
      seed(db)
      kvSet(db, deepCheckedKey(SYM), lastHour)
      t.ensure(U(2026, 11, 4), limits)
      expect(novLow(db)).toMatchObject({ price: 50000, atTs: lastHour, touchedAt: null })
      expect(ids(t.levelsAt(52000, U(2027, 1, 1), S))).toContain(`NML:${U(2026, 10, 1)}`)
    })

    it('var olan satır: denetim dönem sonundan önce başlamaz', () => {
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

  it('yakalanan 1m dokunuşu ensure\'da işlenir', () => {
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
    expect(kvGet(db, deepCheckedKey(SYM))).toBe(asOf) // 1H kapsamının sonu
  })

  it('1m boşluğu ve bayat 1H: sonradan gelen 1H mumu denetimden kaçmaz', () => {
    const { db, t } = fresh()
    const { asOf, price } = seedDeep(db, SYM)
    const id = `NML:${U(2026, 7, 1)}`
    // 1m deposu asOf + 2 sa'te başlar (asOf..asOf+2 sa boşluk); 1H deposu asOf'ta biter (bayat).
    upsertCandles(db, SYM, makeCandles(asOf + 2 * HOUR, 60, () => ({ o: 55000, h: 55000, l: 55000, c: 55000 })))
    const now = asOf + 3 * HOUR
    t.ensure(now, limits)
    expect(ids(t.levelsAt(price, now, S, true))).toContain(id)
    // Boşluğu kapatan 1H mumu Ağustos dibini (49.000) keser.
    upsertCandles1h(db, SYM, hourlyFlat(asOf, asOf + 3 * HOUR, 55000, { [asOf]: { l: 48900 } }))
    t.ensure(now, limits)
    const aug = listExtremes(db, SYM).find(e => e.period === 'M' && e.periodStart === U(2026, 7, 1) && e.side === 'L')!
    expect(aug.touchedAt).toBe(asOf + HOUR)
    expect(ids(t.levelsAt(price, now, S, true))).not.toContain(id)
  })

  describe('eski H oturumları', () => {
    const now = U(2025, 11, 1)
    const wA = U(2025, 3, 28) // satırı yok, 1H'den kurulur
    const wB = U(2025, 4, 5) // 1m'den kurulmuş, yaşlanmış satır
    const seed = (db: DatabaseSync) => {
      upsertCandles1h(db, SYM, hourlyFlat(wA, wB, 100))
      upsertCandles1h(db, SYM, hourlyFlat(wB, wB + 7 * DAY, 101))
      upsertCandles1h(db, SYM, hourlyFlat(wB + 7 * DAY, now, 120))
      upsertProfile(db, { symbol: SYM, session: 'W', sessionStart: wB, rowSize: 0.1, poc: 100.05, vah: 100.1, val: 100, touchedAt: null }, '1m')
      ready(db)
    }
    const source = (db: DatabaseSync, start: number) =>
      (db.prepare("SELECT source FROM profiles WHERE symbol = ? AND session = 'W' AND session_start = ?").get(SYM, start) as { source: string }).source

    it('yaşlanmış 1m H oturumu yeniden kurulmaz', () => {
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
      expect(byId(ls, `NPOC_W:${wB}`)).toMatchObject({ kind: 'NPOC_W', family: 'npoc', price: 100.05, label: 'nPOC-H 2025-05-05' })
      expect(byId(ls, `NPOC_W:${wA}`)).toMatchObject({ kind: 'NPOC_W', family: 'npoc', label: 'nPOC-H 2025-04-28' })
    })

    it('yaş sınırı içindeki H oturumu derin listede yok', () => {
      const { db, t } = fresh()
      seed(db)
      const cutoff = now - limits.maxAgeDays.W * DAY
      t.ensure(now, limits)
      // ensure yaş sınırı içindeki oturumları kurmaz
      expect(listProfiles(db, SYM, 'W', cutoff)).toEqual([])
      // Mevcut izleyicinin kurduğu dokunulmamış bir satır olsa da derin listeye girmez
      const wIn = U(2025, 10, 3)
      upsertProfile(db, { symbol: SYM, session: 'W', sessionStart: wIn, rowSize: 0.1, poc: 105.05, vah: 105.1, val: 105, touchedAt: null }, '1m')
      expect(ids(t.levelsAt(110, now, S))).not.toContain(`NPOC_W:${wIn}`)
    })
  })

  it('yıllık POC ve geçen yıl VA', () => {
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

    // Dokunulunca yıllık POC kaybolur, geçen yılın VA'sı kalır
    const ts = asOf + MIN
    t.onCandle(101, 99, ts)
    expect(listProfiles(db, SYM, 'Y', 0)[0]!.touchedAt).toBe(ts)
    const after = t.levelsAt(110, ts + 1, S)
    expect(ids(after)).not.toContain(`NPOC_Y:${U(2024, 0, 1)}`)
    expect(ids(after)).toContain(`VAH_Y:${U(2025, 0, 1)}`)
    expect(ids(after)).toContain(`VAL_Y:${U(2025, 0, 1)}`)
  })

  it('±%15 sınırı', () => {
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

  it('onCandle ve live', () => {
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

  describe('levelsAt salt okunur DB', () => {
    const dirs: string[] = []
    afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

    it('salt okunur DB üzerinde aynı listeyi döner', () => {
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
