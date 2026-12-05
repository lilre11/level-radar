// S7: funding kalabalık filtresi (ön kayıt docs/research/2026-12-05-on-kayit.md §3 S7).
// Taban: S1-DC-1D-20 ve S1-MA-1D-(20,100) (trend.ts, aynen). Filtre yalnızca TAZE giriş anında (taban pozisyonunun
// yön değiştirdiği / düzden çıktığı mum) uygulanır:
//   F = giriş mumunun kapanışında ya da öncesinde gerçekleşmiş son 3 funding oranının ortalaması (8 saatlik oran).
//   skip-X: F > +X iken yeni long, F < −X iken yeni short açılmaz; taban pozisyon bitene (ya da yön değiştirene) kadar düz kalınır.
//   flip-X: aynı koşulda karşı yönde girilir; çıkış taban işlemin çıkışıyla aynı mumda olur (tabanın aynalı işlemi).
// Yorumlar (ön kayıtta açık olmayan noktalar): (1) flip çıkışı = taban işlemin çıkışı; (2) 2021-01-01'den önceki mumlarda
// girilen taban işlemler (ön kayıt: 2020'de S7 düz) filtrelenemez, düz sayılır ve sonraki taze girişe kadar düz kalır;
// (3) F hesaplanamıyorsa (3'ten az olay) giriş yapılmaz.
// Funding olayları DB'den bu modülde okunur; bu yüzden filtre saf fonksiyona (fundingFilterPositions) ayrıldı ve
// yalnızca yerleşim zamanı ≤ mum kapanışı olan olayları kullanır (kırpma değişmezliği testi bunu ayrıca sınar).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { HOLDOUT_TS, loadFunding } from '../data.ts'
import type { FundingEvent, Panel } from '../data.ts'
import type { Params, Strategy, Variant } from '../strategy.ts'
import { trendPositions } from './trend.ts'

const MIN_MS = 60_000
const SLOT_MS = 8 * 3_600_000
const LAST_N = 3
/** Çalışma koşulu ve S7 etkin dönemi: 2021-01-01..2025-12-31 (2026 mühürlü, hiçbir zaman okunmaz). */
export const COVERAGE_FROM = Date.UTC(2021, 0, 1)
export const COVERAGE_TO = HOLDOUT_TS
export const MIN_COVERAGE = 0.9

const universePath = fileURLToPath(new URL('../../../data/research/universe.json', import.meta.url))
const fundingDbPath = fileURLToPath(new URL('../../../data/research/funding.db', import.meta.url))

interface Prepared {
  ts: number[]
  rate: number[]
}

/** Zaman damgasını dakikaya yuvarlar, aynı 8 saatlik yuvadaki yinelenen olaylardan ilkini tutar. */
function prepare(events: FundingEvent[]): Prepared {
  const sorted = events.map((e) => ({ ts: Math.round(e.ts / MIN_MS) * MIN_MS, rate: e.rate })).sort((a, b) => a.ts - b.ts)
  const out: Prepared = { ts: [], rate: [] }
  let lastSlot = NaN
  for (const e of sorted) {
    const slot = Math.round(e.ts / SLOT_MS)
    if (slot === lastSlot) continue
    lastSlot = slot
    out.ts.push(e.ts)
    out.rate.push(e.rate)
  }
  return out
}

/** time anında ya da öncesinde yerleşmiş son 3 oranın ortalaması; 3'ten az olay varsa NaN. */
function lastMean(p: Prepared, time: number): number {
  let lo = 0, hi = p.ts.length // p.ts[j] <= time olan son j'yi ara
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (p.ts[mid] <= time) lo = mid + 1
    else hi = mid
  }
  if (lo < LAST_N) return NaN
  let s = 0
  for (let j = lo - LAST_N; j < lo; j++) s += p.rate[j]
  return s / LAST_N
}

/** Taban (S1) pozisyonuna filtre uygular. params: trend parametreleri + mode ('skip'|'flip') + x (8 saatlik oran, kesir). */
export function fundingFilterPositions(
  panel: Panel,
  params: Params,
  funding: Record<string, FundingEvent[]>,
): Record<string, number[]> {
  const mode = String(params.mode)
  if (mode !== 'skip' && mode !== 'flip') throw new Error(`bilinmeyen mod: ${mode}`)
  const x = Number(params.x)
  const base = trendPositions(panel, params)
  const out: Record<string, number[]> = {}
  for (const s of panel.symbols) {
    const ev = prepare(funding[s] ?? [])
    const pos = new Array<number>(panel.ts.length).fill(0)
    let prevDir = 0
    let mult = 0
    for (let i = 0; i < panel.ts.length; i++) {
      const v = base[s][i]
      const dir = v > 0 ? 1 : v < 0 ? -1 : 0
      if (dir !== prevDir) {
        // Taze giriş (düzden ya da ters yönden). Düze dönüş çarpanı sıfırlar.
        if (dir === 0 || panel.ts[i] < COVERAGE_FROM) mult = 0
        else {
          const f = lastMean(ev, panel.ts[i] + panel.tfMs)
          if (!Number.isFinite(f)) mult = 0
          else if ((dir === 1 && f > x) || (dir === -1 && f < -x)) mult = mode === 'skip' ? 0 : -1
          else mult = 1
        }
        prevDir = dir
      }
      pos[i] = mult === 0 ? 0 : v * mult
    }
    out[s] = pos
  }
  return out
}

/** Sembol başına 2021-01-01..2025-12-31 yerleşim yuvası kapsamı (yuva sayısı / beklenen). */
export function slotCoverage(events: FundingEvent[]): { slots: number; expected: number; coverage: number } {
  const expected = (COVERAGE_TO - COVERAGE_FROM) / SLOT_MS
  const inWindow = events.filter((e) => e.ts >= COVERAGE_FROM && e.ts < COVERAGE_TO)
  const slots = new Set(inWindow.map((e) => Math.round(e.ts / SLOT_MS))).size
  return { slots, expected, coverage: slots / expected }
}

let universeCache: string[] | null = null
function universeAll(): string[] {
  if (universeCache) return universeCache
  const u = JSON.parse(readFileSync(universePath, 'utf8')) as { universe: { instId: string }[] }
  universeCache = u.universe.map((x) => x.instId)
  return universeCache
}

const fundingCache = new Map<string, FundingEvent[]>()
/** Yalnızca [2020-01-01, 2026-01-01) okunur (mühürlü); DB salt okunur açılır. */
function loadAllFunding(symbols: string[]): Record<string, FundingEvent[]> {
  const out: Record<string, FundingEvent[]> = {}
  for (const s of symbols) {
    let ev = fundingCache.get(s)
    if (!ev) {
      ev = loadFunding(s, Date.UTC(2020, 0, 1), HOLDOUT_TS, { fundingDbPath })
      fundingCache.set(s, ev)
    }
    out[s] = ev
  }
  return out
}

let eligibleCache: string[] | null = null
/** Kapsamı ≥ %90 olan evren sembolleri; BTC ya da ETH sağlamazsa S7 çalışmaz (hata). */
export function eligibleSymbols(): string[] {
  if (eligibleCache) return eligibleCache
  const all = universeAll()
  const ev = loadAllFunding(all)
  const ok = all.filter((s) => slotCoverage(ev[s]).coverage >= MIN_COVERAGE)
  for (const m of ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']) {
    if (!ok.includes(m)) throw new Error(`S7 çalışmaz: ${m} funding kapsamı < %${MIN_COVERAGE * 100}`)
  }
  eligibleCache = ok
  return ok
}

const dcBase: Params = { kind: 'DC', n: 20 }
const maBase: Params = { kind: 'MA', fast: 20, slow: 100 }
const variant = (id: string, base: Params, mode: 'skip' | 'flip', x: number): Variant => ({ id, params: { ...base, mode, x } })

export const s7Funding: Strategy = {
  name: 's7-funding',
  tf: '1d',
  get symbols(): string[] {
    return eligibleSymbols()
  },
  // trend.ts ile aynı ısınma (en uzun gösterge + σ̂ + durum makinesi payı).
  warmupDays: 400,
  variants: () => [
    variant('DC-1D-20-skip0.03', dcBase, 'skip', 0.0003),
    variant('DC-1D-20-skip0.05', dcBase, 'skip', 0.0005),
    variant('DC-1D-20-flip0.05', dcBase, 'flip', 0.0005),
    variant('MA-1D-20-100-skip0.03', maBase, 'skip', 0.0003),
    variant('MA-1D-20-100-skip0.05', maBase, 'skip', 0.0005),
    variant('MA-1D-20-100-flip0.05', maBase, 'flip', 0.0005),
  ],
  positions: (panel, params) => fundingFilterPositions(panel, params, loadAllFunding(panel.symbols)),
}
