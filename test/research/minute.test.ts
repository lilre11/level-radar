import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HOLDOUT_TS, MINUTE_MS, loadMinute } from '../../scripts/research/data.ts'
import { gapReport, openMinuteDb } from '../../scripts/research/fetch-1m.ts'

const BTC = 'BTC-USDT-SWAP'
const ETH = 'ETH-USDT-SWAP'
const T0 = Date.UTC(2020, 0, 1)

const dirs: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'minute-test-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** fetch-1m.ts şemasıyla küçük bir DB: BTC için ts listesi, ETH için tek mum. */
function minuteDb(file: string, btcTs: number[]): void {
  const db = openMinuteDb(file)
  const ins = db.prepare('INSERT INTO candles_1m_research (symbol, ts, o, h, l, c, vol) VALUES (?, ?, ?, ?, ?, ?, ?)')
  for (const ts of btcTs) ins.run(BTC, ts, 1, 2, 0.5, 1.5, 3)
  ins.run(ETH, T0, 10, 11, 9, 10.5, 4)
  db.close()
}

describe('1m yükleyici', () => {
  it('[from, to) aralığını sıralı döndürür, sembolleri ayırır', () => {
    const file = join(tmp(), 'c1m.db')
    minuteDb(file, [T0 + 2 * MINUTE_MS, T0, T0 + MINUTE_MS, T0 + 3 * MINUTE_MS])
    const bars = loadMinute(BTC, T0 + MINUTE_MS, T0 + 3 * MINUTE_MS, { minuteDbPath: file })
    expect(bars.map((b) => b.ts)).toEqual([T0 + MINUTE_MS, T0 + 2 * MINUTE_MS])
    expect(bars[0]).toEqual({ ts: T0 + MINUTE_MS, o: 1, h: 2, l: 0.5, c: 1.5, vol: 3 })
    expect(loadMinute(ETH, 0, HOLDOUT_TS, { minuteDbPath: file })).toEqual([{ ts: T0, o: 10, h: 11, l: 9, c: 10.5, vol: 4 }])
  })

  it('hold-out mühürlü: bayraksız ts >= 2026-01-01 istenemez, SQL de kırpar', () => {
    const file = join(tmp(), 'c1m.db')
    minuteDb(file, [HOLDOUT_TS - MINUTE_MS, HOLDOUT_TS, HOLDOUT_TS + MINUTE_MS])
    const o = { minuteDbPath: file }
    expect(() => loadMinute(BTC, 0, HOLDOUT_TS + MINUTE_MS, o)).toThrow(/hold-out/)
    const pre = loadMinute(BTC, 0, HOLDOUT_TS, o)
    expect(pre.map((b) => b.ts)).toEqual([HOLDOUT_TS - MINUTE_MS])
    expect(loadMinute(BTC, 0, HOLDOUT_TS + 2 * MINUTE_MS, { ...o, holdout: true }).map((b) => b.ts)).toEqual([HOLDOUT_TS - MINUTE_MS, HOLDOUT_TS, HOLDOUT_TS + MINUTE_MS])
  })

  it('olmayan DB yaratılmaz ve açık hata verir', () => {
    const missing = join(tmp(), 'yok.db')
    expect(() => loadMinute(BTC, 0, HOLDOUT_TS, { minuteDbPath: missing })).toThrow(/1m araştırma DB/)
    expect(existsSync(missing)).toBe(false)
  })
})

describe('1m boşluk raporu', () => {
  it('eksik dakikaları yıl bazında sayar', () => {
    const file = join(tmp(), 'c1m.db')
    minuteDb(file, [0, 1, 2, 3, 7, 8, 9].map((i) => T0 + i * MINUTE_MS)) // 4,5,6 eksik
    const lines: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')) })
    const db = openMinuteDb(file)
    gapReport(db, [BTC])
    db.close()
    const row = lines.find((l) => l.startsWith('2020 '))
    expect(row).toBeDefined()
    expect(row?.trim().split(/\s+/).slice(0, 6)).toEqual(['2020', '10', '7', '3', '30.000', '1'])
  })
})
