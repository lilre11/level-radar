// Araştırma verisi: 1H mumlar + fonlama oranları (SALT OKUNUR), 4H/1D yeniden örnekleme ve ortak zaman çizelgesi (panel).
// Mühürlü hold-out: ts >= 2026-01-01 olan hiçbir satır, açık holdout bayrağı olmadan SQL'den bile dönmez.
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

export const HOUR_MS = 3_600_000
export const MINUTE_MS = 60_000
export const DAY_MS = 24 * HOUR_MS
/** Mühürlü hold-out sınırı (dahil değil): bu ve sonrası yalnızca holdout bayrağıyla okunur. */
export const HOLDOUT_TS = Date.UTC(2026, 0, 1)

export type ResearchTf = '1h' | '4h' | '1d'
export const TF_MS: Record<ResearchTf, number> = { '1h': HOUR_MS, '4h': 4 * HOUR_MS, '1d': DAY_MS }

export type SplitName = 'train' | 'validate' | 'trainval' | 'holdout'
/** [from, to) UTC ms. */
export const SPLITS: Record<SplitName, { from: number; to: number }> = {
  train: { from: Date.UTC(2020, 0, 1), to: Date.UTC(2024, 0, 1) },
  validate: { from: Date.UTC(2024, 0, 1), to: Date.UTC(2026, 0, 1) },
  trainval: { from: Date.UTC(2020, 0, 1), to: Date.UTC(2026, 0, 1) },
  holdout: { from: HOLDOUT_TS, to: Date.UTC(2100, 0, 1) },
}

export interface Bar {
  ts: number
  o: number
  h: number
  l: number
  c: number
  vol: number
}

export interface FundingEvent {
  ts: number
  rate: number
}

export interface LoadOptions {
  /** Araştırma mum DB'si (candles_1h_research). Yoksa dokunulmaz, oluşturulmaz. */
  researchDbPath?: string
  /** Yedek: radar.db candles_1h (yalnızca BTC/ETH, SALT OKUNUR). */
  radarDbPath?: string
  fundingDbPath?: string
  /** 1 dakikalık araştırma mum DB'si (candles_1m_research); yoksa loadMinute hata verir. */
  minuteDbPath?: string
  /** OKX SPOT 1H araştırma mum DB'si (candles_1h_spot; scripts/research/fetch-spot.ts); yoksa loadSpot1h hata verir. */
  spotDbPath?: string
  /** Binance USD-M akış DB'si (binance_1m, binance_oi_5m; scripts/research/fetch-flow.ts); yoksa akış yükleyicileri hata verir. */
  flowDbPath?: string
  /** true değilse ts >= HOLDOUT_TS hiçbir koşulda okunmaz. */
  holdout?: boolean
}

export const DEFAULT_PATHS = {
  researchDbPath: 'data/research/candles1h.db',
  radarDbPath: 'data/radar.db',
  fundingDbPath: 'data/research/funding.db',
  minuteDbPath: 'data/research/candles1m.db',
  spotDbPath: 'data/research/spot1h.db',
  flowDbPath: 'data/research/flow.db',
}

/** [fromTs, toTs) isteğini doğrular ve SQL için hold-out'a kırpılmış üst sınırı döndürür. */
export function sealedUpper(toTs: number, holdout: boolean | undefined): number {
  if (holdout === true) return toTs
  if (toTs > HOLDOUT_TS) throw new Error(`hold-out mühürlü: ${new Date(toTs).toISOString()} > 2026-01-01 (--holdout gerekir)`)
  return Math.min(toTs, HOLDOUT_TS)
}

function openReadOnly(path: string): DatabaseSync | null {
  // Var olmayan dosya açılmaz: açmak boş bir DB yaratıp başka bir işçiyle yarışabilir.
  if (!existsSync(path)) return null
  return new DatabaseSync(path, { readOnly: true })
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
}

function rowsToBars(rows: Record<string, unknown>[]): Bar[] {
  return rows.map((r) => ({ ts: Number(r.ts), o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c), vol: Number(r.vol) }))
}

export function isMajor(symbol: string): boolean {
  return /^(BTC|ETH)([-_/]|USDT|USD|$)/.test(symbol)
}

/** Bir sembolün [fromTs, toTs) 1H mumları; önce araştırma DB'si, yoksa BTC/ETH için radar.db. */
export function loadHourly(symbol: string, fromTs: number, toTs: number, opts: LoadOptions = {}): Bar[] {
  const upper = sealedUpper(toTs, opts.holdout)
  const research = openReadOnly(opts.researchDbPath ?? DEFAULT_PATHS.researchDbPath)
  if (research) {
    try {
      if (hasTable(research, 'candles_1h_research')) {
        const rows = research
          .prepare('SELECT ts, o, h, l, c, vol FROM candles_1h_research WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts')
          .all(symbol, fromTs, upper) as Record<string, unknown>[]
        if (rows.length > 0) return rowsToBars(rows)
      }
    } finally {
      research.close()
    }
  }
  if (!isMajor(symbol)) throw new Error(`${symbol}: araştırma DB'sinde veri yok (radar.db yedeği yalnızca BTC/ETH)`)
  const radar = openReadOnly(opts.radarDbPath ?? DEFAULT_PATHS.radarDbPath)
  if (!radar) throw new Error(`${symbol}: ne araştırma DB'sinde ne radar.db'de veri var`)
  try {
    const rows = radar
      .prepare('SELECT ts, o, h, l, c, vol_coin AS vol FROM candles_1h WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts')
      .all(symbol, fromTs, upper) as Record<string, unknown>[]
    return rowsToBars(rows)
  } finally {
    radar.close()
  }
}

/**
 * Bir sembolün [fromTs, toTs) 1 dakikalık mumları (data/research/candles1m.db, scripts/research/fetch-1m.ts); 1H yükleyici
 * gibi hold-out'a mühürlü. Veri yoksa hata verir (yedek yok). Satırlar tek tek okunur (iterate): 3M+ satırda bellek ikiye
 * katlanmaz. Yalnızca açıkça radar.db verildiğinde (--minute-db data/radar.db, duman koşuları) radar şeması candles_1m okunur.
 */
export function loadMinute(symbol: string, fromTs: number, toTs: number, opts: LoadOptions = {}): Bar[] {
  const upper = sealedUpper(toTs, opts.holdout)
  const db = openReadOnly(opts.minuteDbPath ?? DEFAULT_PATHS.minuteDbPath)
  if (!db) throw new Error(`${symbol}: 1m araştırma DB'si yok (node scripts/research/fetch-1m.ts)`)
  try {
    const sql = hasTable(db, 'candles_1m_research')
      ? 'SELECT ts, o, h, l, c, vol FROM candles_1m_research WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts'
      : hasTable(db, 'candles_1m')
        ? 'SELECT ts, o, h, l, c, vol_coin AS vol FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts'
        : null
    if (sql === null) throw new Error(`${symbol}: 1m araştırma DB'sinde candles_1m_research tablosu yok`)
    const out: Bar[] = []
    for (const r of db.prepare(sql).iterate(symbol, fromTs, upper) as Iterable<Record<string, unknown>>) {
      out.push({ ts: Number(r.ts), o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c), vol: Number(r.vol) })
    }
    return out
  } finally {
    db.close()
  }
}

/** Perp instId'sinin OKX spot çifti: 'BTC-USDT-SWAP' -> 'BTC-USDT'. Spot instId verilirse aynen döner. */
export function spotInstId(perpOrSpot: string): string {
  if (!/^[A-Z0-9]+-USDT(-SWAP)?$/.test(perpOrSpot)) throw new Error(`${perpOrSpot}: spot çifti eşlenemiyor (X-USDT-SWAP bekleniyor)`)
  return perpOrSpot.replace(/-SWAP$/, '')
}

/**
 * Bir sembolün [fromTs, toTs) OKX SPOT 1H mumları (data/research/spot1h.db, scripts/research/fetch-spot.ts); perp 1H yükleyici gibi
 * hold-out'a mühürlü. Sembol perp ('BTC-USDT-SWAP') ya da spot ('BTC-USDT') instId olabilir. Veri yoksa hata verir (yedek yok).
 * vol = taban coin cinsinden hacim.
 */
export function loadSpot1h(symbol: string, fromTs: number, toTs: number, opts: LoadOptions = {}): Bar[] {
  const upper = sealedUpper(toTs, opts.holdout)
  const spot = spotInstId(symbol)
  const db = openReadOnly(opts.spotDbPath ?? DEFAULT_PATHS.spotDbPath)
  if (!db) throw new Error(`${symbol}: spot 1H araştırma DB'si yok (node scripts/research/fetch-spot.ts)`)
  try {
    if (!hasTable(db, 'candles_1h_spot')) throw new Error(`${symbol}: spot DB'sinde candles_1h_spot tablosu yok`)
    const rows = db
      .prepare('SELECT ts, o, h, l, c, vol FROM candles_1h_spot WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts')
      .all(spot, fromTs, upper) as Record<string, unknown>[]
    return rowsToBars(rows)
  } finally {
    db.close()
  }
}

/** Binance USD-M 1m mumu: Bar (vol = taban varlık hacmi) + akış alanları. Sembol Binance biçiminde (BTCUSDT). */
export interface FlowBar extends Bar {
  closeTime: number
  quoteVol: number
  trades: number
  takerBuyVol: number
  takerBuyQuoteVol: number
}

/** Binance 5 dakikalık metrik satırı (açık faiz + oran serileri); ts = dosyadaki create_time (UTC ms). Boş değer NaN. */
export interface OiPoint {
  ts: number
  sumOi: number
  sumOiValue: number
  countTopLongShort: number
  sumTopLongShort: number
  countLongShort: number
  sumTakerLongShortVol: number
}

const num = (v: unknown): number => (v === null || v === undefined ? NaN : Number(v))

function openFlowDb(opts: LoadOptions, symbol: string): DatabaseSync {
  const db = openReadOnly(opts.flowDbPath ?? DEFAULT_PATHS.flowDbPath)
  if (!db) throw new Error(`${symbol}: akış DB'si yok (node scripts/research/fetch-flow.ts)`)
  return db
}

/** Bir sembolün [fromTs, toTs) Binance 1m mumları (flow.db binance_1m); hold-out'a mühürlü, satır satır okunur. */
export function loadBinance1m(symbol: string, fromTs: number, toTs: number, opts: LoadOptions = {}): FlowBar[] {
  const upper = sealedUpper(toTs, opts.holdout)
  const db = openFlowDb(opts, symbol)
  try {
    if (!hasTable(db, 'binance_1m')) throw new Error(`${symbol}: akış DB'sinde binance_1m tablosu yok`)
    const out: FlowBar[] = []
    const q = db.prepare('SELECT ts, o, h, l, c, vol, close_time, quote_vol, trades, taker_buy_vol, taker_buy_quote_vol FROM binance_1m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts')
    for (const r of q.iterate(symbol, fromTs, upper) as Iterable<Record<string, unknown>>) {
      out.push({
        ts: Number(r.ts), o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c), vol: Number(r.vol),
        closeTime: Number(r.close_time), quoteVol: Number(r.quote_vol), trades: Number(r.trades),
        takerBuyVol: Number(r.taker_buy_vol), takerBuyQuoteVol: Number(r.taker_buy_quote_vol),
      })
    }
    return out
  } finally {
    db.close()
  }
}

/** S10 için yalın Binance 1m mumu: Bar + taker alış hacmi (coin). 3M+ satırda bellek için yalnızca gereken alanlar. */
export interface TakerBar extends Bar {
  takerBuyVol: number
}

/** Bir sembolün [fromTs, toTs) Binance 1m mumları, yalın (flow.db binance_1m); hold-out'a mühürlü, satır satır okunur. */
export function loadBinanceTaker1m(symbol: string, fromTs: number, toTs: number, opts: LoadOptions = {}): TakerBar[] {
  const upper = sealedUpper(toTs, opts.holdout)
  const db = openFlowDb(opts, symbol)
  try {
    if (!hasTable(db, 'binance_1m')) throw new Error(`${symbol}: akış DB'sinde binance_1m tablosu yok`)
    const out: TakerBar[] = []
    const q = db.prepare('SELECT ts, o, h, l, c, vol, taker_buy_vol FROM binance_1m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts')
    for (const r of q.iterate(symbol, fromTs, upper) as Iterable<Record<string, unknown>>) {
      out.push({ ts: Number(r.ts), o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c), vol: Number(r.vol), takerBuyVol: Number(r.taker_buy_vol) })
    }
    return out
  } finally {
    db.close()
  }
}

/** Bir sembolün [fromTs, toTs) 5 dakikalık açık faiz/oran satırları (flow.db binance_oi_5m); hold-out'a mühürlü. */
export function loadOi5m(symbol: string, fromTs: number, toTs: number, opts: LoadOptions = {}): OiPoint[] {
  const upper = sealedUpper(toTs, opts.holdout)
  const db = openFlowDb(opts, symbol)
  try {
    if (!hasTable(db, 'binance_oi_5m')) throw new Error(`${symbol}: akış DB'sinde binance_oi_5m tablosu yok`)
    const rows = db
      .prepare('SELECT ts, sum_oi, sum_oi_value, count_toptrader_ls, sum_toptrader_ls, count_ls, sum_taker_ls_vol FROM binance_oi_5m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts')
      .all(symbol, fromTs, upper) as Record<string, unknown>[]
    return rows.map((r) => ({
      ts: Number(r.ts), sumOi: num(r.sum_oi), sumOiValue: num(r.sum_oi_value), countTopLongShort: num(r.count_toptrader_ls),
      sumTopLongShort: num(r.sum_toptrader_ls), countLongShort: num(r.count_ls), sumTakerLongShortVol: num(r.sum_taker_ls_vol),
    }))
  } finally {
    db.close()
  }
}

/** 1m mumlarından kurulan (60 dakikası tam) 1H yüksek/düşük ile 1H mumların karşılaştırması (S9 §2 tutarlılık tanısı). */
export function minuteHourlyConsistency(minute: Bar[], hourly: Bar[]): { compared: number; mismatched: number; maxRelDiff: number } {
  const byTs = new Map<number, Bar>(hourly.map((b) => [b.ts, b]))
  let compared = 0, mismatched = 0, maxRelDiff = 0
  let i = 0
  while (i < minute.length) {
    const start = minute[i].ts - (minute[i].ts % HOUR_MS)
    let h = -Infinity, l = Infinity, n = 0
    for (; i < minute.length && minute[i].ts < start + HOUR_MS; i++, n++) {
      if (minute[i].h > h) h = minute[i].h
      if (minute[i].l < l) l = minute[i].l
    }
    const ref = byTs.get(start)
    if (n !== 60 || !ref) continue
    compared++
    const d = Math.max(Math.abs(h - ref.h) / ref.h, Math.abs(l - ref.l) / ref.l)
    if (d > 1e-12) mismatched++
    if (d > maxRelDiff) maxRelDiff = d
  }
  return { compared, mismatched, maxRelDiff }
}

/** [fromTs, toTs) fonlama olayları; DB/tablo yoksa boş (motor kötümser varsayılana düşer). */
export function loadFunding(symbol: string, fromTs: number, toTs: number, opts: LoadOptions = {}): FundingEvent[] {
  const upper = sealedUpper(toTs, opts.holdout)
  const db = openReadOnly(opts.fundingDbPath ?? DEFAULT_PATHS.fundingDbPath)
  if (!db) return []
  try {
    if (!hasTable(db, 'funding_research')) return []
    const rows = db
      .prepare('SELECT ts, rate FROM funding_research WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts')
      .all(symbol, fromTs, upper) as Record<string, unknown>[]
    return rows.map((r) => ({ ts: Number(r.ts), rate: Number(r.rate) }))
  } finally {
    db.close()
  }
}

export interface SourcedFundingEvent extends FundingEvent {
  source: string
}

/** [fromTs, toTs) fonlama olayları kaynak sütunuyla ('okx' | 'binance'; S11 §1 kaynak kuralı); loadFunding gibi mühürlü. */
export function loadFundingSourced(symbol: string, fromTs: number, toTs: number, opts: LoadOptions = {}): SourcedFundingEvent[] {
  const upper = sealedUpper(toTs, opts.holdout)
  const db = openReadOnly(opts.fundingDbPath ?? DEFAULT_PATHS.fundingDbPath)
  if (!db) return []
  try {
    if (!hasTable(db, 'funding_research')) return []
    const rows = db
      .prepare('SELECT ts, rate, source FROM funding_research WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts')
      .all(symbol, fromTs, upper) as Record<string, unknown>[]
    return rows.map((r) => ({ ts: Number(r.ts), rate: Number(r.rate), source: String(r.source) }))
  } finally {
    db.close()
  }
}

/** Fonlama kayıtlarının yalnızca zaman damgası ve kaynağı (kapsam kuralları için; oran okunmaz); mühürlü. */
export function loadFundingTs(symbol: string, fromTs: number, toTs: number, opts: LoadOptions = {}): { ts: number; source: string }[] {
  const upper = sealedUpper(toTs, opts.holdout)
  const db = openReadOnly(opts.fundingDbPath ?? DEFAULT_PATHS.fundingDbPath)
  if (!db) return []
  try {
    if (!hasTable(db, 'funding_research')) return []
    const rows = db.prepare('SELECT ts, source FROM funding_research WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts').all(symbol, fromTs, upper) as Record<string, unknown>[]
    return rows.map((r) => ({ ts: Number(r.ts), source: String(r.source) }))
  } finally {
    db.close()
  }
}

/** Spot 1H mumlarının yalnızca zaman damgaları (kapsam kuralları için; fiyat okunmaz); loadSpot1h gibi mühürlü. */
export function loadSpot1hTs(symbol: string, fromTs: number, toTs: number, opts: LoadOptions = {}): number[] {
  const upper = sealedUpper(toTs, opts.holdout)
  const spot = spotInstId(symbol)
  const db = openReadOnly(opts.spotDbPath ?? DEFAULT_PATHS.spotDbPath)
  if (!db) throw new Error(`${symbol}: spot 1H araştırma DB'si yok (node scripts/research/fetch-spot.ts)`)
  try {
    if (!hasTable(db, 'candles_1h_spot')) throw new Error(`${symbol}: spot DB'sinde candles_1h_spot tablosu yok`)
    const rows = db.prepare('SELECT ts FROM candles_1h_spot WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts').all(spot, fromTs, upper) as Record<string, unknown>[]
    return rows.map((r) => Number(r.ts))
  } finally {
    db.close()
  }
}

/**
 * 1H mumları UTC hizalı daha büyük çerçeveye toplar (4H: 00/04/08.., 1D: 00:00).
 * Yalnızca tüm saatleri bulunan kovalar üretilir; eksik kova (ör. sondaki yarım gün) atlanır.
 */
export function resample(hourly: Bar[], tf: ResearchTf): Bar[] {
  const size = TF_MS[tf]
  if (size === HOUR_MS) return hourly.slice()
  const need = size / HOUR_MS
  const out: Bar[] = []
  let cur: Bar | null = null
  let n = 0
  const flush = (): void => {
    if (cur && n === need) out.push(cur)
  }
  for (const b of hourly) {
    const start = b.ts - (b.ts % size)
    if (!cur || cur.ts !== start) {
      flush()
      cur = { ts: start, o: b.o, h: b.h, l: b.l, c: b.c, vol: b.vol }
      n = 1
      continue
    }
    cur.h = Math.max(cur.h, b.h)
    cur.l = Math.min(cur.l, b.l)
    cur.c = b.c
    cur.vol += b.vol
    n++
  }
  flush()
  return out
}

/** Sembollerin ortak zaman çizelgesine hizalanmış serileri; eksik mum NaN. */
export interface Panel {
  tf: ResearchTf
  tfMs: number
  ts: number[]
  symbols: string[]
  o: Record<string, number[]>
  h: Record<string, number[]>
  l: Record<string, number[]>
  c: Record<string, number[]>
  vol: Record<string, number[]>
}

export function buildPanel(barsBySymbol: Record<string, Bar[]>, tf: ResearchTf): Panel {
  const symbols = Object.keys(barsBySymbol)
  const tsSet = new Set<number>()
  for (const s of symbols) for (const b of barsBySymbol[s]) tsSet.add(b.ts)
  const ts = [...tsSet].sort((a, b) => a - b)
  const index = new Map(ts.map((t, i) => [t, i]))
  const panel: Panel = { tf, tfMs: TF_MS[tf], ts, symbols, o: {}, h: {}, l: {}, c: {}, vol: {} }
  for (const s of symbols) {
    const fill = (): number[] => new Array<number>(ts.length).fill(NaN)
    const o = fill(), h = fill(), l = fill(), c = fill(), vol = fill()
    for (const b of barsBySymbol[s]) {
      const i = index.get(b.ts) as number
      o[i] = b.o; h[i] = b.h; l[i] = b.l; c[i] = b.c; vol[i] = b.vol
    }
    panel.o[s] = o; panel.h[s] = h; panel.l[s] = l; panel.c[s] = c; panel.vol[s] = vol
  }
  return panel
}

/** Paneli ilk k+1 muma (0..k dahil) kırpar; ileriye bakma testi için. */
export function truncatePanel(p: Panel, k: number): Panel {
  const cut = (rec: Record<string, number[]>): Record<string, number[]> =>
    Object.fromEntries(Object.entries(rec).map(([s, a]) => [s, a.slice(0, k + 1)]))
  return { ...p, ts: p.ts.slice(0, k + 1), o: cut(p.o), h: cut(p.h), l: cut(p.l), c: cut(p.c), vol: cut(p.vol) }
}
