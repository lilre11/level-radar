// Yazı-tura yönü (coin-flip) keşif betiği: her 1H mumda deterministik rastgele yön, sabit ATR stopu ve sabit risk:ödül (1:2, 1:3),
// mevcut işlem motoruyla (trades.ts runSleeve; DEFAULT_COSTS, gerçek fonlama, delay 0) gerçek OKX BTC/ETH 1H verisinde, çok tohumla.
// Deneme DEĞİLDİR: stratejiler/index.ts'e kayıtlı değil, trials.jsonl ya da results/ yazmaz; yalnızca data/research/scratch/coinflip.json.
// Pencere = SPLITS.trainval (2020-01-01..2026-01-01, üst sınır hariç); hold-out'a hiç dokunulmaz (holdout seçeneği verilmez).
//
// Sinyal: her 1H mum t (ATR ısınmasından sonra) için tek bir piyasa niyeti. Yön = h(tohum, sembol, t) -> ±1; t'deki yazı-tura yalnızca bu
// üç değere bağlıdır (sıralı RNG yok), böylece kırpma değişmezdir. Motor pozisyon açıkken niyeti atlar ('busy'): "boştayken çevir".
// Stop mesafesi D = k × ATR(14), Wilder (ilk ATR = ilk 14 gerçek aralığın ortalaması, sonra (13·önceki + TR)/14);
// yalnızca t'ye kadarki mumlardan. Uzun: stop C−D, hedef C+RR·D; kısa aynalı. Azami tutma 720 saat. Aynı tohumda tüm RR'ler aynı yön/zamanlar.
//
// Kullanım: node scripts/research/coinflip.ts [--seeds 200] [--seed0 1] [--rr 2,3] [--atr-mult 2] [--symbols BTC-USDT-SWAP,ETH-USDT-SWAP]
import { mkdirSync, writeFileSync } from 'node:fs'
import { lookaheadCuts } from './backtest.ts'
import { DAY_MS, SPLITS } from './data.ts'
import type { Bar } from './data.ts'
import { maxDrawdown } from './metrics.ts'
import { DEFAULT_COSTS } from './pnl.ts'
import { loadUniverse } from './trade-run.ts'
import { checkTradeLookahead, portfolioDaily, runSleeve } from './trades.ts'
import type { SignalOutput, Side, Trade, TradeIntent } from './trades.ts'

const ATR_N = 14
const MAX_HOLD_HOURS = 720
const OUT_PATH = 'data/research/scratch/coinflip.json'

function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def
}

/** Küçük tam sayı karması (murmur3 finalizer'ı); girdi sıralı ya da bağımsız olabilir. */
function mix32(x: number): number {
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b)
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35)
  return (x ^ (x >>> 16)) >>> 0
}

function strHash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

/** (tohum, sembol, mum zamanı) -> ±1. Zaman saat indeksine indirilir ve iki parçaya bölünüp karıştırılır. */
function flip(seed: number, symHash: number, ts: number): Side {
  const hourIdx = Math.floor(ts / 3_600_000)
  const h = mix32(mix32(mix32(seed >>> 0) ^ symHash) ^ mix32(hourIdx >>> 0) ^ mix32(Math.floor(hourIdx / 4294967296) + 0x9e3779b9))
  return (h & 1) === 1 ? 1 : -1
}

/** Wilder ATR(14): atr[i] (i >= 14) = TR_1..TR_14 ortalamasından başlayıp atr[i] = (13·atr[i-1] + TR_i)/14. NaN = ısınma. */
function atrSeries(bars: Bar[]): number[] {
  const atr = new Array<number>(bars.length).fill(NaN)
  let sum = 0
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], pc = bars[i - 1].c
    const tr = Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc))
    if (i < ATR_N) sum += tr
    else if (i === ATR_N) { sum += tr; atr[i] = sum / ATR_N }
    else atr[i] = (atr[i - 1] * (ATR_N - 1) + tr) / ATR_N
  }
  return atr
}

function signals(bars: Bar[], symbol: string, seed: number, rr: number, k: number): SignalOutput {
  const atr = atrSeries(bars)
  const sh = strHash(symbol)
  const intents: TradeIntent[] = []
  for (let i = ATR_N; i < bars.length; i++) {
    const c = bars[i].c, d = k * atr[i], side = flip(seed, sh, bars[i].ts)
    intents.push({
      side, signalTs: bars[i].ts, entry: 'market', limitPrice: NaN, limitBars: 0,
      stop: c - side * d, target: c + side * rr * d, maxHoldHours: MAX_HOLD_HOURS, planEntry: c,
    })
  }
  const activeFrom = bars.length > ATR_N ? Math.floor(bars[ATR_N].ts / DAY_MS) * DAY_MS : Infinity
  return { intents, skips: [], activeFrom }
}

/** Havuzlanabilir işlem toplayıcı (işlem listesi tutulmaz). */
class Acc {
  n = 0; target = 0; win = 0; sumNet = 0; sumGross = 0; sumFees = 0; sumFund = 0; stb = 0; capped = 0
  exits: Record<string, number> = { stop: 0, target: 0, time: 0, end: 0, fail: 0 }
  add(t: Trade): void {
    this.n++
    if (t.reason === 'target') this.target++
    if (t.rNet > 0) this.win++
    this.sumNet += t.rNet; this.sumGross += t.rGross
    this.sumFees += t.fees / t.plannedRisk; this.sumFund += t.funding / t.plannedRisk
    this.stb += t.stopTargetBars
    if (t.capped) this.capped++
    this.exits[t.reason]++
  }
  summary(): Record<string, unknown> {
    const n = this.n
    const f = (x: number): number => (n > 0 ? x / n : NaN)
    return {
      n, hitTarget: f(this.target), winNet: f(this.win), expNet: f(this.sumNet), expGross: f(this.sumGross),
      costR: f(this.sumGross - this.sumNet), feesR: f(this.sumFees), fundingR: f(this.sumFund),
      exits: this.exits, stopTargetBars: this.stb, capped: this.capped,
    }
  }
}

function quantile(xs: number[], q: number): number {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b)
  if (s.length === 0) return NaN
  const p = (s.length - 1) * q, lo = Math.floor(p), hi = Math.ceil(p)
  return s[lo] + (s[hi] - s[lo]) * (p - lo)
}
const dist = (xs: number[]): { med: number; p5: number; p95: number } => ({ med: quantile(xs, 0.5), p5: quantile(xs, 0.05), p95: quantile(xs, 0.95) })

interface RrAgg {
  all: Acc
  bySymbol: Record<string, Acc>
  bySide: { long: Acc; short: Acc }
  perSeed: { seed: number; n: number; hit: number; expNet: number; expGross: number; finalEq: number; maxDD: number }[]
}

function main(): void {
  const nSeeds = Number(arg('seeds', '200'))
  const seed0 = Number(arg('seed0', '1'))
  const rrs = arg('rr', '2,3').split(',').map(Number)
  const k = Number(arg('atr-mult', '2'))
  const symbols = arg('symbols', 'BTC-USDT-SWAP,ETH-USDT-SWAP').split(',')
  if (![nSeeds, seed0, k, ...rrs].every((x) => Number.isFinite(x) && x > 0)) throw new Error('geçersiz argüman')

  const win = SPLITS.trainval
  const u = loadUniverse(symbols, win.from, win.to, {}, (l) => console.log(l))
  const from = win.from, to = u.to
  console.log(`pencere ${new Date(from).toISOString().slice(0, 10)}..${new Date(to).toISOString().slice(0, 10)} (üst sınır hariç) | ${symbols.join(', ')} | k=${k} ATR | RR ${rrs.join(',')} | tohum ${seed0}..${seed0 + nSeeds - 1}`)
  for (const s of symbols) console.log(`  ${s}: ${u.bars[s].length} mum`)

  // İleriye bakma denetimi: tohum seed0, sembol başına 5 kesim; ihlalde dur.
  for (const s of symbols) {
    const bs = u.bars[s]
    const cuts = lookaheadCuts(ATR_N, bs.length - 1, 5)
    const bad = checkTradeLookahead((x) => signals(x, s, seed0, rrs[0], k), bs, cuts)
    if (bad.length > 0) throw new Error(`${s}: ileriye bakma tespit edildi\n${bad.slice(0, 5).join('\n')}`)
    console.log(`kırpma değişmezliği temiz: ${s} (${cuts.length} kesim)`)
  }

  const agg: Record<string, RrAgg> = {}
  for (const rr of rrs) agg[rr] = { all: new Acc(), bySymbol: Object.fromEntries(symbols.map((s) => [s, new Acc()])), bySide: { long: new Acc(), short: new Acc() }, perSeed: [] }
  const t0 = Date.now()
  for (let j = 0; j < nSeeds; j++) {
    const seed = seed0 + j
    const ts = Date.now()
    for (const rr of rrs) {
      const a = agg[rr]
      const sleeves = symbols.map((s) => {
        const sig = signals(u.bars[s], s, seed, rr, k)
        const res = runSleeve(u.bars[s], sig.intents, { symbol: s, from, to, delay: 0, costs: DEFAULT_COSTS, funding: u.funding[s], activeFrom: sig.activeFrom })
        return { res, activeFrom: sig.activeFrom }
      })
      const own = new Acc()
      for (const [i, sl] of sleeves.entries()) {
        for (const t of sl.res.trades) {
          own.add(t); a.all.add(t); a.bySymbol[symbols[i]].add(t); (t.side > 0 ? a.bySide.long : a.bySide.short).add(t)
        }
      }
      const pf = portfolioDaily(sleeves, from, to)
      const eq = pf.net.reduce((x, r) => x * (1 + r), 1)
      const o = own.summary()
      a.perSeed.push({ seed, n: own.n, hit: o.hitTarget as number, expNet: o.expNet as number, expGross: o.expGross as number, finalEq: eq, maxDD: maxDrawdown(pf.net) })
    }
    if (j === 0) console.log(`tohum ${seed} süresi ${((Date.now() - ts) / 1000).toFixed(1)} sn (tüm RR, ${symbols.length} sembol) -> ${nSeeds} tohum için tahmini toplam ~${(((Date.now() - ts) / 1000) * nSeeds / 60).toFixed(1)} dk`)
    else if ((j + 1) % 20 === 0) console.log(`  ${j + 1}/${nSeeds} tohum, ${((Date.now() - t0) / 60000).toFixed(1)} dk`)
  }
  const elapsed = (Date.now() - t0) / 1000

  // Rapor
  const pct = (x: number): string => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : '-')
  const r2 = (x: number): string => (Number.isFinite(x) ? x.toFixed(3) : '-')
  const trio = (d: { med: number; p5: number; p95: number }, f: (x: number) => string): string => `${f(d.med)} [${f(d.p5)}, ${f(d.p95)}]`
  const out: Record<string, unknown> = {
    config: { symbols, from: new Date(from).toISOString(), to: new Date(to).toISOString(), seeds: nSeeds, seed0, rr: rrs, atrMult: k, atrN: ATR_N, maxHoldHours: MAX_HOLD_HOURS, riskFraction: 0.005, notionalCap: 2, delay: 0, elapsedSec: elapsed },
    perRr: {} as Record<string, unknown>,
  }
  for (const rr of rrs) {
    const a = agg[rr], be = 1 / (1 + rr), s = a.all.summary(), ps = a.perSeed
    console.log(`\n=== RR 1:${rr} (başabaş isabet ${pct(be)}) ===`)
    console.log(`havuz (${nSeeds} tohum, ${symbols.length} sembol): işlem ${s.n} | hedef isabeti ${pct(s.hitTarget as number)} | net>0 ${pct(s.winNet as number)} | E[R] brüt ${r2(s.expGross as number)} net ${r2(s.expNet as number)}` +
      ` | maliyet ${r2(s.costR as number)}R (ücret ${r2(s.feesR as number)} fonlama ${r2(s.fundingR as number)})`)
    console.log(`  çıkış ${JSON.stringify(s.exits)} | stop+hedef aynı mum ${s.stopTargetBars} (stop önce) | tavan ${s.capped}`)
    for (const sym of symbols) {
      const x = a.bySymbol[sym].summary()
      console.log(`  ${sym}: işlem ${x.n} isabet ${pct(x.hitTarget as number)} E[R] brüt ${r2(x.expGross as number)} net ${r2(x.expNet as number)}`)
    }
    for (const side of ['long', 'short'] as const) {
      const x = a.bySide[side].summary()
      console.log(`  ${side}: işlem ${x.n} isabet ${pct(x.hitTarget as number)} E[R] brüt ${r2(x.expGross as number)} net ${r2(x.expNet as number)}`)
    }
    const dEq = dist(ps.map((p) => p.finalEq)), dDD = dist(ps.map((p) => p.maxDD))
    const pWin = ps.filter((p) => p.finalEq > 1).length / ps.length
    console.log(`tohumlar arası dağılım, medyan [p5, p95]:`)
    console.log(`  işlem/tohum ${trio(dist(ps.map((p) => p.n)), (x) => x.toFixed(0))} | isabet ${trio(dist(ps.map((p) => p.hit)), pct)}`)
    console.log(`  E[R] brüt ${trio(dist(ps.map((p) => p.expGross)), r2)} | net ${trio(dist(ps.map((p) => p.expNet)), r2)}`)
    console.log(`  portföy (eşit ağırlıklı kollar) son özsermaye ${trio(dEq, r2)} | MaxDD ${trio(dDD, pct)} | P(son özsermaye > 1) ${pct(pWin)}`)
    ;(out.perRr as Record<string, unknown>)[rr] = {
      breakevenHit: be, pooled: s,
      bySymbol: Object.fromEntries(symbols.map((sym) => [sym, a.bySymbol[sym].summary()])),
      bySide: { long: a.bySide.long.summary(), short: a.bySide.short.summary() },
      acrossSeeds: { finalEquity: dEq, maxDD: dDD, pFinalEquityGt1: pWin, hit: dist(ps.map((p) => p.hit)), expGross: dist(ps.map((p) => p.expGross)), expNet: dist(ps.map((p) => p.expNet)) },
      perSeed: ps,
    }
  }
  console.log(`\ntoplam süre ${(elapsed / 60).toFixed(1)} dk`)
  mkdirSync('data/research/scratch', { recursive: true })
  writeFileSync(OUT_PATH, JSON.stringify(out))
  console.log(`yazıldı: ${OUT_PATH}`)
}

main()
