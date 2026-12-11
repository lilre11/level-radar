// Kullanım: node scripts/research/run.ts --strategy <ad> --split train|validate|trainval [--delay 1] [--holdout]
//   [--placebo 200] [--seed 1] [--research-db ..] [--radar-db ..] [--funding-db ..] [--out data/research]
// İşlem listesi stratejileri (s8-breakout, s9-small-tf): ek olarak [--variant S8-01[,S8-02]] [--level-shift f] [--print-trades n].
// 1m stratejileri (s9-small-tf): [--minute-db data/research/candles1m.db]; duman koşusu için --minute-db data/radar.db
// (candles_1m, salt okunur) ve --out <geçici dizin> (sonuç ve trials.jsonl Reality Check ailesine karışmasın).
// Veri DB'leri SALT OKUNUR açılır. Her varyant: data/research/results/<strateji>/<varyant>.<split>.d<delay>.json
// ve data/research/trials.jsonl satırı. Son olarak bu çalıştırmanın varyantları üzerinde Reality Check.
// Binance akış stratejileri (s10-sweep-flow): [--flow-db data/research/flow.db] [--smoke] (yalnızca --split train; veri
// 2024-01-01'de kesilir, sonuç <out>/scratch/results/, deneme satırı <out>/trials-scratch.jsonl) [--param flow=FLIPT]
// (kontrol ezmesi, trial: false) [--candidates] (aday kayıtları) [--independent] (bağımsız simülasyon + akış plasebosu,
// [--placebo-draws 2000] [--placebo-seed 20261205]). Maliyet duyarlılığı (kontrol, trial: false, sonek .slip<n>):
// [--slippage-bps n] BTC/ETH kaymasını n bps yapar (diğer maliyetler DEFAULT_COSTS).
// Carry (s11-carry): [--variant S11-01,AO-U2] [--smoke] [--okx-only] (K8) [--cost-case spot2x|major4] [--k7 200]
// (yalnız --split validate d0) [--start-month YYYY-MM] (§1 A'yı elle verir, Sapma kaydı) [--spot-db ..]; hold-out yok.
// S12 (s12-alert): [--variant S12-01,..] [--delay 0|1] (0 = 2 dk birincil, 1 = G5) [--entry-delay 0] (G0) [--level-shift f]
// (alarm listesi alerts.shift<f>.json) [--reverse] [--slippage-bps 4] [--independent] [--k7 200] [--smoke]
// [--alerts-dir data/research/s12] [--print-trades n]; hold-out yok.
// S14 (s14-div): [--variant S14-02] [--delay 1] [--param reverse=1] [--slippage-bps 4] [--independent] [--smoke] ve K7 zaman plasebosu
// [--k7 200] (yalnız --split validate d0, ezmesiz; deneme değil: trials.jsonl ve ana sonuç dosyası yazılmaz, yalnızca <...>.k7.json).
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { evaluateVariant } from './backtest.ts'
import type { VariantResult } from './backtest.ts'
import { DAY_MS, HOUR_MS, SPLITS, buildPanel, loadFunding, loadHourly, resample } from './data.ts'
import type { Bar, FundingEvent, LoadOptions, SplitName } from './data.ts'
import { DEFAULT_COSTS } from './pnl.ts'
import { realityCheck } from './stats.ts'
import type { RealityCheckResult } from './stats.ts'
import type { Strategy } from './strategy.ts'
import { CARRY_STRATEGIES, STRATEGIES, TRADE_STRATEGIES } from './strategies/index.ts'
import { runS11 } from './strategies/s11-carry.ts'
import { runS12 } from './strategies/s12-alert-trade.ts'
import { runTradeResearch } from './trade-run.ts'

export interface RunOptions extends LoadOptions {
  strategy: Strategy
  split: SplitName
  delay: 0 | 1
  seed: number
  placeboDraws: number
  /** Sonuçlar ve deneme günlüğü kökü (varsayılan data/research). */
  outDir: string
  log?: (line: string) => void
}

export interface RunOutput {
  results: VariantResult[]
  realityCheck: RealityCheckResult | null
  from: number
  to: number
}

function gitOut(args: string[]): string | null {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

export function runResearch(o: RunOptions): RunOutput {
  if (o.split === 'holdout' && o.holdout !== true) throw new Error('--split holdout için --holdout gerekir')
  const log = o.log ?? ((l: string) => console.log(l))
  const st = o.strategy
  const split = SPLITS[o.split]
  const loadFrom = split.from - st.warmupDays * DAY_MS
  const loadOpts: LoadOptions = { researchDbPath: o.researchDbPath, radarDbPath: o.radarDbPath, fundingDbPath: o.fundingDbPath, holdout: o.holdout }

  const bars: Record<string, Bar[]> = {}
  const funding: Record<string, FundingEvent[]> = {}
  let maxTs = -Infinity
  for (const s of st.symbols) {
    const hourly = loadHourly(s, loadFrom, split.to, loadOpts)
    if (hourly.length > 0) maxTs = Math.max(maxTs, hourly[hourly.length - 1].ts)
    bars[s] = resample(hourly, st.tf)
    funding[s] = loadFunding(s, loadFrom, split.to, loadOpts)
    if (funding[s].length === 0) log(`! ${s}: gerçek fonlama yok, kötümser varsayılan (${DEFAULT_COSTS.fallbackFunding8h * 100}%/8s uzunlar)`)
  }
  if (!Number.isFinite(maxTs)) throw new Error('hiç mum yüklenmedi')
  // Pencere sonu: ayrım sonu ya da verinin bittiği son tam gün.
  const to = Math.min(split.to, Math.floor((maxTs + HOUR_MS) / DAY_MS) * DAY_MS)
  const panel = buildPanel(bars, st.tf)

  const commit = gitOut(['rev-parse', '--short', 'HEAD'])
  const status = gitOut(['status', '--porcelain'])
  const resultsDir = join(o.outDir, 'results', st.name)
  mkdirSync(resultsDir, { recursive: true })
  const trialsPath = join(o.outDir, 'trials.jsonl')

  const results: VariantResult[] = []
  for (const v of st.variants()) {
    const r = evaluateVariant(st, panel, v, {
      delay: o.delay, from: split.from, to, funding, seed: o.seed,
      placeboDraws: o.placeboDraws, bootstrapReps: 1000, meanBlock: 10, lookaheadCuts: 5,
    })
    results.push(r)
    const meta = { strategy: st.name, variantId: v.id, params: v.params, split: o.split, delay: o.delay, holdout: o.holdout === true, seed: o.seed, commit, dirty: status === null ? null : status !== '' }
    writeFileSync(join(resultsDir, `${v.id}.${o.split}.d${o.delay}.json`), JSON.stringify({ ...meta, ...r }))
    appendFileSync(trialsPath, JSON.stringify({
      time: new Date().toISOString(), ...meta,
      metrics: { ...r.metrics.summary, sharpeCI: r.metrics.sharpeCI, ...r.metrics.positions, placeboPct: r.placebo.percentile, bhSharpe: r.benchmarks.buyHold.summary.sharpe },
    }) + '\n')
    const m = r.metrics
    log(
      `${v.id}: Sharpe ${m.summary.sharpe.toFixed(2)} [${m.sharpeCI.lo.toFixed(2)}, ${m.sharpeCI.hi.toFixed(2)}]` +
        ` CAGR ${(m.summary.cagr * 100).toFixed(1)}% MaxDD ${(m.summary.maxDrawdown * 100).toFixed(1)}%` +
        ` işlem ${m.positions.trades} maruziyet ${(m.positions.exposure * 100).toFixed(0)}%` +
        ` | AL-TUT Sharpe ${r.benchmarks.buyHold.summary.sharpe.toFixed(2)} oyn-eş ${r.benchmarks.volMatched.summary.sharpe.toFixed(2)}` +
        ` | plasebo yüzdelik ${r.placebo.percentile.toFixed(0)}`,
    )
  }
  let rc: RealityCheckResult | null = null
  if (results.length > 0) {
    rc = realityCheck(results.map((r) => r.daily), { stat: 'mean', reps: 2000, meanBlock: 10, seed: o.seed })
    log(`Reality Check (${results.length} varyant, ort.): p=${rc.pValue.toFixed(3)} en iyi=${results[rc.best].variantId}`)
  }
  return { results, realityCheck: rc, from: split.from, to }
}

function argOf(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

function main(): void {
  const args = process.argv.slice(2)
  const name = argOf(args, '--strategy')
  const split = (argOf(args, '--split') ?? '') as SplitName
  if (!(split in SPLITS)) throw new Error('--split train|validate|trainval (holdout yalnızca --holdout ile)')
  const delay = Number(argOf(args, '--delay') ?? 0)
  if (delay !== 0 && delay !== 1) throw new Error('--delay 0|1')
  if (name === 's12-alert') {
    if (split === 'holdout' || args.includes('--holdout')) throw new Error('S12 hold-out adımı bu koşucuda yok (§11 tek seferlik adım)')
    const ed = argOf(args, '--entry-delay')
    if (ed !== undefined && ed !== '0') throw new Error('--entry-delay yalnızca 0 (G0)')
    if (ed !== undefined && delay !== 0) throw new Error('--entry-delay 0 ile --delay 1 birlikte verilemez')
    const levelShift = Number(argOf(args, '--level-shift') ?? 0)
    if (!Number.isFinite(levelShift) || Math.abs(levelShift) > 0.2) throw new Error('--level-shift f (ör. -0.02, 0.01)')
    const slipArg = argOf(args, '--slippage-bps')
    const slip = slipArg === undefined ? undefined : Number(slipArg)
    if (slip !== undefined && !(Number.isFinite(slip) && slip >= 0)) throw new Error('--slippage-bps n (ör. 4)')
    const k7 = argOf(args, '--k7')
    const status = gitOut(['status', '--porcelain'])
    runS12({
      split: split as 'train' | 'validate' | 'trainval',
      delay: ed !== undefined ? 'g0' : delay === 1 ? 'g5' : 'd0',
      variantIds: argOf(args, '--variant')?.split(',').filter((x) => x !== ''),
      levelShift,
      reverse: args.includes('--reverse'),
      costs: slip === undefined ? undefined : { ...DEFAULT_COSTS, majorSlippageBps: slip },
      smoke: args.includes('--smoke'),
      independent: args.includes('--independent'),
      k7Draws: k7 === undefined ? undefined : Number(k7),
      alertsDir: argOf(args, '--alerts-dir') ?? 'data/research/s12',
      outDir: argOf(args, '--out') ?? 'data/research',
      seed: Number(argOf(args, '--seed') ?? 1),
      printTrades: Number(argOf(args, '--print-trades') ?? 0),
      minuteDbPath: argOf(args, '--minute-db'),
      fundingDbPath: argOf(args, '--funding-db'),
    }, { commit: gitOut(['rev-parse', '--short', 'HEAD']), dirty: status === null ? null : status !== '' })
    return
  }
  if (name && CARRY_STRATEGIES[name]) {
    const status = gitOut(['status', '--porcelain'])
    const k7 = argOf(args, '--k7')
    const sm = argOf(args, '--start-month')
    if (sm !== undefined && !/^\d{4}-\d{2}$/.test(sm)) throw new Error('--start-month YYYY-MM')
    runS11({
      split,
      delay,
      variantIds: argOf(args, '--variant')?.split(',').filter((x) => x !== ''),
      smoke: args.includes('--smoke'),
      okxOnly: args.includes('--okx-only'),
      costCase: argOf(args, '--cost-case'),
      k7Draws: k7 === undefined ? undefined : Number(k7),
      startMonth: sm === undefined ? undefined : Date.parse(`${sm}-01T00:00:00Z`),
      holdout: args.includes('--holdout'),
      seed: Number(argOf(args, '--seed') ?? 1),
      outDir: argOf(args, '--out') ?? 'data/research',
      researchDbPath: argOf(args, '--research-db'),
      radarDbPath: argOf(args, '--radar-db'),
      fundingDbPath: argOf(args, '--funding-db'),
      spotDbPath: argOf(args, '--spot-db'),
    }, { commit: gitOut(['rev-parse', '--short', 'HEAD']), dirty: status === null ? null : status !== '' })
    return
  }
  const tradeStrategy = name ? TRADE_STRATEGIES[name] : undefined
  if (tradeStrategy) {
    const levelShift = Number(argOf(args, '--level-shift') ?? 0)
    if (!Number.isFinite(levelShift) || Math.abs(levelShift) >= 0.5) throw new Error('--level-shift f (ör. -0.02, 0.01)')
    const slipArg = argOf(args, '--slippage-bps')
    const slip = slipArg === undefined ? undefined : Number(slipArg)
    if (slip !== undefined && !(Number.isFinite(slip) && slip >= 0)) throw new Error('--slippage-bps n (ör. 4)')
    const status = gitOut(['status', '--porcelain'])
    const k7Arg = argOf(args, '--k7')
    if (k7Arg !== undefined && name !== 's14-div') throw new Error('--k7 işlem listesi stratejilerinde yalnızca s14-div için')
    if (k7Arg !== undefined && !/^[1-9]\d*$/.test(k7Arg)) throw new Error('--k7 N (pozitif tam sayı, ör. 200)')
    const overrides: Record<string, string | number> = {}
    for (let i = 0; i < args.length; i++) {
      if (args[i] !== '--param') continue
      const [k, v] = (args[i + 1] ?? '').split('=')
      if (!k || v === undefined) throw new Error('--param anahtar=değer')
      overrides[k] = v !== '' && Number.isFinite(Number(v)) ? Number(v) : v
    }
    runTradeResearch({
      strategy: tradeStrategy,
      split,
      delay,
      levelShift,
      variantIds: argOf(args, '--variant')?.split(',').filter((x) => x !== ''),
      holdout: args.includes('--holdout'),
      seed: Number(argOf(args, '--seed') ?? 1),
      outDir: argOf(args, '--out') ?? 'data/research',
      printTrades: Number(argOf(args, '--print-trades') ?? 0),
      researchDbPath: argOf(args, '--research-db'),
      radarDbPath: argOf(args, '--radar-db'),
      fundingDbPath: argOf(args, '--funding-db'),
      minuteDbPath: argOf(args, '--minute-db'),
      flowDbPath: argOf(args, '--flow-db'),
      smoke: args.includes('--smoke'),
      paramOverrides: overrides,
      writeCandidates: args.includes('--candidates'),
      independent: args.includes('--independent'),
      placebo: { draws: Number(argOf(args, '--placebo-draws') ?? 2000), seed: Number(argOf(args, '--placebo-seed') ?? 20261205) },
      costs: slip === undefined ? undefined : { ...DEFAULT_COSTS, majorSlippageBps: slip },
      k7Draws: k7Arg === undefined ? undefined : Number(k7Arg),
    }, { commit: gitOut(['rev-parse', '--short', 'HEAD']), dirty: status === null ? null : status !== '' })
    return
  }
  if (args.includes('--slippage-bps')) throw new Error('--slippage-bps yalnızca işlem listesi stratejilerinde')
  const strategy = name ? STRATEGIES[name] : undefined
  if (!strategy) throw new Error(`--strategy gerekli: ${[...Object.keys(STRATEGIES), ...Object.keys(TRADE_STRATEGIES), ...Object.keys(CARRY_STRATEGIES)].join(', ')}`)
  runResearch({
    strategy,
    split,
    delay,
    holdout: args.includes('--holdout'),
    seed: Number(argOf(args, '--seed') ?? 1),
    placeboDraws: Number(argOf(args, '--placebo') ?? 200),
    outDir: argOf(args, '--out') ?? 'data/research',
    researchDbPath: argOf(args, '--research-db'),
    radarDbPath: argOf(args, '--radar-db'),
    fundingDbPath: argOf(args, '--funding-db'),
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
