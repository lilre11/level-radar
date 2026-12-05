// S4 (ön kayıt 2026-12-05): aşırı 1H hareket sonrası kısa vadeli dönüş. Izgara Z {3,4} x H {4,12,24} = 6 varyant.
//
// Kural (t mumunun kapanışında, yalnızca t'ye kadarki veri):
//   r_t = ln(C_t / C_{t-1}); sigma_t = r'nin t-720..t-1 aralığındaki örnek std'si; z = r_t / sigma_t.
//   z <= -Z -> long, z >= +Z -> short. Pozisyon tam H mum tutulur (pos[t..t+H-1]); tutulan seri pos[t-1]
//   olduğundan dolum t+1 açılışı, çıkış t+H+1 açılışıdır (girişten H mum sonra). Stop yok.
//   Pozisyon açıkken (pos[j] != 0 olan mumlarda) ve çıkış mumunda (t+H) gelen sinyaller yok sayılır (S2 ile aynı kural);
//   t+H+1 mumundan itibaren yeni sinyal alınır.
// Boyut: w = min(1, 0.40 / sigmaGünlük), sigmaGünlük = son 30 KAPANMIŞ 1D log getirinin std'si x sqrt(365).
//   w girişte sabitlenir. Portföy günlük getirisi, o an aktif kolların eşit ağırlıklı ortalamasıdır:
//   pos = yön * w / N_aktif. Aktif kol = hem saatlik hem günlük sigma'sı en az bir kez hesaplanabilmiş (ısınmayı
//   bitirmiş) sembol; düz de olsa sayılır. N_aktif değişince açık pozisyon yeniden ölçeklenir (yalnızca 7 coin girişi).
// Eksik veri: 1H getirisi ya da penceredeki herhangi bir getiri/gün eksikse sinyal üretilmez; açık pozisyon taşınır.
import { readFileSync } from 'node:fs'
import { DAY_MS, HOUR_MS } from '../data.ts'
import type { Panel } from '../data.ts'
import type { Params, Strategy } from '../strategy.ts'

export interface ReversalWindows {
  /** Saatlik z için getiri penceresi (mum). Ön kayıt: 720. */
  hourly: number
  /** Boyutlandırma için kapanmış günlük getiri sayısı. Ön kayıt: 30. */
  dailyDays: number
}
export const PRE_REG_WINDOWS: ReversalWindows = { hourly: 720, dailyDays: 30 }

const TARGET_VOL = 0.4
const DAY_HOURS = 24

/** Sembolün saatlik sigma serisi: t-hourly..t-1 getirilerinin örnek std'si (pencerede eksik varsa NaN). */
function hourlySigma(c: number[], r: number[], win: number): number[] {
  const n = c.length
  const p1 = new Array<number>(n + 1).fill(0)
  const p2 = new Array<number>(n + 1).fill(0)
  const pn = new Array<number>(n + 1).fill(0)
  for (let k = 0; k < n; k++) {
    const v = r[k]
    const ok = Number.isFinite(v)
    p1[k + 1] = p1[k] + (ok ? v : 0)
    p2[k + 1] = p2[k] + (ok ? v * v : 0)
    pn[k + 1] = pn[k] + (ok ? 0 : 1)
  }
  const out = new Array<number>(n).fill(NaN)
  // r[0] tanımsız (önceki kapanış yok); pencere r[i-win..i-1], i-win >= 1.
  for (let i = win + 1; i < n; i++) {
    if (pn[i] - pn[i - win] !== 0) continue
    const s1 = p1[i] - p1[i - win]
    const s2 = p2[i] - p2[i - win]
    const variance = (s2 - (s1 * s1) / win) / (win - 1)
    out[i] = Math.sqrt(Math.max(0, variance))
  }
  return out
}

/** Sembolün her mumu için, o ana dek KAPANMIŞ son `days` günlük log getirinin yıllıklaştırılmış std'si (yoksa NaN). */
function dailySigma(panel: Panel, c: number[], days: number): number[] {
  const n = panel.ts.length
  // Tam gün (24 saatin hepsi sonlu) kapanışı = 23:00 mumunun kapanışı.
  const count = new Map<number, number>()
  const lastClose = new Map<number, number>()
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(c[i])) continue
    const d = Math.floor(panel.ts[i] / DAY_MS)
    count.set(d, (count.get(d) ?? 0) + 1)
    if (panel.ts[i] % DAY_MS === (DAY_HOURS - 1) * HOUR_MS) lastClose.set(d, c[i])
  }
  const dayClose = (d: number): number => (count.get(d) === DAY_HOURS ? (lastClose.get(d) ?? NaN) : NaN)
  const memo = new Map<number, number>()
  const sigmaOfDay = (d: number): number => {
    const hit = memo.get(d)
    if (hit !== undefined) return hit
    const rets: number[] = []
    let prev = dayClose(d - days)
    for (let k = d - days + 1; k <= d; k++) {
      const cur = dayClose(k)
      rets.push(Math.log(cur / prev)) // eksik gün NaN üretir
      prev = cur
    }
    let v = NaN
    if (rets.every(Number.isFinite)) {
      const m = rets.reduce((a, b) => a + b, 0) / days
      const ss = rets.reduce((a, b) => a + (b - m) ** 2, 0)
      v = Math.sqrt(ss / (days - 1)) * Math.sqrt(365)
    }
    memo.set(d, v)
    return v
  }
  const out = new Array<number>(n).fill(NaN)
  for (let i = 0; i < n; i++) {
    // t mumu t+1h'de kapanır: o ana dek kapanan son gün.
    out[i] = sigmaOfDay(Math.floor((panel.ts[i] + HOUR_MS) / DAY_MS) - 1)
  }
  return out
}

export function reversalPositions(panel: Panel, z: number, hold: number, win: ReversalWindows = PRE_REG_WINDOWS): Record<string, number[]> {
  const n = panel.ts.length
  const raw: Record<string, number[]> = {}
  const activeFrom: Record<string, number> = {}
  for (const s of panel.symbols) {
    const c = panel.c[s]
    const r = c.map((v, i) => (i > 0 && Number.isFinite(v) && Number.isFinite(c[i - 1]) ? Math.log(v / c[i - 1]) : NaN))
    const sigH = hourlySigma(c, r, win.hourly)
    const sigD = dailySigma(panel, c, win.dailyDays)
    let first = Infinity
    for (let i = 0; i < n && first === Infinity; i++) if (Number.isFinite(sigH[i]) && Number.isFinite(sigD[i])) first = i
    activeFrom[s] = first

    const out = new Array<number>(n).fill(0)
    let dir = 0
    let w = 0
    let remain = 0
    for (let i = 0; i < n; i++) {
      if (remain > 0) {
        remain--
        // remain 0'a inen mum çıkış mumudur (pos 0): aynı mumda yeni sinyal alınmaz (S2/breakout ile aynı kural).
        if (remain > 0) out[i] = dir * w
        continue
      }
      if (!Number.isFinite(c[i]) || !(sigH[i] > 0) || !(sigD[i] > 0)) continue
      const zi = r[i] / sigH[i]
      dir = zi <= -z ? 1 : zi >= z ? -1 : 0
      if (dir === 0) continue
      w = Math.min(1, TARGET_VOL / sigD[i])
      out[i] = dir * w
      remain = hold
    }
    raw[s] = out
  }
  const res: Record<string, number[]> = {}
  for (const s of panel.symbols) res[s] = new Array<number>(n).fill(0)
  for (let i = 0; i < n; i++) {
    let active = 0
    for (const s of panel.symbols) if (i >= activeFrom[s]) active++
    for (const s of panel.symbols) if (raw[s][i] !== 0) res[s][i] = raw[s][i] / active
  }
  return res
}

const Z_GRID = [3, 4]
const H_GRID = [4, 12, 24]

function universeSymbols(): string[] {
  const u = JSON.parse(readFileSync(new URL('../../../data/research/universe.json', import.meta.url), 'utf8')) as { universe: { instId: string }[] }
  return u.universe.map((x) => x.instId)
}

export const reversal: Strategy = {
  name: 's4-reversal',
  tf: '1h',
  // Evren dosyası yalnızca kullanıldığında (çalıştırma anında) okunur.
  get symbols(): string[] {
    return universeSymbols()
  },
  warmupDays: 32,
  variants: () => Z_GRID.flatMap((z) => H_GRID.map((h) => ({ id: `z${z}-h${h}`, params: { z, hold: h } }))),
  positions(panel: Panel, params: Params): Record<string, number[]> {
    return reversalPositions(panel, Number(params.z), Number(params.hold))
  },
}
