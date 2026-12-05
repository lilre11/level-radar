// S3: gün içi / haftanın günü mevsimselliği (ön kayıt docs/research/2026-12-05-on-kayit.md §3 S3).
// Her ay başında 2020-01-01'den bir önceki ay sonuna kadar (genişleyen pencere) tüm evrende havuzlanmış ortalama
// getiriye göre en iyi k saat/gün long, (LS varyantlarda) en kötü k saat/gün short. İlk işlem 2020-07 (6 ay geçmiş).
// Boyutlandırma §1: w = min(1, 0.40/σ̂), σ̂ = son 30 kapanmış 1D log getirinin std'si × √365; girişte sabit.
// Portföy: o an aktif (σ̂ hesaplanabilen) kolların eşit ağırlıklı ortalaması => pos = w/N_aktif.
// Gecikme (--delay 1) motorda bir sinyal mumu kaydırır: H varyantlarda 1 saat, D varyantlarda 1 gün (tf farkı).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DAY_MS, HOUR_MS } from '../data.ts'
import type { Panel, ResearchTf } from '../data.ts'
import type { Params, Strategy, Variant } from '../strategy.ts'

/** Genişleyen pencerenin sabit başlangıcı (kodda sabit: kırpılmış/uzun yüklenen panel sonucu değiştirmesin). */
export const WINDOW_START = Date.UTC(2020, 0, 1)
export const MIN_HISTORY_MONTHS = 6
const TARGET_VOL = 0.4
const VOL_DAYS = 30

function monthIndex(ts: number): number {
  const d = new Date(ts)
  return d.getUTCFullYear() * 12 + d.getUTCMonth()
}

/** H: UTC saati (0..23); D: haftanın günü (0=Pazar..6). Mumun AÇILIŞ zamanına göre. */
function bucketOf(ts: number, kind: string): number {
  return kind === 'H' ? Math.floor(ts / HOUR_MS) % 24 : (Math.floor(ts / DAY_MS) + 4) % 7
}

interface Selection {
  long: Set<number>
  short: Set<number>
}

/** Ortalamaya göre en yüksek k kova long, en düşük k kova short; eşitlikte küçük kova önce. Eksik kova varsa seçim yok. */
function select(sum: number[], cnt: number[], k: number, withShort: boolean): Selection | null {
  const nb = sum.length
  if (cnt.some((c) => c === 0)) return null
  const order = Array.from({ length: nb }, (_, b) => b).sort((a, b) => sum[b] / cnt[b] - sum[a] / cnt[a] || a - b)
  return { long: new Set(order.slice(0, k)), short: new Set(withShort ? order.slice(nb - k) : []) }
}

function sampleStd(x: number[]): number {
  let m = 0
  for (const v of x) m += v
  m /= x.length
  let s = 0
  for (const v of x) s += (v - m) ** 2
  return Math.sqrt(s / (x.length - 1))
}

/**
 * pos[s][i]: i. mumun kapanışında karar, (i+1). mumda (açılış ts[i]+tf) tutulur. Yalnızca 0..i verisi kullanılır.
 * Aynı yönde bitişik saatler tek işlemdir: ağırlık girişte sabit kalır, sonraki saatlerde aynen taşınır.
 * Bir kol yalnızca işlem dizisinin ilk mumunda girer (ortada aktifleşen kol brüt toplamı 1'in üstüne çıkarmasın).
 */
function seasonalityPositions(panel: Panel, params: Params): Record<string, number[]> {
  const kind = String(params.kind)
  const withShort = params.short === true
  const nb = kind === 'H' ? 24 : 7
  const k = kind === 'H' ? 3 : 1
  const tf = panel.tfMs
  const n = panel.ts.length
  const firstTradeMonth = monthIndex(WINDOW_START) + MIN_HISTORY_MONTHS

  const out: Record<string, number[]> = {}
  for (const s of panel.symbols) out[s] = new Array<number>(n).fill(0)
  // Kol başına son 31 ardışık günlük kapanış (30 log getiri) ve σ̂.
  const closes: Record<string, number[]> = {}
  const lastDay: Record<string, number> = {}
  const sigma: Record<string, number> = {}
  for (const s of panel.symbols) { closes[s] = []; lastDay[s] = NaN; sigma[s] = NaN }

  const sum = new Array<number>(nb).fill(0)
  const cnt = new Array<number>(nb).fill(0)
  let curMonth = NaN
  let sel: Selection | null = null
  let prevDir = 0

  for (let i = 0; i < n; i++) {
    const ts = panel.ts[i]
    const closesDay = (ts + tf) % DAY_MS === 0
    for (const s of panel.symbols) {
      const c = panel.c[s][i]
      if (closesDay) {
        const day = Math.floor(ts / DAY_MS)
        if (!Number.isFinite(c)) { closes[s] = []; sigma[s] = NaN } else {
          if (day - lastDay[s] !== 1) closes[s] = []
          lastDay[s] = day
          closes[s].push(c)
          if (closes[s].length > VOL_DAYS + 1) closes[s].shift()
          if (closes[s].length === VOL_DAYS + 1) {
            const lr: number[] = []
            for (let j = 1; j < closes[s].length; j++) lr.push(Math.log(closes[s][j] / closes[s][j - 1]))
            sigma[s] = sampleStd(lr) * Math.sqrt(365)
          } else sigma[s] = NaN
        }
      }
      // Havuzlanmış getiri: bu mumun getirisi mumun açılış kovasına yazılır.
      if (i > 0 && ts >= WINDOW_START && ts - panel.ts[i - 1] === tf) {
        const p = panel.c[s][i - 1]
        if (Number.isFinite(c) && Number.isFinite(p)) {
          const b = bucketOf(ts, kind)
          sum[b] += c / p - 1
          cnt[b]++
        }
      }
    }

    // Hedef mum (i+1) takvimde ts+tf; ay değiştiyse seçimi bu ana kadarki (dahil) veriyle yenile.
    const target = ts + tf
    const mo = monthIndex(target)
    if (mo !== curMonth) {
      curMonth = mo
      sel = mo >= firstTradeMonth ? select(sum, cnt, k, withShort) : null
    }
    const b = bucketOf(target, kind)
    const dir = sel === null ? 0 : sel.long.has(b) ? 1 : sel.short.has(b) ? -1 : 0
    const runStart = dir !== prevDir

    let active = 0
    for (const s of panel.symbols) if (Number.isFinite(panel.c[s][i]) && sigma[s] > 0) active++

    if (dir !== 0) {
      for (const s of panel.symbols) {
        if (!(Number.isFinite(panel.c[s][i]) && sigma[s] > 0)) continue
        const prev = i > 0 ? out[s][i - 1] : 0
        if (!runStart && prev !== 0 && Math.sign(prev) === dir) out[s][i] = prev
        else if (runStart) out[s][i] = (dir * Math.min(1, TARGET_VOL / sigma[s])) / active
      }
    }
    prevDir = dir
  }
  return out
}

function lazyUniverse(): string[] {
  const path = fileURLToPath(new URL('../../../data/research/universe.json', import.meta.url))
  const u = JSON.parse(readFileSync(path, 'utf8')) as { universe: { instId: string }[] }
  return u.universe.map((x) => x.instId)
}

function makeSeasonality(name: string, tf: ResearchTf, kind: 'H' | 'D'): Strategy {
  let symbols: string[] | null = null
  const variants: Variant[] = [
    { id: `${kind}-LS`, params: { kind, short: true } },
    { id: `${kind}-L`, params: { kind, short: false } },
  ]
  return {
    name,
    tf,
    // universe.json'dan tembel okunur (git dışı veri; testler panel verip positions'ı doğrudan çağırır).
    get symbols(): string[] {
      return (symbols ??= lazyUniverse())
    },
    // Genişleyen pencere 2020-01-01'den başlar: yükleme her ayrımda en az bu kadar geriye gitmeli.
    warmupDays: 2200,
    variants: () => variants,
    positions: seasonalityPositions,
  }
}

export const seasonalityH = makeSeasonality('s3-seasonality-h', '1h', 'H')
export const seasonalityD = makeSeasonality('s3-seasonality-d', '1d', 'D')
export { seasonalityPositions }
