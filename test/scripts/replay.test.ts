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
  kvSet(db, 'signalSettings', { triggers: ['reaction'], timeframes: ['1h', '4h'] }) // 15m kapalı: tek bir 1h kapanışı
  history(db)
  reactionBar(db)
  addManualLevel(db, SYM, 95, 'destek')
  // created_at = Date.now() olur; replay pencere sonundan sonra eklenen seviyeyi ileri bakış sayıp atar. Sabit tarihli
  // fikstürde bu, takvim 7 Ara 2026'yı geçince seviyeyi düşürürdü: seviye pencereden önce eklenmiş sayılır.
  db.prepare('UPDATE levels_manual SET created_at = ?').run(NOV30)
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

describe('replaySignals: --set ayar geçersiz kılma', () => {
  it('geçersiz kılma yalnızca geçici DB ayarını ve param JSON/paramHash değerini değiştirir; kaynak aynı kalır', async () => {
    const src = makeSource(winTail)
    const before = sha(src.path)
    const sourceDb = src.open()
    const plain = await replaySignals({ sourceDb, ...base })
    const over = await replaySignals({ sourceDb, ...base, signalOverrides: { bufferAtr: 0.5, minSlAtr: 0.4 } })
    sourceDb.close()

    const sig = (r: { paramSettings: string[] }) => (JSON.parse(r.paramSettings[0]!) as { signal: Record<string, unknown> }).signal
    expect(sig(plain)).toMatchObject({ timeframes: ['1h', '4h'], bufferAtr: 0.25, minSlAtr: 0.3 })
    // Kaynaktaki kv değeri (timeframes) korunur, yalnızca verilen anahtarlar ezilir.
    expect(sig(over)).toMatchObject({ timeframes: ['1h', '4h'], bufferAtr: 0.5, minSlAtr: 0.4, minR: 1.5 })
    expect(paramHashOf(over.paramSettings)).not.toBe(paramHashOf(plain.paramSettings))
    // Daha geniş tampon SL'yi daha aşağı iter: motor ayarı gerçekten kullandı.
    expect(over.signals).toHaveLength(1)
    expect(over.signals[0]!.sl).toBeLessThan(plain.signals[0]!.sl)
    expect(sha(src.path)).toBe(before)
  })

  it('kaynakta signalSettings yoksa varsayılanlar üzerine yazılır', async () => {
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
  it('geçerli çiftleri sayıya çevirir', () => {
    expect(parseSetArg('bufferAtr=0.5,minSlAtr=0.4')).toEqual({ bufferAtr: 0.5, minSlAtr: 0.4 })
    expect(parseSetArg('minScore=60')).toEqual({ minScore: 60 })
    expect(parseSetArg(' minR = 2 , dedupHours=0 ')).toEqual({ minR: 2, dedupHours: 0 })
    expect(parseSetArg('breakoutBufferPct=1e-3')).toEqual({ breakoutBufferPct: 0.001 })
  })

  it('geçersiz girdiyi Türkçe hata ile reddeder', () => {
    expect(() => parseSetArg('foo=1')).toThrow(/bilinmeyen.*foo/)
    expect(() => parseSetArg('constructor=1')).toThrow(/bilinmeyen/)
    expect(() => parseSetArg('bufferAtr=abc')).toThrow(/sonlu bir sayı/)
    expect(() => parseSetArg('bufferAtr=')).toThrow(/sonlu bir sayı/)
    expect(() => parseSetArg('bufferAtr=Infinity')).toThrow(/sonlu bir sayı/)
    expect(() => parseSetArg('bufferAtr=0.1,bufferAtr=0.2')).toThrow(/birden fazla/)
    expect(() => parseSetArg('')).toThrow(/boş parça/)
    expect(() => parseSetArg('bufferAtr=0.1,')).toThrow(/boş parça/)
    expect(() => parseSetArg('bufferAtr')).toThrow(/anahtar=değer/)
  })
})

describe('parseSetArg: liste ayarları', () => {
  it("'/' ile ayrılmış öğeleri okur; boş değer boş liste; sayısal çiftlerle karışabilir", () => {
    expect(parseSetArg('timeframes=1m/5m/15m/1h/4h')).toEqual({ timeframes: ['1m', '5m', '15m', '1h', '4h'] })
    expect(parseSetArg('triggers=reaction/crt/breakout,minR=1')).toEqual({ triggers: ['reaction', 'crt', 'breakout'], minR: 1 })
    expect(parseSetArg(' crtTimeframes = 1h / 4h ')).toEqual({ crtTimeframes: ['1h', '4h'] })
    expect(parseSetArg('crtTimeframes=')).toEqual({ crtTimeframes: [] })
    expect(parseSetArg('triggers=,minR=2')).toEqual({ triggers: [], minR: 2 })
    expect(parseSetArg('timeframes=4h')).toEqual({ timeframes: ['4h'] })
  })

  it('bilinmeyen, boş ve tekrarlanan öğeyi ve tekrarlanan anahtarı Türkçe hata ile reddeder', () => {
    expect(() => parseSetArg('timeframes=2h')).toThrow(/bilinmeyen öğe "2h"/)
    expect(() => parseSetArg('timeframes=1h/1d')).toThrow(/bilinmeyen öğe "1d"/)
    expect(() => parseSetArg('triggers=tepki')).toThrow(/bilinmeyen öğe "tepki"/)
    expect(() => parseSetArg('triggers=reaction/reaction')).toThrow(/"reaction" birden fazla/)
    expect(() => parseSetArg('timeframes=1h//4h')).toThrow(/boş öğe/)
    expect(() => parseSetArg('timeframes=1h/')).toThrow(/boş öğe/)
    expect(() => parseSetArg('timeframes=1h,timeframes=4h')).toThrow(/birden fazla/)
  })
})

describe('controlShiftArg', () => {
  it('verilmezse 0; sonlu ve |f| <= 0,2 değerleri kabul eder', () => {
    expect(controlShiftArg(['--days', '3'])).toBe(0)
    expect(controlShiftArg(['--control-shift', '0.01'])).toBe(0.01)
    expect(controlShiftArg(['--control-shift', '-0.2'])).toBe(-0.2)
    expect(controlShiftArg(['--control-shift', '0.2'])).toBe(0.2)
    expect(controlShiftArg(['--control-shift', '0'])).toBe(0)
  })

  it('aralık dışı, sayı olmayan, eksik ve tekrarlanan değeri reddeder', () => {
    expect(() => controlShiftArg(['--control-shift', '0.21'])).toThrow(/0\.2/)
    expect(() => controlShiftArg(['--control-shift', '-0.3'])).toThrow(/0\.2/)
    expect(() => controlShiftArg(['--control-shift', 'abc'])).toThrow(/sonlu/)
    expect(() => controlShiftArg(['--control-shift', 'Infinity'])).toThrow(/sonlu/)
    expect(() => controlShiftArg(['--control-shift'])).toThrow(/sonlu/)
    expect(() => controlShiftArg(['--control-shift', '0.1', '--control-shift', '0.1'])).toThrow(/bir kez/)
  })
})

describe('replaySignals: controlShift', () => {
  it('0 canlı yolla aynı sinyali verir; kayma (f = -0,001) seviye fiyatlarını (1 + f) ile çarpar', async () => {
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
  it("yalnızca beforeTs'den önce kapanmış saatleri kopyalar", () => {
    const src = openDb(':memory:')
    const dst = openDb(':memory:')
    const before = Date.UTC(2026, 11, 7, 12)
    upsertCandles1h(src, SYM, hourlyFlat(before - 3 * HOUR, before + 2 * HOUR, 100))
    // ts = before − HOUR kapanışı tam before'da: kopyalanır; ts = before henüz açık: kopyalanmaz. fromTs alt sınırı dahil.
    expect(copyHourlyCandles(src, dst, before - 2 * HOUR, before)).toBe(2)
    expect(getCandles1h(dst, SYM, 0, Infinity).map(c => c.ts)).toEqual([before - 2 * HOUR, before - HOUR])
    src.close()
    dst.close()
  })

  it("kaynağın sentetik satırları kopyalanmaz; boşluklar geçici DB'de o ana dek kapanmış mumlardan doldurulur", () => {
    const src = openDb(':memory:')
    const dst = openDb(':memory:')
    const D = Date.UTC(2026, 11, 7)
    // Gerçek 10:00 (c=100), 11:00–12:00 eksik, gerçek 13:00 o=90. Ağustos dibi 92.
    upsertCandles1h(src, SYM, hourlyFlat(Date.UTC(2026, 0, 1), D + 11 * HOUR, 100, { [Date.UTC(2026, 7, 12)]: { l: 92 } }))
    upsertCandles1h(src, SYM, [{ ...hourlyFlat(D + 13 * HOUR, D + 14 * HOUR, 90)[0]!, h: 95, l: 89, c: 94 }])
    // Kaynağın sentetik 11:00/12:00 satırları 13:00'ün açılışını (90) taşır: 12:00'de bilinemez.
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
    expect(augLow().touchedAt).toBe(D + 12 * HOUR) // sentetik 11:00 mumunun kapanışı
    src.close()
    dst.close()
  })

  it('sembol başına kopyalar; yalnızca boşluk bırakan semboller doldurulur (ilk çağrıda içerideki, sonrakinde sınırdaki boşluk)', () => {
    const src = openDb(':memory:')
    const dst = openDb(':memory:')
    const OTHER = 'ETH-USDT-SWAP'
    const D = Date.UTC(2026, 11, 7)
    upsertCandles1h(src, SYM, [...hourlyFlat(D, D + 2 * HOUR, 100), ...hourlyFlat(D + 5 * HOUR, D + 6 * HOUR, 100)]) // 02:00-04:00 eksik
    upsertCandles1h(src, OTHER, hourlyFlat(D, D + 6 * HOUR, 200)) // kesintisiz
    upsertCandles1h(src, OTHER, hourlyFlat(D + 8 * HOUR, D + 9 * HOUR, 200)) // 06:00-07:00 eksik
    const synth = (symbol: string) => (dst.prepare('SELECT ts FROM candles_1h WHERE symbol = ? AND synthetic = 1 ORDER BY ts').all(symbol) as Array<{ ts: number }>).map(r => r.ts)

    expect(copyHourlyCandles(src, dst, 0, D + 6 * HOUR)).toBe(3 + 6)
    expect(synth(SYM)).toEqual([D + 2 * HOUR, D + 3 * HOUR, D + 4 * HOUR])
    expect(synth(OTHER)).toEqual([])

    // İkinci çağrı: OTHER'ın dst'deki son satırı (05:00) ile yeni satır (08:00) arasında boşluk; SYM'de yeni satır yok.
    expect(copyHourlyCandles(src, dst, D + 6 * HOUR, D + 9 * HOUR)).toBe(1)
    expect(synth(OTHER)).toEqual([D + 6 * HOUR, D + 7 * HOUR])
    expect(synth(SYM)).toEqual([D + 2 * HOUR, D + 3 * HOUR, D + 4 * HOUR])
    // Aynı aralığı yeniden kopyalamak hiçbir şeyi değiştirmez.
    expect(copyHourlyCandles(src, dst, D + 6 * HOUR, D + 9 * HOUR)).toBe(1)
    expect(dst.prepare('SELECT COUNT(*) AS n FROM candles_1h').get()).toEqual({ n: 3 + 3 + 6 + 2 + 1 })
    src.close()
    dst.close()
  })

  it('kaynakta tablo yoksa 0', () => {
    const src = new DatabaseSync(':memory:')
    const dst = openDb(':memory:')
    expect(copyHourlyCandles(src, dst, 0, Date.UTC(2026, 11, 7))).toBe(0)
    src.close()
    dst.close()
  })
})

describe('replaySignals: derin seviyeler', () => {
  const NML_PRICE = 94.95 // 1m geçmişteki 95 dokunuşlarının (PWL) altında: replay öncesinde dokunulmaz
  const NML_ID = (monthStart: number) => `NML:${monthStart}`
  const snapshotIds = (signals: Array<{ ts: number; levelsSnapshot: Array<{ id: string }> }>) =>
    signals.find(s => s.ts === END1)?.levelsSnapshot.map(l => l.id) ?? []
  /** Aylık aile açık (NML 'monthly' ailesindendir); 1H geçmişi hazır, to'ya kadar 100'de düz, markların saatleri üzerine yazılır. */
  const deepTail = (to: number, marks: Record<number, Partial<Candle>>) => (db: Db) => {
    kvSet(db, 'levelSettings', {
      ...DEFAULT_LEVEL_SETTINGS,
      sources: { daily: true, weekly: true, monthly: true, npoc: false, vwap: false, va: false, manual: true },
    })
    upsertCandles1h(db, SYM, hourlyFlat(Date.UTC(2026, 0, 1), to, 100, marks))
    kvSet(db, deepReadyKey(SYM), true)
  }

  it("kaynağın sonraki 1H dokunuşu sızmaz: derin seviye anlık görüntüde var; replay levels:update yükünü hiç hesaplamaz", async () => {
    const AUG = Date.UTC(2026, 7, 1)
    // Canlı yük (levels:update) replay'de kimse tarafından okunmadığı için ReplayLevelEngine onu üretmez (sinyaller aynı).
    const updates: string[] = []
    const emit = Bus.prototype.emit
    vi.spyOn(Bus.prototype, 'emit').mockImplementation(function (this: Bus, k: keyof BusEvents, p: BusEvents[keyof BusEvents]) {
      if (k === 'levels:update') updates.push((p as BusEvents['levels:update']).symbol)
      emit.call(this, k, p)
    })
    const src = makeSource(db => {
      winTail(db)
      // Ağustos ay dibi 94,95; tetik mumunun saatinde (fromTs sonrası) ve ondan sonra 1H mumlar ona dokunur.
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

  it("pencere içinde kapanan ay replay'de kurulur", async () => {
    const OCT = Date.UTC(2026, 9, 1)
    const NOV1 = Date.UTC(2026, 10, 1)
    const from = NOV1 - 2 * HOUR // Ekim kapanışından 2 saat önce başlar
    const src = makeSource(db => {
      winTail(db)
      // Replay maliyeti mum başınadır: Ekim/Kasım arası boş bırakılır (kanca boşluğu da yakalamalı) ve 1 Kas–7 Ara 08:00
      // arasında yalnızca saat başı mumları kalır (PDH/PWL ve ATR için yeter).
      db.prepare('DELETE FROM candles_1m WHERE ts >= ? AND ts < ? AND ts % ? != 0').run(NOV1, DEC7 + 8 * HOUR, HOUR)
      // Pencere başı: 31 Eki 22:00 ve 23:00 ile 1 Kas 00:00 saat başı mumları (saat sınırı kancasını tetikler).
      upsertCandles(db, SYM, [from, from + HOUR, NOV1].map(ts => makeCandles(ts, 1, () => flat(100))[0]!))
      // Ekim ay dibi 94,95; 1H mumlar tetik sonrasına kadar var. Ekim'in son 2 saati fromTs'den sonra kapanır.
      deepTail(T1 + 5 * HOUR, { [Date.UTC(2026, 9, 15, 5)]: { l: NML_PRICE } })(db)
    })
    const sourceDb = src.open()
    const { signals } = await replaySignals({ sourceDb, ...base, fromTs: from })
    sourceDb.close()
    // 7 Ara: önceki ay Kasım; Ekim artık "eski ay" ve kapanışı pencerede olduğu için yalnızca kancayla kurulur.
    expect(snapshotIds(signals)).toContain(NML_ID(OCT))
  })
})

/** Yalnızca reportStats'ın okuduğu alanlar. */
const sig = (p: { entry: number; sl: number; rGross: number | null; rNet: number | null; sent?: boolean }): Signal =>
  ({ sent: true, ...p }) as unknown as Signal

describe('reportStats', () => {
  // Giriş/SL riski: A 1, B 2, C 2. netR: 1.9, -1.1, 0.8; brüt: 2, -1, 1.
  const A = sig({ entry: 100, sl: 99, rGross: 2, rNet: 1.9 })
  const B = sig({ entry: 100, sl: 98, rGross: -1, rNet: -1.1 })
  const C = sig({ entry: 200, sl: 198, rGross: 1, rNet: 0.8 })

  it('elle hesaplanmış alanlar; gönderilmeyen ve çözülmemiş sinyaller kümeye girmez', () => {
    const st = reportStats([A, B, C, sig({ entry: 100, sl: 99, rGross: 9, rNet: 5, sent: false }), sig({ entry: 100, sl: 99, rGross: null, rNet: null })])
    expect(st.n).toBe(3)
    expect(st.winRate).toBeCloseTo(2 / 3, 12)
    expect(st.avgWin).toBeCloseTo(1.35, 12)
    expect(st.avgLoss).toBeCloseTo(-1.1, 12)
    expect(st.expectancy).toBeCloseTo(1.6 / 3, 12) // ortalama net R'ye eşit
    expect(st.totalNet).toBeCloseTo(1.6, 12)
    expect(st.totalNetWithoutBest).toBeCloseTo(-0.3, 12)
    // ücret birimi: ortalama(2·giriş/(100·risk)) = (2 + 1 + 2) / 3; brüt ortalama 2/3 → 0,4 (f=0,4 ile ortalama maliyet = ortalama brüt R).
    expect(st.breakEvenFeePct).toBeCloseTo(0.4, 12)
    const [lo, hi] = st.ci95!
    expect(lo).toBeLessThanOrEqual(1.6 / 3)
    expect(hi).toBeGreaterThanOrEqual(1.6 / 3)
    expect(lo).toBeGreaterThanOrEqual(-1.1)
    expect(hi).toBeLessThanOrEqual(1.9)
    expect(reportStats([A, B, C]).ci95).toEqual(st.ci95) // tohumlu: aynı girdi, aynı aralık
  })

  it('n=10: aralık uçların içinde ve tohuma bağlı sabit değerler (Math.random ya da başka tohum bunu bozar)', () => {
    const xs = [-1, -1, -1, -1, -1, 2, 2.5, 1.8, -0.4, 3.1]
    const [lo, hi] = reportStats(xs.map(r => sig({ entry: 100, sl: 99, rGross: r + 0.1, rNet: r }))).ci95!
    expect(lo).toBeGreaterThan(-1)
    expect(hi).toBeLessThan(3.1)
    expect(lo).toBeCloseTo(-0.58, 9)
    expect(hi).toBeCloseTo(1.49, 9)
  })

  it('n=2, ±1: bootstrap ortalamaları {-1, 0, 1}; %95 aralığı [-1, 1]', () => {
    const st = reportStats([sig({ entry: 100, sl: 99, rGross: 1, rNet: 1 }), sig({ entry: 100, sl: 99, rGross: -1, rNet: -1 })])
    expect(st.ci95).toEqual([-1, 1])
    expect(st.breakEvenFeePct).toBeNull() // brüt ortalama 0
  })

  it('n=1: ci95 yok, kazanç/kayıt tanımlı olanlar dolu', () => {
    const st = reportStats([sig({ entry: 100, sl: 99, rGross: 1, rNet: 0.5 })])
    expect(st).toEqual({
      n: 1, winRate: 1, avgWin: 0.5, avgLoss: null, expectancy: 0.5, totalNet: 0.5, totalNetWithoutBest: 0, ci95: null, breakEvenFeePct: 0.5,
    })
  })

  it('n=0: hepsi null', () => {
    expect(reportStats([])).toEqual({
      n: 0, winRate: null, avgWin: null, avgLoss: null, expectancy: null, totalNet: null, totalNetWithoutBest: null, ci95: null, breakEvenFeePct: null,
    })
  })

  it('yalnızca kayıplar: avgWin null, beklenti ortalama net R, başa baş yok', () => {
    const st = reportStats([sig({ entry: 100, sl: 99, rGross: -1, rNet: -1.1 }), sig({ entry: 100, sl: 99, rGross: 0, rNet: -0.1 })])
    expect(st.winRate).toBe(0)
    expect(st.avgWin).toBeNull()
    expect(st.avgLoss).toBeCloseTo(-0.6, 12)
    expect(st.expectancy).toBeCloseTo(-0.6, 12)
    expect(st.breakEvenFeePct).toBeNull()
  })
})

describe('reasonBreakdown', () => {
  /** Yalnızca reasonBreakdown'ın okuduğu alanlar. */
  const cand = (p: { sent?: boolean; primaryState?: string | null; reasons?: string[]; tp1Hit?: boolean; rGross: number | null; rNet: number | null }): Signal =>
    ({ sent: false, primaryState: null, reasons: [], tp1Hit: false, ...p }) as unknown as Signal

  const list = [
    cand({ sent: true, tp1Hit: true, rGross: 2, rNet: 1.9 }),
    cand({ sent: true, tp1Hit: false, rGross: -1, rNet: -1.1 }),
    cand({ sent: true, rGross: null, rNet: null }), // gönderildi ama çözülmemiş
    cand({ primaryState: 'low_score', tp1Hit: true, rGross: 1, rNet: 0.5 }),
    cand({ primaryState: 'low_score', tp1Hit: false, rGross: 0, rNet: -0.5 }),
    cand({ primaryState: 'no_target', rGross: null, rNet: null }),
    cand({ primaryState: 'no_target', rGross: null, rNet: null }),
    cand({ primaryState: 'no_target', rGross: null, rNet: null }),
    cand({ primaryState: null, reasons: ['cooldown'], tp1Hit: true, rGross: 3, rNet: 2.5 }), // primaryState yok: ilk neden
    cand({ primaryState: null, reasons: [], rGross: null, rNet: null }), // hiçbiri: bilinmiyor
  ]

  it('gruplar, sayılar ve ortalamalar elle hesaplanmış; sıra: gönderildi, n azalan, anahtar', () => {
    const rows = reasonBreakdown(list)
    expect(rows.map(r => [r.key, r.n, r.resolved])).toEqual([
      ['gönderildi', 3, 2],
      ['no_target', 3, 0],
      ['low_score', 2, 2],
      ['bilinmiyor', 1, 0],
      ['cooldown', 1, 1],
    ])
    const [sent, noTarget, low, , cooldown] = rows
    expect(sent!.tp1Rate).toBeCloseTo(0.5, 12)
    expect(sent!.avgGross).toBeCloseTo(0.5, 12)
    expect(sent!.avgNet).toBeCloseTo(0.4, 12)
    expect(low!.tp1Rate).toBeCloseTo(0.5, 12)
    expect(low!.avgGross).toBeCloseTo(0.5, 12)
    expect(low!.avgNet).toBeCloseTo(0, 12)
    expect(noTarget).toMatchObject({ tp1Rate: null, avgGross: null, avgNet: null, ci95: null })
    expect(cooldown!.tp1Rate).toBe(1)
    expect(cooldown!.ci95).toBeNull() // çözülen < 2
  })

  it('ci95: çözülen >= 2 ise reportStats ile aynı bootstrap; iki çağrıda eşit', () => {
    const a = reasonBreakdown(list)
    const b = reasonBreakdown(list)
    expect(a[0]!.ci95).toEqual(b[0]!.ci95)
    expect(a[0]!.ci95).toEqual(reportStats(list.slice(0, 2).map(s => ({ ...s, entry: 100, sl: 99 }) as Signal)).ci95)
    expect(a[2]!.ci95).toEqual([-0.5, 0.5]) // n=2: bootstrap ortalamaları {-0.5, 0, 0.5}
  })

  it('boş liste: boş satır listesi', () => {
    expect(reasonBreakdown([])).toEqual([])
  })
})

/** Giriş 100, SL 99 (risk 1), ücret %0,05: ücret 0,1 R; planlanan net R = tp1 − 100 − 0,1. */
const FEE = 0.05
const rc = (p: { tp1: number; sl?: number; tf?: string; sent?: boolean; reasons?: string[]; tp1Hit?: boolean; rGross: number | null; rNet: number | null }): Signal =>
  ({ tf: '1h', sent: false, reasons: [], tp1Hit: false, direction: 'long', entry: 100, sl: 99, ...p }) as unknown as Signal

describe('tfBreakdown', () => {
  const list = [
    rc({ tf: '15m', sent: true, tp1: 102, tp1Hit: true, rGross: 2, rNet: 1.9 }),
    rc({ tf: '15m', tp1: 102, rGross: -1, rNet: -1.1 }),
    rc({ tf: '15m', sent: true, tp1: 102, rGross: null, rNet: null }), // çözülmemiş: sayılmaz
    rc({ tf: '1h', sent: true, tp1: 101, tp1Hit: true, rGross: 1, rNet: 0.9 }),
    rc({ tf: '1h', tp1: 103, tp1Hit: true, rGross: 3, rNet: 2.9 }),
    rc({ tf: '1h', tp1: 101, rGross: -1, rNet: -1.1 }),
    rc({ tf: '1m', tp1: 100.5, tp1Hit: true, rGross: 0.5, rNet: 0.4 }),
    rc({ tf: '4h', tp1: 101, rGross: null, rNet: null }), // yalnızca çözülmemiş: satır yok
  ]

  it('TF sırası 1m → 4h; tümü ve gönderilen için elle hesaplanmış sayılar; çözülen adayı olmayan TF yok', () => {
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
    expect(m15!.all.ci95).toEqual([-1.1, 1.9]) // n=2: bootstrap ortalamaları {-1.1, 0.4, 1.9}
    expect(m15!.sent).toMatchObject({ n: 1, tp1Rate: 1, ci95: null })
    expect(m15!.sent.avgNet).toBeCloseTo(1.9, 12)
    expect(h1!.all.tp1Rate).toBeCloseTo(2 / 3, 12)
    expect(h1!.all.avgGross).toBeCloseTo(1, 12)
    expect(h1!.all.avgNet).toBeCloseTo(0.9, 12)
    expect(h1!.all.ci95).not.toBeNull()
    expect(h1!.sent.avgNet).toBeCloseTo(0.9, 12)
    expect(h1!.sent.avgGross).toBeCloseTo(1, 12)
  })

  it('boş liste: boş', () => {
    expect(tfBreakdown([])).toEqual([])
  })
})

describe('plannedRBreakdown', () => {
  // tp1 → planlanan net R: 100,5 → 0,4; 100,6 → 0,5; 101 → 0,9; 101,2 → 1,1; 101,6 → 1,5; 102 → 1,9; 102,5 → 2,4; 103,1 → 3,0; 104 → 3,9.
  const list = [
    rc({ tp1: 100.5, rGross: -1, rNet: -1.1 }),
    rc({ tp1: 100.6, tp1Hit: true, rGross: 0.6, rNet: 0.5 }), // alt sınır dahil: 0,5-1
    rc({ tp1: 101, sent: true, tp1Hit: true, rGross: 1, rNet: 0.9 }),
    rc({ tp1: 101.2, rGross: -1, rNet: -1.1 }),
    rc({ tp1: 101.6, tp1Hit: true, rGross: 1.6, rNet: 1.5 }), // 1,5-2
    rc({ tp1: 102, rGross: -1, rNet: -1.1 }),
    rc({ tp1: 102.5, sent: true, tp1Hit: true, rGross: 2.5, rNet: 2.4 }),
    rc({ tp1: 103.1, rGross: -1, rNet: -1.1 }), // kayan nokta: 2,9999999999999943 yine de >=3
    rc({ tp1: 104, tp1Hit: true, rGross: 4, rNet: 3.9 }),
    rc({ tp1: 105, rGross: null, rNet: null }), // çözülmemiş: sayılmaz
  ]

  it('altı aralık, sayılar ve ortalamalar elle hesaplanmış; sınır alt uçta dahil', () => {
    const rows = plannedRBreakdown(list, FEE)
    expect(rows.map(r => [r.label, r.n])).toEqual([['<0.5', 1], ['0.5-1', 2], ['1-1.5', 1], ['1.5-2', 2], ['2-3', 1], ['>=3', 2]])
    const [lt, b1, , b4, , b6] = rows
    expect(lt).toMatchObject({ tp1Rate: 0, ci95: null })
    expect(lt!.avgNet).toBeCloseTo(-1.1, 12)
    expect(b1!.tp1Rate).toBe(1)
    expect(b1!.avgGross).toBeCloseTo(0.8, 12)
    expect(b1!.avgNet).toBeCloseTo(0.7, 12)
    expect(b1!.ci95![0]).toBeCloseTo(0.5, 12) // n=2: ortalamalar {0,5; 0,7; 0,9}
    expect(b1!.ci95![1]).toBeCloseTo(0.9, 12)
    expect(b4!.tp1Rate).toBeCloseTo(0.5, 12)
    expect(b4!.avgGross).toBeCloseTo(0.3, 12)
    expect(b4!.avgNet).toBeCloseTo(0.2, 12)
    expect(b6!.tp1Rate).toBeCloseTo(0.5, 12)
    expect(b6!.avgGross).toBeCloseTo(1.5, 12)
    expect(b6!.avgNet).toBeCloseTo(1.4, 12)
  })

  it('ücret planlanan R\'yi düşürür; boş aralık da satır olur; riski 0 olan atlanır', () => {
    const free = plannedRBreakdown(list, 0) // ücretsiz: 100,5 → 0,5 (0,5-1), 101 → 1,0 (1-1,5), 102 → 2,0 (2-3)
    expect(free.map(r => r.n)).toEqual([0, 2, 2, 1, 2, 2])
    const rows = plannedRBreakdown([rc({ tp1: 101, rGross: 1, rNet: 0.9, sl: 100 })], FEE) // giriş = SL → sonsuz
    expect(rows.map(r => r.n)).toEqual([0, 0, 0, 0, 0, 0])
    expect(rows[0]).toEqual({ label: '<0.5', n: 0, tp1Rate: null, avgGross: null, avgNet: null, ci95: null })
  })
})

describe('minRSimulation', () => {
  const list = [
    rc({ tp1: 100.5, sent: true, rGross: -1, rNet: -1.1 }), // 0,4: hiçbir eşiği geçmez
    rc({ tp1: 101, reasons: ['filtered'], tp1Hit: true, rGross: 1, rNet: 0.9 }), // 0,9
    rc({ tp1: 101.1, reasons: ['dedup'], tp1Hit: true, rGross: 1.1, rNet: 1.0 }), // 1,0: kayan nokta payıyla eşiğe dahil
    rc({ tp1: 101.3, reasons: ['conflict'], tp1Hit: true, rGross: 1.3, rNet: 1.2 }), // 1,2
    rc({ tp1: 102.5, reasons: ['filtered', 'dedup'], rGross: -1, rNet: -1.1 }), // 2,4
    rc({ tp1: 104, reasons: ['low_score'], tp1Hit: true, rGross: 4, rNet: 3.9 }), // dışlanır
    rc({ tp1: 104, reasons: ['filtered', 'low_score'], tp1Hit: true, rGross: 4, rNet: 3.9 }), // dışlanır
    rc({ tp1: 104, reasons: ['sl_too_wide'], tp1Hit: true, rGross: 4, rNet: 3.9 }), // dışlanır
    rc({ tp1: 100, reasons: ['no_target'], rGross: null, rNet: null }),
    rc({ tp1: 104, reasons: ['data_gap'], tp1Hit: true, rGross: 4, rNet: 3.9 }), // dışlanır
    rc({ tp1: 104, reasons: ['filtered'], rGross: null, rNet: null }), // çözülmemiş
  ]

  it('varsayılan eşikler 0,5 / 1 / 1,5; elle hesaplanmış n, gün başına, TP1 %, brüt/net R', () => {
    const rows = minRSimulation(list, FEE, 2)
    expect(rows.map(r => [r.minR, r.n, r.perDay])).toEqual([[0.5, 4, 2], [1, 3, 1.5], [1.5, 1, 0.5]])
    const [a, b, c] = rows
    expect(a!.tp1Rate).toBeCloseTo(0.75, 12) // 0,9 / 1,0 / 1,2 / 2,4 → üç kazanan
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

  it('özel eşik ve boş sonuç', () => {
    expect(minRSimulation(list, FEE, 2, [2]).map(r => [r.minR, r.n])).toEqual([[2, 1]])
    expect(minRSimulation(list, FEE, 2, [5])).toEqual([{ minR: 5, perDay: 0, n: 0, tp1Rate: null, avgGross: null, avgNet: null, ci95: null }])
    expect(minRSimulation([], FEE, 2).map(r => r.n)).toEqual([0, 0, 0])
  })
})

describe('replayWindow', () => {
  const D0 = Date.UTC(2026, 0, 1)
  const END = D0 + 10 * DAY
  const w = { lasts: [END - MIN, END], firsts: [D0, D0 + DAY] }

  it('endDaysAgo 0: bitiş en erken son mumun kapanışı', () => {
    expect(replayWindow({ ...w, days: 3, endDaysAgo: 0 })).toEqual({ fromTs: END - 3 * DAY, toTs: END, coveredDays: 3 })
  })

  it('endDaysAgo > 0 (ondalık dahil): pencere o kadar geri kayar', () => {
    expect(replayWindow({ ...w, days: 3, endDaysAgo: 2 })).toEqual({ fromTs: END - 5 * DAY, toTs: END - 2 * DAY, coveredDays: 3 })
    expect(replayWindow({ ...w, days: 1, endDaysAgo: 0.5 })).toEqual({ fromTs: END - 1.5 * DAY, toTs: END - 0.5 * DAY, coveredDays: 1 })
  })

  it('kaynak yetmezse başlangıç en geç ortak ilk mum; kapsanan gün azalır', () => {
    expect(replayWindow({ ...w, days: 100, endDaysAgo: 2 })).toEqual({ fromTs: D0 + DAY, toTs: END - 2 * DAY, coveredDays: 7 })
  })

  it('bitiş ilk mumdan önce/eşitse hata', () => {
    expect(() => replayWindow({ ...w, days: 3, endDaysAgo: 9 })).toThrow('pencere boş')
    expect(() => replayWindow({ ...w, days: 3, endDaysAgo: 9.5 })).toThrow('pencere boş')
  })
})

describe('deneme günlüğü', () => {
  const entry = (paramHash: string): TrialEntry => ({
    runAt: '2026-12-05T10:00:00.000Z', fromTs: 1, toTs: 2, days: 14, endDaysAgo: 30, commit: 'abc1234', dirty: false,
    paramHash, sent: 5, resolved: 4, avgNet: 0.25, ci95: [-0.5, 0.9], breakEvenFeePct: 0.04, overrides: null, controlShift: 0.01,
  })

  it('klasörü açar, satır ekler; aynı paramHash ve toplam satırı sayar', () => {
    const dir = mkdtempSync(join(tmpdir(), 'replay-trials-'))
    dirs.push(dir)
    const path = join(dir, 'alt', 'trials.jsonl')
    expect(appendTrial(path, entry('aaa'))).toEqual({ sameParams: 1, total: 1 })
    expect(appendTrial(path, entry('bbb'))).toEqual({ sameParams: 1, total: 2 })
    writeFileSync(path, `${readFileSync(path, 'utf8')}bozuk satır\n`)
    expect(appendTrial(path, entry('aaa'))).toEqual({ sameParams: 2, total: 4 })
    const lines = readFileSync(path, 'utf8').trim().split('\n')
    expect(JSON.parse(lines[0]!)).toEqual(entry('aaa'))
  })

  it('paramHashOf: 12 hex, sıradan bağımsız, içerikten bağımlı', () => {
    expect(paramHashOf(['{"a":1}', '{"b":2}'])).toMatch(/^[0-9a-f]{12}$/)
    expect(paramHashOf(['{"a":1}', '{"b":2}'])).toBe(paramHashOf(['{"b":2}', '{"a":1}']))
    expect(paramHashOf(['{"a":1}'])).not.toBe(paramHashOf(['{"a":2}']))
  })
})
