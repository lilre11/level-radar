// S8: 1H kapanışla teyitli seviye kırılımı (ön kayıt: docs/research/2026-12-06-s8-on-kayit.md).
// Önceki D/W/M/Q yüksek/düşükleri; C_{t-1} <= L < C_t (long) / C_{t-1} >= L > C_t (short) kesişimi, seviye örneği başına
// yön başına tek sinyal (tazelik), E1 (piyasa, t+1 açılışı) ya da E2 (L*'ta limit, 6 mum), stop L* ∓ tampon,
// hedef bir sonraki seviye ya da 3R, atlama geçitleri (hedef yok, stop tavanı, asgari R, trend).
// Seviye tüketimi geçitlerden ve pozisyon durumundan bağımsızdır (§3: yok sayılan sinyal de tüketir).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DAY_MS, HOUR_MS, resample } from '../data.ts'
import type { Bar } from '../data.ts'
import { previousPeriodLevels } from '../levels.ts'
import type { LevelKind, PeriodLevels } from '../levels.ts'
import type { Params, Variant } from '../strategy.ts'
import type { Side, SignalContext, SignalOutput, SkipRecord, TradeIntent, TradeStrategy } from '../trades.ts'

/** Sabit parametreler (§9). */
export const S8_FIXED = {
  limitBars: 6,
  atrPeriod: 14,
  atrBufferMult: 0.4,
  pctBuffer: 0.0015,
  stopCapAtr: 3,
  minRPlan: 1.0,
  maxHoldHours: 72,
  smaDays: 50,
  targetR: 3,
}

export type S8Entry = 'E1' | 'E2'
export type S8Buffer = 'ATR' | 'PCT'
export type S8Target = 'LVL' | '3R'
export type S8Set = 'DWMQ' | 'WMQ'

/** Ön kayıtlı ızgara (§9), birebir. */
const GRID: [string, S8Entry, S8Buffer, S8Target, boolean, S8Set][] = [
  ['S8-01', 'E1', 'ATR', 'LVL', false, 'DWMQ'],
  ['S8-02', 'E1', 'PCT', 'LVL', false, 'DWMQ'],
  ['S8-03', 'E1', 'ATR', '3R', false, 'DWMQ'],
  ['S8-04', 'E1', 'ATR', 'LVL', true, 'DWMQ'],
  ['S8-05', 'E1', 'ATR', 'LVL', false, 'WMQ'],
  ['S8-06', 'E1', 'ATR', 'LVL', true, 'WMQ'],
  ['S8-07', 'E2', 'ATR', 'LVL', false, 'DWMQ'],
  ['S8-08', 'E2', 'PCT', 'LVL', false, 'DWMQ'],
  ['S8-09', 'E2', 'ATR', '3R', false, 'DWMQ'],
  ['S8-10', 'E2', 'ATR', 'LVL', true, 'DWMQ'],
  ['S8-11', 'E2', 'ATR', 'LVL', false, 'WMQ'],
  ['S8-12', 'E2', 'ATR', 'LVL', true, 'WMQ'],
]

export function s8Variants(): Variant[] {
  return GRID.map(([id, entry, buffer, target, trend, set]) => ({ id, params: { entry, buffer, target, trend, set } as Params }))
}

/** Wilder ATR (t mumu dahil); ilk değer period. mumda, ilk period TR'nin ortalaması. Boşluklarda önceki mevcut kapanış. */
export function wilderAtr(bars: Bar[], period: number): number[] {
  const out = new Array<number>(bars.length).fill(NaN)
  let sum = 0
  let atr = NaN
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]
    const tr = i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c))
    if (i < period) {
      sum += tr
      if (i === period - 1) atr = sum / period
    } else atr = (atr * (period - 1) + tr) / period
    out[i] = atr
  }
  return out
}

interface LevelInst {
  key: string
  v: number
}

export function s8Signals(bars: Bar[], params: Params, ctx: SignalContext): SignalOutput {
  const F = S8_FIXED
  const entry = params.entry as S8Entry
  const buffer = params.buffer as S8Buffer
  const targetKind = params.target as S8Target
  const trend = params.trend === true
  const kinds: LevelKind[] = params.set === 'WMQ' ? ['W', 'M', 'Q'] : ['D', 'W', 'M', 'Q']
  const intents: TradeIntent[] = []
  const skips: SkipRecord[] = []
  if (bars.length === 0) return { intents, skips, activeFrom: Infinity }

  const levels = new Map<LevelKind, (PeriodLevels | null)[]>(kinds.map((k) => [k, previousPeriodLevels(bars, k, ctx.levelShift)]))
  const atr = wilderAtr(bars, F.atrPeriod)

  // Tam 1D mumlar (24 bileşenin hepsi): gün indisi -> kapanış.
  const daily = resample(bars, '1d')
  const dayClose = new Map<number, number>(daily.map((d) => [d.ts / DAY_MS, d.c]))
  // Son kapanmış 1D mum (d-1) kapanışı vs SMA50(d-50..d-1); hepsi tam değilse NaN. Gün başına önbellek.
  const trendCache = new Map<number, number>()
  const trendDir = (day: number): number => {
    const hit = trendCache.get(day)
    if (hit !== undefined) return hit
    let sum = 0
    let ok = true
    for (let d = day - F.smaDays; d < day; d++) {
      const c = dayClose.get(d)
      if (c === undefined) { ok = false; break }
      sum += c
    }
    const last = dayClose.get(day - 1)
    const v = ok && last !== undefined ? Math.sign(last - sum / F.smaDays) : NaN
    trendCache.set(day, v)
    return v
  }

  // Aktif kol: ilk tam UTC günü bitmiş, ATR ısınmış; trend varyantlarında 50 tam 1D mum.
  let activeFrom = Infinity
  if (daily.length > 0 && bars.length >= F.atrPeriod) {
    const atrReady = Math.ceil((bars[F.atrPeriod - 1].ts + HOUR_MS) / DAY_MS) * DAY_MS
    activeFrom = Math.max(daily[0].ts + DAY_MS, atrReady)
    if (trend) activeFrom = daily.length >= F.smaDays ? Math.max(activeFrom, daily[F.smaDays - 1].ts + DAY_MS) : Infinity
  }

  const consumed = new Set<string>()
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i]
    if (bars[i - 1].ts !== b.ts - HOUR_MS) continue
    const cPrev = bars[i - 1].c
    const cNow = b.c
    if (cPrev === cNow) continue
    const dir: Side = cNow > cPrev ? 1 : -1
    const inst: LevelInst[] = []
    for (const k of kinds) {
      const lv = (levels.get(k) as (PeriodLevels | null)[])[i]
      if (lv) inst.push({ key: `${k}H:${lv.period}`, v: lv.hi }, { key: `${k}L:${lv.period}`, v: lv.lo })
    }
    const crossing = inst.filter((x) => (dir > 0 ? cPrev <= x.v && x.v < cNow : cPrev >= x.v && x.v > cNow))
    if (crossing.length === 0) continue
    // Aynı fiyattaki seviyeler tek seviyedir: biri tüketilmişse hepsi tüketilmiş sayılır.
    const fresh = crossing.filter((x) => !inst.some((y) => y.v === x.v && consumed.has(`${y.key}:${dir}`)))
    for (const x of crossing) consumed.add(`${x.key}:${dir}`)
    if (fresh.length === 0) continue
    if (b.ts < activeFrom) continue
    // L*: kesilen taze seviyeler içinde C_t'ye en yakını.
    const L = dir > 0 ? Math.max(...fresh.map((x) => x.v)) : Math.min(...fresh.map((x) => x.v))
    const skip = (reason: string): void => { skips.push({ signalTs: b.ts, side: dir, reason }) }
    const a = atr[i]
    if (!Number.isFinite(a)) { skip('atrNoData'); continue }
    const E = entry === 'E1' ? cNow : L
    const buf = buffer === 'PCT' ? F.pctBuffer * L : F.atrBufferMult * a
    const S = L - dir * buf
    let T: number
    if (targetKind === 'LVL') {
      // Seviye kümesindeki (tüketilmiş dahil) max(L*, C_t)'nin kesinlikle ötesindeki en yakın seviye.
      const ref = dir > 0 ? Math.max(L, cNow) : Math.min(L, cNow)
      const beyond = inst.map((x) => x.v).filter((v) => (dir > 0 ? v > ref : v < ref))
      if (beyond.length === 0) { skip('noTarget'); continue }
      T = dir > 0 ? Math.min(...beyond) : Math.max(...beyond)
    } else T = E + dir * F.targetR * Math.abs(E - S)
    const risk = Math.abs(E - S)
    if (risk > F.stopCapAtr * a) { skip('stopCap'); continue }
    const k = 2 * ctx.costPerSide * E
    const rPlan = (Math.abs(T - E) - k) / (risk + k)
    if (rPlan < F.minRPlan) { skip('minR'); continue }
    if (trend) {
      const t = trendDir(Math.floor(b.ts / DAY_MS))
      if (!Number.isFinite(t)) { skip('trendNoData'); continue }
      if (t !== dir) { skip('trend'); continue }
    }
    intents.push({
      side: dir,
      signalTs: b.ts,
      entry: entry === 'E1' ? 'market' : 'limit',
      limitPrice: entry === 'E2' ? L : NaN,
      limitBars: F.limitBars,
      stop: S,
      target: T,
      maxHoldHours: F.maxHoldHours,
      planEntry: E,
      info: { L, atr: a, rPlan },
    })
  }
  return { intents, skips, activeFrom }
}

let cachedSymbols: string[] | null = null
/** Dondurulmuş evren (data/research/universe.json), yeniden üretilmez. */
function universeSymbols(): string[] {
  if (!cachedSymbols) {
    const path = fileURLToPath(new URL('../../../data/research/universe.json', import.meta.url))
    const u = JSON.parse(readFileSync(path, 'utf8')) as { universe: { instId: string }[] }
    cachedSymbols = u.universe.map((x) => x.instId)
  }
  return cachedSymbols
}

export const s8Breakout: TradeStrategy = {
  kind: 'trades',
  name: 's8-breakout',
  get symbols(): string[] {
    return universeSymbols()
  },
  variants: s8Variants,
  signals: s8Signals,
}
