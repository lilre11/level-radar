// S10: birleşim bölgesinde likidite süpürmesi ve emir akışı onayıyla dönüş (ön kayıt: docs/research/2026-12-06-s10-on-kayit.md).
// Veri yalnızca Binance USD-M 1m (taker alış hacmiyle) ve 5 dk OI'dir (flow.db). Seviye aileleri A1–A7 (profil, nPOC,
// OHL, VWAP; §2) her TF mumu t açılmadan önce (ts_t) bilinen bilgiyle, yöne göre ayrı ve yalnızca o yönde taze
// seviyelerden bölgelere toplanır (§3). Süpürme mumu t kapanışında (τ) aday olur; tüketim filtreden bağımsızdır. Akış
// ölçüleri (ABS, OI τ'da; FLIP τ + 3 dk'da) ve geçitler (azami stop, asgari stop genişletmesi, R_plan >= 2 ile TP1, T2)
// karar anında (τ_d) yalnızca kapanmış mumlarla hesaplanır. Motor 1m mumlarda koşar (E1 piyasa dolumu τ_d açılışı).
//
// Adaylar (bölge, süpürme, akış ölçüleri, iki zamanlamanın geçitleri) sembol + TF + seviye kaydırması başına bir kez
// hesaplanır ve aynı mum dizisiyle çağrılan tüm varyantlarca paylaşılır (aynı TF'deki tüm filtreler ve çıkış kipleri aynı
// bölgeleri ve süpürme adaylarını görür, §3). Kırpılmış (ileriye bakma denetimi) çağrılar yeni dizilerdir, yeniden hesaplanır.
import { DAY_MS, MINUTE_MS } from '../data.ts'
import type { Bar, OiPoint, TakerBar } from '../data.ts'
import { FLIP_BARS, PrefixStats, absMeasure, buildOiGrid, flipCheck, flowOk, oiMeasure, oiPass } from '../flow.ts'
import type { OiGrid } from '../flow.ts'
import { WEEK_MS, buildSessions, firstTouch, weekStart } from '../profile.ts'
import type { Sessions } from '../profile.ts'
import type { Params, Variant } from '../strategy.ts'
import type { Side, SignalContext, SignalOutput, SkipRecord, TradeIntent, TradeStrategy } from '../trades.ts'
import { newVwapAcc, vwapAdd, vwapValue } from '../vwap.ts'
import type { VwapAcc } from '../vwap.ts'
import { buildZones, resolveSweep } from '../zones.ts'
import type { Level, SweepBar, Zone } from '../zones.ts'

/** Sabit parametreler (§8). */
export const S10_FIXED = {
  /** Simülasyon ve eğitim başlangıcı (sapma kaydı 2026-12-06: OI kapsamı, A = 2021-12). */
  simFrom: Date.UTC(2021, 11, 1),
  minFamilies: 3,
  zoneWidth: 0.002,
  sweepEps: 0.0005,
  /** nPOC: d−2..d−21 (en çok 20 oturum). */
  nPocFirstLag: 2,
  nPocLastLag: 21,
  absZ: 1.5,
  oiZ: -1.5,
  stopBuffer: 0.0005,
  minStop: 0.004,
  maxStop: 0.015,
  minRPlan: 2,
  partialFraction: 0.5,
  maxHoldMinutes: 1440,
  marketWaitMinutes: 5,
  /** Akış plasebosu (§10): çekiliş sayısı ve tohum (stats.ts subsetMeanPlacebo). */
  placeboDraws: 2000,
  placeboSeed: 20261205,
}

/** Aileler (§2). Üst zaman dilimi aileleri (T2): A2, A5, A7. */
export const FAMILY = { A1: 1, A2: 2, A3: 3, A4: 4, A5: 5, A6: 6, A7: 7 } as const
const HTF_FAMILIES = new Set<number>([FAMILY.A2, FAMILY.A5, FAMILY.A7])

/**
 * Seviye örneği kimliği = oturum günü × 32 + tür (oturum: A1/A3/A4 kaynak gün, A6 içinde bulunulan gün, A2/A5/A7
 * haftanın pazartesisi). VWAP örnekleri oturum boyunca tek örnektir (değeri değişse bile).
 */
export const SLOT = {
  A1_POC: 0, A1_VAH: 1, A1_VAL: 2, A3_POC: 3, A4_O: 4, A4_H: 5, A4_L: 6, A6_VWAP: 7, A6_UP: 8, A6_DN: 9,
  A2_POC: 10, A2_VAH: 11, A2_VAL: 12, A5_O: 13, A5_H: 14, A5_L: 15, A7_VWAP: 16, A7_UP: 17, A7_DN: 18,
} as const
export const levelId = (sessionStart: number, slot: number): number => Math.floor(sessionStart / DAY_MS) * 32 + slot

export type S10Flow = 'YOK' | 'ABS' | 'OI' | 'FLIP' | 'HEPSI'
/** FLIPT: FLIP zamanlama kontrolü (delta koşulu yok; deneme değil, ızgarada yok). */
export type S10FlowAny = S10Flow | 'FLIPT'
export type S10Exit = 'KADEME' | 'TEK'

/** Ön kayıtlı ızgara (§8), birebir: [id, TF dakika, akış, çıkış]. */
const GRID: [string, number, S10Flow, S10Exit][] = [
  ['S10-01', 5, 'YOK', 'KADEME'],
  ['S10-02', 5, 'ABS', 'KADEME'],
  ['S10-03', 5, 'OI', 'KADEME'],
  ['S10-04', 5, 'FLIP', 'KADEME'],
  ['S10-05', 5, 'HEPSI', 'KADEME'],
  ['S10-06', 15, 'YOK', 'KADEME'],
  ['S10-07', 15, 'ABS', 'KADEME'],
  ['S10-08', 15, 'OI', 'KADEME'],
  ['S10-09', 15, 'FLIP', 'KADEME'],
  ['S10-10', 15, 'HEPSI', 'KADEME'],
  ['S10-11', 1, 'YOK', 'KADEME'],
  ['S10-12', 1, 'HEPSI', 'KADEME'],
  ['S10-13', 5, 'YOK', 'TEK'],
  ['S10-14', 5, 'HEPSI', 'TEK'],
  ['S10-15', 15, 'YOK', 'TEK'],
  ['S10-16', 15, 'HEPSI', 'TEK'],
]

export function s10Variants(): Variant[] {
  return GRID.map(([id, tf, flow, exit]) => ({ id, params: { tf, flow, exit } as Params }))
}

/** Temel eş (§8): aynı TF ve çıkış kipindeki YOK varyantı. */
export function s10BaseOf(id: string): string | null {
  const g = GRID.find((x) => x[0] === id)
  if (!g || g[2] === 'YOK') return null
  const b = GRID.find((x) => x[1] === g[1] && x[3] === g[3] && x[2] === 'YOK')
  return b ? b[0] : null
}

// ---------------------------------------------------------------------------------------------------------------------
// TF mumları

/** 1m'den UTC hizalı TF mumları (yalnızca tüm 1m bileşenleri olanlar), akış toplamlarıyla. */
export interface TfSeries {
  tfMs: number
  ts: number[]
  o: number[]
  h: number[]
  l: number[]
  c: number[]
  v: number[]
  tb: number[]
  /** r = Δ/V; bileşenlerinden biri hacmi 0 ya da taker > hacim ise (ya da V = 0) NaN. */
  r: number[]
  invalid: number
}

export function aggregateTfFlow(m: TakerBar[], tfMin: number): TfSeries {
  const size = tfMin * MINUTE_MS
  const out: TfSeries = { tfMs: size, ts: [], o: [], h: [], l: [], c: [], v: [], tb: [], r: [], invalid: 0 }
  if (m.length === 0) return out
  let i = 0
  while (i < m.length) {
    const start = m[i].ts - (m[i].ts % size)
    let j = i
    let h = -Infinity, l = Infinity, v = 0, tb = 0, ok = true
    while (j < m.length && m[j].ts < start + size) {
      const b = m[j]
      if (b.h > h) h = b.h
      if (b.l < l) l = b.l
      v += b.vol
      tb += b.takerBuyVol
      if (!flowOk(b.vol, b.takerBuyVol)) ok = false
      j++
    }
    if (j - i === tfMin) {
      out.ts.push(start); out.o.push(m[i].o); out.h.push(h); out.l.push(l); out.c.push(m[j - 1].c)
      out.v.push(v); out.tb.push(tb); out.r.push(ok && v > 0 ? (2 * tb - v) / v : NaN)
    }
    i = j
  }
  const first = out.ts.length > 0 ? m[0].ts - (m[0].ts % size) : 0
  const last = m[m.length - 1].ts - (m[m.length - 1].ts % size)
  out.invalid = (last - first) / size + 1 - out.ts.length
  return out
}

// ---------------------------------------------------------------------------------------------------------------------
// Adaylar

/** Bir zamanlamadaki (τ ya da τ + 3 dk) karar ve geçitler. */
export interface S10Decision {
  /** Karar mumu (τ_d'den önceki son 1m mumu): niyetin signalTs'i. */
  signalTs: number
  /** E_plan. */
  entry: number
  stop: number
  dRaw: number
  dPlan: number
  widened: boolean
  /** null = geçitleri geçti; 'stopCap' | 'noTarget'. */
  skip: string | null
  tp1: number
  rPlan: number
  t2: number
  /** E_plan ile TP1 arasındaki hedef kümesi fiyatları (TP1 yorum tanısı). */
  nBetween: number
}

export interface S10Candidate {
  side: Side
  tfTs: number
  tau: number
  wick: number
  zone: Zone
  absR: number
  absZ: number
  absPass: boolean
  oiD: number
  oiZ: number
  oiPass: boolean
  /** τ zamanlaması (YOK, ABS, OI). */
  d0: S10Decision
  /** FLIP penceresi: üç 1m mumu mevcut mu, zamanlama kontrolü, FLIP; τ + 3 dk zamanlaması (data false ise null). */
  flipData: boolean
  flipT: boolean
  flip: boolean
  flipDelta: number
  d3: S10Decision | null
}

export interface S10Features {
  candidates: S10Candidate[]
  activeFrom: number
  diag: Record<string, number>
}

interface Ctx {
  bars: TakerBar[]
  sessions: Sessions
  shift: number
  cost: number
}

/** Bir günün oturum başına sabit seviyeleri (A1, A2, A4, A5) ve nPOC adayları (A3). */
interface DayLevels {
  fixed: Level[]
  npoc: { price: number; id: number; touchTs: number }[]
}

const isoDay = (ts: number): number => Math.floor(ts / DAY_MS)

function dayLevels(c: Ctx, day: number, cache: Map<number, DayLevels>, touch: Map<number, number>): DayLevels {
  const hit = cache.get(day)
  if (hit) return hit
  const f = 1 + c.shift
  const fixed: Level[] = []
  const prev = c.sessions.days.get(day - 1)
  if (prev && prev.valid) {
    const s = prev.start
    fixed.push({ price: prev.poc * f, family: FAMILY.A1, id: levelId(s, SLOT.A1_POC) })
    fixed.push({ price: prev.vah * f, family: FAMILY.A1, id: levelId(s, SLOT.A1_VAH) })
    fixed.push({ price: prev.val * f, family: FAMILY.A1, id: levelId(s, SLOT.A1_VAL) })
    if (prev.o === prev.o) fixed.push({ price: prev.o * f, family: FAMILY.A4, id: levelId(s, SLOT.A4_O) })
    fixed.push({ price: prev.h * f, family: FAMILY.A4, id: levelId(s, SLOT.A4_H) })
    fixed.push({ price: prev.l * f, family: FAMILY.A4, id: levelId(s, SLOT.A4_L) })
  }
  const pw = c.sessions.weeks.get(weekStart(day * DAY_MS) - WEEK_MS)
  if (pw && pw.valid) {
    const s = pw.start
    fixed.push({ price: pw.poc * f, family: FAMILY.A2, id: levelId(s, SLOT.A2_POC) })
    fixed.push({ price: pw.vah * f, family: FAMILY.A2, id: levelId(s, SLOT.A2_VAH) })
    fixed.push({ price: pw.val * f, family: FAMILY.A2, id: levelId(s, SLOT.A2_VAL) })
    if (pw.o === pw.o) fixed.push({ price: pw.o * f, family: FAMILY.A5, id: levelId(s, SLOT.A5_O) })
    fixed.push({ price: pw.h * f, family: FAMILY.A5, id: levelId(s, SLOT.A5_H) })
    fixed.push({ price: pw.l * f, family: FAMILY.A5, id: levelId(s, SLOT.A5_L) })
  }
  const npoc: DayLevels['npoc'] = []
  for (let lag = S10_FIXED.nPocFirstLag; lag <= S10_FIXED.nPocLastLag; lag++) {
    const d = day - lag
    const s = c.sessions.days.get(d)
    if (!s || !s.valid) continue
    let t = touch.get(d)
    if (t === undefined) {
      // Dokunma oturum bitiminden itibaren, kaydırılmış değerle; d + 22. güne kadar (sonrası artık aday değil).
      t = firstTouch(c.bars, barIndex(c.bars, (d + 1) * DAY_MS), s.poc * f, (d + S10_FIXED.nPocLastLag + 1) * DAY_MS)
      touch.set(d, t)
    }
    npoc.push({ price: s.poc * f, id: levelId(s.start, SLOT.A3_POC), touchTs: t })
  }
  const out = { fixed, npoc }
  cache.set(day, out)
  return out
}

/** İlk ts >= x olan mum indisi. */
function barIndex(bars: Bar[], x: number): number {
  let lo = 0, hi = bars.length
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (bars[m].ts < x) lo = m + 1
    else hi = m
  }
  return lo
}

/** VWAP ailesinin x anındaki seviyeleri (A6 gün / A7 hafta); geçersizse boş. */
function vwapLevels(acc: VwapAcc, sessionOfX: number, family: number, slots: [number, number, number], f: number, out: Level[]): void {
  if (acc.session !== sessionOfX) return
  const v = vwapValue(acc)
  if (v === null) return
  out.push({ price: v.vwap * f, family, id: levelId(sessionOfX, slots[0]) })
  out.push({ price: (v.vwap + v.sigma) * f, family, id: levelId(sessionOfX, slots[1]) })
  out.push({ price: (v.vwap - v.sigma) * f, family, id: levelId(sessionOfX, slots[2]) })
}

/** x anında geçerli tüm seviyeler (dokunulmuş nPOC'ler hariç). accD/accW x anına kadar kapanmış mumları içermeli. */
function levelsAt(c: Ctx, x: number, accD: VwapAcc, accW: VwapAcc, cache: Map<number, DayLevels>, touch: Map<number, number>): Level[] {
  const dl = dayLevels(c, isoDay(x), cache, touch)
  const out = dl.fixed.slice()
  for (const n of dl.npoc) if (!(n.touchTs + MINUTE_MS <= x)) out.push({ price: n.price, family: FAMILY.A3, id: n.id })
  const f = 1 + c.shift
  vwapLevels(accD, Math.floor(x / DAY_MS) * DAY_MS, FAMILY.A6, [SLOT.A6_VWAP, SLOT.A6_UP, SLOT.A6_DN], f, out)
  vwapLevels(accW, weekStart(x), FAMILY.A7, [SLOT.A7_VWAP, SLOT.A7_UP, SLOT.A7_DN], f, out)
  return out
}

/** Birikimi i. 1m mumuyla ilerletir (oturum değişince sıfırlar). */
function advance(acc: VwapAcc, b: Bar, sessionOf: (ts: number) => number): VwapAcc {
  const s = sessionOf(b.ts)
  const a = acc.session === s ? acc : newVwapAcc(s)
  vwapAdd(a, b)
  return a
}
const daySession = (ts: number): number => Math.floor(ts / DAY_MS) * DAY_MS

/** Seviyeler, bölgeler, süpürmeler ve akış ölçüleri: sembol + TF + kaydırma başına adaylar. */
export function s10Features(bars: TakerBar[], oi: OiPoint[], tfMin: number, shift: number, cost: number, simFrom: number): S10Features {
  const F = S10_FIXED
  const diag: Record<string, number> = {
    tfBars: 0, invalidTfBars: 0, zoneBuilds: 0, zonesDiscardedWidth: 0, multiZone: 0, sweepLong: 0, sweepShort: 0,
    bothSides: 0, candidates: 0, missing1m: 0, zeroVol: 0, takerGtVol: 0,
  }
  if (bars.length === 0) return { candidates: [], activeFrom: Infinity, diag }
  // Veri tanıları (§1): eksik 1m, hacmi 0, taker > hacim; yıl başına da.
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]
    const y = new Date(b.ts).getUTCFullYear()
    if (i > 0 && b.ts - bars[i - 1].ts > MINUTE_MS) {
      const gap = (b.ts - bars[i - 1].ts) / MINUTE_MS - 1
      diag.missing1m += gap
      diag[`missing1m:${y}`] = (diag[`missing1m:${y}`] ?? 0) + gap
    }
    if (b.vol === 0) { diag.zeroVol++; diag[`zeroVol:${y}`] = (diag[`zeroVol:${y}`] ?? 0) + 1 }
    if (b.takerBuyVol > b.vol) { diag.takerGtVol++; diag[`takerGtVol:${y}`] = (diag[`takerGtVol:${y}`] ?? 0) + 1 }
  }
  const sessions = buildSessions(bars)
  const c: Ctx = { bars, sessions, shift, cost }
  const tf = aggregateTfFlow(bars, tfMin)
  diag.tfBars = tf.ts.length
  diag.invalidTfBars = tf.invalid
  const TF = tf.tfMs
  const absStats = new PrefixStats(tf.r)
  const grid: OiGrid = buildOiGrid(oi)
  // Aktif kol: simülasyon başlangıcından itibaren ilk tam UTC günü tamamlanmış (§7).
  const activeFrom = Math.max(Math.ceil(bars[0].ts / DAY_MS) * DAY_MS, simFrom) + DAY_MS
  const cache = new Map<number, DayLevels>()
  const touch = new Map<number, number>()
  const consumed = { [1]: new Set<number>(), [-1]: new Set<number>() } as Record<Side, Set<number>>
  const candidates: S10Candidate[] = []
  const eps = F.sweepEps

  let p = 0 // ts < ts_t olan 1m mumu sayısı (VWAP birikimleri bunlarla)
  let accD = newVwapAcc(NaN)
  let accW = newVwapAcc(NaN)

  /** x anındaki VWAP birikimleri: mevcutların kopyası + [p, ts < x) mumları (x − ts_t en çok TF + 3 dk). */
  const accsAt = (x: number): [VwapAcc, VwapAcc] => {
    let d: VwapAcc = { ...accD }, w: VwapAcc = { ...accW }
    for (let q = p; q < bars.length && bars[q].ts < x; q++) {
      d = advance(d, bars[q], daySession)
      w = advance(w, bars[q], weekStart)
    }
    return [d, w]
  }

  const decide = (side: Side, zone: Zone, wick: number, entry: number, x: number, signalTs: number): S10Decision => {
    const [ad, aw] = accsAt(x)
    const own = new Set(zone.ids)
    // Hedef kümesi: x anında geçerli tüm seviyeler (tüketilmişler dahil), süpürülen bölgenin kendi seviyeleri hariç.
    return planTrade(side, wick, entry, () => levelsAt(c, x, ad, aw, cache, touch).filter((lv) => !own.has(lv.id)), c.cost, signalTs)
  }

  for (let t = 1; t < tf.ts.length; t++) {
    const tsT = tf.ts[t]
    while (p < bars.length && bars[p].ts < tsT) {
      accD = advance(accD, bars[p], daySession)
      accW = advance(accW, bars[p], weekStart)
      p++
    }
    if (tf.ts[t - 1] !== tsT - TF) continue // t−1 geçersiz
    const sb: SweepBar = { cPrev: tf.c[t - 1], h: tf.h[t], l: tf.l[t], c: tf.c[t] }
    const minC = Math.min(sb.cPrev, sb.c), maxC = Math.max(sb.cPrev, sb.c)
    // Kesin ön eleme: bölge kenarı bir seviye fiyatıdır; long için [L/(1−ε), min C], short için [max C, H/(1+ε)].
    const longLo = sb.l / (1 - eps), shortHi = sb.h / (1 + eps)
    const canLong = longLo <= minC, canShort = shortHi >= maxC
    if (!canLong && !canShort) continue
    const all = levelsAt(c, tsT, accD, accW, cache, touch)
    const sideZones = (side: Side): Zone[] => {
      const fresh = all.filter((lv) => !consumed[side].has(lv.id))
      const near = side > 0 ? fresh.some((lv) => lv.price >= longLo && lv.price <= minC) : fresh.some((lv) => lv.price <= shortHi && lv.price >= maxC)
      if (!near) return []
      fresh.sort((a, b) => a.price - b.price)
      const z = buildZones(fresh, F.minFamilies, F.zoneWidth)
      diag.zoneBuilds++
      diag.zonesDiscardedWidth += z.discarded
      return z.zones
    }
    const rs = resolveSweep(canLong ? sideZones(1) : [], canShort ? sideZones(-1) : [], sb, eps)
    for (const id of rs.consumeLong) consumed[1].add(id)
    for (const id of rs.consumeShort) consumed[-1].add(id)
    if (rs.side === null) {
      if (rs.consumeLong.length > 0 && rs.consumeShort.length > 0) diag.bothSides++
      continue
    }
    const side: Side = rs.side
    const zone = rs.chosen as Zone
    if (rs.hits > 1) diag.multiZone++
    if (side > 0) diag.sweepLong++
    else diag.sweepShort++
    const tau = tsT + TF
    // Karar anları τ − 1 dk (son bileşen) ve τ + 2 dk mumları; aktif olmadan önceki adaylar raporlanmaz.
    if (tau + (FLIP_BARS - 1) * MINUTE_MS < activeFrom) continue
    const wick = side > 0 ? sb.l : sb.h
    const ab = absMeasure(tf.ts, tf.r, absStats, t, TF)
    const om = oiMeasure(grid, tau)
    const d0 = decide(side, zone, wick, sb.c, tau, tau - MINUTE_MS)
    const iTau = barIndex(bars, tau)
    const fl = flipCheck(bars, iTau, tau, side, wick, side > 0 ? zone.lo : zone.hi)
    const d3 = fl.data ? decide(side, zone, wick, fl.close3, tau + FLIP_BARS * MINUTE_MS, tau + (FLIP_BARS - 1) * MINUTE_MS) : null
    diag.candidates++
    candidates.push({
      side, tfTs: tsT, tau, wick, zone,
      absR: ab.r, absZ: ab.z, absPass: side > 0 ? ab.z <= -F.absZ : ab.z >= F.absZ,
      oiD: om.d, oiZ: om.z, oiPass: oiPass(om, F.oiZ),
      d0, flipData: fl.data, flipT: fl.timing, flip: fl.flip, flipDelta: fl.delta, d3,
    })
  }
  return { candidates, activeFrom, diag }
}

/**
 * Karar anı geçitleri (§5): ham stop W ∓ %0.05; d_ham > %1.50 -> 'stopCap'; d_ham < %0.40 -> stop E_plan'dan %0.40'a
 * genişletilir. k = 2c × E_plan, R_plan(T) = (|T − E| − k) / (|E − S| + k); TP1 = E'nin kesinlikle ötesinde R_plan >= 2
 * sağlayan en yakın hedef (yoksa 'noTarget'); T2 = TP1'in kesinlikle ötesindeki en yakın üst zaman dilimi (A2/A5/A7)
 * hedefi (yoksa NaN). targets yalnızca stop geçidinden sonra hesaplanır.
 */
export function planTrade(side: Side, wick: number, entry: number, targets: () => Level[], cost: number, signalTs: number): S10Decision {
  const F = S10_FIXED
  const rawStop = wick * (1 - side * F.stopBuffer)
  const dRaw = Math.abs(entry - rawStop) / entry
  const base: S10Decision = { signalTs, entry, stop: rawStop, dRaw, dPlan: dRaw, widened: false, skip: null, tp1: NaN, rPlan: NaN, t2: NaN, nBetween: 0 }
  if (dRaw > F.maxStop) return { ...base, skip: 'stopCap' }
  const widened = dRaw < F.minStop
  const stop = widened ? entry * (1 - side * F.minStop) : rawStop
  const dPlan = widened ? F.minStop : dRaw
  const tg = targets()
  const k = 2 * cost * entry
  const risk = Math.abs(entry - stop) + k
  let tp1 = NaN, rPlan = NaN
  for (const lv of tg) {
    const dist = side * (lv.price - entry)
    if (!(dist > 0)) continue
    const r = (dist - k) / risk
    if (r >= F.minRPlan && (!(tp1 === tp1) || side * (lv.price - tp1) < 0)) { tp1 = lv.price; rPlan = r }
  }
  if (!(tp1 === tp1)) return { ...base, stop, dPlan, widened, skip: 'noTarget' }
  let nBetween = 0, t2 = NaN
  for (const lv of tg) {
    const a = side * (lv.price - entry), b = side * (lv.price - tp1)
    if (a > 0 && b < 0) nBetween++
    if (b > 0 && HTF_FAMILIES.has(lv.family) && (!(t2 === t2) || side * (lv.price - t2) < 0)) t2 = lv.price
  }
  return { signalTs, entry, stop, dRaw, dPlan, widened, skip: null, tp1, rPlan, t2, nBetween }
}

/**
 * Test ve tanı için: x anında geçerli seviyeler, sıfırdan (oturumlar, nPOC dokunmaları ve x'ten önce kapanmış mumlarla
 * VWAP). Strateji aynı levelsAt'ı ileri yönlü birikimlerle kullanır.
 */
export function s10LevelsAt(bars: TakerBar[], x: number, shift = 0): Level[] {
  const c: Ctx = { bars, sessions: buildSessions(bars), shift, cost: 0 }
  let accD = newVwapAcc(NaN), accW = newVwapAcc(NaN)
  for (let i = 0; i < bars.length && bars[i].ts < x; i++) {
    accD = advance(accD, bars[i], daySession)
    accW = advance(accW, bars[i], weekStart)
  }
  return levelsAt(c, x, accD, accW, new Map(), new Map())
}

// ---------------------------------------------------------------------------------------------------------------------
// Sinyaller

const cacheByBars = new WeakMap<object, Map<string, S10Features>>()

/** Aynı mum dizisi (referans) ve aynı OI kapsamıyla çağrılan varyantlar adayları paylaşır. */
function cachedFeatures(bars: TakerBar[], oi: OiPoint[], tfMin: number, shift: number, cost: number, simFrom: number): S10Features {
  let m = cacheByBars.get(bars)
  if (!m) { m = new Map(); cacheByBars.set(bars, m) }
  const key = `${tfMin}|${shift}|${cost}|${simFrom}|${oi.length}|${oi.length > 0 ? oi[oi.length - 1].ts : 0}|${bars.length}`
  let f = m.get(key)
  if (!f) { f = s10Features(bars, oi, tfMin, shift, cost, simFrom); m.set(key, f) }
  return f
}

const b01 = (x: boolean): number => (x ? 1 : 0)

/** Akış filtresinin geçişi (FLIP içerenlerde τ + 3 dk zamanlaması). */
function flowPassOf(cd: S10Candidate, flow: S10FlowAny): boolean {
  switch (flow) {
    case 'YOK': return true
    case 'ABS': return cd.absPass
    case 'OI': return cd.oiPass
    case 'FLIP': return cd.flip
    case 'FLIPT': return cd.flipT
    case 'HEPSI': return cd.absPass && cd.oiPass && cd.flip
  }
}

const usesFlipTiming = (flow: S10FlowAny): boolean => flow === 'FLIP' || flow === 'HEPSI' || flow === 'FLIPT'

/**
 * params: tf (1/5/15), flow (YOK/ABS/OI/FLIP/HEPSI; kontrol FLIPT), exit (KADEME/TEK).
 * pool: true (bağımsız simülasyon ve akış plasebosu havuzu): akış filtresi uygulanmaz; zamanlama varyantınki (FLIP/HEPSI
 * için FLIP zamanlama kontrolü FLIPT'nin adayları), akış dışı geçitleri geçen tüm adaylar niyet olur; bayraklar info'da.
 * simFrom: testler için simülasyon başlangıcı ezmesi.
 */
export function s10Signals(bars: Bar[], params: Params, ctx: SignalContext): SignalOutput {
  const F = S10_FIXED
  const m = bars as TakerBar[]
  if (m.length > 0 && typeof m[0].takerBuyVol !== 'number') throw new Error('s10: Binance 1m mumları (takerBuyVol) gerekli')
  if (!ctx.oi) throw new Error('s10: ctx.oi (5 dk OI) gerekli')
  const tfMin = Number(params.tf)
  const flow = params.flow as S10FlowAny
  const exit = params.exit as S10Exit
  const pool = params.pool === true
  const simFrom = typeof params.simFrom === 'number' ? params.simFrom : F.simFrom
  const feat = cachedFeatures(m, ctx.oi, tfMin, ctx.levelShift, ctx.costPerSide, simFrom)
  const intents: TradeIntent[] = []
  const skips: SkipRecord[] = []
  const records: Record<string, number | string>[] = []
  const flipTiming = usesFlipTiming(flow)
  for (const cd of feat.candidates) {
    const dec = flipTiming ? cd.d3 : cd.d0
    // Akış ölçülerinin karar anı: ABS ve OI τ'da (karar mumu τ − 1 dk), FLIP τ + 3 dk'da.
    const atTau = cd.tau - MINUTE_MS
    const atFlip = cd.tau + (FLIP_BARS - 1) * MINUTE_MS
    records.push({
      ts: cd.tau, tfTs: cd.tfTs, side: cd.side, zoneLo: cd.zone.lo, zoneHi: cd.zone.hi, families: cd.zone.families,
      levels: cd.zone.ids.length, wick: cd.wick, absR: cd.absR, absZ: cd.absZ, abs: b01(cd.absPass), oiD: cd.oiD, oiZ: cd.oiZ,
      oi: b01(cd.oiPass), flipData: b01(cd.flipData), flipT: b01(cd.flipT), flip: b01(cd.flip), flipDelta: cd.flipDelta,
      d0Skip: cd.d0.skip ?? '', d0Widened: b01(cd.d0.widened), d0Tp1: cd.d0.tp1, d0RPlan: cd.d0.rPlan, d0T2: cd.d0.t2, d0Between: cd.d0.nBetween,
      d3Skip: cd.d3 ? (cd.d3.skip ?? '') : 'flipNoData', d3Widened: cd.d3 ? b01(cd.d3.widened) : 0, d3Tp1: cd.d3 ? cd.d3.tp1 : NaN,
      d3RPlan: cd.d3 ? cd.d3.rPlan : NaN, d3T2: cd.d3 ? cd.d3.t2 : NaN, d3Between: cd.d3 ? cd.d3.nBetween : 0,
    })
    const skip = (ts: number, reason: string): void => { if (ts >= feat.activeFrom) skips.push({ signalTs: ts, side: cd.side, reason }) }
    // Akış filtresi (havuzda yalnızca zamanlama kontrolü: FLIP zamanlamalı havuz FLIPT adaylarıdır).
    if (flow === 'ABS' || flow === 'OI' || flow === 'HEPSI') {
      const tauPass = flow === 'ABS' ? cd.absPass : flow === 'OI' ? cd.oiPass : cd.absPass && cd.oiPass
      if (!pool && !tauPass) { skip(atTau, `flow-${flow}`); continue }
    }
    if (flipTiming) {
      if (!cd.flipData || dec === null) { skip(atFlip, 'flipNoData'); continue }
      const ok = pool || flow === 'FLIPT' ? cd.flipT : cd.flip
      if (!ok) { skip(atFlip, `flow-${pool ? 'FLIPT' : flow}`); continue }
    }
    const d = dec as S10Decision
    if (d.signalTs < feat.activeFrom) continue
    if (d.skip !== null) { skip(d.signalTs, d.skip); continue }
    const info: Record<string, number | string> = {
      tf: tfMin, tfTs: cd.tfTs, tau: cd.tau, zoneLo: cd.zone.lo, zoneHi: cd.zone.hi, families: cd.zone.families, wick: cd.wick,
      dRaw: d.dRaw, dPlan: d.dPlan, widened: b01(d.widened), tp1: d.tp1, rPlan: d.rPlan, t2: d.t2, nBetween: d.nBetween,
      absZ: cd.absZ, abs: b01(cd.absPass), oiD: cd.oiD, oiZ: cd.oiZ, oi: b01(cd.oiPass),
    }
    // FLIP bayrakları yalnızca τ + 3 dk kararlarında bilinir (τ kararlarına yazılmaz: ileriye bakma olurdu).
    if (flipTiming) { info.flipT = b01(cd.flipT); info.flip = b01(cd.flip); info.flipDelta = cd.flipDelta }
    if (pool) info.pass = b01(flowPassOf(cd, flow))
    intents.push({
      side: cd.side,
      signalTs: d.signalTs,
      entry: 'market',
      limitPrice: NaN,
      limitBars: 0,
      stop: d.stop,
      target: d.tp1,
      maxHoldHours: F.maxHoldMinutes / 60,
      planEntry: d.entry,
      ...(exit === 'KADEME' ? { runner: { fraction: F.partialFraction, target2: d.t2 } } : {}),
      info,
    })
  }
  return { intents, skips, activeFrom: feat.activeFrom, diag: feat.diag, records }
}

export const s10SweepFlow: TradeStrategy = {
  kind: 'trades',
  name: 's10-sweep-flow',
  symbols: ['BTCUSDT', 'ETHUSDT'],
  resolution: '1m',
  source: 'binance-flow',
  simFrom: S10_FIXED.simFrom,
  fundingSymbol: { BTCUSDT: 'BTC-USDT-SWAP', ETHUSDT: 'ETH-USDT-SWAP' },
  engine: {
    barMs: MINUTE_MS,
    marketWaitMs: S10_FIXED.marketWaitMinutes * MINUTE_MS,
    failedFill: true,
    riskBasis: 'plan',
    passiveNoData: true,
  },
  variants: s10Variants,
  signals: s10Signals,
}
