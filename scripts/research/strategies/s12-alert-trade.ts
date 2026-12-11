// S12: canlı seviye dokunma alarmından alınan kaldıraçlı işlem (ön kayıt docs/research/2026-12-07-s12-on-kayit.md).
// Sinyal = s12-alerts.ts'in ürettiği alarm listesi (uygulamanın kendi AlertEngine'i, işlemden bağımsız, dosyadan okunur).
// Bu modül: §3 kararları (yön tablosu, TP = mesajdaki komşu bölge ortası, aynı dakika kuralı, hedef yok), niyetler (izole marj,
// likidasyon, 72 saat), S12 koşucusu (6 varyant, kontroller, alarm muhasebesi, tanılar, bağımsız simülasyon, K7 zaman plasebosu).
// İşlem motoru trades.ts runSleeve'dir (TradeIntent.leverage, delay dakika cinsinden).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DAY_MS, HOUR_MS, MINUTE_MS, SPLITS, loadFunding } from '../data.ts'
import type { Bar, FundingEvent, LoadOptions } from '../data.ts'
import type { CostConfig } from '../pnl.ts'
import { alertFileName } from '../s12-alerts.ts'
import type { AlertFile, S12Alert } from '../s12-alerts.ts'
import { makeRng, mean, quantile, sharpe } from '../stats.ts'
import type { Params, Variant } from '../strategy.ts'
import { buyHoldSummary, loadMinuteUniverse, minuteToHourly, reportSlice, simulateTradeVariant } from '../trade-run.ts'
import type { Sleeve, TradeVariantResult } from '../trade-run.ts'
import { portfolioDaily, rStats, runSleeve, simulateIndependent } from '../trades.ts'
import { lookaheadCuts } from '../backtest.ts'
import type { EngineOptions, EngineRules, Side, SignalOutput, SkipRecord, Trade, TradeIntent, TradeStrategy } from '../trades.ts'

export const S12_FIXED = {
  /** Simülasyon ve eğitim başlangıcı (§1); öncesi ısınma. */
  simFrom: Date.UTC(2020, 8, 1),
  mmr: 0.004,
  fLiq: 0.0005,
  maxHoldHours: 72,
  /** Dolum gecikmesi (dakika, alarm mumunun kapanışı τ'dan sonra): d0 = 2 (birincil), G0 = 0, G5 = 5 (= d1). */
  delays: { d0: 2, g0: 0, g5: 5 } as const,
  /** Piyasa dolumu hedef açılıştan en çok 5 dk sonraki ilk mevcut mumda (§4). */
  marketWaitMs: 5 * MINUTE_MS,
  /** Marj = kol özsermayesinin %0.5'i (trades.ts riskFraction varsayılanı). */
  marginFraction: 0.005,
  placeboSeed: 20261205,
}

export const S12_LEVERAGES = [3, 5, 10, 20, 25, 50] as const

export const S12_ENGINE: EngineRules = { barMs: MINUTE_MS, marketWaitMs: S12_FIXED.marketWaitMs, failedFill: true, passiveNoData: true }

export type S12Reason = 'trade' | 'noTarget' | 'conflict' | 'sameMinute'
export type ReliabilityGroup = 'Düşük' | 'Orta' | 'Yüksek' | 'retest'

/** §3 yön tablosu (touchDirection): from_above → short, from_below → long; retest ters çevirir. */
export function alertSide(a: Pick<S12Alert, 'side' | 'retest'>): Side {
  return (a.side === 'from_above') !== a.retest ? -1 : 1
}

/** Tanı grubu (§3, touchReliability ile aynı, retest ayrı grup). */
export function reliabilityGroup(a: Pick<S12Alert, 'touchNo' | 'retest'>): ReliabilityGroup {
  if (a.retest) return 'retest'
  return a.touchNo >= 3 ? 'Yüksek' : a.touchNo === 2 ? 'Orta' : 'Düşük'
}

/** Önceki kapanışa uzaklık: from_above'ta kapanış − zoneHigh, from_below'da zoneLow − kapanış (ikisi de ≥ 0). */
const distance = (a: S12Alert): number => (a.side === 'from_above' ? a.prevClose - a.zoneHigh : a.zoneLow - a.prevClose)

export interface AlertDecision {
  alert: S12Alert
  reason: S12Reason
  /** İşlem yönü (ters kontrolde çevrilmiş). */
  side: Side
  /** TP: long'da nextAbove, short'ta nextBelow; yoksa NaN. */
  target: number
}

/**
 * §3 kararları, alarm başına bir neden. Aynı sembolün aynı dakikasındaki alarmlar birlikte değerlendirilir:
 * 1) yönler çelişiyorsa hepsi 'conflict'; 2) aynıysa önceki kapanışa en yakın bölgenin alarmı seçilir (eşitlikte küçük id),
 * diğerleri 'sameMinute'; 3) seçilenin TP'si yoksa 'noTarget', varsa 'trade'. Aynı dakika kuralı hedef kontrolünden önce
 * uygulanır (önerilen sapma kaydı: sıralama ön kayıtta açık değil). reverse: tepki kontrolü (§10 Kontrol 2), yön ters ve
 * TP ters yöndeki komşu bölge.
 */
export function decideAlerts(alerts: S12Alert[], reverse = false): AlertDecision[] {
  const out: AlertDecision[] = []
  const sorted = [...alerts].sort((a, b) => a.ts - b.ts || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0) || a.id - b.id)
  for (let i = 0; i < sorted.length;) {
    let j = i
    while (j < sorted.length && sorted[j].ts === sorted[i].ts && sorted[j].symbol === sorted[i].symbol) j++
    const group = sorted.slice(i, j)
    const sides = group.map((a) => (reverse ? (-alertSide(a) as Side) : alertSide(a)))
    const tgt = (a: S12Alert, s: Side): number => (s > 0 ? a.nextAbove : a.nextBelow) ?? NaN
    if (sides.some((s) => s !== sides[0])) {
      group.forEach((a, k) => out.push({ alert: a, reason: 'conflict', side: sides[k], target: tgt(a, sides[k]) }))
    } else {
      let best = 0
      for (let k = 1; k < group.length; k++) {
        const d = distance(group[k]) - distance(group[best])
        if (d < 0 || (d === 0 && group[k].id < group[best].id)) best = k
      }
      group.forEach((a, k) => {
        const t = tgt(a, sides[k])
        out.push({ alert: a, reason: k !== best ? 'sameMinute' : Number.isFinite(t) ? 'trade' : 'noTarget', side: sides[k], target: t })
      })
    }
    i = j
  }
  return out
}

export function s12Variants(): Variant[] {
  return S12_LEVERAGES.map((L, k) => ({ id: `S12-0${k + 1}`, params: { L } }))
}

function intentOf(d: AlertDecision, L: number): TradeIntent {
  const a = d.alert
  return {
    side: d.side, signalTs: a.ts, entry: 'market', limitPrice: NaN, limitBars: 0, stop: NaN, target: d.target,
    maxHoldHours: S12_FIXED.maxHoldHours, planEntry: NaN, leverage: { L, mmr: S12_FIXED.mmr, fLiq: S12_FIXED.fLiq },
    info: { touchNo: a.touchNo, retest: a.retest ? 1 : 0, touch: a.side, group: reliabilityGroup(a), alertId: a.id },
  }
}

/** Kol aktifliği (S10 §7 kodu): simülasyon başından itibaren ilk tam UTC günü tamamlanınca. */
export function s12ActiveFrom(firstBarTs: number, simFrom: number): number {
  return Math.max(Math.ceil(firstBarTs / DAY_MS) * DAY_MS, simFrom) + DAY_MS
}

/**
 * Alarm listesinden TradeStrategy (levelShift -> liste). params: L (kaldıraç), reverse (1 = tepki kontrolü),
 * pool (true = bağımsız simülasyon: 'trade' ve 'sameMinute' kararlarının hepsi, hedefi olanlar).
 */
export function makeS12Strategy(lists: Map<number, S12Alert[]>, simFrom = S12_FIXED.simFrom): TradeStrategy {
  const cache = new Map<string, AlertDecision[]>()
  const decisions = (symbol: string, shift: number, reverse: boolean): AlertDecision[] => {
    const key = `${symbol}|${shift}|${reverse}`
    let d = cache.get(key)
    if (!d) {
      const list = lists.get(shift)
      if (!list) throw new Error(`S12: levelShift ${shift} için alarm listesi yüklenmedi`)
      d = decideAlerts(list.filter((a) => a.symbol === symbol), reverse)
      cache.set(key, d)
    }
    return d
  }
  return {
    kind: 'trades',
    name: 's12-alert',
    symbols: ['BTC-USDT-SWAP', 'ETH-USDT-SWAP'],
    resolution: '1m',
    simFrom,
    engine: S12_ENGINE,
    variants: s12Variants,
    signals(bars: Bar[], params: Params, ctx): SignalOutput {
      if (bars.length === 0) return { intents: [], skips: [], activeFrom: Infinity }
      const L = Number(params.L)
      if (!(L >= 1)) throw new Error(`S12: geçersiz kaldıraç ${String(params.L)}`)
      const activeFrom = s12ActiveFrom(bars[0].ts, simFrom)
      const last = bars[bars.length - 1].ts
      const intents: TradeIntent[] = []
      const skips: SkipRecord[] = []
      for (const d of decisions(ctx.symbol, ctx.levelShift, params.reverse === 1 || params.reverse === true)) {
        const ts = d.alert.ts
        if (ts < simFrom || ts > last) continue
        if (params.pool === true) {
          if ((d.reason === 'trade' || d.reason === 'sameMinute') && Number.isFinite(d.target)) intents.push(intentOf(d, L))
          continue
        }
        if (ts < activeFrom) skips.push({ signalTs: ts, side: d.side, reason: 'inactive' })
        else if (d.reason === 'trade') intents.push(intentOf(d, L))
        else skips.push({ signalTs: ts, side: d.side, reason: d.reason })
      }
      return { intents, skips, activeFrom }
    },
  }
}

// ---- Raporlama ----

const inRange = (ts: number, from: number, to: number): boolean => ts >= from && ts < to
const yearOf = (ts: number): string => new Date(ts).toISOString().slice(0, 4)

export interface GroupMetrics { n: number; hitRate: number; liqRate: number; tpRate: number; expectancyNet: number; expectancyGross: number }

export function groupMetrics(trades: Trade[]): GroupMetrics {
  const n = trades.length
  const r = rStats(trades)
  return {
    n, hitRate: r.hitRate, expectancyNet: r.expectancyNet, expectancyGross: r.expectancyGross,
    liqRate: n > 0 ? trades.filter((t) => t.reason === 'stop').length / n : NaN,
    tpRate: n > 0 ? trades.filter((t) => t.reason === 'target').length / n : NaN,
  }
}

const touchBucket = (t: Trade): string => { const k = Number(t.info?.touchNo); return k >= 4 ? '>=4' : String(k) }

/** §10 tanıları 1–3: güven grubu, touchNo, dokunma yönü × retest. */
export function breakdowns(trades: Trade[]): Record<string, Record<string, GroupMetrics>> {
  const by = (f: (t: Trade) => string, keys: string[]): Record<string, GroupMetrics> =>
    Object.fromEntries(keys.map((k) => [k, groupMetrics(trades.filter((t) => f(t) === k))]))
  return {
    group: by((t) => String(t.info?.group), ['Düşük', 'Orta', 'Yüksek', 'retest']),
    touchNo: by(touchBucket, ['1', '2', '3', '>=4']),
    touchRetest: by((t) => `${String(t.info?.touch)}|${t.info?.retest === 1 ? 'retest' : 'normal'}`,
      ['from_below|normal', 'from_below|retest', 'from_above|normal', 'from_above|retest']),
  }
}

/** Net R kovaları (S8–S10 ile aynı): ≤ −1.5, (−1.5, −1], (−1, −0.5], (−0.5, 0], (0, 0.5], (0.5, 1], (1, 2], (2, 3], > 3. */
export function rHistogram(rs: number[]): Record<string, number> {
  const edges = [-1.5, -1, -0.5, 0, 0.5, 1, 2, 3]
  const labels = ['<=-1.5', '(-1.5,-1]', '(-1,-0.5]', '(-0.5,0]', '(0,0.5]', '(0.5,1]', '(1,2]', '(2,3]', '>3']
  const out: Record<string, number> = Object.fromEntries(labels.map((l) => [l, 0]))
  for (const r of rs) {
    let k = edges.findIndex((e) => r <= e)
    if (k < 0) k = labels.length - 1
    out[labels[k]]++
  }
  return out
}

/**
 * Rejim (S10 §10 tanımı, OKX 1m): τ anındaki son kapanmış UTC gününün BTC kapanışı / SMA200 (o güne kadar 200 kapanış);
 * > 1.05 yükselen, < 0.95 düşen, arası yatay, hesaplanamıyorsa tanımsız. Günlük kapanış = günün son 1m mumunun kapanışı.
 */
export function regimeLookup(btc1m: Bar[]): (tau: number) => string {
  const days: number[] = [], closes: number[] = []
  for (const b of btc1m) {
    const d = Math.floor(b.ts / DAY_MS) * DAY_MS
    if (days.length > 0 && days[days.length - 1] === d) closes[closes.length - 1] = b.c
    else { days.push(d); closes.push(b.c) }
  }
  const reg = closes.map((c, i) => {
    if (i < 199) return 'tanımsız'
    let s = 0
    for (let k = i - 199; k <= i; k++) s += closes[k]
    const x = c / (s / 200)
    return x > 1.05 ? 'yükselen' : x < 0.95 ? 'düşen' : 'yatay'
  })
  return (tau) => {
    const lastClosedDay = Math.floor(tau / DAY_MS) * DAY_MS - DAY_MS
    let lo = 0, hi = days.length
    while (lo < hi) { const m = (lo + hi) >> 1; if (days[m] <= lastClosedDay) lo = m + 1; else hi = m }
    return lo > 0 && days[lo - 1] === lastClosedDay ? reg[lo - 1] : 'tanımsız'
  }
}

const quant = (xs: number[]): Record<string, number> => {
  const s = [...xs].sort((a, b) => a - b)
  return { n: s.length, p10: quantile(s, 0.1), p50: quantile(s, 0.5), p90: quantile(s, 0.9) }
}

/**
 * S12 ek raporu (§10): alarm muhasebesi (alarm = işlem + her atlama nedeni, sinyal zamanına göre), çıkış oranları,
 * başabaş isabet, tutma süreleri, funding (R), notional başına getiri, tanılar, yıl/rejim/yön kırılımları, R dağılımı.
 */
export function s12Extra(sleeves: Sleeve[], r: TradeVariantResult, rFrom: number, rTo: number, regime: (tau: number) => string, alerts: S12Alert[]): Record<string, unknown> {
  // Muhasebe: kararların hepsi (strateji atlamaları + motor atlamaları + işlemler + pencere sonu emirleri), sinyal zamanına göre.
  const acct: Record<string, Record<string, Record<string, number>>> = {}
  const add = (sym: string, ts: number, k: string): void => {
    if (!inRange(ts, rFrom, rTo)) return
    const y = yearOf(ts)
    acct[sym] ??= {}
    acct[sym][y] ??= { alerts: 0 }
    acct[sym][y].alerts++
    acct[sym][y][k] = (acct[sym][y][k] ?? 0) + 1
  }
  const allTrades: Trade[] = []
  for (const s of sleeves) {
    for (const k of s.signals.skips) add(s.symbol, k.signalTs, k.reason)
    for (const k of s.res.busySkips) add(s.symbol, k.signalTs, k.reason)
    for (const t of s.res.trades) { add(s.symbol, t.signalTs, 'trade'); allTrades.push(t) }
    for (const o of s.res.orders) if (o.outcome === 'end') add(s.symbol, o.signalTs, 'windowEnd')
  }
  // Tutarlılık (§10): dilimdeki her alarm tam bir kez sayılmış olmalı.
  for (const s of sleeves) {
    const want = alerts.filter((a) => a.symbol === s.symbol && inRange(a.ts, rFrom, rTo)).length
    const got = Object.values(acct[s.symbol] ?? {}).reduce((x, y) => x + y.alerts, 0)
    if (want !== got) throw new Error(`${s.symbol}: alarm muhasebesi tutmuyor (liste ${want}, sayılan ${got})`)
  }
  const tl = r.tradeList
  const st = r.metrics.trades
  const wins = tl.filter((t) => t.rNet > 0).map((t) => t.rNet), losses = tl.filter((t) => t.rNet <= 0).map((t) => t.rNet)
  const aw = wins.length ? mean(wins) : NaN, al = losses.length ? mean(losses) : NaN
  const holdMin = (t: Trade): number => (t.exitTs + MINUTE_MS - t.entryTs) / MINUTE_MS
  const by = (f: (t: Trade) => string): Record<string, ReturnType<typeof groupMetrics>> => {
    const m = new Map<string, Trade[]>()
    for (const t of tl) { const k = f(t); m.set(k, [...(m.get(k) ?? []), t]) }
    return Object.fromEntries([...m].sort().map(([k, v]) => [k, groupMetrics(v)]))
  }
  const n = tl.length
  return {
    accounting: acct,
    exitRates: n > 0 ? { liq: st.exits.stop / n, target: st.exits.target / n, time: st.exits.time / n, end: st.exits.end / n, fail: st.exits.fail / n } : null,
    exits: { liq: st.exits.stop, target: st.exits.target, time: st.exits.time, end: st.exits.end, fail: st.exits.fail },
    breakEvenHitRate: Math.abs(al) / (aw + Math.abs(al)),
    liqTargetSameMinute: st.stopTargetBars,
    holdMinutes: { all: quant(tl.map(holdMin)), toTarget: quant(tl.filter((t) => t.reason === 'target').map(holdMin)), toLiq: quant(tl.filter((t) => t.reason === 'stop').map(holdMin)) },
    avgHoldMinutes: n > 0 ? mean(tl.map(holdMin)) : NaN,
    fundingR: n > 0 ? mean(tl.map((t) => t.funding / t.plannedRisk)) : NaN,
    returnPerNotional: n > 0 ? mean(tl.map((t) => t.netPnl / t.notional)) : NaN,
    tradesPerMonthPerSleeve: Object.fromEntries(sleeves.map((s) => [s.symbol, tl.filter((t) => t.symbol === s.symbol).length / ((rTo - rFrom) / (30.4375 * DAY_MS))])),
    diagnostics: breakdowns(tl),
    perYear: by((t) => yearOf(t.entryTs)),
    regime: by((t) => regime(t.signalTs + MINUTE_MS)),
    direction: by((t) => (t.side > 0 ? 'long' : 'short')),
    rHistogram: rHistogram(tl.map((t) => t.rNet)),
    allSimTrades: allTrades.length,
  }
}

/**
 * §12 kırpma değişmezliği, işlem listesinde: mumlar k. indiste kesilip (niyetler de kesik mumlardan) motor yeniden koşulduğunda,
 * kesimden önce kapanan işlemler (exitTs < kesim mumu) ve kesimden 10 dk öncesine kadarki motor atlamaları (dolum beklemesi en
 * çok 3 + 5 dk ileriye bakar) tam koşununkiyle aynı olmalı. İhlalleri döndürür (boş = temiz).
 */
export function checkTradeTruncation(bars: Bar[], intentsOf: (x: Bar[]) => TradeIntent[], engine: EngineOptions, cuts: number[]): string[] {
  const full = runSleeve(bars, intentsOf(bars), engine)
  const bad: string[] = []
  for (const k of cuts) {
    if (k < 0 || k >= bars.length - 1) continue
    const cutTs = bars[k].ts
    const part = bars.slice(0, k + 1)
    const r = runSleeve(part, intentsOf(part), engine)
    const tr = (x: Trade[]) => JSON.stringify(x.filter((t) => t.exitTs < cutTs))
    const sk = (x: SkipRecord[]) => JSON.stringify(x.filter((t) => t.signalTs < cutTs - 10 * MINUTE_MS))
    if (tr(full.trades) !== tr(r.trades)) bad.push(`kesim ${new Date(cutTs).toISOString()}: işlemler farklı`)
    if (sk(full.busySkips) !== sk(r.busySkips)) bad.push(`kesim ${new Date(cutTs).toISOString()}: motor atlamaları farklı`)
  }
  return bad
}

// ---- K7 zaman plasebosu (§11) ----

/**
 * v*'ın doğrulama işlemleri: kol, yön, kaldıraç, marj oranı ve tutma süresi (dolum açılışından çıkış mumunun kapanışına,
 * dakika) korunur; giriş, işlemin giriş yılındaki (pencere içi) mevcut 1m mumları arasından düzgün rastgele; çıkış aynı süre
 * sonra 1m kapanışında, daha önce likidasyon; hedef yok; maliyet ve funding aynı. Aynı kolda çakışmada en çok 100 kez yeniden
 * çekilir, sığmazsa düşer. Her çekilişte portföyün [from, to) net Sharpe'ı.
 */
export function timePlacebo(
  trades: Trade[], bars: Record<string, Bar[]>, funding: Record<string, FundingEvent[]>, activeFrom: Record<string, number>,
  o: { from: number; to: number; draws: number; seed: number; costs?: CostConfig },
): { sharpes: number[]; dropped: number[]; p95: number } {
  const rng = makeRng(o.seed)
  const sharpes: number[] = [], dropped: number[] = []
  const yearIdx = new Map<string, [number, number]>() // sembol|yıl -> [i0, i1) (i ≥ 1 ve pencere içi)
  const lower = (xs: Bar[], ts: number): number => { let lo = 0, hi = xs.length; while (lo < hi) { const m = (lo + hi) >> 1; if (xs[m].ts < ts) lo = m + 1; else hi = m } return lo }
  const range = (sym: string, y: number): [number, number] => {
    const key = `${sym}|${y}`
    let r = yearIdx.get(key)
    if (!r) {
      const b = bars[sym]
      r = [Math.max(1, lower(b, Math.max(Date.UTC(y, 0, 1), o.from))), lower(b, Math.min(Date.UTC(y + 1, 0, 1), o.to))]
      yearIdx.set(key, r)
    }
    return r
  }
  for (let d = 0; d < o.draws; d++) {
    const placed: Record<string, Array<[number, number]>> = {}
    const intents: Record<string, TradeIntent[]> = {}
    let drop = 0
    for (const t of trades) {
      const holdMs = t.exitTs + MINUTE_MS - t.entryTs
      const [i0, i1] = range(t.symbol, new Date(t.entryTs).getUTCFullYear())
      const b = bars[t.symbol]
      let ok = false
      for (let k = 0; k < 101 && i1 > i0; k++) {
        const i = i0 + Math.floor(rng() * (i1 - i0))
        const iv: [number, number] = [b[i - 1].ts, b[i].ts + holdMs]
        const ps = (placed[t.symbol] ??= [])
        if (ps.some(([a, z]) => iv[0] <= z && a <= iv[1])) continue
        ps.push(iv)
        ;(intents[t.symbol] ??= []).push({
          side: t.side, signalTs: b[i - 1].ts, entry: 'market', limitPrice: NaN, limitBars: 0, stop: NaN, target: NaN,
          maxHoldHours: holdMs / HOUR_MS, planEntry: NaN, leverage: { L: t.notional / t.plannedRisk, mmr: S12_FIXED.mmr, fLiq: S12_FIXED.fLiq },
        })
        ok = true
        break
      }
      if (!ok) drop++
    }
    const sleeves = Object.keys(bars).map((sym) => ({
      res: runSleeve(bars[sym], (intents[sym] ?? []).sort((x, y) => x.signalTs - y.signalTs), {
        ...S12_ENGINE, marketWaitMs: Infinity, symbol: sym, from: o.from, to: o.to, delay: 0, costs: o.costs, funding: funding[sym], activeFrom: activeFrom[sym],
      }),
      activeFrom: activeFrom[sym],
    }))
    sharpes.push(sharpe(portfolioDaily(sleeves, o.from, o.to).net))
    dropped.push(drop)
  }
  return { sharpes, dropped, p95: quantile([...sharpes].sort((a, b) => a - b), 0.95) }
}

// ---- Koşucu ----

export interface S12RunOptions extends LoadOptions {
  split: 'train' | 'validate' | 'trainval'
  /** Dolum gecikmesi: d0 (2 dk, birincil), g5 (5 dk = d1, K5), g0 (0 dk, duyarlılık). */
  delay: keyof typeof S12_FIXED.delays
  variantIds?: string[]
  /** Kaydırılmış seviye kontrolü: alarm listesi <alertsDir>/alerts.shift<f>.json (baştan yeniden üretilmiş). */
  levelShift: number
  /** Tepki (ters yön) kontrolü. */
  reverse: boolean
  /** Maliyet ezmesi (4 bps kayma duyarlılığı). */
  costs?: CostConfig
  smoke: boolean
  independent: boolean
  /** K7 zaman plasebosu çekiliş sayısı (yalnızca --split validate, d0, kontrolsüz). */
  k7Draws?: number
  alertsDir: string
  outDir: string
  seed: number
  printTrades: number
  log?: (l: string) => void
}

export function loadAlertList(dir: string, levelShift: number, needTo: number): AlertFile {
  const path = join(dir, alertFileName(levelShift))
  if (!existsSync(path)) throw new Error(`alarm listesi yok: ${path} (node scripts/research/s12-alerts.ts generate${levelShift !== 0 ? ` --level-shift ${levelShift}` : ''})`)
  const f = JSON.parse(readFileSync(path, 'utf8')) as AlertFile
  if (f.levelShift !== levelShift) throw new Error(`${path}: levelShift ${f.levelShift} != ${levelShift}`)
  if (f.to < needTo) throw new Error(`${path}: liste ${new Date(f.to).toISOString().slice(0, 10)}'de bitiyor, ${new Date(needTo).toISOString().slice(0, 10)} gerekli`)
  if (f.alertsFrom > S12_FIXED.simFrom - DAY_MS) throw new Error(`${path}: alarm motoru ${new Date(f.alertsFrom).toISOString().slice(0, 10)}'de başlamış (en geç 2020-08-31)`)
  return f
}

export function runS12(o: S12RunOptions, git: { commit: string | null; dirty: boolean | null }): TradeVariantResult[] {
  const log = o.log ?? ((l: string) => console.log(l))
  if (o.smoke && o.split !== 'train') throw new Error('duman kipi yalnızca --split train ile')
  const winTo = o.smoke ? SPLITS.train.to : SPLITS.trainval.to
  const file = loadAlertList(o.alertsDir, o.levelShift, winTo)
  if (file.commit !== git.commit || file.dirty) log(`! alarm listesi commit ${file.commit}${file.dirty ? ' (kirli)' : ''}, HEAD ${git.commit}`)
  const st = makeS12Strategy(new Map([[o.levelShift, file.alerts]]))
  const variants = st.variants().filter((v) => !o.variantIds || o.variantIds.length === 0 || o.variantIds.includes(v.id))
  if (variants.length === 0) throw new Error(`varyant yok: ${o.variantIds?.join(', ')}`)
  const loadOpts: LoadOptions = { minuteDbPath: o.minuteDbPath, fundingDbPath: o.fundingDbPath }
  const m = loadMinuteUniverse(st.symbols, SPLITS.trainval.from, winTo, loadOpts)
  const to = m.to
  const funding: Record<string, FundingEvent[]> = {}
  const hourly: Record<string, Bar[]> = {}
  for (const s of st.symbols) {
    funding[s] = loadFunding(s, SPLITS.trainval.from, winTo, loadOpts)
    if (funding[s].length === 0) log(`! ${s}: gerçek fonlama yok, kötümser varsayılan`)
    hourly[s] = minuteToHourly(m.bars[s])
    const b = m.bars[s]
    log(`${s}: 1m ${b.length} mum ${new Date(b[0].ts).toISOString().slice(0, 16)}..${new Date(b[b.length - 1].ts).toISOString().slice(0, 16)} | fonlama ${funding[s].length}`)
  }
  const regime = regimeLookup(m.bars['BTC-USDT-SWAP'])
  const simFrom = S12_FIXED.simFrom
  const split = SPLITS[o.split]
  const rFrom = Math.max(split.from, simFrom), rTo = Math.min(split.to, to)
  if (rTo <= rFrom) throw new Error(`${o.split}: pencerede veri yok`)
  const bh = buyHoldSummary(hourly, funding, rFrom, rTo, o.costs)
  const delayMin = S12_FIXED.delays[o.delay]
  const dLabel = o.delay === 'g5' ? 'd1' : 'd0'
  const suffix = (o.delay === 'g0' ? '.g0' : '') + (o.levelShift !== 0 ? `.shift${o.levelShift}` : '') + (o.reverse ? '.reverse' : '') +
    (o.costs !== undefined ? `.slip${o.costs.majorSlippageBps}` : '')
  const trial = !o.smoke && o.delay === 'd0' && o.levelShift === 0 && !o.reverse && o.costs === undefined
  const resultsDir = o.smoke ? join(o.outDir, 'scratch', 'results', st.name) : join(o.outDir, 'results', st.name)
  mkdirSync(resultsDir, { recursive: true })
  const trialsPath = join(o.outDir, o.smoke ? 'trials-scratch.jsonl' : 'trials.jsonl')
  const out: TradeVariantResult[] = []
  for (const v of variants) {
    const t0 = Date.now()
    const params: Params = { ...v.params, ...(o.reverse ? { reverse: 1 } : {}) }
    const sleeves = simulateTradeVariant(st, m.bars, funding, v.id, params, {
      from: simFrom, to, delay: delayMin, levelShift: o.levelShift, lookaheadCuts: 5, hourly, costs: o.costs,
    })
    for (const s of sleeves) {
      const bs = m.bars[s.symbol]
      let lo = 0
      while (lo < bs.length && bs[lo].ts < simFrom) lo++
      const ctx = { symbol: s.symbol, costPerSide: 0, levelShift: o.levelShift }
      const bad = checkTradeTruncation(bs, (x) => st.signals(x, params, ctx).intents, {
        ...S12_ENGINE, symbol: s.symbol, from: simFrom, to, delay: delayMin, costs: o.costs, funding: funding[s.symbol], activeFrom: s.activeFrom,
      }, lookaheadCuts(lo, bs.length - 1, 5))
      if (bad.length > 0) throw new Error(`${v.id}/${s.symbol}: işlem listesinde kırpma değişmezliği ihlali\n${bad.join('\n')}`)
    }
    const r = reportSlice(sleeves, v.id, params, rFrom, rTo, bh, o.seed)
    r.extra = s12Extra(sleeves, r, rFrom, rTo, regime, file.alerts)
    out.push(r)
    const meta = {
      strategy: st.name, variantId: v.id, params, split: o.split, delay: dLabel, entryDelayMin: delayMin, levelShift: o.levelShift,
      reverse: o.reverse, holdout: false, seed: o.seed, trial, commit: git.commit, dirty: git.dirty,
      alerts: { commit: file.commit, dirty: file.dirty, generatedAt: file.generatedAt, n: file.alerts.length },
      ...(o.smoke ? { smoke: true } : {}), ...(o.costs !== undefined ? { costs: o.costs } : {}),
    }
    const base = join(resultsDir, `${v.id}.${o.split}.${dLabel}${suffix}`)
    writeFileSync(`${base}.json`, JSON.stringify({ ...meta, ...r }))
    const mt = r.metrics, t = mt.trades
    appendFileSync(trialsPath, JSON.stringify({
      time: new Date().toISOString(), ...meta,
      metrics: { ...mt.summary, sharpeCI: mt.sharpeCI, exposure: mt.exposure, trades: t.n, expectancyNet: t.expectancyNet, expectancyGross: t.expectancyGross, hitRate: t.hitRate, bhSharpe: bh.sharpe },
    }) + '\n')
    if (o.smoke) {
      // Duman kipi: yalnızca boru hattını doğrulayan sayılar (performans özeti basılmaz).
      log(`${v.id}${suffix}: işlem ${t.n} | çıkış ${JSON.stringify((r.extra as { exits: unknown }).exits)} | atlama ${JSON.stringify(t.skips)}`)
    } else {
      log(`${v.id}${suffix}: Sharpe ${mt.summary.sharpe.toFixed(2)} brüt ${mt.gross.sharpe.toFixed(2)} CAGR ${(mt.summary.cagr * 100).toFixed(1)}% MaxDD ${(mt.summary.maxDrawdown * 100).toFixed(1)}%` +
        ` maruziyet ${(mt.exposure * 100).toFixed(1)}% | AL-TUT ${bh.sharpe.toFixed(2)} | işlem ${t.n} E[R] net ${t.expectancyNet.toFixed(3)} isabet ${(t.hitRate * 100).toFixed(1)}%` +
        ` | çıkış ${JSON.stringify((r.extra as { exits: unknown }).exits)} | atlama ${JSON.stringify(t.skips)}`)
    }
    for (const tr of r.tradeList.slice(0, o.printTrades)) {
      log(`  ${tr.symbol} ${tr.side > 0 ? 'L' : 'S'} alarm ${new Date(tr.signalTs).toISOString().slice(0, 16)} giriş ${new Date(tr.entryTs).toISOString().slice(0, 16)} @${tr.entryPrice.toPrecision(6)}` +
        ` likid ${tr.stop.toPrecision(6)} TP ${tr.target.toPrecision(6)} çıkış ${new Date(tr.exitTs).toISOString().slice(0, 16)} @${tr.exitPrice.toPrecision(6)} ${tr.reason === 'stop' ? 'liq' : tr.reason}` +
        ` R brüt ${tr.rGross.toFixed(3)} net ${tr.rNet.toFixed(3)} ${String(tr.info?.group)}`)
    }
    if (o.independent) {
      const trades: Trade[] = []
      for (const s of st.symbols) {
        const sig = st.signals(m.bars[s], { ...params, pool: true }, { symbol: s, costPerSide: 0, levelShift: o.levelShift })
        trades.push(...simulateIndependent(m.bars[s], sig.intents, {
          ...S12_ENGINE, symbol: s, from: simFrom, to, delay: delayMin, costs: o.costs, funding: funding[s],
        }).filter((x) => inRange(x.entryTs, rFrom, rTo)))
      }
      const indep = { all: groupMetrics(trades), ...breakdowns(trades) }
      writeFileSync(`${base}.indep.json`, JSON.stringify({ ...meta, trial: false, independent: indep }))
      log(`  bağımsız: ${trades.length} işlem${o.smoke ? '' : ` E[R] net ${indep.all.expectancyNet.toFixed(3)}`}`)
    }
    if (o.k7Draws !== undefined) {
      if (o.split !== 'validate' || o.delay !== 'd0' || !trial) throw new Error('K7 yalnızca --split validate, d0, kontrolsüz koşuda')
      const activeFrom = Object.fromEntries(sleeves.map((s) => [s.symbol, s.activeFrom]))
      const pl = timePlacebo(r.tradeList, m.bars, funding, activeFrom, { from: rFrom, to: rTo, draws: o.k7Draws, seed: S12_FIXED.placeboSeed, costs: o.costs })
      const real = mt.summary.sharpe
      writeFileSync(`${base}.k7.json`, JSON.stringify({ ...meta, trial: false, k7: { real, p95: pl.p95, pass: real > pl.p95, draws: pl.sharpes.length, seed: S12_FIXED.placeboSeed, sharpes: pl.sharpes, dropped: pl.dropped } }))
      log(`  K7: gerçek ${real.toFixed(2)} p95 ${pl.p95.toFixed(2)} -> ${real > pl.p95 ? 'GEÇTİ' : 'KALDI'} (düşen işlem ort. ${mean(pl.dropped).toFixed(2)})`)
    }
    log(`  süre ${((Date.now() - t0) / 1000).toFixed(1)} sn`)
  }
  return out
}
