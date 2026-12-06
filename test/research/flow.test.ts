import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HOLDOUT_TS, MINUTE_MS, loadBinance1m, loadOi5m } from '../../scripts/research/data.ts'
import { closeConsistency, gapReport, openFlowDb, parseKlinesCsv, parseMetricsCsv } from '../../scripts/research/fetch-flow.ts'

const BTC = 'BTCUSDT'
const ETH = 'ETHUSDT'
const T0 = Date.UTC(2020, 0, 1)
const FIVE = 5 * MINUTE_MS

const dirs: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'flow-test-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** fetch-flow.ts şemasıyla küçük bir DB: BTC için 1m ts listesi ve 5m ts listesi, ETH için birer satır. */
function flowDb(file: string, minuteTs: number[], oiTs: number[]): void {
  const db = openFlowDb(file)
  const k = db.prepare('INSERT INTO binance_1m (symbol, ts, o, h, l, c, vol, close_time, quote_vol, trades, taker_buy_vol, taker_buy_quote_vol) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  for (const ts of minuteTs) k.run(BTC, ts, 1, 2, 0.5, 1.5, 3, ts + MINUTE_MS - 1, 4, 5, 6, 7)
  k.run(ETH, T0, 10, 11, 9, 10.5, 40, T0 + MINUTE_MS - 1, 400, 50, 60, 70)
  const m = db.prepare('INSERT INTO binance_oi_5m (symbol, ts, sum_oi, sum_oi_value, count_toptrader_ls, sum_toptrader_ls, count_ls, sum_taker_ls_vol) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  for (const ts of oiTs) m.run(BTC, ts, 100, 200, 1.1, 1.2, 1.3, null)
  m.run(ETH, T0, 5, 6, 7, 8, 9, 10)
  db.close()
}

describe('CSV ayrıştırma', () => {
  const row = (ts: number) => `${ts},1.5,2,1,1.8,10,${ts + 59999},18,7,4,7.2,0`
  it('kline: başlıklı ve başlıksız dosyayı aynı okur, ignore sütununu atar', () => {
    const header = 'open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore'
    const body = `${row(T0)}\n${row(T0 + MINUTE_MS)}\n`
    const a = parseKlinesCsv(body)
    const b = parseKlinesCsv(`${header}\r\n${body.replace(/\n/g, '\r\n')}`)
    expect(b).toEqual(a)
    expect(a).toHaveLength(2)
    expect(a[0]).toEqual({ ts: T0, o: 1.5, h: 2, l: 1, c: 1.8, vol: 10, closeTime: T0 + 59999, quoteVol: 18, trades: 7, takerBuyVol: 4, takerBuyQuoteVol: 7.2 })
  })

  it('kline: bozuk satır sessizce atlanmaz', () => {
    expect(() => parseKlinesCsv(`${row(T0)}\n${T0},1,2`)).toThrow(/eksik sütun/)
    expect(() => parseKlinesCsv(`${row(T0)}\n${T0},a,2,1,1,1,1,1,1,1,1,0`)).toThrow(/sayı değil/)
  })

  it('metrics: tekrarlı satırları tekilleştirir, UTC ts üretir, boş değeri null yapar', () => {
    const head = 'create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,count_long_short_ratio,sum_taker_long_short_vol_ratio'
    const csv = [head,
      '2021-12-01 00:05:00,BTCUSDT,100.5,5000.25,1.1,1.2,1.3,0.9',
      '2021-12-01 00:10:00,BTCUSDT,101,5001,,1.2,1.3,',
      '2021-12-01 00:05:00,BTCUSDT,100.5,5000.25,1.1,1.2,1.3,0.9', // tekrar
    ].join('\n')
    const rows = parseMetricsCsv(csv)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({ ts: Date.UTC(2021, 11, 1, 0, 5), sumOi: 100.5, sumOiValue: 5000.25, countTopLs: 1.1, sumTopLs: 1.2, countLs: 1.3, sumTakerLsVol: 0.9 })
    expect(rows[1].ts).toBe(Date.UTC(2021, 11, 1, 0, 10))
    expect(rows[1].countTopLs).toBeNull()
    expect(rows[1].sumTakerLsVol).toBeNull()
    expect(() => parseMetricsCsv('a,b,c\n1,2,3')).toThrow(/başlığı tanınmadı/)
  })
})

describe('akış yükleyicileri', () => {
  it('loadBinance1m: [from, to) sıralı, sembol ayrık, akış alanları döner', () => {
    const file = join(tmp(), 'flow.db')
    flowDb(file, [T0 + 2 * MINUTE_MS, T0, T0 + MINUTE_MS, T0 + 3 * MINUTE_MS], [])
    const bars = loadBinance1m(BTC, T0 + MINUTE_MS, T0 + 3 * MINUTE_MS, { flowDbPath: file })
    expect(bars.map((b) => b.ts)).toEqual([T0 + MINUTE_MS, T0 + 2 * MINUTE_MS])
    expect(bars[0]).toEqual({ ts: T0 + MINUTE_MS, o: 1, h: 2, l: 0.5, c: 1.5, vol: 3, closeTime: T0 + 2 * MINUTE_MS - 1, quoteVol: 4, trades: 5, takerBuyVol: 6, takerBuyQuoteVol: 7 })
    expect(loadBinance1m(ETH, 0, HOLDOUT_TS, { flowDbPath: file })).toHaveLength(1)
  })

  it('loadOi5m: değerleri okur, NULL → NaN (0 değil)', () => {
    const file = join(tmp(), 'flow.db')
    flowDb(file, [], [T0 + FIVE, T0])
    const pts = loadOi5m(BTC, T0, T0 + 2 * FIVE, { flowDbPath: file })
    expect(pts.map((p) => p.ts)).toEqual([T0, T0 + FIVE])
    expect(pts[0]).toMatchObject({ sumOi: 100, sumOiValue: 200, countTopLongShort: 1.1, sumTopLongShort: 1.2, countLongShort: 1.3 })
    expect(Number.isNaN(pts[0].sumTakerLongShortVol)).toBe(true)
    expect(loadOi5m(ETH, 0, HOLDOUT_TS, { flowDbPath: file })[0].sumTakerLongShortVol).toBe(10)
  })

  it('hold-out mühürlü: bayraksız ts >= 2026-01-01 istenemez, SQL de kırpar', () => {
    const file = join(tmp(), 'flow.db')
    const ts = [HOLDOUT_TS - MINUTE_MS, HOLDOUT_TS, HOLDOUT_TS + MINUTE_MS]
    flowDb(file, ts, [HOLDOUT_TS - FIVE, HOLDOUT_TS, HOLDOUT_TS + FIVE])
    const o = { flowDbPath: file }
    expect(() => loadBinance1m(BTC, 0, HOLDOUT_TS + MINUTE_MS, o)).toThrow(/hold-out/)
    expect(() => loadOi5m(BTC, 0, HOLDOUT_TS + FIVE, o)).toThrow(/hold-out/)
    expect(loadBinance1m(BTC, 0, HOLDOUT_TS, o).map((b) => b.ts)).toEqual([HOLDOUT_TS - MINUTE_MS])
    expect(loadOi5m(BTC, 0, HOLDOUT_TS, o).map((p) => p.ts)).toEqual([HOLDOUT_TS - FIVE])
    expect(loadBinance1m(BTC, 0, HOLDOUT_TS + 2 * MINUTE_MS, { ...o, holdout: true }).map((b) => b.ts)).toEqual(ts)
    expect(loadOi5m(BTC, 0, HOLDOUT_TS + 2 * FIVE, { ...o, holdout: true })).toHaveLength(3)
  })

  it('olmayan DB yaratılmaz ve açık hata verir', () => {
    const missing = join(tmp(), 'yok.db')
    expect(() => loadBinance1m(BTC, 0, HOLDOUT_TS, { flowDbPath: missing })).toThrow(/akış DB/)
    expect(() => loadOi5m(BTC, 0, HOLDOUT_TS, { flowDbPath: missing })).toThrow(/akış DB/)
    expect(existsSync(missing)).toBe(false)
  })
})

describe('kapsama raporu ve tutarlılık', () => {
  it('eksik 1m dakikaları ve 5m adımları sayar', () => {
    const file = join(tmp(), 'flow.db')
    const OI0 = Date.UTC(2020, 8, 1) // OI kapsama başlangıcı
    flowDb(file, [0, 1, 2, 3, 7, 8, 9].map((i) => T0 + i * MINUTE_MS), [0, 1, 4].map((i) => OI0 + i * FIVE)) // 1m: 4,5,6 eksik; 5m: 2,3 eksik
    const lines: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')) })
    const db = openFlowDb(file)
    gapReport(db, [BTC])
    db.close()
    const i1 = lines.findIndex((l) => l.includes('1m BTCUSDT'))
    const i5 = lines.findIndex((l) => l.includes('OI 5m BTCUSDT'))
    const cols = (l: string | undefined) => l?.trim().split(/\s+/).slice(0, 6)
    expect(cols(lines.slice(i1).find((l) => l.startsWith('2020 ')))).toEqual(['2020', '10', '7', '3', '30.000', '1'])
    expect(i5).toBeGreaterThan(i1)
    expect(cols(lines.slice(i5).find((l) => l.startsWith('2020 ')))).toEqual(['2020', '5', '3', '2', '40.000', '1'])
  })

  it('closeConsistency: ortak ts, medyan, p99, birebir payı', () => {
    const mk = (cs: number[], ts0 = T0) => cs.map((c, i) => ({ ts: ts0 + i * MINUTE_MS, o: c, h: c, l: c, c, vol: 1 }))
    const a = mk([100, 101, 102, 103])
    const b = mk([100, 101, 100, 103.103]) // fark: 0, 0, 0.02, 0.001
    const r = closeConsistency(a, b)
    expect(r.matched).toBe(4)
    expect(r.exact).toBeCloseTo(0.5, 12)
    expect(r.median).toBeCloseTo(0.001, 4) // sıralı farklar [0, 0, ~0.001, 0.02]; medyan = index 2
    expect(closeConsistency(mk([1]), mk([1], T0 + 10 * MINUTE_MS)).matched).toBe(0)
  })
})
