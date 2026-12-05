// Kullanım: npm run replay:signals -- --days 14 [--warm-days 400] [--end-days-ago 0] [--set bufferAtr=0.5,minSlAtr=0.4] [--all]
// DB_PATH kaynağını SALT OKUNUR açar; geçmiş 1m mumları sırayla gerçek seviye/sinyal/sonuç motorlarından
// geçirir (ayrı bellek DB'sinde, Telegram yok) ve üretilecek sinyalleri ve sonuçlarını listeler.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { Bus } from '../src/server/bus.ts'
import { firstCandleTs, getCandles, lastCandleTs, upsertCandles } from '../src/server/db/candles.ts'
import { fillHourlyGaps } from '../src/server/db/candles1h.ts'
import { openDb } from '../src/server/db/db.ts'
import { kvGet, kvSet } from '../src/server/db/kv.ts'
import { listSignals } from '../src/server/db/signals.ts'
import { OkxRest, fetchInstrument } from '../src/server/feeds/okx/rest.ts'
import { deepCheckedKey } from '../src/server/levels/deep.ts'
import { LevelEngine } from '../src/server/levels/engine.ts'
import { SignalEngine } from '../src/server/signals/engine.ts'
import { OutcomeTracker } from '../src/server/signals/outcome.ts'
import { DEFAULT_SIGNAL_SETTINGS, currentParamVersion, loadSignalSettings } from '../src/server/signals/settings.ts'
import type { SignalSettings } from '../src/server/signals/settings.ts'
import { DAY, HOUR, MIN } from '../src/shared/time.ts'
import type { Candle, InstrumentInfo } from '../src/shared/types.ts'
import type { Signal } from '../src/shared/signals.ts'

export interface ReplayOptions {
  /** Salt okunur kullanılır; asla yazılmaz. */
  sourceDb: DatabaseSync
  symbols: InstrumentInfo[]
  /** Yeniden oynatılacak [fromTs, toTs) aralığı (dakikaya hizalı). */
  fromTs: number
  toTs: number
  /** fromTs'den önceki bu kadar günün geçmişi ısınma için kopyalanır. */
  warmDays: number
  /** Yalnızca TP1 ile SL'nin aynı 1m mumda olduğu dakikalarda 1 sn mumları için; yoksa o dakikalar 'ambiguous'. */
  rest?: OkxRest
  /** Kaynaktaki `signalSettings` üzerine yalnızca geçici DB'de yazılır (ayar denemesi); kaynak değişmez. */
  signalOverrides?: Partial<SignalSettings>
}

const WARM_CHUNK_MS = 30 * DAY

/**
 * Replay'de levels:update yükü kimse tarafından okunmaz (SSE yok); recompute yalnızca bu yükü ve get() önbelleğini üretir
 * ve compute() yan etkisizdir (yalnızca okur). SignalEngine yalnızca settings(), trackerFor ve deepFor kullanır; bu
 * yüzden recompute'u atlamak sinyalleri değiştirmez. 'candle1m:stored' kancasındaki yan etkiler (ensureProfiles,
 * deep.onCandle, tracker.onStored) recompute'tan önce çalışır ve aynen sürer. Her mumda iki sembol için tüm seviyeleri
 * yeniden hesaplamak replay süresinin büyük kısmıydı.
 */
class ReplayLevelEngine extends LevelEngine {
  recompute(): void {}
}

const noRest = { get: async () => { throw new Error('REST istemcisi verilmedi') } } as unknown as OkxRest

/** Zaman serisi tablolarında zaman sütunu; satırlar [from, to) için kopyalanır (sorgular kapanışa kadar baktığı için ileri bakış yok). */
const SERIES: Array<[table: string, where: string]> = [
  ['oi', 'ts >= ? AND ts < ?'],
  ['funding', 'ts >= ? AND ts < ?'],
  ['liquidations', 'ts >= ? AND ts < ?'],
  ['gaps', 'to_ts > ? AND from_ts < ?'],
]

function copyRows(src: DatabaseSync, dst: DatabaseSync, table: string, where: string, args: SQLInputValue[]): number {
  const rows = src.prepare(`SELECT * FROM ${table}${where ? ` WHERE ${where}` : ''}`).all(...args)
  const first = rows[0]
  if (!first) return 0
  const cols = Object.keys(first)
  const stmt = dst.prepare(`INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
  dst.exec('BEGIN')
  try {
    for (const r of rows) stmt.run(...cols.map(c => r[c] as SQLInputValue))
    dst.exec('COMMIT')
  } catch (e) {
    dst.exec('ROLLBACK')
    throw e
  }
  return rows.length
}

/**
 * Kaynaktaki 1 sn günlük profilleri (session 'D', source '1s') kopyalar ve touched_at'i siler: kaynaktaki değer replay
 * zamanından sonrasını bilir; replay onu kendi mumlarından yeniden kurar (init'te ensureProfiles, sonra onStored).
 * Kaynakta source sütunu yoksa (Task 18 öncesi DB) hiçbir şey kopyalanmaz. Kopyalanan satır sayısını döner.
 */
export function copySecondsProfiles(src: DatabaseSync, dst: DatabaseSync): number {
  if (!src.prepare("SELECT 1 FROM pragma_table_info('profiles') WHERE name = 'source'").get()) return 0
  copyRows(src, dst, 'profiles', "session = 'D' AND source = '1s'", [])
  dst.prepare('UPDATE profiles SET touched_at = NULL').run()
  return (dst.prepare("SELECT COUNT(*) AS n FROM profiles WHERE source = '1s'").get() as { n: number }).n
}

/**
 * Kaynaktaki gerçek 1H mumlardan ts >= fromTs ve kapanışı (ts + HOUR) beforeTs'yi geçmeyenleri kopyalar; yalnızca kapanmış
 * saatler, ileri bakış yok. Kaynağın sentetik satırları kopyalanmaz: boşluktan sonraki mumun açılışını (henüz kapanmamış
 * olabilir) taşırlar. Boşluklar kopyadan sonra geçici DB'de o ana dek bilinen mumlardan doldurulur. Kaynakta candles_1h
 * tablosu yoksa (eski DB) hiçbir şey kopyalanmaz. Kopyalanan satır sayısını döner.
 */
export function copyHourlyCandles(src: DatabaseSync, dst: DatabaseSync, fromTs: number, beforeTs: number): number {
  if (!src.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'candles_1h'").get()) return 0
  const symbols = src.prepare('SELECT DISTINCT symbol FROM candles_1h').all() as unknown as Array<{ symbol: string }>
  let n = 0
  for (const { symbol } of symbols) {
    // Sembol başına kopyalanır ve yalnızca yeni satırların bıraktığı boşluk doldurulur: önceki çağrılardan kalan her boşluk
    // o çağrıda zaten dolmuştu; yeni boşluk ya dst'nin son satırı ile yeni ilk satır arasında ya da yeni satırların içindedir.
    const prev = (dst.prepare('SELECT MAX(ts) AS ts FROM candles_1h WHERE symbol = ?').get(symbol) as { ts: number | null }).ts
    const copied = copyRows(src, dst, 'candles_1h', 'symbol = ? AND ts >= ? AND ts + ? <= ? AND synthetic = 0', [symbol, fromTs, HOUR, beforeTs])
    if (copied === 0) continue
    const ts = (dst.prepare('SELECT ts FROM candles_1h WHERE symbol = ? AND ts >= ? ORDER BY ts').all(symbol, prev ?? 0) as unknown as Array<{ ts: number }>).map(r => r.ts)
    if (ts.some((t, i) => i > 0 && t - ts[i - 1]! > HOUR)) fillHourlyGaps(dst, symbol)
    n += copied
  }
  return n
}

/**
 * Kaynaktan ham veriyi kopyalar: ısınma mumları, oi/funding/likidasyon/boşluk satırları, ayarlar ve manuel seviyeler.
 * Profillerden yalnızca kayıtlı 1 sn günlük profiller kopyalanır (canlıyla aynı değerler; touched_at silinir, bkz.
 * copySecondsProfiles); kalanını canlı açılıştaki gibi LevelEngine.init() geçici DB'deki mumlardan 1m ile kurar.
 * İleri bakış yok: sinyal yolu yalnızca ts'den önce bitmiş oturumları (npocLevelsAt) ve biten günün VA'sını okur;
 * gelecekteki günlerin satırları yalnızca levels:update yüküne (npocLevels) girebilirdi; replay o yükü hiç hesaplamaz
 * (ReplayLevelEngine) ve yük sinyal üretmezdi zaten.
 * Bilinen fark: canlıda gün kapanışından ~6 dk sonrasına kadar 1m profil kullanılır; replay 1 sn'yi kapanıştan itibaren kullanır.
 * Derin seviyeler (1H): profil ve uçlar kopyalanmaz, geçici DB'deki 1H mumlardan LevelEngine kurar. Başta yalnızca fromTs'den
 * önce kapanmış saatler kopyalanır; replay saati her yeni saate geçtiğinde (canlı HourlySync gibi) o ana dek kapanmış saatler
 * eklenip derin seviyeler yeniden kurulur: pencere içinde kapanan ay/yıllar kurulur, gelecek hiç görünmez. Kaynağın
 * "denetlendi" işareti (deepCheckedKey) gelecekten haber taşıdığı için silinir; dokunuşlar geçici DB'deki 1H+1m mumlardan gelir.
 * Replay mumları geçici DB'ye tek tek yazılır; böylece "bu andan sonraki mum" sorguları hiç görünmez.
 */
export async function replaySignals(o: ReplayOptions): Promise<{ signals: Signal[]; profiles1s: number; paramSettings: string[] }> {
  const db = openDb(':memory:')
  try {
    const warmFrom = o.fromTs - o.warmDays * DAY
    for (const { instId } of o.symbols) {
      for (let t = warmFrom; t < o.fromTs; t += WARM_CHUNK_MS) {
        upsertCandles(db, instId, getCandles(o.sourceDb, instId, t, Math.min(t + WARM_CHUNK_MS, o.fromTs)))
      }
    }
    copyRows(o.sourceDb, db, 'settings', '', [])
    if (o.signalOverrides) kvSet(db, 'signalSettings', { ...kvGet<Partial<SignalSettings>>(db, 'signalSettings'), ...o.signalOverrides })
    for (const { instId } of o.symbols) db.prepare('DELETE FROM settings WHERE key = ?').run(deepCheckedKey(instId))
    copyRows(o.sourceDb, db, 'levels_manual', 'created_at < ?', [o.toTs]) // pencere sonundan sonra eklenenler ileri bakış olur
    for (const [table, where] of SERIES) copyRows(o.sourceDb, db, table, where, [warmFrom, o.toTs])
    const profiles1s = copySecondsProfiles(o.sourceDb, db) // levels.init()'ten önce: ensureProfiles bu satırları ezmez
    let hourlyCopied = o.fromTs - (o.fromTs % HOUR) // 1H mumlar bu saat başına kadar kopyalı (fromTs saat ortasındaysa içinde bulunulan saat hariç)
    copyHourlyCandles(o.sourceDb, db, 0, o.fromTs)

    let now = o.fromTs
    const bus = new Bus()
    const levels = new ReplayLevelEngine({ db, bus, instruments: o.symbols, now: () => now })
    const engine = new SignalEngine({ db, bus, instruments: o.symbols, levels, now: () => now })
    const outcome = new OutcomeTracker({ db, bus, rest: o.rest ?? noRest })
    levels.init() // canlı açılışla aynı: profiller + ilk seviye hesabı
    levels.start() // seviye motoru sinyal motorundan önce dinler
    engine.warmUp()
    engine.start()

    const feed: Array<{ symbol: string; candle: Candle }> = []
    for (const { instId } of o.symbols) {
      for (const candle of getCandles(o.sourceDb, instId, o.fromTs, o.toTs)) feed.push({ symbol: instId, candle })
    }
    feed.sort((a, b) => a.candle.ts - b.candle.ts) // kararlı: aynı dakikada sembol sırası korunur

    for (let i = 0; i < feed.length;) {
      const ts = feed[i]!.candle.ts
      now = ts + MIN // motor "kapanıştan 60 sn içinde işlendi" kontrolünü geçsin
      const hourStart = ts - (ts % HOUR)
      if (hourStart > hourlyCopied) { // yeni saat: kapanan saatler gelir (mum boşluğu olsa da atlanmaz), derin seviyeler yeniden kurulur
        copyHourlyCandles(o.sourceDb, db, hourlyCopied, hourStart)
        hourlyCopied = hourStart
        for (const { instId } of o.symbols) levels.refreshDeep(instId)
      }
      for (; i < feed.length && feed[i]!.candle.ts === ts; i++) {
        const { symbol, candle } = feed[i]!
        upsertCandles(db, symbol, [candle])
        bus.emit('candle1m:stored', { symbol, candle, live: true })
      }
    }
    engine.stop()
    levels.stop()
    // Sonuçlar yalnızca mumlardan türetilir ve sinyal kararları sonuç durumuna bakmaz (tekrar kuralı yalnızca `sent`
    // satırlarını okur): her dakika çözmek yerine tüm mumlar yazıldıktan sonra tek geçişte çözülür (aynı sonuç, çok daha hızlı).
    await outcome.resolveAll()
    // Geçici DB yalnızca replay sırasında açılan ayar sürümlerini içerir (kaynaktan param_versions kopyalanmaz). Hiç aday
    // çıkmasa da etkin ayarlar bir kez yazılır: deneme kaydındaki paramHash ayarları her zaman yansıtsın.
    currentParamVersion(db, levels.settings(), loadSignalSettings(db), now)
    const paramSettings = (db.prepare('SELECT settings FROM param_versions').all() as Array<{ settings: string }>).map(r => r.settings)
    return { signals: listSignals(db, { limit: 1_000_000 }).reverse(), profiles1s, paramSettings }
  } finally {
    db.close()
  }
}

// ---- Komut satırı ----

const TR_OFFSET = 3 * HOUR
const tr = (ts: number) => new Date(ts + TR_OFFSET).toISOString().slice(0, 16).replace('T', ' ')
const counts = (xs: string[]) => {
  const m = new Map<string, number>()
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1)
  return [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}=${n}`).join('  ') || '-'
}
const avg = (xs: number[]) => (xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(3) : '-')

const NUMERIC_SIGNAL_KEYS = Object.entries(DEFAULT_SIGNAL_SETTINGS).filter(([, v]) => typeof v === 'number').map(([k]) => k)

/** `--set` değeri: virgülle ayrılmış anahtar=sayı çiftleri; yalnızca sayısal sinyal ayarları (zaman dilimi listeleri değil). */
export function parseSetArg(raw: string): Partial<SignalSettings> {
  const out: Record<string, number> = {}
  for (const part of raw.split(',')) {
    const p = part.trim()
    if (p === '') throw new Error(`--set: boş parça var (biçim: anahtar=değer,anahtar=değer): "${raw}"`)
    const eq = p.indexOf('=')
    const key = (eq < 0 ? p : p.slice(0, eq)).trim()
    const val = eq < 0 ? '' : p.slice(eq + 1).trim()
    if (eq < 0) throw new Error(`--set: "${p}" anahtar=değer biçiminde olmalı`)
    if (!NUMERIC_SIGNAL_KEYS.includes(key)) throw new Error(`--set: bilinmeyen ya da sayısal olmayan ayar "${key}" (geçerli: ${NUMERIC_SIGNAL_KEYS.join(', ')})`)
    if (Object.hasOwn(out, key)) throw new Error(`--set: "${key}" birden fazla kez verildi`)
    const v = val === '' ? NaN : Number(val)
    if (!Number.isFinite(v)) throw new Error(`--set: "${key}" için değer sonlu bir sayı olmalı: "${val}"`)
    out[key] = v
  }
  return out as Partial<SignalSettings>
}

/** `--set` bayrağının değeri; verilmemişse undefined. Bayrak yalnızca bir kez verilebilir. */
function setArg(args: string[]): Partial<SignalSettings> | undefined {
  const i = args.indexOf('--set')
  if (i < 0) return undefined
  if (args.indexOf('--set', i + 1) >= 0) throw new Error('--set yalnızca bir kez verilebilir (birden çok ayarı virgülle ayır)')
  const raw = args[i + 1]
  if (raw === undefined) throw new Error('--set bir değer ister (örn. --set bufferAtr=0.5,minSlAtr=0.4)')
  return parseSetArg(raw)
}

/** `allowZero` yalnızca 0'ın anlamlı olduğu bayraklar için (--end-days-ago); diğerleri pozitif ister. */
function numArg(args: string[], name: string, fallback: number, allowZero = false): number {
  const i = args.indexOf(name)
  if (i < 0) return fallback
  const raw = args[i + 1]
  const v = raw === undefined || raw.trim() === '' ? NaN : Number(raw)
  if (!Number.isFinite(v) || (allowZero ? v < 0 : v <= 0)) throw new Error(`${name} ${allowZero ? 'negatif olmayan' : 'pozitif'} bir sayı olmalı`)
  return v
}

/**
 * Yeniden oynatılacak pencere: toTs = en erken son mumun kapanışı − endDaysAgo gün (dakikaya aşağı hizalı),
 * fromTs = toTs − days, en geç ortak ilk mumdan. Son endDaysAgo gün dışarıda kalır (ayar denemesi için "kör" son dilim).
 */
export function replayWindow(o: { lasts: number[]; firsts: number[]; days: number; endDaysAgo: number }): { fromTs: number; toTs: number; coveredDays: number } {
  const rawTo = Math.min(...o.lasts) + MIN - o.endDaysAgo * DAY
  const toTs = Math.floor(rawTo / MIN) * MIN
  const fromTs = Math.max(toTs - o.days * DAY, Math.max(...o.firsts))
  if (toTs <= fromTs) throw new Error(`pencere boş: bitiş ${tr(toTs)} TSİ ilk ortak mumdan (${tr(fromTs)}) önce; --end-days-ago değerini küçült`)
  return { fromTs, toTs, coveredDays: (toTs - fromTs) / DAY }
}

export interface ReportStats {
  n: number
  winRate: number | null
  avgWin: number | null
  avgLoss: number | null
  expectancy: number | null
  totalNet: number | null
  totalNetWithoutBest: number | null
  ci95: [number, number] | null
  breakEvenFeePct: number | null
}

const BOOT_RESAMPLES = 2000

/** Küçük, tohumlu PRNG: aynı girdi her zaman aynı güven aralığını verir. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length

/** Net R ortalaması için %95 bootstrap aralığı (2000 yeniden örnekleme, yüzdelik 2,5 / 97,5). */
function bootstrapCi95(xs: number[]): [number, number] {
  const rnd = mulberry32(1)
  const means: number[] = []
  for (let b = 0; b < BOOT_RESAMPLES; b++) {
    let sum = 0
    for (let k = 0; k < xs.length; k++) sum += xs[Math.floor(rnd() * xs.length)]!
    means.push(sum / xs.length)
  }
  means.sort((a, b) => a - b)
  return [means[Math.floor(0.025 * BOOT_RESAMPLES)]!, means[Math.ceil(0.975 * BOOT_RESAMPLES) - 1]!]
}

/**
 * Sonucun ne kadar sağlam olduğunu gösteren istatistikler; "ortalama R" satırıyla aynı küme: gönderilmiş ve
 * rNet'i çözülmüş sinyaller. breakEvenFeePct: işlem başına tek yön ücret % değeri f için ortalama(rGross − 2·f/100·giriş/|giriş−SL|) = 0.
 */
export function reportStats(signals: Signal[]): ReportStats {
  const set = signals.filter(s => s.sent && s.rNet !== null)
  const n = set.length
  if (n === 0) return { n, winRate: null, avgWin: null, avgLoss: null, expectancy: null, totalNet: null, totalNetWithoutBest: null, ci95: null, breakEvenFeePct: null }
  const nets = set.map(s => s.rNet!)
  const wins = nets.filter(r => r > 0)
  const losses = nets.filter(r => r <= 0)
  const winRate = wins.length / n
  const avgWin = wins.length ? mean(wins) : null
  const avgLoss = losses.length ? mean(losses) : null
  const totalNet = nets.reduce((a, b) => a + b, 0)
  const grossMean = mean(set.map(s => s.rGross!))
  const feeUnit = mean(set.map(s => (2 * s.entry) / (100 * Math.abs(s.entry - s.sl)))) // %1 ücretin R maliyeti
  return {
    n, winRate, avgWin, avgLoss,
    expectancy: winRate * (avgWin ?? 0) + (1 - winRate) * (avgLoss ?? 0),
    totalNet,
    totalNetWithoutBest: totalNet - Math.max(...nets),
    ci95: n < 2 ? null : bootstrapCi95(nets),
    breakEvenFeePct: grossMean > 0 && Number.isFinite(feeUnit) && feeUnit > 0 ? grossMean / feeUnit : null,
  }
}

export interface ReasonRow {
  key: string
  n: number
  resolved: number
  tp1Rate: number | null
  avgGross: number | null
  avgNet: number | null
  ci95: [number, number] | null
}

/**
 * Tüm adayları (gönderilen ve gönderilmeyen) elenme nedenine göre gruplar; her aday bir kez, ilk nedeniyle sayılır.
 * Anahtar: gönderilenler 'gönderildi', diğerleri primaryState ?? reasons[0] ?? 'bilinmiyor'. Sıra: 'gönderildi' önce, sonra n azalan, eşitlikte anahtar.
 * Çözülen = rNet'i dolu olanlar; no_target / data_gap adayları hiç çözülmez.
 */
export function reasonBreakdown(signals: Signal[]): ReasonRow[] {
  const groups = new Map<string, Signal[]>()
  for (const s of signals) {
    const key = s.sent ? 'gönderildi' : (s.primaryState ?? s.reasons[0] ?? 'bilinmiyor')
    const g = groups.get(key)
    if (g) g.push(s)
    else groups.set(key, [s])
  }
  const rows: ReasonRow[] = [...groups].map(([key, g]) => {
    const res = g.filter(s => s.rNet !== null)
    const nets = res.map(s => s.rNet!)
    return {
      key,
      n: g.length,
      resolved: res.length,
      tp1Rate: res.length ? res.filter(s => s.tp1Hit).length / res.length : null,
      avgGross: res.length ? mean(res.map(s => s.rGross!)) : null,
      avgNet: res.length ? mean(nets) : null,
      ci95: res.length < 2 ? null : bootstrapCi95(nets),
    }
  })
  const rank = (r: ReasonRow) => (r.key === 'gönderildi' ? 0 : 1)
  return rows.sort((a, b) => rank(a) - rank(b) || b.n - a.n || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

// ---- Deneme günlüğü ----

export const TRIALS_PATH_DEFAULT = 'data/logs/replay-trials.jsonl'

export interface TrialEntry {
  runAt: string
  fromTs: number
  toTs: number
  days: number
  endDaysAgo: number
  commit: string | null
  dirty: boolean | null
  paramHash: string
  sent: number
  resolved: number
  avgNet: number | null
  ci95: [number, number] | null
  breakEvenFeePct: number | null
  /** `--set` ile verilen ayar geçersiz kılmaları; yoksa null. */
  overrides: Partial<SignalSettings> | null
}

/** Kullanılan ayar sürümü JSON'larının (sıralı, '\n' ile birleşik) sha256'sının ilk 12 hex karakteri. */
export function paramHashOf(paramSettings: string[]): string {
  return createHash('sha256').update([...paramSettings].sort().join('\n')).digest('hex').slice(0, 12)
}

/** Günlüğe tek JSON satırı ekler (klasörü açar) ve ekleneni de sayarak aynı paramHash'li / toplam satır sayısını döner. */
export function appendTrial(path: string, entry: TrialEntry): { sameParams: number; total: number } {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(entry)}\n`)
  let sameParams = 0
  let total = 0
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue
    total++
    try {
      if ((JSON.parse(line) as { paramHash?: string }).paramHash === entry.paramHash) sameParams++
    } catch { /* bozuk satır yalnızca toplamda sayılır */ }
  }
  return { sameParams, total }
}

function gitOut(args: string[]): string | null {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

const f3 = (x: number | null) => (x === null ? '-' : x.toFixed(3).replace(/^-(0\.0+)$/, '$1')) // kayan nokta artığı '-0.000' basılmasın

export function printReport(signals: Signal[], all: boolean, days: number): void {
  const sent = signals.filter(s => s.sent)
  const unsent = signals.filter(s => !s.sent)
  console.log('\nzaman (TSİ)       sembol          tf   tetik     yön    giriş      SL         TP1        TP2        puan  gönderildi  durum      netR')
  for (const s of all ? signals : sent) {
    console.log([
      tr(s.ts), s.symbol.padEnd(15), s.tf.padEnd(4), s.trigger.padEnd(9), s.direction.padEnd(6),
      s.entry.toFixed(2).padEnd(10), s.sl.toFixed(2).padEnd(10), s.tp1.toFixed(2).padEnd(10), (s.tp2?.toFixed(2) ?? '-').padEnd(10),
      String(Math.round(s.score)).padEnd(5), (s.sent ? 'evet' : (s.primaryState ?? s.reasons[0] ?? '-')).padEnd(11),
      s.state.padEnd(10), s.rNet === null ? '-' : s.rNet.toFixed(2),
    ].join(' '))
  }
  const resolved = sent.filter(s => s.rNet !== null)
  console.log(`\nadaylar: ${signals.length}  gönderilen: ${sent.length}  gönderilmeyen: ${unsent.length}  (gönderilen/gün: ${(sent.length / days).toFixed(2)})`)
  console.log(`gönderilmeyen nedenleri: ${counts(unsent.map(s => s.primaryState ?? s.reasons[0] ?? 'bilinmiyor'))}`)
  console.log(`gönderilen durum dağılımı: ${counts(sent.map(s => s.state))}`)
  console.log(`tüm adayların durum dağılımı: ${counts(signals.map(s => s.state))}`)
  console.log(`gönderilen tetik dağılımı: ${counts(sent.map(s => `${s.tf}/${s.trigger}`))}`)
  console.log(`ortalama R (gönderilen, çözülmüş ${resolved.length}): brüt ${avg(resolved.map(s => s.rGross!))}  net ${avg(resolved.map(s => s.rNet!))}`)
  const st = reportStats(signals)
  console.log(`isabet oranı: ${st.winRate === null ? '-' : `%${(st.winRate * 100).toFixed(1)}`}  ort. kazanç: ${f3(st.avgWin)}R  ort. kayıp: ${f3(st.avgLoss)}R  beklenti: ${f3(st.expectancy)}R`)
  console.log(`toplam net R: ${f3(st.totalNet)}  en iyi işlem hariç: ${f3(st.totalNetWithoutBest)}`)
  console.log(`ortalama net R %95 güven aralığı (bootstrap): ${st.ci95 ? `[${st.ci95[0].toFixed(3)}, ${st.ci95[1].toFixed(3)}]` : 'yok (n < 2)'}`)
  console.log(`başa baş ücret (işlem başına tek yön): ${st.breakEvenFeePct === null ? 'yok (brüt ortalama ≤ 0 ya da riski 0 olan sinyal var)' : `%${st.breakEvenFeePct.toFixed(4)}`}`)
  console.log('\nelenme nedenine göre sonuçlar (tüm adaylar; her aday bir kez, ilk nedeniyle)')
  const header = ['neden', 'aday', 'çözülen', 'TP1 %', 'ort. brüt R', 'ort. net R', 'net %95 aralık']
  const body = reasonBreakdown(signals).map(r => [
    r.key, String(r.n), String(r.resolved), r.tp1Rate === null ? '-' : (r.tp1Rate * 100).toFixed(1),
    f3(r.avgGross), f3(r.avgNet), r.ci95 ? `[${r.ci95[0].toFixed(3)}, ${r.ci95[1].toFixed(3)}]` : '-',
  ])
  const widths = header.map((h, i) => Math.max(h.length, ...body.map(row => row[i]!.length)))
  const line = (cells: string[]) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join('  ')
  console.log(line(header))
  for (const row of body) console.log(line(row))
  console.log('not: no_target ve data_gap adayları hiç çözülmez (çözülemez); çözülen sütunu 0 görünür.')
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const days = numArg(args, '--days', 14)
  const warmDays = numArg(args, '--warm-days', 400) // nPOC en çok 365 gün geriye bakar
  const endDaysAgo = numArg(args, '--end-days-ago', 0, true) // son N gün dışarıda kalır (ayar denemeleri için)
  const overrides = setArg(args)
  const dbPath = process.env.DB_PATH ?? 'data/radar.db'
  const sourceDb = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rest = new OkxRest()
    const cached = kvGet<InstrumentInfo[]>(sourceDb, 'instruments') ?? []
    const symbols: InstrumentInfo[] = []
    for (const id of ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']) {
      symbols.push(cached.find(i => i.instId === id) ?? await fetchInstrument(rest, id))
    }
    const lasts = symbols.map(s => lastCandleTs(sourceDb, s.instId))
    const firsts = symbols.map(s => firstCandleTs(sourceDb, s.instId))
    if (lasts.includes(null) || firsts.includes(null)) throw new Error('kaynakta 1m mum yok')
    const { fromTs, toTs, coveredDays } = replayWindow({ lasts: lasts as number[], firsts: firsts as number[], days, endDaysAgo })
    if (coveredDays < days) console.log(`uyarı: ${days} gün istendi, kaynakta ${coveredDays.toFixed(1)} gün var`)
    console.log(`kaynak: ${dbPath} (salt okunur)  aralık: ${tr(fromTs)} → ${tr(toTs)} TSİ  ısınma: ${warmDays} gün${endDaysAgo > 0 ? `  son ${endDaysAgo} gün hariç` : ''}${overrides ? `  ayar: ${Object.entries(overrides).map(([k, v]) => `${k}=${v}`).join(' ')}` : ''}`)

    const t0 = Date.now()
    const { signals, profiles1s, paramSettings } = await replaySignals({ sourceDb, symbols, fromTs, toTs, warmDays, rest, signalOverrides: overrides })
    console.log(`tekrar oynatma ${((Date.now() - t0) / 1000).toFixed(1)} sn sürdü`)
    console.log(`1 sn profil: ${profiles1s} gün (kalanı 1m)`)
    printReport(signals, args.includes('--all'), coveredDays)

    const st = reportStats(signals)
    const status = gitOut(['status', '--porcelain'])
    const entry: TrialEntry = {
      runAt: new Date().toISOString(), fromTs, toTs, days, endDaysAgo,
      commit: gitOut(['rev-parse', '--short', 'HEAD']), dirty: status === null ? null : status !== '',
      paramHash: paramHashOf(paramSettings), sent: signals.filter(s => s.sent).length, resolved: st.n,
      avgNet: st.n ? st.totalNet! / st.n : null, ci95: st.ci95, breakEvenFeePct: st.breakEvenFeePct,
      overrides: overrides ?? null,
    }
    const { sameParams, total } = appendTrial(process.env.REPLAY_TRIALS_PATH ?? TRIALS_PATH_DEFAULT, entry)
    console.log(`deneme: bu ayarlarla ${sameParams}. çalıştırma, kayıtta toplam ${total}`)
  } finally {
    sourceDb.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
