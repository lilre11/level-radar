// Kullanım: node scripts/research/fetch-spot.ts [run|report] [--max-minutes N]
// OKX SPOT 1H kapanmış mumlar (2020-01-01 .. son kapanmış saat) → data/research/spot1h.db (git dışı).
//  - Kaynak: OKX halka açık REST /api/v5/market/history-candles (bar=1H, limit=100, "after" ile sayfalama; perp için fetch-data.ts ile aynı uç nokta).
//  - Evren: universe.json'daki her perp (X-USDT-SWAP) için spot çifti X-USDT (spotInstId). Tablo candles_1h_spot, sembol = spot instId.
//  - vol = taban coin cinsinden hacim (SPOT'ta OKX vol alanı, r[5]); perp tablosundaki vol (volCcy) ile aynı birim.
//  - Kaldığı yerden devam eder (en yeniden hi'ye kadar + en eskiye doğru lo), INSERT OR IGNORE → tekrar çalıştırmak güvenli.
//  - Yalnızca kapanmış (confirm=1) mumlar. Hız: fetch-data.ts ile aynı, 5 istek/sn (tüm semboller aynı sınırı paylaşır).
//  - --max-minutes N: N dakikalık bütçeden sonra düzgünce durur; "COMPLETE"/"INCOMPLETE" yazar.
//  - Rapor (run sonunda ve `report` ile): sembol başına ilk/son ts, satır, boşluk, 2020–2025 kapsama %; spot↔perp 1H kapanış farkı
//    (|bps| medyan ve p99; candles1h.db salt okunur). YALNIZCA veri kalitesi denetimi; strateji/taşıma getirisi hesaplanmaz.
// Mühür: veri ts >= 2026-01-01 mumlarını da içerir (indirme tam olsun diye); okuma yalnızca data.ts loadSpot1h ile, mühürlü.
// Rapor da yalnızca ts < 2026-01-01 satırlarını kullanır.
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { HOLDOUT_TS, HOUR_MS, spotInstId } from './data.ts'

const OKX = 'https://www.okx.com'
const START_TS = Date.UTC(2020, 0, 1)
const ALLOWED_HOSTS = new Set(['www.okx.com'])
const GAP_MS = 200 // fetch-data.ts 'okx-candles' ile aynı

const path = (rel: string) => fileURLToPath(new URL(`../../data/research/${rel}`, import.meta.url))
const iso = (ts: number) => new Date(ts).toISOString()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ---- HTTP: aralık sınırı + 429/5xx'te üstel geri çekilme (fetch-data.ts / fetch-1m.ts ile aynı kalıp) ----
const lastCall = new Map<string, number>()
async function throttle(key: string, gapMs: number): Promise<void> {
  const wait = (lastCall.get(key) ?? 0) + gapMs - Date.now()
  lastCall.set(key, Math.max(Date.now(), (lastCall.get(key) ?? 0) + gapMs))
  if (wait > 0) await sleep(wait)
}

async function http(url: string, gapKey: string, gapMs: number): Promise<Response> {
  if (!ALLOWED_HOSTS.has(new URL(url).hostname)) throw new Error(`izin verilmeyen host: ${url}`)
  let delay = 1000
  for (let attempt = 0; ; attempt++) {
    await throttle(gapKey, gapMs)
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) })
      if (res.status === 429 || res.status >= 500) {
        await res.arrayBuffer()
        throw new Error(`HTTP ${res.status}`)
      }
      return res
    } catch (e) {
      if (attempt >= 8) throw new Error(`${url}: ${(e as Error).message}`)
      await sleep(delay)
      delay = Math.min(delay * 2, 30_000)
    }
  }
}

// OKX JSON; code 50011 (rate limit) tekrar denenir
async function okxJson<T>(pathAndQuery: string, gapKey: string, gapMs: number): Promise<T[]> {
  for (let attempt = 0; ; attempt++) {
    const res = await http(OKX + pathAndQuery, gapKey, gapMs)
    const j = (await res.json()) as { code: string; msg: string; data: T[] }
    if (j.code === '0') return j.data
    if (j.code === '50011' && attempt < 8) { await sleep(2000 * (attempt + 1)); continue }
    throw new Error(`OKX ${pathAndQuery}: ${j.code} ${j.msg}`)
  }
}

// ---- DB ----
export function openSpotDb(file = path('spot1h.db')): DatabaseSync {
  mkdirSync(path(''), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS candles_1h_spot (
      symbol TEXT NOT NULL, ts INTEGER NOT NULL, o REAL NOT NULL, h REAL NOT NULL, l REAL NOT NULL, c REAL NOT NULL,
      vol REAL NOT NULL, -- taban coin cinsinden hacim (OKX SPOT vol)
      PRIMARY KEY (symbol, ts)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;`)
  return db
}

function loadPerpSymbols(): string[] {
  const u = JSON.parse(readFileSync(path('universe.json'), 'utf8')) as { universe: Array<{ instId: string }> }
  return u.universe.map((e) => e.instId)
}

// ---- İndirme ----
interface Ctx { db: DatabaseSync; deadline: number; curHour: number; pages: number }

const getMeta = (db: DatabaseSync, key: string): string | null =>
  (db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null
const setMeta = (db: DatabaseSync, key: string, value: string | number): void => {
  db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(key, String(value))
}

/** Sayfayı kalıcı denemeyle çeker (OKX kesintisi/hız sınırı): bütçe bitince null. */
async function fetchPage(sym: string, after: number | null, ctx: Ctx): Promise<string[][] | null> {
  const q = `/api/v5/market/history-candles?instId=${sym}&bar=1H&limit=100${after === null ? '' : `&after=${after}`}`
  for (let attempt = 0; ; attempt++) {
    if (Date.now() >= ctx.deadline) return null
    try {
      return await okxJson<string[]>(q, 'okx-spot', GAP_MS)
    } catch (e) {
      if (attempt >= 30) throw e
      console.log(`${sym}: hata (${(e as Error).message.slice(0, 120)}); 30 sn sonra yeniden (${attempt + 1}/30)`)
      await sleep(30_000)
    }
  }
}

/** Sayfa satırlarını yazar; yalnızca kapanmış, [START_TS, şimdiki saat) mumlar. En büyük yazılan ts'i döndürür. */
function storePage(db: DatabaseSync, sym: string, page: string[][], curHour: number): number {
  const ins = db.prepare('INSERT OR IGNORE INTO candles_1h_spot (symbol, ts, o, h, l, c, vol) VALUES (?, ?, ?, ?, ?, ?, ?)')
  let maxTs = 0
  for (const r of page) {
    const ts = Number(r[0])
    if (r[8] !== '1' || ts >= curHour || ts < START_TS) continue
    ins.run(sym, ts, Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4]), Number(r[5]))
    maxTs = Math.max(maxTs, ts)
  }
  return maxTs
}

/** Bir spot sembolü sürdürür; tamamlandıysa true. */
async function runSymbol(sym: string, ctx: Ctx): Promise<boolean> {
  const { db } = ctx
  let hi = getMeta(db, `hi:${sym}`) === null ? null : Number(getMeta(db, `hi:${sym}`))
  let lo = getMeta(db, `lo:${sym}`) === null ? null : Number(getMeta(db, `lo:${sym}`))

  // A: ilk çalıştırma değilse en yeniden, kayıtlı üst sınıra (hi) kadar yakala. Yarıda kalırsa hi değişmez; baştan tekrarlanır (idempotent).
  if (hi !== null) {
    let after: number | null = null
    let newHi = hi
    for (;;) {
      const page = await fetchPage(sym, after, ctx)
      if (page === null) return false
      ctx.pages++
      if (page.length === 0) break
      db.exec('BEGIN')
      newHi = Math.max(newHi, storePage(db, sym, page, ctx.curHour))
      db.exec('COMMIT')
      const minTs = Number(page[page.length - 1][0])
      if (minTs <= hi) break
      after = minTs
    }
    hi = newHi
    setMeta(db, `hi:${sym}`, hi)
  }

  // B: en eskiye doğru (ilk çalıştırmada en yeniden başlar), 2020-01-01'e ya da listenin başına kadar.
  if (getMeta(db, `done:${sym}`) === '1') return true
  for (;;) {
    const page = await fetchPage(sym, lo, ctx)
    if (page === null) return false
    ctx.pages++
    const empty = page.length === 0
    const minTs = empty ? 0 : Number(page[page.length - 1][0])
    db.exec('BEGIN')
    if (!empty) {
      const maxTs = storePage(db, sym, page, ctx.curHour)
      if (hi === null && maxTs > 0) { hi = maxTs; setMeta(db, `hi:${sym}`, hi) }
      lo = minTs
      setMeta(db, `lo:${sym}`, lo)
    }
    if (empty || minTs <= START_TS) setMeta(db, `done:${sym}`, '1')
    db.exec('COMMIT')
    if (empty || minTs <= START_TS) return true
    if (ctx.pages % 250 === 0) console.log(`${sym}: alt=${iso(lo as number)} (toplam sayfa ${ctx.pages})`)
  }
}

// ---- Rapor (yalnızca veri kalitesi; mühürlü: ts < HOLDOUT_TS) ----
export interface Coverage { first: number | null; last: number | null; n: number; gaps: number; missing: number; covWindow: number; covSinceFirst: number; biggest: Array<{ from: number; hours: number }> }

/** Sıralı 1H ts listesi (hepsi [START_TS, HOLDOUT_TS) içinde) için kapsama: tam 2020–2025 penceresine ve ilk muma göre %. */
export function spotCoverage(tsList: number[], from = START_TS, to = HOLDOUT_TS): Coverage {
  const total = (to - from) / HOUR_MS
  if (tsList.length === 0) return { first: null, last: null, n: 0, gaps: 0, missing: 0, covWindow: 0, covSinceFirst: 0, biggest: [] }
  let gaps = 0, missing = 0
  const runs: Array<{ from: number; hours: number }> = []
  for (let i = 1; i < tsList.length; i++) {
    const d = tsList[i] - tsList[i - 1]
    if (d > HOUR_MS) { gaps++; missing += d / HOUR_MS - 1; runs.push({ from: tsList[i - 1] + HOUR_MS, hours: d / HOUR_MS - 1 }) }
  }
  const first = tsList[0], last = tsList[tsList.length - 1]
  const sinceFirst = (to - first) / HOUR_MS
  return { first, last, n: tsList.length, gaps, missing, covWindow: tsList.length / total, covSinceFirst: tsList.length / sinceFirst, biggest: runs.sort((a, b) => b.hours - a.hours).slice(0, 2) }
}

/** p ∈ [0,1] yüzdeliği (en yakın sıra, sıralı kopya üzerinde). */
export function quantile(values: number[], p: number): number {
  if (values.length === 0) return NaN
  const s = values.slice().sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]
}

/** Ortak ts'lerde |spot kapanış − perp kapanış| / perp kapanış, bps. */
export function basisAbsBps(spot: Map<number, number>, perp: Map<number, number>): number[] {
  const out: number[] = []
  for (const [ts, sc] of spot) {
    const pc = perp.get(ts)
    if (pc !== undefined && pc > 0) out.push((Math.abs(sc - pc) / pc) * 1e4)
  }
  return out
}

function closes(db: DatabaseSync, table: string, symbol: string): Map<number, number> {
  const rows = db.prepare(`SELECT ts, c FROM ${table} WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts`).all(symbol, START_TS, HOLDOUT_TS) as Array<{ ts: number; c: number }>
  return new Map(rows.map((r) => [r.ts, r.c]))
}

export function report(db: DatabaseSync, perpSymbols: string[], perpDbPath = path('candles1h.db')): void {
  const perpDb = existsSync(perpDbPath) ? new DatabaseSync(perpDbPath, { readOnly: true }) : null
  if (!perpDb) console.log(`UYARI: perp DB yok (${perpDbPath}); spot↔perp farkı atlandı`)
  // Tüm tablo (mühürsüz; yalnızca zaman damgası ve sayı, fiyat yok): indirmenin son kapanmış saate ulaştığını göstermek için.
  console.log('== Tablo aralığı (tüm satırlar, 2026 dahil; yalnızca ts/sayı) ==')
  for (const perp of perpSymbols) {
    const sym = spotInstId(perp)
    const r = db.prepare('SELECT MIN(ts) a, MAX(ts) b, COUNT(*) n FROM candles_1h_spot WHERE symbol = ?').get(sym) as { a: number | null; b: number | null; n: number }
    console.log(`${sym}: ${r.a === null ? '-' : iso(r.a)} .. ${r.b === null ? '-' : iso(r.b)} n=${r.n}`)
  }
  const pct = (x: number) => (x * 100).toFixed(2).padStart(7)
  console.log('\n== SPOT 1H kapsama (2020-01-01 .. 2025-12-31; tam pencere = 52608 saat) ==')
  console.log('spot          ilk                   son                      n   boşluk  eksik_saat  kapsama%  ilk_muma_göre%')
  const basis: string[] = []
  const bigGaps: string[] = []
  for (const perp of perpSymbols) {
    const sym = spotInstId(perp)
    const spot = closes(db, 'candles_1h_spot', sym)
    const cov = spotCoverage([...spot.keys()])
    console.log(`${sym.padEnd(12)}  ${cov.first === null ? '-'.padEnd(20) : iso(cov.first).slice(0, 16) + 'Z   '}  ${cov.last === null ? '-'.padEnd(20) : iso(cov.last).slice(0, 16) + 'Z   '}  ${String(cov.n).padStart(6)}  ${String(cov.gaps).padStart(6)}  ${String(cov.missing).padStart(10)}  ${pct(cov.covWindow)}  ${pct(cov.covSinceFirst)}`)
    if (cov.biggest.length > 0) bigGaps.push(`${sym}: ${cov.biggest.map((g) => `${iso(g.from).slice(0, 16)}Z (${g.hours} sa)`).join(' | ')}`)
    if (perpDb) {
      const d = basisAbsBps(spot, closes(perpDb, 'candles_1h_research', perp))
      basis.push(`${sym.padEnd(12)}  ortak=${String(d.length).padStart(6)}  medyan=${quantile(d, 0.5).toFixed(2).padStart(7)} bps  p99=${quantile(d, 0.99).toFixed(2).padStart(8)} bps`)
    }
  }
  if (bigGaps.length > 0) { console.log('\nen büyük boşluklar (2020–2025):'); for (const l of bigGaps) console.log(l) }
  if (perpDb) {
    console.log('\n== Spot↔perp 1H kapanış farkı |bps| (veri kalitesi denetimi, ts < 2026-01-01) ==')
    for (const l of basis) console.log(l)
    perpDb.close()
  }
}

// ---- Giriş ----
async function main(): Promise<void> {
  const cmd = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'run'
  const mi = process.argv.indexOf('--max-minutes')
  const maxMinutes = mi >= 0 ? Number(process.argv[mi + 1]) : 0
  if (mi >= 0 && !(maxMinutes > 0)) throw new Error('--max-minutes pozitif sayı olmalı')
  const perps = loadPerpSymbols()
  const db = openSpotDb()
  if (cmd === 'run') {
    const ctx: Ctx = { db, deadline: maxMinutes > 0 ? Date.now() + maxMinutes * 60_000 : Infinity, curHour: Math.floor(Date.now() / HOUR_MS) * HOUR_MS, pages: 0 }
    const t0 = Date.now()
    const done = await Promise.all(perps.map((p) => runSymbol(spotInstId(p), ctx)))
    const secs = (Date.now() - t0) / 1000
    console.log(`bu çalıştırma: ${ctx.pages} sayfa, ${secs.toFixed(0)} sn, ${(ctx.pages / Math.max(secs, 1)).toFixed(2)} istek/sn`)
    report(db, perps)
    console.log(done.every(Boolean) ? '\nCOMPLETE' : '\nINCOMPLETE')
  } else if (cmd === 'report') {
    report(db, perps)
  } else throw new Error(`bilinmeyen komut: ${cmd}`)
  db.close()
}

if (import.meta.main) await main()
