import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { copySecondsProfiles, replaySignals } from '../../scripts/replay-signals.ts'
import { getCandles, upsertCandles } from '../../src/server/db/candles.ts'
import { openDb } from '../../src/server/db/db.ts'
import { kvSet } from '../../src/server/db/kv.ts'
import { addManualLevel, listProfiles, upsertProfile } from '../../src/server/db/levels.ts'
import { OkxRest } from '../../src/server/feeds/okx/rest.ts'
import { DEFAULT_LEVEL_SETTINGS } from '../../src/server/levels/engine.ts'
import { NpocTracker } from '../../src/server/levels/npoc.ts'
import { DAY, HOUR, MIN } from '../../src/shared/time.ts'
import type { Candle } from '../../src/shared/types.ts'
import { makeCandles } from '../helpers/candles.ts'
import { fakeOkxFetch } from '../helpers/fakeOkx.ts'

const SYM = 'BTC-USDT-SWAP'
const inst = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const NOV30 = Date.UTC(2026, 10, 30)
const DEC6 = NOV30 + 6 * DAY
const DEC7 = DEC6 + DAY
const T1 = DEC7 + 10 * HOUR // tetik mumu açılışı
const END1 = T1 + HOUR

type Db = DatabaseSync
type P = Partial<Candle>

const flat = (p: number): P => ({ o: p, h: p + 0.25, l: p - 0.25, c: p, volCoin: 1, volQuote: p })
const fill = (db: Db, from: number, to: number, price: number) =>
  upsertCandles(db, SYM, makeCandles(from, (to - from) / MIN, () => flat(price)))
const put = (db: Db, ts: number, p: P) =>
  upsertCandles(db, SYM, makeCandles(ts, 1, () => ({ volCoin: 1, volQuote: 1, ...p })))

/** Önceki hafta/gün: PDH = PWH 101, PDL = PWL 95; 7 Ara 10:00'a kadar 97 (src/server/signals engine testindeki kurulum). */
function history(db: Db): void {
  fill(db, NOV30, DEC6 + 6 * HOUR, 100)
  put(db, DEC6 + 6 * HOUR, { ...flat(100), h: 101 })
  fill(db, DEC6 + 6 * HOUR + MIN, DEC6 + 12 * HOUR, 100)
  put(db, DEC6 + 12 * HOUR, { o: 100, h: 100.25, l: 95, c: 97 })
  fill(db, DEC6 + 12 * HOUR + MIN, DEC7, 97)
  put(db, DEC7, { o: 100, h: 100.25, l: 96.75, c: 97 })
  fill(db, DEC7 + MIN, T1, 97)
}

/** 1h tetik mumu: 20. dakikada 94,9'a fitil (hacim 100), 96'da kapanır → 95'teki bölgede LONG tepki. */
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

/** Kaynak: dosya tabanlı geçici DB (salt okunur açılır); ayarlar ve manuel seviye de kaynaktan gelir. */
function makeSource(tail: (db: Db) => void): { path: string; open: () => DatabaseSync } {
  const dir = mkdtempSync(join(tmpdir(), 'replay-test-'))
  dirs.push(dir)
  const path = join(dir, 'source.db')
  const db = openDb(path)
  kvSet(db, 'levelSettings', {
    ...DEFAULT_LEVEL_SETTINGS,
    sources: { daily: true, weekly: true, monthly: false, npoc: false, vwap: false, va: false, manual: true },
  })
  kvSet(db, 'signalSettings', { timeframes: ['1h', '4h'] }) // 15m kapalı: tek bir 1h kapanışı
  history(db)
  reactionBar(db)
  addManualLevel(db, SYM, 95, 'destek')
  tail(db)
  db.close()
  return { path, open: () => new DatabaseSync(path, { readOnly: true }) }
}

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const base = { symbols: [inst], warmDays: 10, fromTs: T1, toTs: END1 + 10 * MIN }

/** END1 sonrası: önce TP1'e (100) değen, sonra TP2'ye (101) değen mum; fiyat girişin (96) üstünde kalır. */
const winTail = (db: Db) => {
  put(db, END1, { o: 96, h: 100.5, l: 96.5, c: 100 })
  put(db, END1 + MIN, { o: 100, h: 101.5, l: 100, c: 101 })
  fill(db, END1 + 2 * MIN, END1 + 10 * MIN, 101)
}
/** Aynı dakikada hem SL hem TP1. */
const bothTail = (db: Db) => {
  put(db, END1, { o: 96, h: 100.5, l: 90, c: 95 })
  fill(db, END1 + MIN, END1 + 10 * MIN, 95)
}

describe('replaySignals', () => {
  it('sentetik tepki: tek sinyal üretir, sonucu çözer, kaynak DB dosyası değişmez', async () => {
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

  it('tetik mumu ısınma aralığında kalırsa sinyal üretmez', async () => {
    const src = makeSource(winTail)
    const sourceDb = src.open()
    const { signals } = await replaySignals({ sourceDb, ...base, fromTs: END1 })
    sourceDb.close()
    expect(signals).toHaveLength(0)
  })

  it('rest verilmezse aynı dakikadaki SL+TP1 belirsiz sonuçlanır (ağ yok)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const src = makeSource(bothTail)
    const sourceDb = src.open()
    const { signals } = await replaySignals({ sourceDb, ...base })
    sourceDb.close()
    expect(signals).toHaveLength(1)
    expect(signals[0]).toMatchObject({ state: 'ambiguous', rGross: -1 })
  })

  it('1 sn mumlu rest ile belirsiz dakika çözülür: önce TP1, sonra giriş → be', async () => {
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
  it('kayıtlı 1 sn günlük profilleri kopyalar; touched_at kaynaktan değil replay mumlarından gelir', async () => {
    const src = makeSource(db => {
      winTail(db)
      // 6 Ara'nın 1 sn profili; kaynaktaki touched_at (7 Ara 15:00) replay'in bilemeyeceği bir değer.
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
    // replay açılışındaki gibi: o ana kadarki mumlar, sonra ensureProfiles. 7 Ara 00:00 mumu (96.75–100.25) 98.55'e değer.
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

  it('source sütunu olmayan (T18 öncesi) kaynak hata vermez; 1 sn profil kopyalanmaz', async () => {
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
