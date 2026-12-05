// S6 raporu: results/xsmomentum/*.json'dan tablolar + ön kayıttaki S6 plaseboları (her τ'de rastgele sıralama) + sembol katkıları.
// Kullanım: node scripts/research/report-xsmomentum.ts   (veriyi yalnızca okur; trials.jsonl'e yazmaz)
import { readFileSync } from 'node:fs'
import { DAY_MS, HOUR_MS, SPLITS, buildPanel, loadFunding, loadHourly, resample } from './data.ts'
import type { Bar, FundingEvent, Panel, SplitName } from './data.ts'
import { summarize } from './metrics.ts'
import { simulate, toDaily } from './pnl.ts'
import { makeRng, percentileOf } from './stats.ts'
import type { Rng } from './stats.ts'
import { xsMomentum, xsPositions } from './strategies/xsmomentum.ts'
import type { RebalanceFreq } from './strategies/xsmomentum.ts'

const SEED = 20261205
const DRAWS = 200
const SPLIT_LIST: SplitName[] = ['train', 'validate', 'trainval']

function load(split: SplitName): { panel: Panel; funding: Record<string, FundingEvent[]>; from: number; to: number } {
  const sp = SPLITS[split]
  const bars: Record<string, Bar[]> = {}
  const funding: Record<string, FundingEvent[]> = {}
  let maxTs = -Infinity
  for (const s of xsMomentum.symbols) {
    const hourly = loadHourly(s, sp.from - xsMomentum.warmupDays * DAY_MS, sp.to)
    maxTs = Math.max(maxTs, hourly[hourly.length - 1].ts)
    bars[s] = resample(hourly, '1d')
    funding[s] = loadFunding(s, sp.from - xsMomentum.warmupDays * DAY_MS, sp.to)
  }
  const to = Math.min(sp.to, Math.floor((maxTs + HOUR_MS) / DAY_MS) * DAY_MS)
  return { panel: buildPanel(bars, '1d'), funding, from: sp.from, to }
}

interface ResultJson {
  metrics: {
    summary: { sharpe: number; cagr: number; maxDrawdown: number; days: number }
    positions: { trades: number }
    long: { sharpe: number }
    short: { sharpe: number }
    perYear: Record<string, { totalReturn: number }>
  }
  placebo: { percentile: number }
  benchmarks: { buyHold: { summary: { sharpe: number } } }
}
const readResult = (id: string, split: string, d: number): ResultJson =>
  JSON.parse(readFileSync(`data/research/results/xsmomentum/${id}.${split}.d${d}.json`, 'utf8')) as ResultJson

function randomRanker(rng: Rng) {
  return (cands: { symbol: string }[]): string[] => {
    const a = cands.map((c) => c.symbol).sort()
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      ;[a[i], a[j]] = [a[j], a[i]]
    }
    return a
  }
}

const f = (x: number, d = 2): string => x.toFixed(d)
const pct = (x: number, d = 1): string => `${(x * 100).toFixed(d)}%`
const median = (a: number[]): number => {
  const s = [...a].sort((x, y) => x - y)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}

const variants = xsMomentum.variants()
const ctx = Object.fromEntries(SPLIT_LIST.map((s) => [s, load(s)]))
const nSym = xsMomentum.symbols.length

// Ön kayıt plasebosu: her τ'de rastgele sıralama (uygunluk, k, ağırlık, maliyet aynı), gecikmesiz, tohum 20261205.
const placebo: Record<string, number> = {}
for (const sp of SPLIT_LIST) {
  const { panel, funding, from, to } = ctx[sp]
  for (const v of variants) {
    const L = Number(v.params.L), freq = v.params.freq as RebalanceFreq
    const sharpeOf = (pos: Record<string, number[]>): number =>
      summarize(toDaily(...(() => { const r = simulate(panel, pos, { delay: 0, from, to, funding }); return [r.ts, r.net, from, to] as const })()).ret).sharpe
    const real = sharpeOf(xsPositions(panel, L, freq))
    const jsonReal = readResult(v.id, sp, 0).metrics.summary.sharpe
    if (Math.abs(real - jsonReal) > 1e-9) throw new Error(`${v.id}/${sp}: Sharpe uyuşmuyor ${real} vs ${jsonReal}`)
    const rng = makeRng(SEED)
    const draws: number[] = []
    for (let d = 0; d < DRAWS; d++) draws.push(sharpeOf(xsPositions(panel, L, freq, randomRanker(rng))))
    placebo[`${v.id}/${sp}`] = percentileOf(real, draws)
  }
}

console.log('## Tablo: varyant x bölüm (gecikmesiz; d1 = bir gün gecikmeli net Sharpe)')
console.log('varyant | bölüm | netSharpe | CAGR | maxDD | işlem/ay/varlık | uzunSharpe | kısaSharpe | d1Sharpe | plasebo% (ön kayıt) | plasebo% (motor, segment karıştırma)')
for (const v of variants) {
  for (const sp of SPLIT_LIST) {
    const r = readResult(v.id, sp, 0)
    const d1 = readResult(v.id, sp, 1)
    const months = r.metrics.summary.days / 30.4375
    console.log(
      [v.id, sp, f(r.metrics.summary.sharpe), pct(r.metrics.summary.cagr), pct(r.metrics.summary.maxDrawdown),
        f(r.metrics.positions.trades / months / nSym, 2), f(r.metrics.long.sharpe), f(r.metrics.short.sharpe), f(d1.metrics.summary.sharpe),
        f(placebo[`${v.id}/${sp}`], 0), f(r.placebo.percentile, 0)].join(' | '),
    )
  }
}

console.log('\n## Izgara medyanı (8 varyant)')
for (const sp of SPLIT_LIST) {
  const rs = variants.map((v) => readResult(v.id, sp, 0))
  const d1 = variants.map((v) => readResult(v.id, sp, 1))
  console.log(
    `${sp}: net Sharpe medyan ${f(median(rs.map((r) => r.metrics.summary.sharpe)))} | CAGR medyan ${pct(median(rs.map((r) => r.metrics.summary.cagr)))}` +
      ` | maxDD medyan ${pct(median(rs.map((r) => r.metrics.summary.maxDrawdown)))} | d1 Sharpe medyan ${f(median(d1.map((r) => r.metrics.summary.sharpe)))}` +
      ` | pozitif Sharpe varyant ${rs.filter((r) => r.metrics.summary.sharpe > 0).length}/8 | al-tut Sharpe ${f(rs[0].benchmarks.buyHold.summary.sharpe)}`,
  )
}

const ranked = [...variants].sort((a, b) => readResult(b.id, 'trainval', 0).metrics.summary.sharpe - readResult(a.id, 'trainval', 0).metrics.summary.sharpe)
console.log(`\n## trainval d0 Sharpe sırası: ${ranked.map((v) => `${v.id} ${f(readResult(v.id, 'trainval', 0).metrics.summary.sharpe)}`).join(', ')}`)
for (const idx of [3, 4]) {
  const v = ranked[idx]
  const py = readResult(v.id, 'trainval', 0).metrics.perYear
  console.log(`Medyan varyant (sıra ${idx + 1}/8) ${v.id} yıllık net getiri: ${Object.entries(py).map(([y, s]) => `${y} ${pct(s.totalReturn)}`).join(', ')}`)
}

// Sembol katkısı: yalnızca o sembolün pozisyonu açık bırakılarak simulate (semboller toplamsal); katkı = günlük net getirilerin toplamı.
console.log('\n## Sembol katkısı (günlük net getiri toplamı, gecikmesiz)')
const contrib = (v: (typeof variants)[number], sp: SplitName): Record<string, number> => {
  const { panel, funding, from, to } = ctx[sp]
  const pos = xsPositions(panel, Number(v.params.L), v.params.freq as RebalanceFreq)
  const out: Record<string, number> = {}
  for (const s of panel.symbols) {
    const masked = Object.fromEntries(panel.symbols.map((t) => [t, t === s ? pos[t] : new Array<number>(pos[t].length).fill(0)]))
    const r = simulate(panel, masked, { delay: 0, from, to, funding })
    out[s] = toDaily(r.ts, r.net, from, to).ret.reduce((a, b) => a + b, 0)
  }
  return out
}
for (const idx of [3, 4]) {
  const v = ranked[idx]
  const c = Object.fromEntries(['train', 'validate', 'trainval'].map((sp) => [sp, contrib(v, sp as SplitName)]))
  console.log(`${v.id}: sembol | train | validate | trainval | işaret tutarlı (train=validate)`)
  let same = 0
  for (const s of xsMomentum.symbols) {
    const [a, b, c3] = [c.train[s], c.validate[s], c.trainval[s]]
    const ok = Math.sign(a) === Math.sign(b)
    if (ok) same++
    console.log(`  ${s.split('-')[0]} | ${pct(a)} | ${pct(b)} | ${pct(c3)} | ${ok ? 'evet' : 'hayır'}`)
  }
  console.log(`  train/validate işareti aynı olan sembol: ${same}/${nSym}; trainval pozitif: ${xsMomentum.symbols.filter((s) => c.trainval[s] > 0).length}/${nSym}`)
}
console.log('Tüm varyantlarda trainval katkısı pozitif sembol sayısı:')
for (const v of variants) {
  const c = contrib(v, 'trainval')
  console.log(`  ${v.id}: ${Object.values(c).filter((x) => x > 0).length}/${nSym}`)
}
