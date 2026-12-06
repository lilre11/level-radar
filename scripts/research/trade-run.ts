// İşlem listesi stratejileri (TradeStrategy) için koşu: tek kesintisiz simülasyon (2020-01-01..2025-12-31; HOLDOUT'ta
// mühürlü döneme kadar), sonra --split yalnızca raporlanan/yazılan dilimi seçer (S8 ön kaydı §1).
// Günlük getiriler takvim gününe, işlem istatistikleri giriş dolum zamanına, emir/atlama kayıtları sinyal zamanına göre
// bölüme atanır. Her koşuda sembol başına 5 kesimle kırpma değişmezliği denetlenir; ihlal varsa koşu durur.
// 1m stratejileri (S9): sinyal ve motor 1m mumlarla, seviyeler 1H mumlardan (ctx.hourly, karar anında kapanmış olanlar).
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { lookaheadCuts } from './backtest.ts'
import { DAY_MS, HOUR_MS, SPLITS, buildPanel, isMajor, loadFunding, loadHourly, loadMinute, minuteHourlyConsistency } from './data.ts'
import type { Bar, FundingEvent, LoadOptions, SplitName } from './data.ts'
import { perYear, summarize } from './metrics.ts'
import type { Summary } from './metrics.ts'
import { DEFAULT_COSTS, costPerSide, makerCostPerSide, simulate, toDaily } from './pnl.ts'
import type { CostConfig } from './pnl.ts'
import { sharpeCI } from './stats.ts'
import type { Params } from './strategy.ts'
import { checkTradeLookahead, portfolioDaily, rStats, runSleeve, tradeStats } from './trades.ts'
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
  delay: 0 | 1
  levelShift: number
  costs?: CostConfig
  resolver?: IntrabarResolver
  /** Kırpma değişmezliği kesim sayısı (0 = denetleme yok). */
  lookaheadCuts: number
  /** 1m stratejileri: sembol başına 1H mumlar (seviyeler); bars 1m mumlardır. */
  hourly?: Record<string, Bar[]>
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
    if (strategy.resolution === '1m' && !hourly) throw new Error(`${strategy.name}/${symbol}: 1H mumlar (seviyeler) verilmedi`)
    // 1m stratejilerinde kırpılmış koşu yalnızca son mumun kapanışında kapanmış 1H mumları görür.
    const sig = (x: Bar[]): SignalOutput => strategy.signals(x, params, hourly
      ? { ...ctx, hourly: closedHourly(hourly, x.length > 0 ? x[x.length - 1].ts + barMs : -Infinity) }
      : ctx)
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
  const win = simWindow(o.split, o.holdout)
  const loadOpts: LoadOptions = {
    researchDbPath: o.researchDbPath, radarDbPath: o.radarDbPath, fundingDbPath: o.fundingDbPath, minuteDbPath: o.minuteDbPath, holdout: o.holdout,
  }
  const u = loadUniverse(st.symbols, win.from, win.to, loadOpts, log)
  const { bars, funding } = u
  let to = u.to
  let minute: Record<string, Bar[]> | undefined
  if (st.resolution === '1m') {
    const m = loadMinuteUniverse(st.symbols, win.from, to, loadOpts)
    minute = m.bars
    to = Math.min(to, m.to)
    for (const s of st.symbols) {
      const mb = minute[s]
      const k = minuteHourlyConsistency(mb, bars[s])
      log(`${s}: 1m ${mb.length} mum ${new Date(mb[0].ts).toISOString().slice(0, 16)}..${new Date(mb[mb.length - 1].ts).toISOString().slice(0, 16)}` +
        ` | 1m->1H tutarlılık: karşılaştırılan ${k.compared}, uyuşmayan ${k.mismatched}, en büyük fark ${(k.maxRelDiff * 1e4).toFixed(2)} bps`)
    }
  }
  const split = SPLITS[o.split]
  const rFrom = split.from, rTo = Math.min(split.to, to)
  if (rTo <= rFrom) throw new Error(`${o.split}: pencerede veri yok`)
  const bh = buyHoldSummary(bars, funding, rFrom, rTo)

  const resultsDir = join(o.outDir, 'results', st.name)
  mkdirSync(resultsDir, { recursive: true })
  const trialsPath = join(o.outDir, 'trials.jsonl')
  const trial = o.delay === 0 && o.levelShift === 0
  const suffix = o.levelShift !== 0 ? `.shift${o.levelShift}` : ''
  const out: TradeVariantResult[] = []
  for (const v of variants) {
    const sleeves = simulateTradeVariant(st, minute ?? bars, funding, v.id, v.params, {
      from: win.from, to, delay: o.delay, levelShift: o.levelShift, lookaheadCuts: 5, hourly: minute ? bars : undefined,
    })
    const r = reportSlice(sleeves, v.id, v.params, rFrom, rTo, bh, o.seed)
    out.push(r)
    const meta = {
      strategy: st.name, variantId: v.id, params: v.params, split: o.split, delay: o.delay, levelShift: o.levelShift,
      holdout: o.holdout === true, seed: o.seed, trial, commit: git.commit, dirty: git.dirty,
    }
    // Kaydırılmış kontroller .shift<f> soneki alır: *.trainval.d0.json kalıbına (Reality Check ailesi) girmez.
    writeFileSync(join(resultsDir, `${v.id}.${o.split}.d${o.delay}${suffix}.json`), JSON.stringify({ ...meta, ...r }))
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
    if (r.diag && Object.keys(r.diag).length > 0) log(`  tanı ${JSON.stringify(r.diag)}`)
    for (const tr of r.tradeList.slice(0, o.printTrades ?? 0)) {
      log(
        `  ${tr.symbol} ${tr.side > 0 ? 'L' : 'S'} sinyal ${new Date(tr.signalTs).toISOString().slice(0, 16)}` +
          ` giriş ${new Date(tr.entryTs).toISOString().slice(0, 16)} @${tr.entryPrice.toPrecision(6)}` +
          ` çıkış ${new Date(tr.exitTs).toISOString().slice(0, 16)} @${tr.exitPrice.toPrecision(6)} ${tr.reason}` +
          ` S ${tr.stop.toPrecision(6)} T ${tr.target.toPrecision(6)} R brüt ${tr.rGross.toFixed(2)} net ${tr.rNet.toFixed(2)}` +
          (tr.entry === 'limit' ? ` ${tr.liquidity}` : ''),
      )
    }
  }
  return out
}
