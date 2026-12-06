// S9: küçük zaman dilimi (1m/3m/5m/15m) kapanışıyla teyitli seviye kırılımı (ön kayıt: docs/research/2026-12-06-s9-on-kayit.md).
// Seviyeler S8 ile aynı (önceki D/W/M/Q, 1H mumlardan, levels.ts). Sinyal 1m'den kurulan UTC hizalı TF mumlarının
// kapanışında: C_{t-1} <= L < C_t (long) / C_{t-1} >= L > C_t (short), seviye örneği başına yön başına tek sinyal (tazelik).
// E1 (τ'daki 1m açılışı) ya da E2 (L*'ta post-only limit, 6 TF mumu, ε geçişiyle dolum), stop L* ∓ max(k×ATR_TF, taban×L*),
// hedef bir sonraki seviye ya da 3R, atlama geçitleri (hedef yok, kovalama tavanı, maliyet bilinçli asgari R).
// Niyetin signalTs'i TF mumunun son 1m bileşenidir (kapanışı τ): motor 1m mumlarda koşar, kırpma kesimleri karar mumlarına oturur.
import { DAY_MS, MINUTE_MS } from '../data.ts'
import type { Bar } from '../data.ts'
import { LEVEL_KINDS, periodLevelLookup } from '../levels.ts'
import type { Params, Variant } from '../strategy.ts'
import type { Side, SignalContext, SignalOutput, SkipRecord, TradeIntent, TradeStrategy } from '../trades.ts'
import { wilderAtr } from './s8-breakout.ts'

/** Sabit parametreler (§8). */
export const S9_FIXED = {
  atrPeriod: 14,
  narrow: { atrMult: 0.5, floor: 0.001 },
  wide: { atrMult: 1.0, floor: 0.002 },
  chaseCapAtr: 3,
  minRPlan: 1.0,
  limitTfBars: 6,
  epsBps: 1,
  maxHoldMinutes: 1440,
  targetR: 3,
  /** E1 hedef dolum mumu yoksa en çok bu kadar sonraki ilk 1m açılışı. */
  marketWaitMinutes: 5,
}

/** Bugünkü tick boyutları (USDT); 2020 değerleri doğrulanmadı (§4). */
const TICK: Record<string, number> = { 'BTC-USDT-SWAP': 0.1, 'ETH-USDT-SWAP': 0.01 }

export type S9Entry = 'E1' | 'E2'
export type S9Buffer = 'DAR' | 'GENIS'
export type S9Target = 'LVL' | '3R'

/** Ön kayıtlı ızgara (§8), birebir: [id, TF dakika, giriş, tampon, hedef]. */
const GRID: [string, number, S9Entry, S9Buffer, S9Target][] = [
  ['S9-01', 1, 'E1', 'DAR', 'LVL'],
  ['S9-02', 1, 'E1', 'GENIS', 'LVL'],
  ['S9-03', 1, 'E1', 'DAR', '3R'],
  ['S9-04', 1, 'E2', 'DAR', 'LVL'],
  ['S9-05', 3, 'E1', 'DAR', 'LVL'],
  ['S9-06', 3, 'E1', 'GENIS', 'LVL'],
  ['S9-07', 3, 'E1', 'DAR', '3R'],
  ['S9-08', 3, 'E2', 'DAR', 'LVL'],
  ['S9-09', 5, 'E1', 'DAR', 'LVL'],
  ['S9-10', 5, 'E1', 'GENIS', 'LVL'],
  ['S9-11', 5, 'E1', 'DAR', '3R'],
  ['S9-12', 5, 'E2', 'DAR', 'LVL'],
  ['S9-13', 15, 'E1', 'DAR', 'LVL'],
  ['S9-14', 15, 'E1', 'GENIS', 'LVL'],
  ['S9-15', 15, 'E1', 'DAR', '3R'],
  ['S9-16', 15, 'E2', 'DAR', 'LVL'],
]

export function s9Variants(): Variant[] {
  return GRID.map(([id, tf, entry, buffer, target]) => ({ id, params: { tf, entry, buffer, target } as Params }))
}

/**
 * 1m mumlardan UTC epoch'un TF katlarına hizalı TF mumları (ts mod TF = 0). Yalnızca tüm 1m bileşenleri olan mumlar
 * üretilir; invalid = ilk ve son kova arasındaki tam olmayan (eksik bileşenli ya da hiç mumu olmayan) kova sayısı.
 * TF = 1 dakikada mumlar aynen kullanılır.
 */
export function aggregateTf(minute: Bar[], tfMin: number): { bars: Bar[]; invalid: number } {
  if (minute.length === 0) return { bars: [], invalid: 0 }
  const size = tfMin * MINUTE_MS
  const firstBucket = minute[0].ts - (minute[0].ts % size)
  const lastTs = minute[minute.length - 1].ts
  const buckets = (lastTs - (lastTs % size) - firstBucket) / size + 1
  if (tfMin === 1) return { bars: minute, invalid: buckets - minute.length }
  const out: Bar[] = []
  let cur: Bar | null = null
  let n = 0
  for (const b of minute) {
    const start = b.ts - (b.ts % size)
    if (cur === null || cur.ts !== start) {
      if (cur !== null && n === tfMin) out.push(cur)
      cur = { ts: start, o: b.o, h: b.h, l: b.l, c: b.c, vol: b.vol }
      n = 1
      continue
    }
    if (b.h > cur.h) cur.h = b.h
    if (b.l < cur.l) cur.l = b.l
    cur.c = b.c
    cur.vol += b.vol
    n++
  }
  if (cur !== null && n === tfMin) out.push(cur)
  return { bars: out, invalid: buckets - out.length }
}

function tickOf(symbol: string): number {
  const t = TICK[symbol]
  if (t === undefined) throw new Error(`${symbol}: S9 tick boyutu tanımsız (yalnızca BTC/ETH)`)
  return t
}

export function s9Signals(minute: Bar[], params: Params, ctx: SignalContext): SignalOutput {
  const F = S9_FIXED
  const tfMin = Number(params.tf)
  const TF = tfMin * MINUTE_MS
  const entry = params.entry as S9Entry
  const buf = params.buffer === 'GENIS' ? F.wide : F.narrow
  const targetKind = params.target as S9Target
  const intents: TradeIntent[] = []
  const skips: SkipRecord[] = []
  if (!ctx.hourly) throw new Error('s9: ctx.hourly (seviyeler için 1H mumlar) gerekli')
  const { bars: tf, invalid } = aggregateTf(minute, tfMin)
  const diag = { tfBars: tf.length, invalidTfBars: invalid }
  if (tf.length === 0) return { intents, skips, activeFrom: Infinity, diag }

  // Maliyet bilinçli asgari R: E1 taker + taker, E2 maker + taker (§5).
  const cIn = entry === 'E1' ? ctx.costPerSide : ctx.makerCostPerSide
  if (cIn === undefined) throw new Error('s9: ctx.makerCostPerSide gerekli')
  const kCost = cIn + ctx.costPerSide
  const tick = entry === 'E2' ? tickOf(ctx.symbol) : 0

  const lookups = LEVEL_KINDS.map((k) => periodLevelLookup(ctx.hourly as Bar[], k, ctx.levelShift))
  const atr = wilderAtr(tf, F.atrPeriod)

  // Aktif kol: ilk tam UTC günü bitmiş ve TF'de ATR14 ısınmış (§7).
  let activeFrom = Math.ceil(minute[0].ts / DAY_MS) * DAY_MS + DAY_MS
  activeFrom = tf.length >= F.atrPeriod ? Math.max(activeFrom, Math.ceil((tf[F.atrPeriod - 1].ts + TF) / DAY_MS) * DAY_MS) : Infinity

  // Geçerli seviye kümesi: tüm dönem türleri yalnızca gün sınırında değişir; gün başına bir kez kurulur.
  const nLv = 2 * LEVEL_KINDS.length
  const vals = new Float64Array(nLv).fill(NaN)
  const keys = new Array<string>(nLv).fill('')
  let curDay = NaN
  const consumed = new Set<string>()
  for (let i = 1; i < tf.length; i++) {
    const b = tf[i]
    if (tf[i - 1].ts !== b.ts - TF) continue // t-1 geçersiz
    const cPrev = tf[i - 1].c
    const cNow = b.c
    if (cPrev === cNow) continue
    const dir: Side = cNow > cPrev ? 1 : -1
    const day = Math.floor(b.ts / DAY_MS)
    if (day !== curDay) {
      curDay = day
      for (let k = 0; k < LEVEL_KINDS.length; k++) {
        const lv = lookups[k](day * DAY_MS)
        vals[2 * k] = lv ? lv.hi : NaN
        vals[2 * k + 1] = lv ? lv.lo : NaN
        keys[2 * k] = lv ? `${LEVEL_KINDS[k]}H:${lv.period}` : ''
        keys[2 * k + 1] = lv ? `${LEVEL_KINDS[k]}L:${lv.period}` : ''
      }
    }
    // Ön eleme: kesişim yoksa hiçbir şey ayrılmaz (sıcak döngü).
    let any = false
    for (let j = 0; j < nLv; j++) {
      const v = vals[j]
      if (dir > 0 ? cPrev <= v && v < cNow : cPrev >= v && v > cNow) { any = true; break }
    }
    if (!any) continue
    const inst: { key: string; v: number }[] = []
    for (let j = 0; j < nLv; j++) if (vals[j] === vals[j]) inst.push({ key: keys[j], v: vals[j] })
    const crossing = inst.filter((x) => (dir > 0 ? cPrev <= x.v && x.v < cNow : cPrev >= x.v && x.v > cNow))
    // Aynı fiyattaki seviyeler tek seviyedir: biri tüketilmişse hepsi tüketilmiş sayılır (S8 ile aynı).
    const fresh = crossing.filter((x) => !inst.some((y) => y.v === x.v && consumed.has(`${y.key}:${dir}`)))
    for (const x of crossing) consumed.add(`${x.key}:${dir}`)
    if (fresh.length === 0) continue
    if (b.ts < activeFrom) continue
    const decisionBar = b.ts + TF - MINUTE_MS
    const skip = (reason: string): void => { skips.push({ signalTs: decisionBar, side: dir, reason }) }
    // L*: kesilen taze seviyeler içinde C_t'ye en yakını.
    const L = dir > 0 ? Math.max(...fresh.map((x) => x.v)) : Math.min(...fresh.map((x) => x.v))
    const a = atr[i]
    if (!Number.isFinite(a)) { skip('atrNoData'); continue }
    const E = entry === 'E1' ? cNow : L
    const S = L - dir * Math.max(buf.atrMult * a, buf.floor * L)
    let T: number
    if (targetKind === 'LVL') {
      // Seviye kümesindeki (tüketilmiş dahil) max(L*, C_t)'nin kesinlikle ötesindeki en yakın seviye.
      const ref = dir > 0 ? Math.max(L, cNow) : Math.min(L, cNow)
      const beyond = inst.map((x) => x.v).filter((v) => (dir > 0 ? v > ref : v < ref))
      if (beyond.length === 0) { skip('noTarget'); continue }
      T = dir > 0 ? Math.min(...beyond) : Math.max(...beyond)
    } else T = E + dir * F.targetR * Math.abs(E - S)
    if (entry === 'E1' && Math.abs(E - L) > F.chaseCapAtr * a) { skip('chaseCap'); continue }
    const k = kCost * E
    const rPlan = (Math.abs(T - E) - k) / (Math.abs(E - S) + k)
    if (rPlan < F.minRPlan) { skip('minR'); continue }
    const eps = Math.max((F.epsBps / 10_000) * L, tick)
    intents.push({
      side: dir,
      signalTs: decisionBar,
      entry: entry === 'E1' ? 'market' : 'limit',
      limitPrice: entry === 'E2' ? L : NaN,
      limitBars: F.limitTfBars * tfMin,
      ...(entry === 'E2' ? { limitTrigger: L - dir * eps, maker: true } : {}),
      stop: S,
      target: T,
      maxHoldHours: F.maxHoldMinutes / 60,
      planEntry: E,
      info: { tfTs: b.ts, tf: tfMin, L, atr: a, rPlan },
    })
  }
  return { intents, skips, activeFrom, diag }
}

export const s9SmallTf: TradeStrategy = {
  kind: 'trades',
  name: 's9-small-tf',
  symbols: ['BTC-USDT-SWAP', 'ETH-USDT-SWAP'],
  resolution: '1m',
  engine: {
    barMs: MINUTE_MS,
    marketWaitMs: S9_FIXED.marketWaitMinutes * MINUTE_MS,
    failedFill: true,
    riskBasis: 'plan',
    passiveNoData: true,
  },
  variants: s9Variants,
  signals: s9Signals,
}
