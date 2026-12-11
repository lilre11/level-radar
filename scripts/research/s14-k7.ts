// S14 K7 zaman plasebosu (ön kayıt docs/research/2026-12-11-s14-on-kayit.md §10, "K7 zaman plasebosu"): v*'ın doğrulama
// işlemlerinin kol, yön, d_plan (stop = hedef uzaklığı, fiyatın oranı), planlanan ufuk (maxHoldHours) ve boyut kuralı korunur;
// giriş, işlemin giriş yılındaki mevcut 1m mumları arasından düzgün rastgele seçilir ve o mumun AÇILIŞINDA dolar; stop ve hedef bu
// açılıştan korunan uzaklıkla kurulur; çıkış motorun kendi kurallarıyla oluşur (stop önce, hedef, süre). Maliyet ve funding aynı.
// Aynı kolda çakışmada en çok 100 kez yeniden çekilir, sığmayan işlem düşer ve sayılır. Her çekilişte portföyün [from, to) net Sharpe'ı.
//
// Ufuk gerçekleşen tutma süresi değil, niyetin planlanan ufkudur (S12'nin timePlacebo'sundan fark: orada hedef yoktur).
// Plasebo girişi açılışta dolduğu için başarısız dolum olanaksızdır (açılış stop ile hedef arasındadır). Boyut: motor, niyetin
// planEntry'si ve stopundan N = min(0.005 Ö / d_plan, 2 Ö) hesaplar (riskBasis 'plan'), yani kural ve tavan aynen korunur.
import { HOUR_MS, MINUTE_MS } from './data.ts'
import type { Bar, FundingEvent } from './data.ts'
import type { CostConfig } from './pnl.ts'
import { makeRng, quantile, sharpe } from './stats.ts'
import type { Rng } from './stats.ts'
import { portfolioDaily, runSleeve } from './trades.ts'
import type { EngineRules, Side, Trade, TradeIntent } from './trades.ts'

export const K7_SEED = 20261205
/** Aynı kolda çakışmada yeniden çekiliş sayısı (ilk çekiliş + 100 yeniden = en çok 101 deneme). */
export const K7_REDRAWS = 100

export interface K7Geometry {
  symbol: string
  side: Side
  /** Gerçek işlemin dolum zamanı (yalnızca giriş yılı için). */
  entryTs: number
  /** |E_plan − stop| / E_plan. */
  dPlan: number
  maxHoldHours: number
}

/** Gerçek işlemlerin korunan geometrisi: niyet (sembol, signalTs) ile eşlenir; bulunamazsa hata. */
export function k7Geometry(trades: Trade[], intentsBySymbol: Record<string, TradeIntent[]>): K7Geometry[] {
  const idx = new Map<string, TradeIntent>()
  for (const [sym, its] of Object.entries(intentsBySymbol)) for (const it of its) idx.set(`${sym}|${it.signalTs}`, it)
  return trades.map((t) => {
    const it = idx.get(`${t.symbol}|${t.signalTs}`)
    if (!it) throw new Error(`K7: ${t.symbol} ${new Date(t.signalTs).toISOString()} işleminin niyeti bulunamadı`)
    return { symbol: t.symbol, side: t.side, entryTs: t.entryTs, dPlan: Math.abs(it.planEntry - it.stop) / it.planEntry, maxHoldHours: it.maxHoldHours }
  })
}

const lowerIdx = (xs: Bar[], ts: number): number => {
  let lo = 0, hi = xs.length
  while (lo < hi) { const m = (lo + hi) >> 1; if (xs[m].ts < ts) lo = m + 1; else hi = m }
  return lo
}

/**
 * Tek bir çekiliş üreten fonksiyon (sınanabilir saf çekirdek): geo sırasıyla her işlem için, giriş yılı ve [from, to) içindeki
 * uygun giriş mumlarından düzgün rastgele seçer. Uygun giriş mumu i: önceki mum tam 1 dk önce (karar mumu, dolum bu mumun açılışında
 * olsun) ve önceki mum pencerede (karar mumu pencere dışındaysa motor niyeti görmez). Kol başına [karar mumu, dolum + ufuk]
 * aralığı dakika ızgarasında ayrılır (kapalı aralık); doluysa yeniden çekilir, 101 denemede sığmazsa işlem düşer.
 */
export function makeK7Drawer(geo: K7Geometry[], bars: Record<string, Bar[]>, w: { from: number; to: number }):
  (rng: Rng) => { intents: Record<string, TradeIntent[]>; dropped: number } {
  const valid = new Map<string, Int32Array>()
  const entriesOf = (sym: string, year: number): Int32Array => {
    const key = `${sym}|${year}`
    let v = valid.get(key)
    if (!v) {
      const b = bars[sym]
      const lo = Math.max(Date.UTC(year, 0, 1), w.from), hi = Math.min(Date.UTC(year + 1, 0, 1), w.to)
      const out: number[] = []
      for (let i = Math.max(1, lowerIdx(b, lo)); i < b.length && b[i].ts < hi; i++) {
        if (b[i].ts - b[i - 1].ts === MINUTE_MS && b[i - 1].ts >= w.from) out.push(i)
      }
      v = Int32Array.from(out)
      valid.set(key, v)
    }
    return v
  }
  const slots = Math.max(1, Math.ceil((w.to - w.from) / MINUTE_MS) + 1)
  const slot = (ts: number): number => Math.min(slots - 1, Math.max(0, Math.floor((ts - w.from) / MINUTE_MS)))
  return (rng) => {
    const occ: Record<string, Uint8Array> = {}
    const intents: Record<string, TradeIntent[]> = {}
    let dropped = 0
    for (const g of geo) {
      const b = bars[g.symbol]
      const cand = entriesOf(g.symbol, new Date(g.entryTs).getUTCFullYear())
      const holdMs = Math.round(g.maxHoldHours * HOUR_MS)
      const used = (occ[g.symbol] ??= new Uint8Array(slots))
      let placed = false
      for (let k = 0; k <= K7_REDRAWS && cand.length > 0; k++) {
        const i = cand[Math.floor(rng() * cand.length)]
        const a = slot(b[i - 1].ts), z = slot(b[i].ts + holdMs)
        let free = true
        for (let s = a; s <= z; s++) if (used[s]) { free = false; break }
        if (!free) continue
        used.fill(1, a, z + 1)
        const o = b[i].o
        ;(intents[g.symbol] ??= []).push({
          side: g.side, signalTs: b[i - 1].ts, entry: 'market', limitPrice: NaN, limitBars: 0,
          stop: o * (1 - g.side * g.dPlan), target: o * (1 + g.side * g.dPlan), maxHoldHours: g.maxHoldHours, planEntry: o,
        })
        placed = true
        break
      }
      if (!placed) dropped++
    }
    for (const its of Object.values(intents)) its.sort((x, y) => x.signalTs - y.signalTs)
    return { intents, dropped }
  }
}

export interface K7Result {
  sharpes: number[]
  /** Çekiliş başına düşen işlem sayısı (sığmayanlar + motorun yine de dolduramadıkları: busy / veri yok). */
  dropped: number[]
  /** Çekiliş başına 101 denemede sığmayan işlem sayısı (§10'un ayrı raporladığı sayı). */
  noFit: number[]
  /** Çekiliş başına yerleşen ama motorun doldurmadığı işlem sayısı (busy / veri yok). */
  shortfall: number[]
  p95: number
}

/** K7: `draws` çekiliş; her birinde portföyün [from, to) net Sharpe'ı (ana koşuyla aynı kurgu: runSleeve + portfolioDaily). */
export function timePlaceboStopTarget(
  geo: K7Geometry[], bars: Record<string, Bar[]>, funding: Record<string, FundingEvent[]>, activeFrom: Record<string, number>,
  o: { from: number; to: number; draws: number; seed: number; engine: EngineRules; costs?: CostConfig },
): K7Result {
  const syms = Object.keys(bars)
  // Yalnızca pencere mumları (engine zaten [from, to) dışını okumaz; her çekilişte baştan taramayı önler).
  const win: Record<string, Bar[]> = {}
  for (const s of syms) win[s] = bars[s].slice(lowerIdx(bars[s], o.from), lowerIdx(bars[s], o.to))
  const draw = makeK7Drawer(geo, win, { from: o.from, to: o.to })
  const rng = makeRng(o.seed)
  const sharpes: number[] = [], dropped: number[] = [], noFit: number[] = [], shortfalls: number[] = []
  for (let d = 0; d < o.draws; d++) {
    const { intents, dropped: drop } = draw(rng)
    let shortfall = 0
    const sleeves = syms.map((sym) => {
      const its = intents[sym] ?? []
      const res = runSleeve(win[sym], its, {
        ...o.engine, symbol: sym, from: o.from, to: o.to, delay: 0, costs: o.costs, funding: funding[sym], activeFrom: activeFrom[sym],
      })
      shortfall += its.length - res.trades.length
      return { res, activeFrom: activeFrom[sym] }
    })
    sharpes.push(sharpe(portfolioDaily(sleeves, o.from, o.to).net))
    dropped.push(drop + shortfall)
    noFit.push(drop)
    shortfalls.push(shortfall)
  }
  return { sharpes, dropped, noFit, shortfall: shortfalls, p95: quantile([...sharpes].sort((a, b) => a - b), 0.95) }
}
