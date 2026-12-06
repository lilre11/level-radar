// Kullanım: node scripts/research/fetch-1m.ts [run|report] [--max-minutes N]
// BTC/ETH 1 dakikalık kapanmış mumlar (2020-01-01 .. son kapanmış dakika) → data/research/candles1m.db (git dışı).
//  - Kaynak: OKX halka açık REST /api/v5/market/history-candles (bar=1m, limit=100, "after" ile sayfalama). Ücretsiz, anahtarsız.
//  - Evren: 1H araştırma verisiyle AYNI instId'ler (BTC-USDT-SWAP, ETH-USDT-SWAP; bkz. data/research/universe.json).
//  - Kaldığı yerden devam eder (hem en yeniden hem en eskiye doğru), INSERT OR IGNORE → tekrar çalıştırmak güvenli.
//  - Yalnızca kapanmış (confirm=1) mumlar. Hız ≤ 8 istek/sn (iki sembol aynı sınırı paylaşır).
//  - --max-minutes N: N dakikalık bütçeden sonra düzgünce durur (tek komut çağrısı sınırı için); "COMPLETE"/"INCOMPLETE" yazar.
//  - run sonunda ve `report` ile boşluk raporu (sembol × yıl eksik dakika) basılır; OKX kesintileri beklenir, yalnızca raporlanır.
// Mühür: veri ts >= 2026-01-01 mumlarını da içerir (indirme tam olsun diye); okuma yalnızca data.ts loadMinute ile, mühürlü.
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const OKX = 'https://www.okx.com'
const MINUTE = 60_000
const START_TS = Date.UTC(2020, 0, 1)
const SYMBOLS = ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']
const ALLOWED_HOSTS = new Set(['www.okx.com'])
const GAP_MS = 125 // 8 istek/sn

const path = (rel: string) => fileURLToPath(new URL(`../../data/research/${rel}`, import.meta.url))
const iso = (ts: number) => new Date(ts).toISOString()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ---- HTTP: aralık sınırı + 429/5xx'te üstel geri çekilme (fetch-data.ts ile aynı kalıp) ----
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
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) })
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
export function openMinuteDb(file = path('candles1m.db')): DatabaseSync {
  mkdirSync(path(''), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS candles_1m_research (
      symbol TEXT NOT NULL, ts INTEGER NOT NULL, o REAL NOT NULL, h REAL NOT NULL, l REAL NOT NULL, c REAL NOT NULL,
      vol REAL NOT NULL, -- coin cinsinden hacim (OKX volCcy)
      PRIMARY KEY (symbol, ts)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;`)
  return db
}

// ---- İndirme ----
interface Ctx { db: DatabaseSync; deadline: number; curMinute: number; pages: number }

const getMeta = (db: DatabaseSync, key: string): string | null =>
  (db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null
const setMeta = (db: DatabaseSync, key: string, value: string | number): void => {
  db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(key, String(value))
}

/** Sayfayı kalıcı denemeyle çeker (OKX kesintisi/hız sınırı): bütçe bitince null. */
async function fetchPage(sym: string, after: number | null, ctx: Ctx): Promise<string[][] | null> {
  const q = `/api/v5/market/history-candles?instId=${sym}&bar=1m&limit=100${after === null ? '' : `&after=${after}`}`
  for (let attempt = 0; ; attempt++) {
    if (Date.now() >= ctx.deadline) return null
    try {
      return await okxJson<string[]>(q, 'okx-1m', GAP_MS)
    } catch (e) {
      if (attempt >= 30) throw e
      console.log(`${sym}: hata (${(e as Error).message.slice(0, 120)}); 30 sn sonra yeniden (${attempt + 1}/30)`)
      await sleep(30_000)
    }
  }
}

/** Sayfa satırlarını yazar; yalnızca kapanmış, [START_TS, şimdiki dakika) mumlar. En büyük yazılan ts'i döndürür. */
function storePage(db: DatabaseSync, sym: string, page: string[][], curMinute: number): number {
  const ins = db.prepare('INSERT OR IGNORE INTO candles_1m_research (symbol, ts, o, h, l, c, vol) VALUES (?, ?, ?, ?, ?, ?, ?)')
  let maxTs = 0
  for (const r of page) {
    const ts = Number(r[0])
    if (r[8] !== '1' || ts >= curMinute || ts < START_TS) continue
    ins.run(sym, ts, Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4]), Number(r[6]))
    maxTs = Math.max(maxTs, ts)
  }
  return maxTs
}

const logEvery = (sym: string, ctx: Ctx, lo: number): void => {
  if (ctx.pages % 500 === 0) console.log(`${sym.replace('-USDT-SWAP', '')}: alt=${iso(lo)} (toplam sayfa ${ctx.pages})`)
}

/** Bir sembolü sürdürür; tamamlandıysa true. */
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
      newHi = Math.max(newHi, storePage(db, sym, page, ctx.curMinute))
      db.exec('COMMIT')
      const minTs = Number(page[page.length - 1][0])
      if (minTs <= hi) break
      after = minTs
    }
    hi = newHi
    setMeta(db, `hi:${sym}`, hi)
  }

  // B: en eskiye doğru (ilk çalıştırmada en yeniden başlar; hi ve lo ilk sayfada yazılır), 2020-01-01'e ya da listenin başına kadar.
  if (getMeta(db, `done:${sym}`) === '1') return true
  for (;;) {
    const page = await fetchPage(sym, lo, ctx)
    if (page === null) return false
    ctx.pages++
    const empty = page.length === 0
    const minTs = empty ? 0 : Number(page[page.length - 1][0])
    db.exec('BEGIN')
    if (!empty) {
      const maxTs = storePage(db, sym, page, ctx.curMinute)
      if (hi === null && maxTs > 0) { hi = maxTs; setMeta(db, `hi:${sym}`, hi) }
      lo = minTs
      setMeta(db, `lo:${sym}`, lo)
    }
    if (empty || minTs <= START_TS) setMeta(db, `done:${sym}`, '1')
    db.exec('COMMIT')
    if (empty || minTs <= START_TS) return true
    logEvery(sym, ctx, lo as number)
  }
}

// ---- Boşluk raporu ----
export function gapReport(db: DatabaseSync, symbols: string[]): void {
  const endYear = new Date().getUTCFullYear()
  for (const sym of symbols) {
    const r = db.prepare('SELECT MIN(ts) a, MAX(ts) b, COUNT(*) n FROM candles_1m_research WHERE symbol = ?').get(sym) as { a: number | null; b: number | null; n: number }
    if (r.a === null || r.b === null) { console.log(`${sym}: veri yok`); continue }
    console.log(`\n${sym}: ${iso(r.a)} .. ${iso(r.b)}  n=${r.n}`)
    // eksik dakika aralıkları [from, to] (dahil, dakika ts'leri)
    const runs: Array<{ from: number; to: number }> = []
    if (r.a > START_TS) runs.push({ from: START_TS, to: r.a - MINUTE })
    const gaps = db.prepare('SELECT prev, ts FROM (SELECT LAG(ts) OVER (ORDER BY ts) AS prev, ts FROM candles_1m_research WHERE symbol = ?) WHERE prev IS NOT NULL AND ts - prev > ?').all(sym, MINUTE) as Array<{ prev: number; ts: number }>
    for (const g of gaps) runs.push({ from: g.prev + MINUTE, to: g.ts - MINUTE })
    console.log('yıl     beklenen    kayıtlı     eksik  eksik%   boşluk  en büyük boşluk (dk)')
    for (let y = 2020; y <= endYear; y++) {
      const y0 = Date.UTC(y, 0, 1)
      const y1 = Math.min(Date.UTC(y + 1, 0, 1), r.b + MINUTE) // son kayıtlı muma kadar
      if (y1 <= y0) continue
      const expected = (y1 - y0) / MINUTE
      const stored = (db.prepare('SELECT COUNT(*) n FROM candles_1m_research WHERE symbol = ? AND ts >= ? AND ts < ?').get(sym, y0, y1) as { n: number }).n
      let missing = 0, count = 0, biggest = 0
      for (const g of runs) {
        const from = Math.max(g.from, y0), to = Math.min(g.to + MINUTE, y1)
        if (to <= from) continue
        const m = (to - from) / MINUTE
        missing += m; count++; biggest = Math.max(biggest, m)
      }
      const flag = stored + missing === expected ? '' : '  !! tutarsız'
      console.log(`${y}  ${String(expected).padStart(9)}  ${String(stored).padStart(9)}  ${String(missing).padStart(8)}  ${((missing / expected) * 100).toFixed(3).padStart(6)}  ${String(count).padStart(6)}  ${String(biggest).padStart(8)}${flag}`)
    }
    const top = runs.map((g) => ({ ...g, m: (g.to - g.from) / MINUTE + 1 })).sort((a, b) => b.m - a.m).slice(0, 8)
    if (top.length > 0) console.log('en büyük boşluklar: ' + top.map((g) => `${iso(g.from).slice(0, 16)}Z (${g.m} dk)`).join(' | '))
  }
}

// ---- Giriş ----
async function main(): Promise<void> {
  const cmd = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'run'
  const mi = process.argv.indexOf('--max-minutes')
  const maxMinutes = mi >= 0 ? Number(process.argv[mi + 1]) : 0
  if (mi >= 0 && !(maxMinutes > 0)) throw new Error('--max-minutes pozitif sayı olmalı')
  const db = openMinuteDb()
  if (cmd === 'run') {
    const ctx: Ctx = { db, deadline: maxMinutes > 0 ? Date.now() + maxMinutes * 60_000 : Infinity, curMinute: Math.floor(Date.now() / MINUTE) * MINUTE, pages: 0 }
    const t0 = Date.now()
    const done = await Promise.all(SYMBOLS.map((s) => runSymbol(s, ctx)))
    const secs = (Date.now() - t0) / 1000
    console.log(`bu çalıştırma: ${ctx.pages} sayfa, ${secs.toFixed(0)} sn, ${(ctx.pages / Math.max(secs, 1)).toFixed(2)} istek/sn`)
    for (const [i, s] of SYMBOLS.entries()) {
      const r = db.prepare('SELECT MIN(ts) a, MAX(ts) b, COUNT(*) n FROM candles_1m_research WHERE symbol = ?').get(s) as { a: number | null; b: number | null; n: number }
      console.log(`${s}: ${r.a === null ? '-' : iso(r.a)} .. ${r.b === null ? '-' : iso(r.b)} n=${r.n} ${done[i] ? 'tamam' : 'devam ediyor'}`)
    }
    if (done.every(Boolean)) { gapReport(db, SYMBOLS); console.log('\nCOMPLETE') } else console.log('\nINCOMPLETE')
  } else if (cmd === 'report') {
    gapReport(db, SYMBOLS)
  } else throw new Error(`bilinmeyen komut: ${cmd}`)
  db.close()
}

if (import.meta.main) await main()
