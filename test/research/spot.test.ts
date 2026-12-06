import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HOLDOUT_TS, HOUR_MS, loadSpot1h, spotInstId } from '../../scripts/research/data.ts'
import { basisAbsBps, openSpotDb, quantile, spotCoverage } from '../../scripts/research/fetch-spot.ts'

const BTC_PERP = 'BTC-USDT-SWAP'
const BTC = 'BTC-USDT'
const ETH = 'ETH-USDT'
const T0 = Date.UTC(2020, 0, 1)

const dirs: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'spot-test-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** fetch-spot.ts şemasıyla küçük bir DB: BTC için ts listesi, ETH için tek mum. */
function spotDb(file: string, btcTs: number[]): void {
  const db = openSpotDb(file)
  const ins = db.prepare('INSERT INTO candles_1h_spot (symbol, ts, o, h, l, c, vol) VALUES (?, ?, ?, ?, ?, ?, ?)')
  for (const ts of btcTs) ins.run(BTC, ts, 1, 2, 0.5, 1.5, 3)
  ins.run(ETH, T0, 10, 11, 9, 10.5, 4)
  db.close()
}

describe('spot <-> perp sembol eşlemesi', () => {
  it('perp instId spot çiftine çevrilir, spot aynen kalır', () => {
    expect(spotInstId(BTC_PERP)).toBe(BTC)
    expect(spotInstId('DOGE-USDT-SWAP')).toBe('DOGE-USDT')
    expect(spotInstId(BTC)).toBe(BTC)
  })
  it('beklenmeyen biçim hata verir', () => {
    expect(() => spotInstId('BTC-USD-SWAP')).toThrow(/eşlenemiyor/)
    expect(() => spotInstId('BTCUSDT')).toThrow(/eşlenemiyor/)
  })
})

describe('spot 1H yükleyici', () => {
  it('[from, to) aralığını sıralı döndürür; perp ve spot instId aynı veriyi verir, sembolleri ayırır', () => {
    const file = join(tmp(), 'spot1h.db')
    spotDb(file, [T0 + 2 * HOUR_MS, T0, T0 + HOUR_MS, T0 + 3 * HOUR_MS])
    const o = { spotDbPath: file }
    const bars = loadSpot1h(BTC, T0 + HOUR_MS, T0 + 3 * HOUR_MS, o)
    expect(bars.map((b) => b.ts)).toEqual([T0 + HOUR_MS, T0 + 2 * HOUR_MS])
    expect(bars[0]).toEqual({ ts: T0 + HOUR_MS, o: 1, h: 2, l: 0.5, c: 1.5, vol: 3 })
    expect(loadSpot1h(BTC_PERP, T0 + HOUR_MS, T0 + 3 * HOUR_MS, o)).toEqual(bars)
    expect(loadSpot1h(ETH, 0, HOLDOUT_TS, o)).toEqual([{ ts: T0, o: 10, h: 11, l: 9, c: 10.5, vol: 4 }])
  })

  it('hold-out mühürlü: bayraksız ts >= 2026-01-01 istenemez, SQL de kırpar', () => {
    const file = join(tmp(), 'spot1h.db')
    spotDb(file, [HOLDOUT_TS - HOUR_MS, HOLDOUT_TS, HOLDOUT_TS + HOUR_MS])
    const o = { spotDbPath: file }
    expect(() => loadSpot1h(BTC, 0, HOLDOUT_TS + HOUR_MS, o)).toThrow(/hold-out/)
    expect(loadSpot1h(BTC, 0, HOLDOUT_TS, o).map((b) => b.ts)).toEqual([HOLDOUT_TS - HOUR_MS])
    expect(loadSpot1h(BTC, 0, HOLDOUT_TS + 2 * HOUR_MS, { ...o, holdout: true }).map((b) => b.ts)).toEqual([HOLDOUT_TS - HOUR_MS, HOLDOUT_TS, HOLDOUT_TS + HOUR_MS])
  })

  it('olmayan DB yaratılmaz ve açık hata verir', () => {
    const missing = join(tmp(), 'yok.db')
    expect(() => loadSpot1h(BTC, 0, HOLDOUT_TS, { spotDbPath: missing })).toThrow(/spot 1H araştırma DB/)
    expect(existsSync(missing)).toBe(false)
  })
})

describe('spot kalite raporu yardımcıları', () => {
  it('kapsama: boşluk sayısı, eksik saat ve ilk muma göre %', () => {
    const total = (HOLDOUT_TS - T0) / HOUR_MS
    const start = HOLDOUT_TS - 10 * HOUR_MS // geç başlayan sembol: 10 saatlik veri, 3 saat eksik
    const ts = [0, 1, 2, 6, 7, 8, 9].map((i) => start + i * HOUR_MS) // 3,4,5 eksik
    const c = spotCoverage(ts)
    expect(c).toMatchObject({ first: start, last: start + 9 * HOUR_MS, n: 7, gaps: 1, missing: 3 })
    expect(c.covWindow).toBeCloseTo(7 / total, 12)
    expect(c.covSinceFirst).toBeCloseTo(0.7, 12)
    expect(c.biggest).toEqual([{ from: start + 3 * HOUR_MS, hours: 3 }])
    expect(spotCoverage([]).n).toBe(0)
  })

  it('basis: ortak saatlerde |fark| bps, yüzdelikler', () => {
    const spot = new Map([[1, 101], [2, 100], [3, 99], [4, 50]]) // 4 için perp yok
    const perp = new Map([[1, 100], [2, 100], [3, 100], [5, 1]])
    const d = basisAbsBps(spot, perp)
    expect(d.map((x) => Math.round(x))).toEqual([100, 0, 100])
    expect(quantile([1, 2, 3, 4, 5], 0.5)).toBe(3)
    expect(quantile([1, 2, 3, 4, 5], 0.99)).toBe(5)
    expect(quantile([], 0.5)).toBeNaN()
  })
})
