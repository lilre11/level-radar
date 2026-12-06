// Kullanım: node scripts/research/fetch-flow.ts [run|report] [--max-minutes N]
// Binance USD-M vadeli (BTCUSDT, ETHUSDT) ücretsiz akış verisi → data/research/flow.db (git dışı). Kaynak: data.binance.vision (ücretsiz, anahtarsız).
//  - binance_1m: 1m mumlar, 2020-01 .. son yayımlanmış gün. Geçmiş aylar aylık dosyadan, içinde bulunulan ay (ve henüz aylık dosyası çıkmamış son ay) günlük dosyadan.
//    Sütunlar: ts(open_time), o,h,l,c, vol(taban hacim), close_time, quote_vol, trades, taker_buy_vol, taker_buy_quote_vol ("ignore" atılır). Eski dosyalarda başlık yok, yenilerde var.
//  - binance_oi_5m: günlük "metrics" dosyaları, 2020-09-01 .. dün: açık faiz + oran serileri, 5 dakikalık adım (UTC). Satırlar tekrarlanabilir → tekilleştirilir.
//  - Tekrar çalıştırılabilir: INSERT OR IGNORE + flow_files tablosu (işlenmiş dosyalar atlanır). 404 raporlanır, hata değildir (eski ise kaydedilip tekrar denenmez).
//  - --max-minutes N: N dakikalık bütçeden sonra yeni dosya almaz, düzgünce durur; "COMPLETE"/"INCOMPLETE" yazar (tek komut çağrısı sınırı için).
//  - Rapor: sembol × yıl kapsama/boşluk (iki tablo) + Binance 1m kapanışı ile OKX 1m kapanışı arasında göreli fark (tanı; yalnızca 2026 öncesi).
// Mühür: veri ts >= 2026-01-01 satırlarını da içerir (indirme tam olsun diye); okuma yalnızca data.ts loadBinance1m/loadOi5m ile, mühürlü.
// İndirilen dosyalar güvenilmez veridir: yalnızca bellekte ayrıştırılır, diske yazılmaz, hiçbir şey çalıştırılmaz.
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { downloadZip, readZipEntries } from './fetch-data.ts'
import { HOLDOUT_TS, loadBinance1m, loadMinute, type Bar } from './data.ts'

const BASE = 'https://data.binance.vision/data/futures/um'
const MINUTE = 60_000
const DAY = 86_400_000
const FIVE_MIN = 5 * MINUTE
const KLINE_START = Date.UTC(2020, 0, 1)
const OI_START = Date.UTC(2020, 8, 1)
const SYMBOLS = ['BTCUSDT', 'ETHUSDT']
const OKX_OF: Record<string, string> = { BTCUSDT: 'BTC-USDT-SWAP', ETHUSDT: 'ETH-USDT-SWAP' }
const CONCURRENCY = 4
const GAP_MS = 100 // tüm istekler arası en az 100 ms (≈10 istek/sn üst sınır)
const RECENT_MS = 5 * DAY // bu kadar yeni dönemin 404'ü "henüz yayımlanmadı" sayılır, kaydedilmez

const path = (rel: string) => fileURLToPath(new URL(`../../data/research/${rel}`, import.meta.url))
const iso = (ts: number) => new Date(ts).toISOString()
const pad = (n: number) => String(n).padStart(2, '0')
const ymd = (ts: number) => { const d = new Date(ts); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` }

// ---- DB ----
export function openFlowDb(file = path('flow.db')): DatabaseSync {
  mkdirSync(path(''), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS binance_1m (
      symbol TEXT NOT NULL, ts INTEGER NOT NULL, o REAL NOT NULL, h REAL NOT NULL, l REAL NOT NULL, c REAL NOT NULL,
      vol REAL NOT NULL, -- taban varlık (coin) hacmi
      close_time INTEGER NOT NULL, quote_vol REAL NOT NULL, trades INTEGER NOT NULL, taker_buy_vol REAL NOT NULL, taker_buy_quote_vol REAL NOT NULL,
      PRIMARY KEY (symbol, ts)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS binance_oi_5m (
      symbol TEXT NOT NULL, ts INTEGER NOT NULL, -- ts = dosyadaki create_time (UTC ms)
      sum_oi REAL, sum_oi_value REAL, count_toptrader_ls REAL, sum_toptrader_ls REAL, count_ls REAL, sum_taker_ls_vol REAL,
      PRIMARY KEY (symbol, ts)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS flow_files (key TEXT PRIMARY KEY, status TEXT NOT NULL, rows INTEGER NOT NULL, at TEXT NOT NULL) WITHOUT ROWID; -- status: ok | missing`)
  return db
}

// ---- Ayrıştırma ----
export interface KlineRow {
  ts: number; o: number; h: number; l: number; c: number; vol: number
  closeTime: number; quoteVol: number; trades: number; takerBuyVol: number; takerBuyQuoteVol: number
}

/** Binance kline CSV'si; başlık satırı varsa (ilk alan sayı değilse) atlanır. Sütun sırası: open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore. */
export function parseKlinesCsv(text: string): KlineRow[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '')
  const out: KlineRow[] = []
  for (let i = 0; i < lines.length; i++) {
    const f = lines[i].split(',')
    if (i === 0 && !Number.isFinite(Number(f[0]))) continue // başlık
    if (f.length < 11) throw new Error(`kline CSV: eksik sütun: ${lines[i].slice(0, 80)}`)
    const v = f.slice(0, 11).map(Number)
    if (v.some((x) => !Number.isFinite(x))) throw new Error(`kline CSV: sayı değil: ${lines[i].slice(0, 80)}`)
    out.push({ ts: v[0], o: v[1], h: v[2], l: v[3], c: v[4], vol: v[5], closeTime: v[6], quoteVol: v[7], trades: v[8], takerBuyVol: v[9], takerBuyQuoteVol: v[10] })
  }
  return out
}

export interface MetricRow {
  ts: number; sumOi: number | null; sumOiValue: number | null; countTopLs: number | null; sumTopLs: number | null; countLs: number | null; sumTakerLsVol: number | null
}

/** Binance metrics CSV'si (sütunlar başlık adından bulunur). create_time "YYYY-MM-DD HH:MM:SS" (UTC). Aynı ts tekrarlanırsa ilki kalır. Boş değer null. */
export function parseMetricsCsv(text: string): MetricRow[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '')
  if (lines.length === 0) return []
  const head = lines[0].split(',').map((s) => s.trim())
  const col = (name: string): number => {
    const i = head.indexOf(name)
    if (i < 0) throw new Error(`metrics CSV başlığı tanınmadı (${name} yok): ${lines[0].slice(0, 100)}`)
    return i
  }
  const ci = { t: col('create_time'), oi: col('sum_open_interest'), oiv: col('sum_open_interest_value'), tc: col('count_toptrader_long_short_ratio'),
    ts: col('sum_toptrader_long_short_ratio'), lc: col('count_long_short_ratio'), tv: col('sum_taker_long_short_vol_ratio') }
  const val = (f: string[], i: number): number | null => {
    const s = (f[i] ?? '').trim()
    if (s === '') return null
    const n = Number(s)
    return Number.isFinite(n) ? n : null
  }
  const seen = new Set<number>()
  const out: MetricRow[] = []
  for (const l of lines.slice(1)) {
    const f = l.split(',')
    const ts = Date.parse(`${(f[ci.t] ?? '').trim().replace(' ', 'T')}Z`)
    if (!Number.isFinite(ts)) throw new Error(`metrics CSV: create_time okunamadı: ${l.slice(0, 80)}`)
    if (seen.has(ts)) continue
    seen.add(ts)
    out.push({ ts, sumOi: val(f, ci.oi), sumOiValue: val(f, ci.oiv), countTopLs: val(f, ci.tc), sumTopLs: val(f, ci.ts), countLs: val(f, ci.lc), sumTakerLsVol: val(f, ci.tv) })
  }
  return out
}

// ---- Yazma ----
function insertKlines(db: DatabaseSync, sym: string, rows: KlineRow[]): number {
  const ins = db.prepare('INSERT OR IGNORE INTO binance_1m (symbol, ts, o, h, l, c, vol, close_time, quote_vol, trades, taker_buy_vol, taker_buy_quote_vol) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  let n = 0
  for (const r of rows) n += Number(ins.run(sym, r.ts, r.o, r.h, r.l, r.c, r.vol, r.closeTime, r.quoteVol, r.trades, r.takerBuyVol, r.takerBuyQuoteVol).changes)
  return n
}

function insertMetrics(db: DatabaseSync, sym: string, rows: MetricRow[]): number {
  const ins = db.prepare('INSERT OR IGNORE INTO binance_oi_5m (symbol, ts, sum_oi, sum_oi_value, count_toptrader_ls, sum_toptrader_ls, count_ls, sum_taker_ls_vol) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  let n = 0
  for (const r of rows) n += Number(ins.run(sym, r.ts, r.sumOi, r.sumOiValue, r.countTopLs, r.sumTopLs, r.countLs, r.sumTakerLsVol).changes)
  return n
}

// ---- Görevler ----
interface Task {
  key: string; url: string; kind: 'kline' | 'metrics'; symbol: string
  endMs: number // dönemin bitişi: 404 bundan RECENT_MS eskiyse "eksik" olarak kaydedilir
  fallback?: Task[] // aylık dosya henüz yoksa günlük dosyalar
}

const klineDaily = (sym: string, day: number): Task => {
  const key = `${sym}-1m-${ymd(day)}`
  return { key: `kline/daily/${key}`, url: `${BASE}/daily/klines/${sym}/1m/${key}.zip`, kind: 'kline', symbol: sym, endMs: day + DAY }
}
const metricsDaily = (sym: string, day: number): Task => {
  const key = `${sym}-metrics-${ymd(day)}`
  return { key: `metrics/daily/${key}`, url: `${BASE}/daily/metrics/${sym}/${key}.zip`, kind: 'metrics', symbol: sym, endMs: day + DAY }
}

function buildTasks(now: number): Task[] {
  const today = Math.floor(now / DAY) * DAY // bugünün dosyası ertesi gün yayımlanır
  const d = new Date(now)
  const curMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
  const tasks: Task[] = []
  for (const sym of SYMBOLS) {
    for (let y = 2020, m = 0; Date.UTC(y, m, 1) < curMonth; m++) {
      if (m > 11) { m = 0; y++ }
      const m0 = Date.UTC(y, m, 1), m1 = Date.UTC(y, m + 1, 1)
      const tag = `${sym}-1m-${y}-${pad(m + 1)}`
      const fallback: Task[] = []
      if (m1 > curMonth - 62 * DAY) for (let t = m0; t < m1; t += DAY) fallback.push(klineDaily(sym, t)) // son 2 ay: aylık dosya gecikebilir
      tasks.push({ key: `kline/monthly/${tag}`, url: `${BASE}/monthly/klines/${sym}/1m/${tag}.zip`, kind: 'kline', symbol: sym, endMs: m1, fallback })
    }
    for (let t = curMonth; t < today; t += DAY) tasks.push(klineDaily(sym, t))
    for (let t = OI_START; t < today; t += DAY) tasks.push(metricsDaily(sym, t))
  }
  return tasks
}

interface Stats { ok: number; missing: number; failed: number; rows: number; failedKeys: string[] }

/** Tek dosyayı işler (indir → ayrıştır → tek işlemde yaz). Bellekte kalır; await yalnızca indirmede, yazma eşzamanlı. */
async function runTask(db: DatabaseSync, t: Task, st: Stats, now: number): Promise<void> {
  let zip: Buffer | null
  try {
    zip = await downloadZip(t.url, null, 'binance-vision', GAP_MS)
  } catch (e) {
    st.failed++; st.failedKeys.push(t.key)
    console.log(`HATA ${t.key}: ${(e as Error).message.slice(0, 120)}`)
    return
  }
  const at = new Date().toISOString()
  if (zip === null) {
    st.missing++
    if (t.endMs < now - RECENT_MS) db.prepare('INSERT OR REPLACE INTO flow_files VALUES (?, ?, ?, ?)').run(t.key, 'missing', 0, at)
    for (const f of t.fallback ?? []) if (!isDone(db, f.key)) await runTask(db, f, st, now)
    return
  }
  try {
    db.exec('BEGIN')
    let rows = 0
    for (const ent of readZipEntries(zip)) {
      if (!ent.name.endsWith('.csv')) continue
      const text = ent.data.toString('utf8')
      rows += t.kind === 'kline' ? insertKlines(db, t.symbol, parseKlinesCsv(text)) : insertMetrics(db, t.symbol, parseMetricsCsv(text))
    }
    db.prepare('INSERT OR REPLACE INTO flow_files VALUES (?, ?, ?, ?)').run(t.key, 'ok', rows, at)
    db.exec('COMMIT')
    st.ok++; st.rows += rows
  } catch (e) {
    db.exec('ROLLBACK')
    st.failed++; st.failedKeys.push(t.key)
    console.log(`HATA ${t.key}: ${(e as Error).message.slice(0, 120)}`)
  }
}

const isDone = (db: DatabaseSync, key: string): boolean => db.prepare('SELECT 1 FROM flow_files WHERE key = ?').get(key) !== undefined

/** Bütçe bitene ya da görevler tükenene kadar CONCURRENCY işçiyle çalışır; tüm görevler işlendiyse true. */
async function runAll(db: DatabaseSync, now: number, deadline: number): Promise<{ complete: boolean; st: Stats; pending: number }> {
  const all = buildTasks(now)
  const queue = all.filter((t) => !isDone(db, t.key))
  console.log(`${all.length} dosya, ${all.length - queue.length} zaten işlenmiş, ${queue.length} sırada`)
  const st: Stats = { ok: 0, missing: 0, failed: 0, rows: 0, failedKeys: [] }
  let next = 0
  let started = 0
  const worker = async (): Promise<void> => {
    while (next < queue.length && Date.now() < deadline) {
      const t = queue[next++]
      await runTask(db, t, st, now)
      if (++started % 100 === 0) console.log(`ilerleme: ${started}/${queue.length} (ok=${st.ok} eksik=${st.missing} hata=${st.failed} satır=${st.rows})`)
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker))
  const pending = queue.length - next
  return { complete: pending === 0 && st.failed === 0, st, pending }
}

// ---- Kapsama / boşluk raporu ----
function coverage(db: DatabaseSync, table: string, label: string, stepMs: number, startTs: number, symbols: string[]): void {
  const endYear = new Date().getUTCFullYear()
  for (const sym of symbols) {
    const r = db.prepare(`SELECT MIN(ts) a, MAX(ts) b, COUNT(*) n FROM ${table} WHERE symbol = ?`).get(sym) as { a: number | null; b: number | null; n: number }
    if (r.a === null || r.b === null) { console.log(`\n${label} ${sym}: veri yok`); continue }
    console.log(`\n${label} ${sym}: ${iso(r.a)} .. ${iso(r.b)}  n=${r.n}`)
    const runs: Array<{ from: number; to: number }> = [] // eksik adımlar [from, to] (dahil)
    if (r.a > startTs) runs.push({ from: startTs, to: r.a - stepMs })
    const gaps = db.prepare(`SELECT prev, ts FROM (SELECT LAG(ts) OVER (ORDER BY ts) AS prev, ts FROM ${table} WHERE symbol = ?) WHERE prev IS NOT NULL AND ts - prev > ?`).all(sym, stepMs) as Array<{ prev: number; ts: number }>
    for (const g of gaps) runs.push({ from: g.prev + stepMs, to: g.ts - stepMs })
    console.log('yıl     beklenen    kayıtlı     eksik  eksik%   boşluk  en büyük boşluk (adım)')
    for (let y = new Date(startTs).getUTCFullYear(); y <= endYear; y++) {
      const y0 = Math.max(Date.UTC(y, 0, 1), startTs)
      const y1 = Math.min(Date.UTC(y + 1, 0, 1), r.b + stepMs) // son kayıtlı adıma kadar
      if (y1 <= y0) continue
      const expected = (y1 - y0) / stepMs
      const stored = (db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE symbol = ? AND ts >= ? AND ts < ?`).get(sym, y0, y1) as { n: number }).n
      let missing = 0, count = 0, biggest = 0
      for (const g of runs) {
        const from = Math.max(g.from, y0), to = Math.min(g.to + stepMs, y1)
        if (to <= from) continue
        const m = (to - from) / stepMs
        missing += m; count++; biggest = Math.max(biggest, m)
      }
      const flag = stored + missing === expected ? '' : '  !! tutarsız'
      console.log(`${y}  ${String(expected).padStart(9)}  ${String(stored).padStart(9)}  ${String(missing).padStart(8)}  ${((missing / expected) * 100).toFixed(3).padStart(6)}  ${String(count).padStart(6)}  ${String(biggest).padStart(8)}${flag}`)
    }
    const top = runs.map((g) => ({ ...g, m: (g.to - g.from) / stepMs + 1 })).sort((a, b) => b.m - a.m).slice(0, 6)
    if (top.length > 0) console.log('en büyük boşluklar: ' + top.map((g) => `${iso(g.from).slice(0, 16)}Z (${g.m})`).join(' | '))
  }
}

export function gapReport(db: DatabaseSync, symbols: string[] = SYMBOLS): void {
  coverage(db, 'binance_1m', '1m', MINUTE, KLINE_START, symbols)
  coverage(db, 'binance_oi_5m', 'OI 5m', FIVE_MIN, OI_START, symbols)
}

// ---- Tutarlılık: Binance 1m kapanışı ↔ OKX 1m kapanışı ----
/** Ortak ts'lerde |c_a - c_b| / c_b göreli farkının medyanı ve p99'u (b = referans). */
export function closeConsistency(a: Bar[], b: Bar[]): { matched: number; median: number; p99: number; exact: number } {
  const ref = new Map<number, number>(b.map((x) => [x.ts, x.c]))
  const d: number[] = []
  for (const x of a) {
    const r = ref.get(x.ts)
    if (r !== undefined && r > 0) d.push(Math.abs(x.c - r) / r)
  }
  if (d.length === 0) return { matched: 0, median: NaN, p99: NaN, exact: 0 }
  d.sort((p, q) => p - q)
  return { matched: d.length, median: d[Math.floor(d.length / 2)], p99: d[Math.floor(0.99 * (d.length - 1))], exact: d.filter((x) => x === 0).length / d.length }
}

/** Yıl bazında (yalnızca 2026 öncesi; hold-out mühürlü kalır) Binance ↔ OKX 1m kapanış farkı. Tanı amaçlıdır. */
function consistencyReport(symbols: string[]): void {
  console.log('\nBinance ↔ OKX 1m kapanış göreli farkı (yalnızca < 2026-01-01; tanı)')
  console.log('sembol   yıl   eşleşen   medyan%   p99%   birebir%')
  for (const sym of symbols) {
    for (let y = 2020; y < new Date(HOLDOUT_TS).getUTCFullYear(); y++) {
      const y0 = Date.UTC(y, 0, 1), y1 = Date.UTC(y + 1, 0, 1)
      const c = closeConsistency(loadBinance1m(sym, y0, y1), loadMinute(OKX_OF[sym], y0, y1))
      console.log(`${sym}  ${y}  ${String(c.matched).padStart(8)}  ${(c.median * 100).toFixed(4).padStart(8)}  ${(c.p99 * 100).toFixed(4).padStart(6)}  ${(c.exact * 100).toFixed(1).padStart(7)}`)
    }
  }
}

// ---- Giriş ----
async function main(): Promise<void> {
  const cmd = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'run'
  const mi = process.argv.indexOf('--max-minutes')
  const maxMinutes = mi >= 0 ? Number(process.argv[mi + 1]) : 0
  if (mi >= 0 && !(maxMinutes > 0)) throw new Error('--max-minutes pozitif sayı olmalı')
  const db = openFlowDb()
  if (cmd === 'run') {
    const t0 = Date.now()
    const { complete, st, pending } = await runAll(db, t0, maxMinutes > 0 ? t0 + maxMinutes * 60_000 : Infinity)
    console.log(`bu çalıştırma: ${st.ok} dosya alındı (${st.rows} yeni satır), ${st.missing} eksik (404), ${st.failed} hata, ${pending} sırada kaldı, ${((Date.now() - t0) / 1000).toFixed(0)} sn`)
    const gone = (db.prepare("SELECT key FROM flow_files WHERE status = 'missing' ORDER BY key").all() as Array<{ key: string }>).map((r) => r.key)
    if (gone.length > 0) console.log(`kayıtlı eksik (404) dosya: ${gone.length}; ilk 10: ${gone.slice(0, 10).join(', ')}`)
    if (st.failedKeys.length > 0) console.log(`hatalı: ${st.failedKeys.slice(0, 10).join(', ')}`)
    if (complete) { gapReport(db); consistencyReport(SYMBOLS); console.log('\nCOMPLETE') } else console.log('\nINCOMPLETE')
  } else if (cmd === 'report') {
    gapReport(db)
    consistencyReport(SYMBOLS)
  } else throw new Error(`bilinmeyen komut: ${cmd}`)
  db.close()
}

if (import.meta.main) await main()
