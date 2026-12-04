import { describe, expect, it } from 'vitest'
import { compareDeep, independentDeepLevels } from '../../scripts/check-deep.ts'
import { upsertCandles } from '../../src/server/db/candles.ts'
import { upsertCandles1h } from '../../src/server/db/candles1h.ts'
import { listProfiles } from '../../src/server/db/levels.ts'
import { openDb } from '../../src/server/db/db.ts'
import { kvSet } from '../../src/server/db/kv.ts'
import { DeepTracker, deepReadyKey } from '../../src/server/levels/deep.ts'
import { DEFAULT_LEVEL_SETTINGS } from '../../src/server/levels/engine.ts'
import { HOUR, MIN } from '../../src/shared/time.ts'
import { makeCandles, makeHourlyCandles } from '../helpers/candles.ts'
import { hourlyFlat, seedDeep } from '../helpers/deep.ts'

const SYM = 'BTC-USDT-SWAP'
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const S = DEFAULT_LEVEL_SETTINGS
const U = Date.UTC

function seeded() {
  const db = openDb(':memory:')
  const { asOf, price } = seedDeep(db, SYM)
  new DeepTracker(db, inst).ensure(asOf, S.npoc)
  return { db, asOf, price }
}

describe('independentDeepLevels / compareDeep', () => {
  it('uyumlu tohumda fark yok', () => {
    const { db, asOf, price } = seeded()
    const indep = independentDeepLevels(db, inst, price, asOf, S)
    expect(indep.map(l => l.id).sort()).toEqual([`NML:${U(2026, 7, 1)}`, `NML:${U(2026, 9, 1)}`])
    const real = new DeepTracker(db, inst).levelsAt(price, asOf, S)
    expect(compareDeep(indep, real)).toEqual({ missing: [], extra: [], priceDiff: [] })
  })

  it('hazır değilse boş', () => {
    const db = openDb(':memory:')
    const { asOf, price } = seedDeep(db, SYM)
    kvSet(db, deepReadyKey(SYM), false)
    expect(independentDeepLevels(db, inst, price, asOf, S)).toEqual([])
  })

  it('satır elle bozulunca fark yakalanır', () => {
    const a = seeded()
    // Eylül dibi Ekim'de dokunulmuş; touched_at silinince DeepTracker onu yine yaşıyor sanır.
    a.db.prepare(`UPDATE deep_extremes SET touched_at = NULL WHERE period = 'M' AND period_start = ? AND side = 'L'`)
      .run(U(2026, 8, 1))
    const real = new DeepTracker(a.db, inst).levelsAt(a.price, a.asOf, S)
    const diff = compareDeep(independentDeepLevels(a.db, inst, a.price, a.asOf, S), real)
    expect(diff.extra).toEqual([`NML:${U(2026, 8, 1)}`])
    expect(diff.missing).toEqual([])

    const b = seeded()
    b.db.prepare(`UPDATE deep_extremes SET price = 48000 WHERE period = 'M' AND period_start = ? AND side = 'L'`)
      .run(U(2026, 7, 1))
    const real2 = new DeepTracker(b.db, inst).levelsAt(b.price, b.asOf, S)
    const diff2 = compareDeep(independentDeepLevels(b.db, inst, b.price, b.asOf, S), real2)
    expect(diff2.priceDiff).toEqual([`NML:${U(2026, 7, 1)}: 49000 ≠ 48000`])
    expect(diff2.missing).toEqual([])
    expect(diff2.extra).toEqual([])
  })

  it('silinen satır eksik olarak yakalanır', () => {
    const { db, asOf, price } = seeded()
    db.prepare(`DELETE FROM deep_extremes WHERE period = 'M' AND period_start = ? AND side = 'L'`).run(U(2026, 9, 1))
    const real = new DeepTracker(db, inst).levelsAt(price, asOf, S)
    expect(compareDeep(independentDeepLevels(db, inst, price, asOf, S), real).missing).toEqual([`NML:${U(2026, 9, 1)}`])
  })

  it('nearestGap pozitif: dokunulmamışlık kanıtı dönem sonundan sonra', () => {
    const { db, asOf, price } = seeded()
    const indep = independentDeepLevels(db, inst, price, asOf, S)
    const aug = indep.find(l => l.id === `NML:${U(2026, 7, 1)}`)!
    // Ağustos sonundan sonra 49.000'e en çok yaklaşan: Ekim 51.500 fitili (mum kapanışı saat sonunda)
    expect(aug.nearestGap).toBe(2500)
    expect(aug.nearestTs).toBe(U(2026, 9, 15, 7) + HOUR)
    const oct = indep.find(l => l.id === `NML:${U(2026, 9, 1)}`)!
    // Ekim sonundan sonra 51.500'e en çok yaklaşan: Kasım 53.000 fitili
    expect(oct.nearestGap).toBe(1500)
    expect(oct.nearestTs).toBe(U(2026, 10, 10, 0) + HOUR)
    for (const l of indep) {
      expect(l.nearestGap).toBeGreaterThan(0)
      expect(l.nearestTs).toBeGreaterThan(U(2026, 8, 1))
    }
  })

  it('1m mum dokunuşu seviyeyi emekli eder; fark yok kalır', () => {
    const { db, asOf, price } = seeded()
    // 1H deposu asOf'ta biter; sonrasında 1m ile 51.500'ün altına inen tek mum Ekim dibini emekli eder.
    const now = asOf + 10 * MIN
    upsertCandles(db, SYM, makeCandles(asOf + 3 * MIN, 1, () => ({ o: 51500, h: 51500, l: 51400, c: 51500 })))
    new DeepTracker(db, inst).ensure(now, S.npoc)
    const indep = independentDeepLevels(db, inst, price, now, S)
    expect(indep.map(l => l.id)).toEqual([`NML:${U(2026, 7, 1)}`])
    const real = new DeepTracker(db, inst).levelsAt(price, now, S)
    expect(compareDeep(indep, real)).toEqual({ missing: [], extra: [], priceDiff: [] })
  })

  it('yıl uçları, yıllık nPOC ve geçen yıl VA bağımsız hesapla uyuşur', () => {
    const db = openDb(':memory:')
    const from = U(2024, 0, 1)
    const asOf = U(2026, 1, 10)
    // Her yıl bir öncekinden yüksek bantta dalgalanır: önceki yılların uçları ve POC'ları sonradan hiç ziyaret edilmez.
    const n = (asOf - from) / HOUR
    upsertCandles1h(db, SYM, makeHourlyCandles(from, n, i => {
      const ts = from + i * HOUR
      const base = ts < U(2025, 0, 1) ? 45000 : ts < U(2026, 0, 1) ? 51000 : 55000
      const mid = base + 800 * Math.sin(i / 300)
      return { o: mid, c: mid, h: mid + 150 + (i % 37), l: mid - 150 - (i % 29), volCoin: 1 + (i % 11) }
    }))
    kvSet(db, deepReadyKey(SYM), true)
    new DeepTracker(db, inst).ensure(asOf, S.npoc)
    const price = 48000
    const indep = independentDeepLevels(db, inst, price, asOf, S)
    const ids = indep.map(l => l.id)
    expect(ids).toContain(`VAH_Y:${U(2025, 0, 1)}`)
    expect(ids).toContain(`VAL_Y:${U(2025, 0, 1)}`)
    expect(ids).toContain(`NYL:${U(2024, 0, 1)}`)
    expect(ids).toContain(`NYL:${U(2025, 0, 1)}`)
    expect(ids).toContain(`NPOC_Y:${U(2025, 0, 1)}`)
    expect(ids.some(i => i.startsWith('NPOC_W:'))).toBe(true)
    expect(ids.some(i => i.startsWith('NPOC_M:'))).toBe(true)
    expect(ids.some(i => i.startsWith('NML:'))).toBe(true)
    const real = new DeepTracker(db, inst).levelsAt(price, asOf, S)
    expect(compareDeep(indep, real)).toEqual({ missing: [], extra: [], priceDiff: [] })
  })

  it("source = '1h' satırın POC'u 1H'den yeniden kurulur: bozulan POC fiyat farkı olarak yakalanır", () => {
    const db = openDb(':memory:')
    const from = U(2024, 0, 1)
    const asOf = U(2026, 1, 10)
    upsertCandles1h(db, SYM, makeHourlyCandles(from, (asOf - from) / HOUR, i => {
      const ts = from + i * HOUR
      const base = ts < U(2025, 0, 1) ? 45000 : ts < U(2026, 0, 1) ? 51000 : 55000
      const mid = base + 800 * Math.sin(i / 300)
      return { o: mid, c: mid, h: mid + 150 + (i % 37), l: mid - 150 - (i % 29), volCoin: 1 + (i % 11) }
    }))
    kvSet(db, deepReadyKey(SYM), true)
    new DeepTracker(db, inst).ensure(asOf, S.npoc)
    const price = 48000
    const before = new DeepTracker(db, inst).levelsAt(price, asOf, S)
    const w = before.find(l => l.id.startsWith('NPOC_W:'))!
    const ys = before.filter(l => l.id.startsWith('NPOC_Y:')).map(l => l.id)
    expect(ys.length).toBeGreaterThan(0)
    db.prepare("UPDATE profiles SET poc = poc + 50 WHERE source = '1h' AND session = 'Y'").run()
    db.prepare("UPDATE profiles SET poc = poc + 50 WHERE source = '1h' AND session = 'W' AND session_start = ?").run(Number(w.id.split(':')[1]))
    const real = new DeepTracker(db, inst).levelsAt(price, asOf, S)
    const diff = compareDeep(independentDeepLevels(db, inst, price, asOf, S), real)
    expect(diff.priceDiff.map(d => d.split(':').slice(0, 2).join(':')).sort()).toEqual([w.id, ...ys].sort())
    expect(diff.missing).toEqual([])
    expect(diff.extra).toEqual([])
  })

  it("source = '1m' satırın POC'u yeniden kurulmaz; yalnızca dokunulmamışlık denetlenir", () => {
    const db = openDb(':memory:')
    const from = U(2024, 10, 1)
    const asOf = U(2026, 1, 10)
    upsertCandles1h(db, SYM, makeHourlyCandles(from, (asOf - from) / HOUR, i => {
      const ts = from + i * HOUR
      const mid = (ts < U(2024, 10, 18) ? 45000 : 55000) + 500 * Math.sin(i / 300)
      return { o: mid, c: mid, h: mid + 100, l: mid - 100, volCoin: 1 + (i % 7) }
    }))
    kvSet(db, deepReadyKey(SYM), true)
    new DeepTracker(db, inst).ensure(asOf, S.npoc)
    const week = U(2024, 10, 11)
    const before = listProfiles(db, SYM, 'W', week).find(p => p.sessionStart === week)!
    db.prepare(`UPDATE profiles SET source = '1m', poc = ? WHERE symbol = ? AND session = 'W' AND session_start = ?`)
      .run(before.poc + 0.5, SYM, week)
    const indep = independentDeepLevels(db, inst, 48000, asOf, S)
    expect(indep.find(l => l.id === `NPOC_W:${week}`)?.price).toBe(before.poc + 0.5)
    const real = new DeepTracker(db, inst).levelsAt(48000, asOf, S)
    expect(compareDeep(indep, real)).toEqual({ missing: [], extra: [], priceDiff: [] })
  })

  it('ocak kuralı: ocakta yıl ucu yok, şubatta var; aynı fiyatlı kasım ucu ocakta bastırılır', () => {
    for (const marks of [
      { [U(2025, 11, 10)]: { l: 45000 } },
      { [U(2025, 10, 10)]: { l: 45000 }, [U(2025, 11, 10)]: { l: 45000 } },
    ]) {
      const db = openDb(':memory:')
      upsertCandles1h(db, SYM, hourlyFlat(U(2025, 0, 1), U(2026, 1, 10), 60000, marks))
      kvSet(db, deepReadyKey(SYM), true)
      new DeepTracker(db, inst).ensure(U(2026, 1, 10), S.npoc)
      for (const asOf of [U(2026, 0, 15), U(2026, 1, 10)]) {
        const indep = independentDeepLevels(db, inst, 50000, asOf, S)
        const real = new DeepTracker(db, inst).levelsAt(50000, asOf, S)
        expect(compareDeep(indep, real)).toEqual({ missing: [], extra: [], priceDiff: [] })
        expect(indep.some(l => l.id === `NYL:${U(2025, 0, 1)}`)).toBe(asOf === U(2026, 1, 10))
        expect(indep.some(l => l.id.startsWith('NML:'))).toBe(false)
      }
    }
  })

  it('yıl ucu aynı fiyattaki ay ucunu bastırır', () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, hourlyFlat(U(2024, 0, 1), U(2025, 5, 1), 50000, {
      [U(2024, 2, 10)]: { h: 56000 },
      [U(2024, 8, 10)]: { h: 54000 },
    }))
    kvSet(db, deepReadyKey(SYM), true)
    new DeepTracker(db, inst).ensure(U(2025, 5, 1), S.npoc)
    const indep = independentDeepLevels(db, inst, 50000, U(2025, 5, 1), S)
    expect(indep.map(l => l.id).filter(i => /^N[MY]H/.test(i)).sort()).toEqual([`NMH:${U(2024, 8, 1)}`, `NYH:${U(2024, 0, 1)}`].sort())
    const real = new DeepTracker(db, inst).levelsAt(50000, U(2025, 5, 1), S)
    expect(compareDeep(indep, real)).toEqual({ missing: [], extra: [], priceDiff: [] })
  })
})
