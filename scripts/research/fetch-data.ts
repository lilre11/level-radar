// Kullanım: node scripts/research/fetch-data.ts [universe|candles|funding|check|report|all]
// Araştırma verisini (data/research/, git dışı) halka açık kaynaklardan indirir. Tekrar çalıştırılabilir ve kaldığı yerden devam eder.
//  - universe.json: OKX USDT-SWAP, 2021 öncesi listelenmiş, bugünkü 24s hacme göre ilk 15 (en çok 12; BTC/ETH sabit). Bugünkü hacim = hayatta kalma yanlılığı.
//  - candles1h.db: 1H kapanmış mumlar (OKX history-candles). BTC/ETH data/radar.db'den (salt okunur, synthetic=0) kopyalanır.
//  - funding.db: önce OKX (market-data-history aylık dosyalar + son aylar için REST), OKX'in başlamadığı dönem için Binance (vekil veri, source='binance').
// İndirilen dosyalar güvenilmez veridir: yalnızca bellekte ayrıştırılır, hiçbir şey çalıştırılmaz.
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

const OKX = 'https://www.okx.com'
const HOUR = 3_600_000
const START_TS = Date.UTC(2020, 0, 1)
const LISTED_BEFORE = Date.UTC(2021, 0, 1)
const TOP_N = 15
const MAX_COINS = 12
const MUST_HAVE = ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']
const ALLOWED_HOSTS = new Set(['static.okx.com', 'data.binance.vision'])

const path = (rel: string) => fileURLToPath(new URL(`../../data/research/${rel}`, import.meta.url))
const RADAR_DB = fileURLToPath(new URL('../../data/radar.db', import.meta.url))
const iso = (ts: number) => new Date(ts).toISOString()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ---- HTTP: aralık sınırı + 429/5xx'te üstel geri çekilme ----
const lastCall = new Map<string, number>()
async function throttle(key: string, gapMs: number): Promise<void> {
  const wait = (lastCall.get(key) ?? 0) + gapMs - Date.now()
  lastCall.set(key, Math.max(Date.now(), (lastCall.get(key) ?? 0) + gapMs))
  if (wait > 0) await sleep(wait)
}

export async function http(url: string, gapKey: string, gapMs: number): Promise<Response> {
  let delay = 1000
  for (let attempt = 0; ; attempt++) {
    await throttle(gapKey, gapMs)
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000) }) // takılı bağlantı süresiz beklemesin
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

// ---- Evren ----
interface UniverseEntry { instId: string; listTime: number; listTimeIso: string; volCcy24h: number; last: number; quoteVol24h: number }
interface Universe { generatedAt: string; note: string; params: Record<string, unknown>; ranking: UniverseEntry[]; universe: UniverseEntry[] }

async function buildUniverse(): Promise<Universe> {
  const insts = await okxJson<{ instId: string; listTime: string; state: string; ctType: string }>('/api/v5/public/instruments?instType=SWAP', 'okx-misc', 300)
  const tickers = await okxJson<{ instId: string; last: string; volCcy24h: string }>('/api/v5/market/tickers?instType=SWAP', 'okx-misc', 300)
  const tk = new Map(tickers.map((t) => [t.instId, t]))
  const rows: UniverseEntry[] = []
  for (const i of insts) {
    if (!i.instId.endsWith('-USDT-SWAP') || i.state !== 'live') continue
    const listTime = Number(i.listTime)
    if (!(listTime > 0 && listTime < LISTED_BEFORE)) continue
    const t = tk.get(i.instId)
    if (!t) continue
    const last = Number(t.last)
    const volCcy24h = Number(t.volCcy24h) // doğrusal USDT swap'ta coin cinsinden hacim
    rows.push({ instId: i.instId, listTime, listTimeIso: iso(listTime), volCcy24h, last, quoteVol24h: volCcy24h * last })
  }
  rows.sort((a, b) => b.quoteVol24h - a.quoteVol24h)
  const ranking = rows.slice(0, TOP_N)
  const chosen = ranking.filter((r) => MUST_HAVE.includes(r.instId))
  for (const r of ranking) if (chosen.length < MAX_COINS && !chosen.includes(r)) chosen.push(r)
  for (const m of MUST_HAVE) if (!chosen.some((c) => c.instId === m)) throw new Error(`${m} evrende yok`)
  chosen.sort((a, b) => b.quoteVol24h - a.quoteVol24h)
  return {
    generatedAt: new Date().toISOString(),
    note: 'UYARI: sıralama bugünkü 24s hacme göre; bugün hâlâ canlı/likit olanlar seçildi (hayatta kalma yanlılığı). Eskiden likit olup elenen coinler dışarıda.',
    params: { listedBefore: iso(LISTED_BEFORE), topN: TOP_N, maxCoins: MAX_COINS, mustHave: MUST_HAVE, volume: 'volCcy24h * last (USDT)', rankedAmong: 'pre-2021 listed, live USDT-SWAP' },
    ranking,
    universe: chosen,
  }
}

async function loadUniverse(refresh: boolean): Promise<Universe> {
  const file = path('universe.json')
  if (!refresh && existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as Universe
  mkdirSync(path(''), { recursive: true })
  const u = await buildUniverse()
  writeFileSync(file, JSON.stringify(u, null, 2) + '\n')
  console.log(`universe.json yazıldı: ${u.universe.map((e) => e.instId.replace('-USDT-SWAP', '')).join(', ')}`)
  return u
}

// ---- 1H mumlar ----
function openCandleDb(): DatabaseSync {
  mkdirSync(path(''), { recursive: true })
  const db = new DatabaseSync(path('candles1h.db'))
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS candles_1h_research (
      symbol TEXT NOT NULL, ts INTEGER NOT NULL, o REAL NOT NULL, h REAL NOT NULL, l REAL NOT NULL, c REAL NOT NULL,
      vol REAL NOT NULL, -- coin cinsinden hacim (OKX volCcy)
      PRIMARY KEY (symbol, ts)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;`)
  return db
}

function copyFromRadar(db: DatabaseSync, symbol: string, curHour: number): number {
  const radar = new DatabaseSync(RADAR_DB, { readOnly: true })
  try {
    const rows = radar.prepare('SELECT ts, o, h, l, c, vol_coin FROM candles_1h WHERE symbol = ? AND synthetic = 0 AND ts >= ? AND ts < ? ORDER BY ts').all(symbol, START_TS, curHour) as
      Array<{ ts: number; o: number; h: number; l: number; c: number; vol_coin: number }>
    const ins = db.prepare('INSERT OR IGNORE INTO candles_1h_research (symbol, ts, o, h, l, c, vol) VALUES (?, ?, ?, ?, ?, ?, ?)')
    db.exec('BEGIN')
    for (const r of rows) ins.run(symbol, r.ts, r.o, r.h, r.l, r.c, r.vol_coin)
    db.exec('COMMIT')
    return rows.length
  } finally { radar.close() }
}

// after=null → en yeni sayfadan başla; ts <= stopAt olan sayfada dur. Geriye dönen: liste başına (boş sayfa) ulaşıldı mı.
async function pageDown(db: DatabaseSync, symbol: string, start: number | null, stopAt: number, curHour: number): Promise<boolean> {
  const ins = db.prepare('INSERT OR IGNORE INTO candles_1h_research (symbol, ts, o, h, l, c, vol) VALUES (?, ?, ?, ?, ?, ?, ?)')
  let after = start
  for (;;) {
    const q = `/api/v5/market/history-candles?instId=${symbol}&bar=1H&limit=100${after === null ? '' : `&after=${after}`}`
    const page = await okxJson<string[]>(q, 'okx-candles', 200)
    if (page.length === 0) return true
    db.exec('BEGIN')
    for (const r of page) {
      const ts = Number(r[0])
      if (r[8] !== '1' || ts >= curHour || ts < START_TS) continue // yalnızca kapanmış mumlar
      ins.run(symbol, ts, Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4]), Number(r[6]))
    }
    db.exec('COMMIT')
    const minTs = Number(page[page.length - 1][0])
    if (minTs <= stopAt) return false
    after = minTs
  }
}

async function fetchCandles(u: Universe): Promise<void> {
  const db = openCandleDb()
  const curHour = Math.floor(Date.now() / HOUR) * HOUR
  for (const e of u.universe) {
    const sym = e.instId
    if (MUST_HAVE.includes(sym)) console.log(`${sym}: radar.db'den ${copyFromRadar(db, sym, curHour)} satır`)
    const range = () => db.prepare('SELECT MIN(ts) a, MAX(ts) b FROM candles_1h_research WHERE symbol = ?').get(sym) as { a: number | null; b: number | null }
    let { a, b } = range()
    // A: en yeniden, kayıtlı son muma kadar (kayıt yoksa başa kadar)
    const reachedStart = await pageDown(db, sym, null, b ?? START_TS, curHour)
    const metaKey = `back_done:${sym}`
    if (reachedStart && b === null) db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(metaKey, '1')
    // B: kayıtlı ilk mumdan geriye, 2020-01-01'e ya da listelenme başına kadar
    ;({ a, b } = range())
    const done = db.prepare('SELECT value FROM meta WHERE key = ?').get(metaKey)
    if (a !== null && a > START_TS && !done) {
      await pageDown(db, sym, a, START_TS, curHour)
      db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(metaKey, '1')
    }
    ;({ a, b } = range())
    console.log(`${sym}: ${iso(a ?? 0)} .. ${iso(b ?? 0)}`)
  }
  db.close()
}

// ---- Fonlama ----
function openFundingDb(): DatabaseSync {
  mkdirSync(path(''), { recursive: true })
  const db = new DatabaseSync(path('funding.db'))
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS funding_research (
      symbol TEXT NOT NULL, ts INTEGER NOT NULL, rate REAL NOT NULL, source TEXT NOT NULL, -- 'okx' | 'binance'
      PRIMARY KEY (symbol, ts)
    ) WITHOUT ROWID;`)
  return db
}

// Asgari zip okuyucu: yalnızca bellekte, stored(0)/deflate(8); dosyaya çıkarma yok. Merkezi dizini kullanır.
export function readZipEntries(buf: Buffer): Array<{ name: string; data: Buffer }> {
  const MAX_ENTRY = 64 * 1024 * 1024
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('zip: EOCD yok')
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const out: Array<{ name: string; data: Buffer }> = []
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: merkezi dizin bozuk')
    const method = buf.readUInt16LE(p + 10)
    const csize = buf.readUInt32LE(p + 20)
    const usize = buf.readUInt32LE(p + 24)
    const nlen = buf.readUInt16LE(p + 28)
    const elen = buf.readUInt16LE(p + 30)
    const clen = buf.readUInt16LE(p + 32)
    const lho = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nlen)
    p += 46 + nlen + elen + clen
    if (usize > MAX_ENTRY || csize === 0xffffffff) throw new Error('zip: girdi çok büyük')
    if (buf.readUInt32LE(lho) !== 0x04034b50) throw new Error('zip: yerel başlık bozuk')
    const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28)
    const raw = buf.subarray(start, start + csize)
    if (method === 0) out.push({ name, data: raw })
    else if (method === 8) out.push({ name, data: inflateRawSync(raw, { maxOutputLength: MAX_ENTRY }) })
    else throw new Error(`zip: desteklenmeyen yöntem ${method}`)
  }
  return out
}

// CSV'yi veri olarak ayrıştırır; başlıktaki sütun adlarına bakar. [ts, rate] döner.
function parseFundingCsv(text: string, tsCols: string[], rateCols: string[]): Array<[number, number]> {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '')
  const head = lines[0].split(',').map((s) => s.trim())
  const ti = head.findIndex((h) => tsCols.includes(h))
  const ri = head.findIndex((h) => rateCols.includes(h))
  if (ti < 0 || ri < 0) throw new Error(`CSV başlığı tanınmadı: ${lines[0].slice(0, 80)}`)
  const out: Array<[number, number]> = []
  for (const l of lines.slice(1)) {
    const f = l.split(',')
    const ts = Number(f[ti])
    const rate = Number(f[ri])
    if (Number.isFinite(ts) && ts > 0 && Number.isFinite(rate)) out.push([ts, rate])
  }
  return out
}

// Güvenilir ana makineden zip indirir (yoksa); 404 → null. file=null → diske yazılmaz/okunmaz (yalnızca bellek).
export async function downloadZip(url: string, file: string | null, gapKey: string, gapMs: number): Promise<Buffer | null> {
  if (!ALLOWED_HOSTS.has(new URL(url).hostname)) throw new Error(`izinli olmayan ana makine: ${url}`)
  if (file !== null && existsSync(file)) return readFileSync(file)
  const res = await http(url, gapKey, gapMs)
  if (res.status === 404) { await res.arrayBuffer(); return null }
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (file !== null) writeFileSync(file, buf)
  return buf
}

const monthStart = (y: number, m: number) => Date.UTC(y, m, 1)

async function fetchFunding(u: Universe): Promise<void> {
  const db = openFundingDb()
  const dir = path('raw/funding/')
  mkdirSync(dir + 'okx', { recursive: true })
  mkdirSync(dir + 'binance', { recursive: true })
  const put = db.prepare('INSERT OR REPLACE INTO funding_research (symbol, ts, rate, source) VALUES (?, ?, ?, ?)')
  const putIgnore = db.prepare('INSERT OR IGNORE INTO funding_research (symbol, ts, rate, source) VALUES (?, ?, ?, ?)')
  const now = Date.now()

  for (const e of u.universe) {
    const sym = e.instId
    const fam = sym.replace('-SWAP', '')
    const base = fam.replace('-USDT', '')
    const from = Math.max(START_TS, Math.floor(e.listTime / HOUR) * HOUR)

    // 1) OKX aylık dosyalar (10 aylık pencereler)
    const files = new Map<string, string>()
    for (let w = START_TS; w < now; w += 9 * 31 * 24 * HOUR) {
      const end = Math.min(w + 9 * 30 * 24 * HOUR, now)
      const det = await okxJson<{ details: Array<{ groupDetails: Array<{ filename: string; url: string }> }> }>(
        `/api/v5/public/market-data-history?module=3&instType=SWAP&instFamilyList=${fam}&dateAggrType=monthly&begin=${w}&end=${end}`, 'okx-mdh', 600)
      for (const d of det[0]?.details ?? []) for (const g of d.groupDetails) files.set(g.filename, g.url)
    }
    let okxRows = 0
    db.exec('BEGIN')
    for (const [filename, url] of [...files].sort()) {
      if (!/^[A-Z0-9-]+-fundingrates-\d{4}-\d{2}\.zip$/.test(filename)) continue
      const zip = await downloadZip(url, `${dir}okx/${filename}`, 'okx-dl', 300)
      if (!zip) continue
      for (const ent of readZipEntries(zip)) {
        for (const [ts, rate] of parseFundingCsv(ent.data.toString('utf8'), ['funding_time'], ['funding_rate'])) {
          if (ts >= from && ts < now) { put.run(sym, ts, rate, 'okx'); okxRows++ }
        }
      }
    }
    db.exec('COMMIT')

    // 2) OKX REST: son ~3 ay (aylık dosyalar henüz yayınlanmamış son kısım için)
    let after: number | null = null
    let restRows = 0
    db.exec('BEGIN')
    for (;;) {
      const page: Array<{ fundingTime: string; fundingRate: string; realizedRate: string }> = await okxJson(
        `/api/v5/public/funding-rate-history?instId=${sym}&limit=100${after === null ? '' : `&after=${after}`}`, `okx-fr-${sym}`, 250)
      if (page.length === 0) break
      for (const r of page) {
        const rate = Number(r.realizedRate !== '' ? r.realizedRate : r.fundingRate)
        if (Number.isFinite(rate)) { put.run(sym, Number(r.fundingTime), rate, 'okx'); restRows++ }
      }
      after = Number(page[page.length - 1].fundingTime)
    }
    db.exec('COMMIT')

    // 3) Binance (vekil): OKX'in kapsamadığı aralıklar = başlangıçtan ilk OKX kaydına kadar + OKX içindeki >9s boşluklar (örn. 2021-10..12, 2025-05).
    // Binance sembolünü önce çöz (1000-önekli olabilir).
    const okxTs = (db.prepare("SELECT ts FROM funding_research WHERE symbol = ? AND source = 'okx' ORDER BY ts").all(sym) as Array<{ ts: number }>).map((r) => r.ts)
    const holes: Array<[lo: number, hi: number]> = [] // açık aralıklar (lo, hi)
    holes.push([from - 1, okxTs[0] ?? now])
    for (let i = 1; i < okxTs.length; i++) if (okxTs[i] - okxTs[i - 1] > 9 * HOUR) holes.push([okxTs[i - 1], okxTs[i]])
    const inHole = (ts: number) => holes.some(([lo, hi]) => ts > lo && ts < hi)
    let bSym: string | null = null
    for (const cand of [`${base}USDT`, `1000${base}USDT`]) {
      const url = `https://data.binance.vision/data/futures/um/monthly/fundingRate/${cand}/${cand}-fundingRate-2025-06.zip`
      const z = await downloadZip(url, `${dir}binance/${cand}-fundingRate-2025-06.zip`, 'binance', 120)
      if (z) { bSym = cand; break }
    }
    let binRows = 0
    const missing: string[] = []
    if (bSym) {
      const d0 = new Date(from)
      db.exec('BEGIN')
      for (let y = d0.getUTCFullYear(), m = d0.getUTCMonth(); monthStart(y, m) < now; m++) {
        if (m > 11) { m = 0; y++ }
        const lo = monthStart(y, m)
        const hi = monthStart(y, m + 1)
        if (!holes.some(([hl, hh]) => hl < hi && hh > lo)) continue
        const tag = `${y}-${String(m + 1).padStart(2, '0')}`
        const fn = `${bSym}-fundingRate-${tag}.zip`
        const zip = await downloadZip(`https://data.binance.vision/data/futures/um/monthly/fundingRate/${bSym}/${fn}`, `${dir}binance/${fn}`, 'binance', 120)
        if (!zip) { missing.push(tag); continue }
        for (const ent of readZipEntries(zip)) {
          for (const [ts, rate] of parseFundingCsv(ent.data.toString('utf8'), ['calc_time'], ['last_funding_rate'])) {
            if (ts >= from && inHole(ts)) { putIgnore.run(sym, ts, rate, 'binance'); binRows++ }
          }
        }
      }
      db.exec('COMMIT')
    }
    console.log(`${sym}: okx dosya ${okxRows} + rest ${restRows}, binance(${bSym ?? 'yok'}) ${binRows}${missing.length ? `, binance eksik ay: ${missing.join(',')}` : ''}`)
  }
  db.close()
}

// ---- Rapor ----
function report(u: Universe): void {
  const out: string[] = []
  if (existsSync(path('candles1h.db'))) {
    const db = new DatabaseSync(path('candles1h.db'), { readOnly: true })
    out.push('== 1H mumlar ==')
    for (const e of u.universe) {
      const s = db.prepare('SELECT MIN(ts) a, MAX(ts) b, COUNT(*) n FROM candles_1h_research WHERE symbol = ?').get(e.instId) as { a: number | null; b: number | null; n: number }
      const gaps = db.prepare(`SELECT ts, d FROM (SELECT ts, ts - LAG(ts) OVER (ORDER BY ts) AS d FROM candles_1h_research WHERE symbol = ?) WHERE d > ?`).all(e.instId, HOUR) as Array<{ ts: number; d: number }>
      const missingHours = gaps.reduce((t, g) => t + g.d / HOUR - 1, 0)
      const big = gaps.sort((x, y) => y.d - x.d).slice(0, 3).map((g) => `${iso(g.ts - g.d + HOUR)}(${g.d / HOUR - 1}h)`).join(' ')
      out.push(`${e.instId}: ${s.a ? iso(s.a) : '-'} .. ${s.b ? iso(s.b) : '-'} n=${s.n} listed=${e.listTimeIso.slice(0, 10)} gaps=${gaps.length} missingHours=${missingHours}${big ? ` en büyük: ${big}` : ''}`)
    }
    db.close()
  }
  if (existsSync(path('funding.db'))) {
    const db = new DatabaseSync(path('funding.db'), { readOnly: true })
    out.push('== Fonlama ==')
    for (const e of u.universe) {
      const rows = db.prepare('SELECT source, MIN(ts) a, MAX(ts) b, COUNT(*) n FROM funding_research WHERE symbol = ? GROUP BY source ORDER BY a').all(e.instId) as Array<{ source: string; a: number; b: number; n: number }>
      const gaps = db.prepare(`SELECT COUNT(*) n, MAX(d) m FROM (SELECT ts - LAG(ts) OVER (ORDER BY ts) AS d FROM funding_research WHERE symbol = ?) WHERE d > ?`).get(e.instId, 9 * HOUR) as { n: number; m: number | null }
      out.push(`${e.instId}: ${rows.map((r) => `${r.source} ${iso(r.a).slice(0, 10)}..${iso(r.b).slice(0, 10)} n=${r.n}`).join(' | ') || 'veri yok'} ; >9s boşluk=${gaps.n}${gaps.m ? ` (en büyük ${gaps.m / HOUR}s)` : ''}`)
    }
    db.close()
  }
  console.log(out.join('\n'))
}

// ---- Sağlama: OKX'ten canlı çekilen mumlar ile radar.db ve candles1h.db karşılaştırılır (2026 öncesi örnekler) ----
async function check(): Promise<boolean> {
  const radar = new DatabaseSync(RADAR_DB, { readOnly: true })
  const mine = new DatabaseSync(path('candles1h.db'), { readOnly: true })
  let ok = true
  const samples = ['2021-01-01T00:00:00Z', '2020-03-12T12:00:00Z', '2022-06-15T08:00:00Z', '2024-01-10T00:00:00Z', '2025-05-05T05:00:00Z']
  for (const sym of MUST_HAVE) {
    for (const s of samples) {
      const ts = Date.parse(s)
      const live = (await okxJson<string[]>(`/api/v5/market/history-candles?instId=${sym}&bar=1H&limit=1&after=${ts + 1}`, 'okx-candles', 200))[0]
      const rd = radar.prepare('SELECT c FROM candles_1h WHERE symbol = ? AND ts = ?').get(sym, ts) as { c: number } | undefined
      const my = mine.prepare('SELECT c FROM candles_1h_research WHERE symbol = ? AND ts = ?').get(sym, ts) as { c: number } | undefined
      const okxClose = live && Number(live[0]) === ts ? Number(live[4]) : NaN
      const dev = (x: number | undefined) => (x === undefined || !Number.isFinite(okxClose) ? NaN : Math.abs(x - okxClose) / okxClose)
      const pass = dev(rd?.c) < 0.01 && dev(my?.c) < 0.01
      if (!pass) ok = false
      console.log(`${sym} ${s}: okx=${okxClose} radar=${rd?.c} research=${my?.c} sapma(radar)=${(dev(rd?.c) * 100).toFixed(4)}% ${pass ? 'OK' : 'HATA'}`)
    }
  }
  radar.close(); mine.close()
  return ok
}

// ---- Giriş ----
if (import.meta.main) {
  const cmd = process.argv[2] ?? 'all'
  const refresh = process.argv.includes('--refresh-universe')
  const u = await loadUniverse(refresh)
  if (cmd === 'candles' || cmd === 'all') await fetchCandles(u)
  if (cmd === 'funding' || cmd === 'all') await fetchFunding(u)
  if (cmd === 'check' || cmd === 'all') { if (!(await check())) process.exitCode = 1 }
  if (cmd === 'report' || cmd === 'all') report(u)
}
