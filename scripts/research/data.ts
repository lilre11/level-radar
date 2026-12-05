// Araştırma verisi: 1H mumlar + fonlama oranları (SALT OKUNUR), 4H/1D yeniden örnekleme ve ortak zaman çizelgesi (panel).
// Mühürlü hold-out: ts >= 2026-01-01 olan hiçbir satır, açık holdout bayrağı olmadan SQL'den bile dönmez.
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

export const HOUR_MS = 3_600_000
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
  /** true değilse ts >= HOLDOUT_TS hiçbir koşulda okunmaz. */
  holdout?: boolean
}

export const DEFAULT_PATHS = {
  researchDbPath: 'data/research/candles1h.db',
  radarDbPath: 'data/radar.db',
  fundingDbPath: 'data/research/funding.db',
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
