// İşlem listesi stratejileri (TradeStrategy) için koşu: tek kesintisiz simülasyon (2020-01-01..2025-12-31; HOLDOUT'ta
// mühürlü döneme kadar), sonra --split yalnızca raporlanan/yazılan dilimi seçer (S8 ön kaydı §1).
// Günlük getiriler takvim gününe, işlem istatistikleri giriş dolum zamanına, emir/atlama kayıtları sinyal zamanına göre
// bölüme atanır. Her koşuda sembol başına 5 kesimle kırpma değişmezliği denetlenir; ihlal varsa koşu durur.
// 1m stratejileri (S9): sinyal ve motor 1m mumlarla, seviyeler 1H mumlardan (ctx.hourly, karar anında kapanmış olanlar).
// Binance akış stratejileri (S10, source 'binance-flow'): yalnızca flow.db (Binance 1m + taker hacmi, 5 dk OI); OKX DB'leri
// okunmaz; OI ctx.oi'de (karar anında kullanılabilir olanlar); simülasyon strateji simFrom'undan başlar (öncesi ısınma).
// Duman kipi (smoke): yalnızca eğitim verisi (ts < 2024-01-01) yüklenir ve simüle edilir; sonuçlar scratch/ altına ve
// trials-scratch.jsonl'a yazılır (Reality Check ailesine ve deneme günlüğüne karışmaz).
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { lookaheadCuts } from './backtest.ts'
import { DAY_MS, HOUR_MS, MINUTE_MS, SPLITS, buildPanel, isMajor, loadBinanceTaker1m, loadFunding, loadHourly, loadMinute, loadOi5m, minuteHourlyConsistency } from './data.ts'
import type { Bar, FundingEvent, LoadOptions, OiPoint, SplitName } from './data.ts'
import { perYear, summarize } from './metrics.ts'
import type { Summary } from './metrics.ts'
import { DEFAULT_COSTS, costPerSide, makerCostPerSide, simulate, toDaily } from './pnl.ts'
import type { CostConfig } from './pnl.ts'
import { K7_SEED, k7Geometry, timePlaceboStopTarget } from './s14-k7.ts'
import { mean, percentileOf, sharpeCI, subsetMeanPlacebo } from './stats.ts'
import type { Params } from './strategy.ts'
import { checkTradeLookahead, exitBreakdown, portfolioDaily, rStats, runSleeve, simulateIndependent, tradeStats } from './trades.ts'
import type { IntrabarResolver, OrderRecord, SignalOutput, SkipRecord, SleeveResult, Trade, TradeStats, TradeStrategy } from './trades.ts'

export interface Sleeve {
  symbol: string
  signals: SignalOutput
  res: SleeveResult
  activeFrom: number
}

export interface SimulateOptions {
  from: number
  to: number
  /** Ek gecikme (motor mumu; S12: dakika, bkz. EngineOptions.delay). */
  delay: number
  levelShift: number
  costs?: CostConfig
  resolver?: IntrabarResolver
  /** Kırpma değişmezliği kesim sayısı (0 = denetleme yok). */
  lookaheadCuts: number
  /** 1m stratejileri: sembol başına 1H mumlar (seviyeler); bars 1m mumlardır. */
  hourly?: Record<string, Bar[]>
  /** Binance akış stratejileri: sembol başına 5 dk OI (ctx.oi). */
  oi?: Record<string, OiPoint[]>
}

/** ts'den önce kapanmış (b.ts + 1h <= ts) 1H mumlar. */
function closedHourly(hourly: Bar[], ts: number): Bar[] {
  let lo = 0, hi = hourly.length
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (hourly[m].ts + HOUR_MS <= ts) lo = m + 1
    else hi = m
  }
  return lo === hourly.length ? hourly : hourly.slice(0, lo)
}

/** ts anında kullanılabilir OI kayıtları (tutucu hizalama: damga + 5 dk <= ts); hepsiyse aynı dizi. */
export function closedOi(oi: OiPoint[], ts: number): OiPoint[] {
  let lo = 0, hi = oi.length
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (oi[m].ts + 5 * MINUTE_MS <= ts) lo = m + 1
    else hi = m
  }
  return lo === oi.length ? oi : oi.slice(0, lo)
}

/** Bir varyantın tüm kollarını simüle eder; ileriye bakma ihlalinde hata fırlatır. */
export function simulateTradeVariant(
  strategy: TradeStrategy,
  bars: Record<string, Bar[]>,
  funding: Record<string, FundingEvent[]>,
  variantId: string,
  params: Params,
  o: SimulateOptions,
): Sleeve[] {
  const cfg = o.costs ?? DEFAULT_COSTS
  const barMs = strategy.engine?.barMs ?? HOUR_MS
  const out: Sleeve[] = []
  for (const symbol of Object.keys(bars)) {
    const bs = bars[symbol]
    const ctx = { symbol, costPerSide: costPerSide(symbol, cfg), makerCostPerSide: makerCostPerSide(cfg), levelShift: o.levelShift }
    const hourly = o.hourly?.[symbol]
    const oi = o.oi?.[symbol]
    if (strategy.resolution === '1m' && strategy.source !== 'binance-flow' && !hourly) throw new Error(`${strategy.name}/${symbol}: 1H mumlar (seviyeler) verilmedi`)
    if (strategy.source === 'binance-flow' && !oi) throw new Error(`${strategy.name}/${symbol}: OI verilmedi`)
    // 1m stratejilerinde kırpılmış koşu yalnızca son mumun kapanışında kapanmış 1H mumları / kullanılabilir OI'yi görür.
    const sig = (x: Bar[]): SignalOutput => {
      const end = x.length > 0 ? x[x.length - 1].ts + barMs : -Infinity
      if (oi) return strategy.signals(x, params, { ...ctx, oi: closedOi(oi, end) })
      return strategy.signals(x, params, hourly ? { ...ctx, hourly: closedHourly(hourly, end) } : ctx)
    }
    if (o.lookaheadCuts > 0) {
      let lo = 0
      while (lo < bs.length && bs[lo].ts < o.from) lo++
      let hi = lo - 1
      while (hi + 1 < bs.length && bs[hi + 1].ts + barMs <= o.to) hi++
      const bad = checkTradeLookahead(sig, bs, lookaheadCuts(lo, hi, o.lookaheadCuts))
      if (bad.length > 0) throw new Error(`${strategy.name}/${variantId}/${symbol}: ileriye bakma tespit edildi\n${bad.slice(0, 5).join('\n')}`)
    }
    const signals = sig(bs)
    const res = runSleeve(bs, signals.intents, {
      ...strategy.engine, symbol, from: o.from, to: o.to, delay: o.delay, costs: cfg, funding: funding[symbol],
      activeFrom: signals.activeFrom, resolver: o.resolver,
    })
    out.push({ symbol, signals, res, activeFrom: signals.activeFrom })
  }
  return out
}

export interface TradeVariantResult {
  variantId: string
  params: Params
  dates: string[]
  daily: number[]
  metrics: {
    summary: Summary
    sharpeCI: { lo: number; hi: number }
    perYear: Record<string, Summary>
    gross: Summary
    grossPerYear: Record<string, Summary>
    long: Summary
    short: Summary
    /** Aktif kol-saatlerinde pozisyon tutulan oran. */
    exposure: number
    costPaid: number
    fundingPaid: number
    trades: TradeStats
    perSymbol: Record<string, { totalReturn: number; trades: number; expectancyNet: number }>
  }
  benchmarks: { buyHold: { factor: number; summary: Summary } }
  /** Yalnızca BTC ve ETH kollarıyla kurulan portföy (tanı). */
  subBtcEth: Summary
  /** Dilimdeki işlemler (giriş dolum zamanına göre). */
  tradeList: Trade[]
  /** Sembol başına sinyal tanıları (tüm simülasyon, ör. geçersiz TF mumu). */
  diag?: Record<string, Record<string, number>>
  /** Binance akış stratejileri (S10): çıkış türü dağılımı, asgari stop genişletmesi, başarısız dolum. */
  extra?: Record<string, unknown>
}

const inRange = (ts: number, from: number, to: number): boolean => ts >= from && ts < to

/** Simülasyondan [from, to) dilimini raporlar. */
export function reportSlice(sleeves: Sleeve[], variantId: string, params: Params, from: number, to: number, buyHold: Summary, seed: number): TradeVariantResult {
  const pf = portfolioDaily(sleeves, from, to)
  const trades = sleeves.flatMap((s) => s.res.trades).filter((t) => inRange(t.entryTs, from, to)).sort((a, b) => a.entryTs - b.entryTs)
  const orders: OrderRecord[] = sleeves.flatMap((s) => s.res.orders).filter((x) => inRange(x.signalTs, from, to))
  const skips: SkipRecord[] = sleeves.flatMap((s) => [...s.signals.skips, ...s.res.busySkips]).filter((x) => inRange(x.signalTs, from, to))
  let held = 0, active = 0, costPaid = 0, fundingPaid = 0
  const perSymbol: TradeVariantResult['metrics']['perSymbol'] = {}
  for (const s of sleeves) {
    let eq = 1
    s.res.dayTs.forEach((ts, d) => {
      if (!inRange(ts, from, to)) return
      held += s.res.heldBars[d]
      active += s.res.activeBars[d]
      eq *= 1 + s.res.net[d]
    })
    const st = trades.filter((t) => t.symbol === s.symbol)
    for (const t of st) { costPaid += t.fees; fundingPaid += t.funding }
    perSymbol[s.symbol] = { totalReturn: eq - 1, trades: st.length, expectancyNet: rStats(st).expectancyNet }
  }
  const sub = portfolioDaily(sleeves.filter((s) => isMajor(s.symbol)), from, to)
  return {
    variantId,
    params,
    dates: pf.dates,
    daily: pf.net,
    metrics: {
      summary: summarize(pf.net),
      sharpeCI: sharpeCI(pf.net, { reps: 1000, meanBlock: 10, seed }),
      perYear: perYear(pf.dates, pf.net),
      gross: summarize(pf.gross),
      grossPerYear: perYear(pf.dates, pf.gross),
      long: summarize(pf.long),
      short: summarize(pf.short),
      exposure: active > 0 ? held / active : 0,
      costPaid,
      fundingPaid,
      trades: tradeStats(trades, orders, skips),
      perSymbol,
    },
    benchmarks: { buyHold: { factor: 1, summary: buyHold } },
    subBtcEth: summarize(sub.net),
    tradeList: trades,
    diag: Object.fromEntries(sleeves.filter((s) => s.signals.diag).map((s) => [s.symbol, s.signals.diag as Record<string, number>])),
  }
}

/** Al-ve-tut: aynı kollarla eşit ağırlıklı sabit uzun (mevcut araçtaki kıyasla aynı motor). */
export function buyHoldSummary(bars: Record<string, Bar[]>, funding: Record<string, FundingEvent[]>, from: number, to: number, costs?: CostConfig): Summary {
  const panel = buildPanel(bars, '1h')
  const w = panel.symbols.length > 0 ? 1 / panel.symbols.length : 0
  const pos: Record<string, number[]> = {}
  for (const s of panel.symbols) pos[s] = panel.c[s].map((c) => (Number.isFinite(c) ? w : 0))
  const r = simulate(panel, pos, { delay: 0, from, to, costs, funding, maxGross: Infinity })
  return summarize(toDaily(r.ts, r.net, from, to).ret)
}

/** Simülasyon penceresi: HOLDOUT dışında her zaman 2020-01-01..2026-01-01; holdout'ta mühürlü dönemin sonuna kadar. */
export function simWindow(split: SplitName, holdout: boolean | undefined): { from: number; to: number } {
  if (split === 'holdout') {
    if (holdout !== true) throw new Error('--split holdout için --holdout gerekir')
    return { from: SPLITS.trainval.from, to: SPLITS.holdout.to }
  }
  return { from: SPLITS.trainval.from, to: SPLITS.trainval.to }
}

/** Sembollerin 1H mumları ve fonlaması; pencere sonu verinin bittiği son tam güne kırpılır. */
export function loadUniverse(symbols: string[], from: number, to: number, opts: LoadOptions, log: (l: string) => void):
  { bars: Record<string, Bar[]>; funding: Record<string, FundingEvent[]>; to: number } {
  const bars: Record<string, Bar[]> = {}
  const funding: Record<string, FundingEvent[]> = {}
  let maxTs = -Infinity
  for (const s of symbols) {
    bars[s] = loadHourly(s, from, to, opts)
    if (bars[s].length > 0) maxTs = Math.max(maxTs, bars[s][bars[s].length - 1].ts)
    funding[s] = loadFunding(s, from, to, opts)
    if (funding[s].length === 0) log(`! ${s}: gerçek fonlama yok, kötümser varsayılan (${DEFAULT_COSTS.fallbackFunding8h * 100}%/8s uzunlar)`)
  }
  if (!Number.isFinite(maxTs)) throw new Error('hiç mum yüklenmedi')
  return { bars, funding, to: Math.min(to, Math.floor((maxTs + HOUR_MS) / DAY_MS) * DAY_MS) }
}

/** 1m stratejileri: sembollerin [from, to) 1m mumları (mühürlü yükleyici); pencere sonu verinin bittiği son tam güne kırpılır. */
export function loadMinuteUniverse(symbols: string[], from: number, to: number, opts: LoadOptions): { bars: Record<string, Bar[]>; to: number } {
  const bars: Record<string, Bar[]> = {}
  let maxTs = -Infinity
  for (const s of symbols) {
    bars[s] = loadMinute(s, from, to, opts)
    if (bars[s].length === 0) throw new Error(`${s}: [${new Date(from).toISOString().slice(0, 10)}, ${new Date(to).toISOString().slice(0, 10)}) aralığında 1m mum yok`)
    maxTs = Math.max(maxTs, bars[s][bars[s].length - 1].ts)
  }
  return { bars, to: Math.min(to, Math.floor((maxTs + 60_000) / DAY_MS) * DAY_MS) }
}

/** 1m mumlarından tam (60 bileşenli) UTC 1H mumları (Binance al-ve-tut kıyası). */
export function minuteToHourly(m: Bar[]): Bar[] {
  const out: Bar[] = []
  let i = 0
  while (i < m.length) {
    const start = m[i].ts - (m[i].ts % HOUR_MS)
    let j = i, h = -Infinity, l = Infinity, vol = 0
    for (; j < m.length && m[j].ts < start + HOUR_MS; j++) {
      if (m[j].h > h) h = m[j].h
      if (m[j].l < l) l = m[j].l
      vol += m[j].vol
    }
    if (j - i === 60) out.push({ ts: start, o: m[i].o, h, l, c: m[j - 1].c, vol })
    i = j
  }
  return out
}

/**
 * Binance akış stratejileri (S10): sembollerin [from, to) Binance 1m (yalın, taker hacmiyle) ve 5 dk OI kayıtları
 * (flow.db, mühürlü), fonlama (fundingSymbol eşlemesiyle funding.db) ve al-ve-tut için 1m'den kurulan tam 1H mumlar.
 * OKX mum DB'leri okunmaz. Pencere sonu verinin bittiği son tam güne kırpılır.
 */
export function loadFlowUniverse(st: TradeStrategy, from: number, to: number, opts: LoadOptions, log: (l: string) => void): {
  bars: Record<string, Bar[]>; oi: Record<string, OiPoint[]>; funding: Record<string, FundingEvent[]>; hourly: Record<string, Bar[]>; to: number
} {
  const bars: Record<string, Bar[]> = {}
  const oi: Record<string, OiPoint[]> = {}
  const funding: Record<string, FundingEvent[]> = {}
  const hourly: Record<string, Bar[]> = {}
  let maxTs = -Infinity
  for (const s of st.symbols) {
    const m = loadBinanceTaker1m(s, from, to, opts)
    if (m.length === 0) throw new Error(`${s}: [${new Date(from).toISOString().slice(0, 10)}, ${new Date(to).toISOString().slice(0, 10)}) aralığında Binance 1m mum yok`)
    bars[s] = m
    maxTs = Math.max(maxTs, m[m.length - 1].ts)
    oi[s] = loadOi5m(s, from, to, opts)
    const fs = st.fundingSymbol?.[s] ?? s
    funding[s] = loadFunding(fs, from, to, opts)
    if (funding[s].length === 0) log(`! ${s} (${fs}): gerçek fonlama yok, kötümser varsayılan (${DEFAULT_COSTS.fallbackFunding8h * 100}%/8s uzunlar)`)
    hourly[s] = minuteToHourly(m)
    log(`${s}: Binance 1m ${m.length} mum ${new Date(m[0].ts).toISOString().slice(0, 16)}..${new Date(m[m.length - 1].ts).toISOString().slice(0, 16)}` +
      ` | OI ${oi[s].length} kayıt${oi[s].length > 0 ? ` ${new Date(oi[s][0].ts).toISOString().slice(0, 16)}..${new Date(oi[s][oi[s].length - 1].ts).toISOString().slice(0, 16)}` : ''}` +
      ` | fonlama ${funding[s].length} (${fs})`)
  }
  return { bars, oi, funding, hourly, to: Math.min(to, Math.floor((maxTs + MINUTE_MS) / DAY_MS) * DAY_MS) }
}

export interface TradeRunOptions extends LoadOptions {
  strategy: TradeStrategy
  split: SplitName
  delay: 0 | 1
  /** Tüm seviyeler (1 + levelShift) ile çarpılır; kontrol koşusu (trial: false). */
  levelShift: number
  /** Yalnızca bu varyantlar (boş/undefined = hepsi). */
  variantIds?: string[]
  seed: number
  outDir: string
  /** Gösterilecek ilk işlem sayısı. */
  printTrades?: number
  /**
   * Duman kipi: yalnızca --split train; veri ve simülasyon eğitim sonunda (2024-01-01) kesilir; sonuçlar
   * <out>/scratch/results/ altına, deneme satırı <out>/trials-scratch.jsonl'a (trial: false, smoke: true).
   */
  smoke?: boolean
  /** Varyant parametre ezmeleri (kontroller, ör. S10 flow=FLIPT); dosya soneki .<k>=<v>, trial: false. */
  paramOverrides?: Params
  /** Aday kayıtlarını (SignalOutput.records, dilimdekiler) <...>.candidates.json'a yaz. */
  writeCandidates?: boolean
  /**
   * Bağımsız simülasyon (S10 §10 birincil soru 2–3): varyant pool: true ile koşulur (akış filtresi yok, havuz
   * zamanlaması), her niyet tek başına simüle edilir; info.pass'e göre geçen/geçmeyen ortalama net R ve akış plasebosu
   * <...>.indep.json'a yazılır. Deneme değildir.
   */
  independent?: boolean
  /** Akış plasebosu çekiliş sayısı ve tohumu (bağımsız simülasyonda). */
  placebo?: { draws: number; seed: number }
  /**
   * Maliyet ezmesi (S10 §10 K7 maliyet duyarlılığı, ör. BTC/ETH kayması 4 bps): simülasyon, bağımsız simülasyon ve
   * al-ve-tut aynı maliyetle; dosya soneki .slip<bps>, trial: false. Yoksa DEFAULT_COSTS.
   */
  costs?: CostConfig
  /**
   * K7 zaman plasebosu (S14 §10): çekiliş sayısı. Yalnızca --split validate, d0, ezmesiz koşuda; deneme DEĞİL: trials.jsonl satırı ve
   * ana sonuç dosyası yazılmaz, yalnızca <...>.k7.json (tohum placebo.seed, yoksa 20261205).
   */
  k7Draws?: number
  log?: (line: string) => void
}

function fmtR(x: number): string {
  return Number.isFinite(x) ? x.toFixed(2) : '-'
}

export function runTradeResearch(o: TradeRunOptions, git: { commit: string | null; dirty: boolean | null }): TradeVariantResult[] {
  const log = o.log ?? ((l: string) => console.log(l))
  const st = o.strategy
  const variants = st.variants().filter((v) => !o.variantIds || o.variantIds.length === 0 || o.variantIds.includes(v.id))
  if (variants.length === 0) throw new Error(`varyant yok: ${o.variantIds?.join(', ')} (mevcut: ${st.variants().map((v) => v.id).join(', ')})`)
  if (o.smoke && o.split !== 'train') throw new Error('duman kipi yalnızca --split train ile (doğrulama verisinde duman koşusu yok)')
  if (o.k7Draws !== undefined) {
    if (!(Number.isInteger(o.k7Draws) && o.k7Draws > 0)) throw new Error('K7: çekiliş sayısı pozitif tam sayı olmalı')
    if (o.split !== 'validate' || o.smoke || o.delay !== 0 || o.levelShift !== 0 || Object.keys(o.paramOverrides ?? {}).length > 0 || o.costs !== undefined) {
      throw new Error('K7 yalnızca --split validate, d0, kontrolsüz (ezmesiz, duman değil) koşuda')
    }
  }
  const win = { ...simWindow(o.split, o.holdout) }
  if (o.smoke) win.to = Math.min(win.to, SPLITS.train.to)
  const loadOpts: LoadOptions = {
    researchDbPath: o.researchDbPath, radarDbPath: o.radarDbPath, fundingDbPath: o.fundingDbPath, minuteDbPath: o.minuteDbPath,
    flowDbPath: o.flowDbPath, holdout: o.holdout,
  }
  const flowSrc = st.source === 'binance-flow'
  let bars: Record<string, Bar[]>
  let funding: Record<string, FundingEvent[]>
  let to: number
  let simBars: Record<string, Bar[]>
  let hourlyCtx: Record<string, Bar[]> | undefined
  let oi: Record<string, OiPoint[]> | undefined
  if (flowSrc) {
    const u = loadFlowUniverse(st, win.from, win.to, loadOpts, log)
    bars = u.hourly
    funding = u.funding
    to = u.to
    simBars = u.bars
    oi = u.oi
  } else {
    const u = loadUniverse(st.symbols, win.from, win.to, loadOpts, log)
    bars = u.bars
    funding = u.funding
    to = u.to
    simBars = bars
    if (st.resolution === '1m') {
      const m = loadMinuteUniverse(st.symbols, win.from, to, loadOpts)
      simBars = m.bars
      hourlyCtx = bars
      to = Math.min(to, m.to)
      for (const s of st.symbols) {
        const mb = m.bars[s]
        const k = minuteHourlyConsistency(mb, bars[s])
        log(`${s}: 1m ${mb.length} mum ${new Date(mb[0].ts).toISOString().slice(0, 16)}..${new Date(mb[mb.length - 1].ts).toISOString().slice(0, 16)}` +
          ` | 1m->1H tutarlılık: karşılaştırılan ${k.compared}, uyuşmayan ${k.mismatched}, en büyük fark ${(k.maxRelDiff * 1e4).toFixed(2)} bps`)
      }
    }
  }
  // Simülasyon strateji başlangıcından (S10: 2021-12-01); öncesi yalnızca ısınma (sinyal fonksiyonu tüm veriyi görür).
  const simFrom = Math.max(win.from, st.simFrom ?? win.from)
  const split = SPLITS[o.split]
  const rFrom = Math.max(split.from, simFrom), rTo = Math.min(split.to, to)
  if (rTo <= rFrom) throw new Error(`${o.split}: pencerede veri yok`)
  const bh = buyHoldSummary(bars, funding, rFrom, rTo, o.costs)

  const resultsDir = o.smoke ? join(o.outDir, 'scratch', 'results', st.name) : join(o.outDir, 'results', st.name)
  mkdirSync(resultsDir, { recursive: true })
  const trialsPath = join(o.outDir, o.smoke ? 'trials-scratch.jsonl' : 'trials.jsonl')
  const overrides = o.paramOverrides ?? {}
  const overrideKeys = Object.keys(overrides)
  const trial = !o.smoke && o.delay === 0 && o.levelShift === 0 && overrideKeys.length === 0 && o.costs === undefined
  const suffix = (o.levelShift !== 0 ? `.shift${o.levelShift}` : '') + overrideKeys.map((k) => `.${k}=${String(overrides[k])}`).join('') +
    (o.costs !== undefined ? `.slip${o.costs.majorSlippageBps}` : '')
  const out: TradeVariantResult[] = []
  for (const v of variants) {
    const params: Params = { ...v.params, ...overrides }
    const t0 = Date.now()
    const sleeves = simulateTradeVariant(st, simBars, funding, v.id, params, {
      from: simFrom, to, delay: o.delay, levelShift: o.levelShift, lookaheadCuts: 5, hourly: hourlyCtx, oi, costs: o.costs,
    })
    const r = reportSlice(sleeves, v.id, params, rFrom, rTo, bh, o.seed)
    if (flowSrc) {
      const tl = r.tradeList
      r.extra = {
        exits: exitBreakdown(tl),
        widened: tl.filter((x) => x.info?.widened === 1).length,
        failedFill: tl.filter((x) => x.reason === 'fail').length,
        runnerNoT2: tl.filter((x) => x.partial !== undefined && !Number.isFinite(x.partial.target2)).length,
        ...(st.reportExtra ? st.reportExtra(tl, simBars) : {}),
      }
    }
    out.push(r)
    const meta = {
      strategy: st.name, variantId: v.id, params, split: o.split, delay: o.delay, levelShift: o.levelShift,
      holdout: o.holdout === true, seed: o.seed, trial, commit: git.commit, dirty: git.dirty, ...(o.smoke ? { smoke: true } : {}),
      ...(o.costs !== undefined ? { costs: o.costs } : {}),
    }
    const base = join(resultsDir, `${v.id}.${o.split}.d${o.delay}${suffix}`)
    if (o.k7Draws !== undefined) {
      // K7: deneme değil; ana sonuç dosyası ve trials.jsonl satırı yazılmaz (yalnızca <base>.k7.json).
      runK7(st, sleeves, r, simBars, funding, { rFrom, rTo }, o.k7Draws, o.placebo?.seed ?? K7_SEED, o.costs, base, meta, log)
      log(`  süre ${((Date.now() - t0) / 1000).toFixed(1)} sn`)
      continue
    }
    // Kaydırılmış/maliyet kontrolleri .shift<f> / .slip<bps> soneki alır: *.trainval.d0.json kalıbına (Reality Check ailesi) girmez.
    writeFileSync(`${base}.json`, JSON.stringify({ ...meta, ...r }))
    if (o.writeCandidates) {
      const rec = Object.fromEntries(sleeves.map((s) => [s.symbol, (s.signals.records ?? []).filter((x) => inRange(Number(x.ts), rFrom, rTo))]))
      writeFileSync(`${base}.candidates.json`, JSON.stringify({ ...meta, records: rec }))
    }
    const m = r.metrics
    const t = m.trades
    appendFileSync(trialsPath, JSON.stringify({
      time: new Date().toISOString(), ...meta,
      metrics: { ...m.summary, sharpeCI: m.sharpeCI, exposure: m.exposure, trades: t.n, expectancyNet: t.expectancyNet, expectancyGross: t.expectancyGross, hitRate: t.hitRate, bhSharpe: bh.sharpe },
    }) + '\n')
    log(
      `${v.id}${suffix}: Sharpe ${m.summary.sharpe.toFixed(2)} [${m.sharpeCI.lo.toFixed(2)}, ${m.sharpeCI.hi.toFixed(2)}]` +
        ` brüt ${m.gross.sharpe.toFixed(2)} CAGR ${(m.summary.cagr * 100).toFixed(1)}% MaxDD ${(m.summary.maxDrawdown * 100).toFixed(1)}%` +
        ` maruziyet ${(m.exposure * 100).toFixed(1)}% | AL-TUT Sharpe ${bh.sharpe.toFixed(2)} | BTC+ETH Sharpe ${r.subBtcEth.sharpe.toFixed(2)}`,
    )
    log(
      `  işlem ${t.n} E[R] net ${fmtR(t.expectancyNet)} brüt ${fmtR(t.expectancyGross)} isabet ${(t.hitRate * 100).toFixed(1)}%` +
        ` ort.kazanç ${fmtR(t.avgWinR)}R ort.kayıp ${fmtR(t.avgLossR)}R | çıkış ${JSON.stringify(t.exits)}` +
        ` | tavan ${t.capped} | atlama ${JSON.stringify(t.skips)}` +
        (t.limitOrders.placed > 0 ? ` | limit ${JSON.stringify(t.limitOrders)} maker/taker ${t.liquidity.maker}/${t.liquidity.taker}` : '') +
        (st.resolution === '1m' ? ` | stop+hedef aynı mum ${t.stopTargetBars} | başarısız dolum ort. ${(t.failedAvgPct * 100).toFixed(3)}%` : ''),
    )
    if (r.extra) log(`  ayrıntı ${JSON.stringify(r.extra)}`)
    if (r.diag && Object.keys(r.diag).length > 0) log(`  tanı ${JSON.stringify(r.diag)}`)
    for (const tr of r.tradeList.slice(0, o.printTrades ?? 0)) {
      log(
        `  ${tr.symbol} ${tr.side > 0 ? 'L' : 'S'} sinyal ${new Date(tr.signalTs).toISOString().slice(0, 16)}` +
          ` giriş ${new Date(tr.entryTs).toISOString().slice(0, 16)} @${tr.entryPrice.toPrecision(6)}` +
          ` çıkış ${new Date(tr.exitTs).toISOString().slice(0, 16)} @${tr.exitPrice.toPrecision(6)} ${tr.reason}` +
          ` S ${tr.stop.toPrecision(6)} T ${tr.target.toPrecision(6)} R brüt ${tr.rGross.toFixed(2)} net ${tr.rNet.toFixed(2)}` +
          (tr.entry === 'limit' ? ` ${tr.liquidity}` : '') +
          (tr.partial ? ` TP1 ${Number.isFinite(tr.partial.tp1Ts) ? new Date(tr.partial.tp1Ts).toISOString().slice(0, 16) : '-'} T2 ${Number.isFinite(tr.partial.target2) ? tr.partial.target2.toPrecision(6) : '-'}` : ''),
      )
    }
    if (o.independent) runIndependent(st, simBars, funding, oi, v.id, params, { from: simFrom, to, rFrom, rTo, delay: o.delay, levelShift: o.levelShift }, base, meta, o.placebo, log, o.costs ?? DEFAULT_COSTS)
    log(`  süre ${((Date.now() - t0) / 1000).toFixed(1)} sn`)
  }
  return out
}

/** K7 zaman plasebosu (S14 §10); <base>.k7.json. Gerçek değer ana koşunun doğrulama net Sharpe'ıdır. */
function runK7(
  st: TradeStrategy, sleeves: Sleeve[], r: TradeVariantResult, bars: Record<string, Bar[]>, funding: Record<string, FundingEvent[]>,
  w: { rFrom: number; rTo: number }, draws: number, seed: number, costs: CostConfig | undefined, base: string,
  meta: Record<string, unknown>, log: (l: string) => void,
): void {
  const geo = k7Geometry(r.tradeList, Object.fromEntries(sleeves.map((s) => [s.symbol, s.signals.intents])))
  const activeFrom = Object.fromEntries(sleeves.map((s) => [s.symbol, s.activeFrom]))
  const pl = timePlaceboStopTarget(geo, bars, funding, activeFrom, { from: w.rFrom, to: w.rTo, draws, seed, engine: st.engine ?? {}, costs })
  const real = r.metrics.summary.sharpe
  const percentile = percentileOf(real, pl.sharpes)
  const droppedMean = mean(pl.dropped)
  writeFileSync(`${base}.k7.json`, JSON.stringify({
    ...meta, trial: false,
    k7: {
      real, percentile, p95: pl.p95, pass: real > pl.p95, draws: pl.sharpes.length, seed, nTrades: geo.length,
      droppedMean, droppedMax: Math.max(0, ...pl.dropped), noFitMean: mean(pl.noFit), noFitMax: Math.max(0, ...pl.noFit),
      shortfallMean: mean(pl.shortfall), shortfallMax: Math.max(0, ...pl.shortfall), sharpes: pl.sharpes, dropped: pl.dropped,
    },
  }))
  log(`  K7 (${r.variantId}): gerçek ${real.toFixed(2)} yüzdelik ${percentile.toFixed(1)} p95 ${pl.p95.toFixed(2)} -> ${real > pl.p95 ? 'GEÇTİ' : 'KALDI'} (işlem ${geo.length}, düşen ort. ${droppedMean.toFixed(2)})`)
}

/** Bağımsız simülasyon ve akış plasebosu (S10 §10 birincil soru 2–3); <base>.indep.json. */
function runIndependent(
  st: TradeStrategy, bars: Record<string, Bar[]>, funding: Record<string, FundingEvent[]>, oi: Record<string, OiPoint[]> | undefined,
  variantId: string, params: Params, w: { from: number; to: number; rFrom: number; rTo: number; delay: 0 | 1; levelShift: number },
  base: string, meta: Record<string, unknown>, placebo: { draws: number; seed: number } | undefined, log: (l: string) => void,
  cfg: CostConfig,
): void {
  const trades = []
  for (const symbol of Object.keys(bars)) {
    const ctx = { symbol, costPerSide: costPerSide(symbol, cfg), makerCostPerSide: makerCostPerSide(cfg), levelShift: w.levelShift, ...(oi ? { oi: oi[symbol] } : {}) }
    const sig = st.signals(bars[symbol], { ...params, pool: true }, ctx)
    // Döngüyle eklenir: push(...dizi) yüz binlerce adayda yığını taşırır (S14 1m havuzu).
    for (const t of simulateIndependent(bars[symbol], sig.intents, {
      ...st.engine, symbol, from: w.from, to: w.to, delay: w.delay, costs: cfg, funding: funding[symbol],
    })) if (inRange(t.entryTs, w.rFrom, w.rTo)) trades.push(t)
  }
  const all = trades.map((t) => t.rNet)
  const passR = trades.filter((t) => t.info?.pass === 1).map((t) => t.rNet)
  const failR = trades.filter((t) => t.info?.pass !== 1).map((t) => t.rNet)
  const realMean = passR.length > 0 ? mean(passR) : NaN
  const pl = placebo ? subsetMeanPlacebo(realMean, all, passR.length, placebo.draws, placebo.seed) : null
  const summary = {
    n: all.length, meanAll: all.length > 0 ? mean(all) : NaN, nPass: passR.length, meanPass: realMean,
    nFail: failR.length, meanFail: failR.length > 0 ? mean(failR) : NaN,
    placebo: pl ? { draws: pl.draws.length, seed: placebo?.seed, percentile: pl.percentile, p95: pl.p95 } : null,
  }
  writeFileSync(`${base}.indep.json`, JSON.stringify({
    ...meta, trial: false, independent: summary,
    trades: trades.map((t) => ({ symbol: t.symbol, side: t.side, signalTs: t.signalTs, entryTs: t.entryTs, exitTs: t.exitTs, reason: t.reason, rNet: t.rNet, rGross: t.rGross, partial: t.partial, info: t.info })),
  }))
  log(`  bağımsız (${variantId}, havuz): ${JSON.stringify(summary)}`)
}
