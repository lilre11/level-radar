import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { NpocTracker } from '../../../src/server/levels/npoc.ts'
import type { NpocLimits } from '../../../src/server/levels/npoc.ts'
import {
  upsertProfile, listProfiles, markTouched, addManualLevel, deleteManualLevel, listManualLevels,
} from '../../../src/server/db/levels.ts'
import { makeCandles } from '../../helpers/candles.ts'
import { DAY, HOUR, MIN } from '../../../src/shared/time.ts'

const SYM = 'BTC-USDT-SWAP'
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const limits: NpocLimits = { maxDistancePct: 8, maxAgeDays: { D: 30, W: 182, M: 365 } }
const d1 = Date.UTC(2026, 11, 1)
const d2 = d1 + DAY
const d3 = d2 + DAY
const now = d3 + 10 * HOUR
const P = 100.05 // 100 satırının POC'u (rowSize = tickSz = 0.1)

/** Gün 1: 100'de, kendi oturumunda p'ye değen bir mum dahil; gün 2 ve 3: 120'de. */
function seed(extraDay2?: (i: number) => object) {
  const db = openDb(':memory:')
  upsertCandles(db, SYM, makeCandles(d1, 1440, i => (i === 10 ? { h: 101.5, l: 99 } : {})))
  upsertCandles(db, SYM, makeCandles(d2, 1440, i => ({ o: 120, h: 120, l: 120, c: 120, ...extraDay2?.(i) })))
  upsertCandles(db, SYM, makeCandles(d3, 600, () => ({ o: 120, h: 120, l: 120, c: 120 })))
  return db
}

describe('NpocTracker', () => {
  it('ensureProfiles + npocLevels: dokunulmamış gün-1 POC listelenir; kendi oturumu dokunmuş saymaz', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const ps = listProfiles(db, SYM, 'D', 0)
    expect(ps.map(p => p.sessionStart)).toEqual([d1, d2])
    expect(ps[0]!.poc).toBeCloseTo(P, 6)
    expect(ps[0]!.touchedAt).toBeNull()
    const ls = t.npocLevels(101, now, limits)
    expect(ls.map(l => l.id)).toEqual(['NPOC_D:' + d1])
    expect(ls[0]).toMatchObject({ kind: 'NPOC_D', family: 'npoc', label: 'nPOC-G', symbol: SYM })
    expect(ls[0]!.price).toBeCloseTo(P, 6)
  })

  it('onForming: dokunulanı işaretler ve döndürür, bir kez', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const hit = t.onForming(101, 99, now)
    expect(hit).toHaveLength(1)
    expect(hit[0]!.sessionStart).toBe(d1)
    expect(t.onForming(101, 99, now + MIN)).toEqual([])
    expect(t.npocLevels(101, now, limits)).toEqual([])
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(now)
  })

  it('onForming: oturumu henüz bitmemiş profile dokunmaz', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    upsertProfile(db, { symbol: SYM, session: 'D', sessionStart: d3, rowSize: 0.1, poc: 120.05, vah: 121, val: 119, touchedAt: null })
    expect(t.onForming(130, 110, now).map(p => p.sessionStart)).toEqual([d2])
  })

  it('npocLevelsAt: ts anında dokunulmamış (sonradan dokunulan dahil), bitmemiş oturum hariç', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    t.onForming(101, 99, now) // gün-1 POC'u now'da dokunuldu
    expect(t.npocLevelsAt(101, now, limits).map(l => l.id)).toEqual(['NPOC_D:' + d1]) // touchedAt >= ts
    expect(t.npocLevelsAt(101, now + MIN, limits)).toEqual([])
    expect(t.npocLevelsAt(101, d1 + DAY - MIN, limits)).toEqual([]) // oturum henüz bitmedi
    expect(t.npocLevelsAt(101, now, { ...limits, maxDistancePct: 0.01 })).toEqual([])
    expect(t.npocLevelsAt(101, d1 + 31 * DAY, limits)).toEqual([]) // yaş ts'ye göre
  })

  it('onStored: kayıtlı mumun H/L\'si değen nPOC işaretlenir (touchedAt = mum ts), idempotent', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const hit = t.onStored(101, 99, now + 5 * MIN)
    expect(hit.map(p => p.sessionStart)).toEqual([d1])
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(now + 5 * MIN)
    expect(t.onStored(101, 99, now + 6 * MIN)).toEqual([])
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(now + 5 * MIN)
  })

  it('uyku senaryosu: geç forming işareti, sonra ensureProfiles daha erken REST dokunuşunu bulur', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const late = d3 + 8 * HOUR + 7 * MIN
    t.onForming(101, 99, late)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(late)
    upsertCandles(db, SYM, makeCandles(d3 + 5 * HOUR, 1, () => ({ l: 99, h: 101, o: 100, c: 100 })))
    t.ensureProfiles(now, limits)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(d3 + 5 * HOUR)
    expect(t.npocLevelsAt(101, d3 + 8 * HOUR, limits)).toEqual([])
  })

  it('onForming: daha erken ts ile gelen güncelleme işareti öne çeker', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    t.onForming(101, 99, now)
    t.onForming(101, 99, now - HOUR)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(now - HOUR)
  })

  it('markTouched touchedAt değerini asla ileri taşımaz', () => {
    const db = openDb(':memory:')
    upsertProfile(db, { symbol: SYM, session: 'D', sessionStart: 1000, rowSize: 1, poc: 5, vah: 6, val: 4, touchedAt: null })
    markTouched(db, SYM, 'D', 1000, 50)
    markTouched(db, SYM, 'D', 1000, 90)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(50)
    markTouched(db, SYM, 'D', 1000, 20)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(20)
  })

  it('mesafe: %9 uzak fiyat için listelenmez', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    expect(t.npocLevels(P * 1.09, now, limits)).toEqual([])
    expect(t.npocLevels(P * 1.07, now, limits)).toHaveLength(1)
  })

  it('yaş: 31 gün önceki profil listelenmez', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const later = d1 + 31 * DAY
    expect(t.npocLevels(101, later, limits)).toEqual([])
  })

  it('tarihte zaten dokunulmuş profil: ensureProfiles touchedAt doldurur', () => {
    const db = seed(i => (i === 5 ? { l: 99, h: 101 } : {}))
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.touchedAt).toBe(d2 + 5 * MIN)
    expect(t.npocLevels(101, now, limits)).toEqual([])
  })

  it('ensureProfiles idempotent: ikinci çağrı profili yeniden kurmaz', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const p = listProfiles(db, SYM, 'D', 0)[0]!
    upsertProfile(db, { ...p, poc: 555 })
    t.ensureProfiles(now, limits)
    expect(listProfiles(db, SYM, 'D', 0)[0]!.poc).toBe(555)
  })

  it('haftalık ve aylık oturumlar: tamamlanmışsa profil kurulur', () => {
    const db = openDb(':memory:')
    const w1 = Date.UTC(2026, 10, 2) // pazartesi
    upsertCandles(db, SYM, makeCandles(w1, 7 * 1440))
    const t = new NpocTracker(db, inst)
    const n = Date.UTC(2026, 11, 15)
    t.ensureProfiles(n, limits)
    expect(listProfiles(db, SYM, 'W', 0).map(p => p.sessionStart)).toEqual([w1])
    expect(listProfiles(db, SYM, 'M', 0)).toHaveLength(1) // Kasım: tamamlanmış ve mum var
  })

  it('prevDayValueArea: önceki günün VAH/VAL, yoksa []', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    expect(t.prevDayValueArea(now)).toEqual([])
    t.ensureProfiles(now, limits)
    const va = t.prevDayValueArea(now)
    const p2 = listProfiles(db, SYM, 'D', d2)[0]!
    expect(va.map(l => l.id)).toEqual(['VAH:' + d2, 'VAL:' + d2])
    expect(va[0]).toMatchObject({ kind: 'VAH', family: 'va', label: 'VAH', price: p2.vah })
    expect(va[1]).toMatchObject({ kind: 'VAL', label: 'VAL', price: p2.val })
  })

  it('applySecondsProfile: poc/vah/val yazılır, touched_at yeni POC için sıfırdan; ensureProfiles ezmez', () => {
    const db = seed()
    const t = new NpocTracker(db, inst)
    t.ensureProfiles(now, limits)
    const source = () => (db.prepare("SELECT source FROM profiles WHERE symbol = ? AND session = 'D' AND session_start = ?")
      .get(SYM, d1) as { source: string }).source
    expect(source()).toBe('1m')
    const before = listProfiles(db, SYM, 'D', 0)[0]!
    expect(before.touchedAt).toBeNull()

    t.applySecondsProfile(d1, { poc: 120, vah: 121, val: 119 }) // gün 2'nin ilk mumu 120'de
    const after = { ...before, poc: 120, vah: 121, val: 119, touchedAt: d2 }
    expect(listProfiles(db, SYM, 'D', 0)[0]).toEqual(after)
    expect(source()).toBe('1s')

    t.ensureProfiles(now, limits)
    expect(listProfiles(db, SYM, 'D', 0)[0]).toEqual(after)
    expect(source()).toBe('1s')

    // Eski dokunuş küçültülmez, yeniden hesaplanır: 100.05 gün 1'den sonra hiç dokunulmadı.
    t.applySecondsProfile(d1, { poc: P, vah: 101, val: 99 })
    expect(listProfiles(db, SYM, 'D', 0)[0]).toEqual({ ...before, poc: P, vah: 101, val: 99, touchedAt: null })
  })
})

describe('db/levels', () => {
  it('profil upsert/list/markTouched', () => {
    const db = openDb(':memory:')
    const r = { symbol: SYM, session: 'W' as const, sessionStart: 1000, rowSize: 1, poc: 5, vah: 6, val: 4, touchedAt: null }
    upsertProfile(db, r)
    expect(listProfiles(db, SYM, 'W', 0)).toEqual([r])
    expect(listProfiles(db, SYM, 'W', 1001)).toEqual([])
    markTouched(db, SYM, 'W', 1000, 77)
    expect(listProfiles(db, SYM, 'W', 0)[0]!.touchedAt).toBe(77)
  })

  it('manuel seviyeler', () => {
    const db = openDb(':memory:')
    const id = addManualLevel(db, SYM, 100, 'a')
    expect(listManualLevels(db, SYM)).toEqual([{ id, price: 100, label: 'a' }])
    expect(listManualLevels(db, 'ETH-USDT-SWAP')).toEqual([])
    expect(deleteManualLevel(db, id)).toBe(true)
    expect(deleteManualLevel(db, id)).toBe(false)
  })
})
