import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { checkLookahead, evaluateVariant } from '../../scripts/research/backtest.ts'
import { HOLDOUT_TS, HOUR_MS, buildPanel, loadFunding, loadHourly, resample } from '../../scripts/research/data.ts'
import type { Bar, Panel, ResearchTf } from '../../scripts/research/data.ts'
import { simulate, toDaily } from '../../scripts/research/pnl.ts'
import { runResearch } from '../../scripts/research/run.ts'
import { makeRng, realityCheck, shufflePositions } from '../../scripts/research/stats.ts'
import type { Rng } from '../../scripts/research/stats.ts'
import type { Strategy } from '../../scripts/research/strategy.ts'
import { alwaysLong } from '../../scripts/research/strategies/alwaysLong.ts'

const BTC = 'BTC-USDT-SWAP'
const ETH = 'ETH-USDT-SWAP'
const COST = 0.0005 + 0.0002 // taker + BTC kayması
const D0 = Date.UTC(2021, 0, 1)

function bars(closes: number[], start: number, step = HOUR_MS): Bar[] {
  return closes.map((c, i) => ({ ts: start + i * step, o: c, h: c, l: c, c, vol: 1 }))
}

function panelOf(closes: number[], start = D0, tf: ResearchTf = '1h'): Panel {
  return buildPanel({ [BTC]: resample(bars(closes, start), tf) }, tf)
}

function gauss(rng: Rng): number {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng())
}

const tmpDirs: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'research-'))
  tmpDirs.push(d)
  return d
}
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true })
})

function researchDb(path: string, rows: Record<string, Bar[]>, funding: Record<string, { ts: number; rate: number }[]> = {}): void {
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE candles_1h_research (symbol TEXT, ts INTEGER, o REAL, h REAL, l REAL, c REAL, vol REAL, PRIMARY KEY(symbol, ts))')
  db.exec('CREATE TABLE funding_research (symbol TEXT, ts INTEGER, rate REAL)')
  db.exec('BEGIN')
  const ins = db.prepare('INSERT INTO candles_1h_research VALUES (?, ?, ?, ?, ?, ?, ?)')
  for (const [s, bs] of Object.entries(rows)) for (const b of bs) ins.run(s, b.ts, b.o, b.h, b.l, b.c, b.vol)
  const fins = db.prepare('INSERT INTO funding_research VALUES (?, ?, ?)')
  for (const [s, ev] of Object.entries(funding)) for (const e of ev) fins.run(s, e.ts, e.rate)
  db.exec('COMMIT')
  db.close()
}

describe('ileriye bakma', () => {
  // Bir sonraki mumun kapanışına bakan (hileli) strateji.
  const peeker: Strategy = {
    ...alwaysLong,
    name: 'peeker',
    positions(panel) {
      const c = panel.c[BTC]
      return { [BTC]: c.map((v, i) => (c[i + 1] > v ? 1 : -1)) }
    },
  }
  // Yükselen seri: tam panelde peeker +1 der, kırpılmış panelin son mumunda geleceği göremez (-1).
  const closes = Array.from({ length: 200 }, (_, i) => 100 + i)

  it('kırpma değişmezliği bir mum ileriye bakan stratejiyi yakalar', () => {
    const p = panelOf(closes)
    expect(checkLookahead(peeker, p, {}, [50, 120, 199]).length).toBeGreaterThan(0)
    expect(checkLookahead(alwaysLong, p, { symbol: BTC }, [50, 120, 199])).toEqual([])
  })

  it('evaluateVariant ileriye bakan varyantı reddeder', () => {
    const p = panelOf(closes)
    const o = { delay: 0 as const, from: D0, to: D0 + 200 * HOUR_MS, seed: 1, placeboDraws: 2, bootstrapReps: 10, meanBlock: 10, lookaheadCuts: 5 }
    expect(() => evaluateVariant(peeker, p, { id: 'x', params: {} }, o)).toThrow(/ileriye bakma/)
  })
})

describe('PnL bilinen cevap', () => {
  const closes = [100, 110, 99, 108.9]
  const window = { from: D0, to: D0 + 4 * HOUR_MS }

  it('gecikme 0: giriş, ters dönüş (2x maliyet), çıkış', () => {
    const r = simulate(panelOf(closes), { [BTC]: [1, -1, 0, 0] }, { delay: 0, ...window })
    expect(r.held[BTC]).toEqual([0, 1, -1, 0])
    const want = [0, 0.1 - COST, 0.1 - 2 * COST, -COST]
    r.net.forEach((v, i) => expect(v).toBeCloseTo(want[i], 12))
    expect(r.long[2]).toBeCloseTo(-COST, 12)
    expect(r.short[2]).toBeCloseTo(0.1 - COST, 12)
    const d = toDaily(r.ts, r.net, window.from, window.to)
    expect(d.dates).toEqual(['2021-01-01'])
    expect(d.ret[0]).toBeCloseTo((1 + want[1]) * (1 + want[2]) * (1 + want[3]) - 1, 12)
  })

  it('gecikme 1: pozisyon bir mum sonra tutulur', () => {
    const r = simulate(panelOf(closes), { [BTC]: [1, -1, 0, 0] }, { delay: 1, ...window })
    expect(r.held[BTC]).toEqual([0, 0, 1, -1])
    const want = [0, 0, -0.1 - COST, -0.1 - 2 * COST]
    r.net.forEach((v, i) => expect(v).toBeCloseTo(want[i], 12))
  })

  it('fonlama: gerçek oran uzun öder / kısa alır, negatif oran, eksik yuvada yalnız uzun kötümser öder', () => {
    // 06..09 mumları, fiyat sabit; 07:00 mumu (07, 08] 08:00 yuvasını içerir.
    const start = D0 + 6 * HOUR_MS
    const p = panelOf([100, 100, 100, 100], start)
    const w = { from: start, to: start + 4 * HOUR_MS }
    const ev = (rate: number) => ({ [BTC]: [{ ts: D0 + 8 * HOUR_MS, rate }] })
    const run = (pos: number, funding?: Record<string, { ts: number; rate: number }[]>) =>
      simulate(p, { [BTC]: [pos, pos, pos, pos] }, { delay: 0, ...w, funding }).net[1]
    expect(run(1, ev(0.0002))).toBeCloseTo(-COST - 0.0002, 12)
    expect(run(-1, ev(0.0002))).toBeCloseTo(-COST + 0.0002, 12)
    expect(run(1, ev(-0.0002))).toBeCloseTo(-COST + 0.0002, 12)
    expect(run(-1, ev(-0.0002))).toBeCloseTo(-COST - 0.0002, 12)
    // Yuva anından birkaç ms sonraki gerçek olay aynı yuvaya sayılır (çift ücret yok).
    expect(run(1, { [BTC]: [{ ts: D0 + 8 * HOUR_MS + 5, rate: 0.0002 }] })).toBeCloseTo(-COST - 0.0002, 12)
    expect(run(1)).toBeCloseTo(-COST - 0.0003, 12)
    expect(run(-1)).toBeCloseTo(-COST, 12)
    // Diğer mumlarda fonlama yok.
    expect(simulate(p, { [BTC]: [1, 1, 1, 1] }, { delay: 0, ...w }).net[2]).toBeCloseTo(0, 12)
  })

  it('fonlama ve maliyet 1H/4H/1D arasında aynı (ısınmalı tam gün)', () => {
    const closes48 = Array.from({ length: 48 }, (_, i) => 100 + i)
    const w = { from: D0 + 24 * HOUR_MS, to: D0 + 48 * HOUR_MS }
    const totals = (['1h', '4h', '1d'] as const).map((tf) => {
      const p = panelOf(closes48, D0, tf)
      const r = simulate(p, { [BTC]: p.c[BTC].map(() => 1) }, { delay: 0, ...w })
      return [r.fundingPaid, r.costPaid]
    })
    for (const t of totals) {
      expect(t[0]).toBeCloseTo(3 * 0.0003, 12)
      expect(t[1]).toBeCloseTo(COST, 12)
    }
  })
})

describe('yeniden örnekleme', () => {
  it('UTC hizalı 4H/1D kovaları, eksik kovalar atlanır', () => {
    // 01:00'dan başlayan 2 gün + 3 saat: ilk 4H ve ilk gün eksik, son kısmi kova eksik.
    const start = D0 + HOUR_MS
    const hourly = Array.from({ length: 50 }, (_, i) => ({ ts: start + i * HOUR_MS, o: i, h: i + 0.5, l: i - 0.5, c: i + 0.25, vol: 1 }))
    const h4 = resample(hourly, '4h')
    expect(h4[0].ts).toBe(D0 + 4 * HOUR_MS)
    expect(h4.every((b) => b.ts % (4 * HOUR_MS) === 0)).toBe(true)
    // 04:00 kovası = saatlik indis 3..6
    expect(h4[0]).toEqual({ ts: D0 + 4 * HOUR_MS, o: 3, h: 6.5, l: 2.5, c: 6.25, vol: 4 })
    const last = hourly[hourly.length - 1].ts // D0+50h -> 48..51 kovası eksik
    expect(h4[h4.length - 1].ts).toBe(D0 + 44 * HOUR_MS)
    expect(last).toBe(D0 + 50 * HOUR_MS)
    const d1 = resample(hourly, '1d')
    expect(d1.map((b) => b.ts)).toEqual([D0 + 24 * HOUR_MS])
    expect(d1[0].o).toBe(23)
    expect(d1[0].c).toBe(46.25)
    expect(d1[0].vol).toBe(24)
  })
})

describe('Reality Check', () => {
  const T = 1000, K = 20
  const noise = (seed: number): number[][] => {
    const rng = makeRng(seed)
    return Array.from({ length: K }, () => Array.from({ length: T }, () => 0.02 * gauss(rng)))
  }
  const opts = { reps: 500, meanBlock: 10, seed: 7 }

  it('saf gürültü: yüksek p', () => {
    const demeaned = noise(1).map((row) => {
      const m = row.reduce((a, b) => a + b, 0) / row.length
      return row.map((v) => v - m)
    })
    expect(realityCheck(demeaned, { ...opts, stat: 'mean' }).pValue).toBeGreaterThan(0.5)
    expect(realityCheck(noise(2), { ...opts, stat: 'mean' }).pValue).toBeGreaterThan(0.05)
    expect(realityCheck(noise(2), { ...opts, stat: 'sharpe' }).pValue).toBeGreaterThan(0.05)
  })

  it('yerleştirilmiş üstünlük: düşük p ve doğru en iyi varyant', () => {
    const m = noise(3)
    const rng = makeRng(99)
    m[13] = Array.from({ length: T }, () => 0.003 + 0.01 * gauss(rng))
    for (const stat of ['mean', 'sharpe'] as const) {
      const r = realityCheck(m, { ...opts, stat })
      expect(r.pValue).toBeLessThan(0.01)
      expect(r.best).toBe(13)
    }
  })
})

describe('plasebo', () => {
  it('segmentler, yön karışımı ve maruziyet korunur', () => {
    const p = [0, 1, 1, 0, 0, -0.5, -0.5, -0.5, 0, 1, 0, 0]
    const rng = makeRng(5)
    for (let d = 0; d < 20; d++) {
      const s = shufflePositions(p, 0, p.length - 1, rng)
      expect(s.length).toBe(p.length)
      expect([...s].sort()).toEqual([...p].sort())
    }
  })
})

describe('mühürlü hold-out', () => {
  const rows = bars([1, 2, 3, 4, 5], HOLDOUT_TS - 2 * HOUR_MS)

  it('bayraksız istek hold-out içine uzanırsa atar; SQL de kırpar', () => {
    const dir = tmp()
    const research = join(dir, 'c.db')
    const funding = join(dir, 'f.db')
    researchDb(research, { [BTC]: rows })
    researchDb(funding, {}, { [BTC]: rows.map((b) => ({ ts: b.ts, rate: 0.0001 })) })
    const o = { researchDbPath: research, fundingDbPath: funding }
    expect(() => loadHourly(BTC, 0, HOLDOUT_TS + DAY, o)).toThrow(/hold-out/)
    expect(() => loadFunding(BTC, 0, HOLDOUT_TS + DAY, o)).toThrow(/hold-out/)
    const pre = loadHourly(BTC, 0, HOLDOUT_TS, o)
    expect(pre.length).toBe(2)
    expect(Math.max(...pre.map((b) => b.ts))).toBeLessThan(HOLDOUT_TS)
    expect(loadFunding(BTC, 0, HOLDOUT_TS, o).every((e) => e.ts < HOLDOUT_TS)).toBe(true)
    expect(loadHourly(BTC, 0, HOLDOUT_TS + DAY, { ...o, holdout: true }).length).toBe(5)
  })

  it('radar.db yedeği de mühürlü; olmayan araştırma DB yaratılmaz', () => {
    const dir = tmp()
    const radar = join(dir, 'radar.db')
    const db = new DatabaseSync(radar)
    db.exec('CREATE TABLE candles_1h (symbol TEXT, ts INTEGER, o REAL, h REAL, l REAL, c REAL, vol_coin REAL, synthetic INTEGER, PRIMARY KEY(symbol, ts))')
    const ins = db.prepare('INSERT INTO candles_1h VALUES (?, ?, ?, ?, ?, ?, ?, 0)')
    for (const b of rows) ins.run(BTC, b.ts, b.o, b.h, b.l, b.c, 7)
    db.close()
    const missing = join(dir, 'yok.db')
    const o = { researchDbPath: missing, radarDbPath: radar }
    const pre = loadHourly(BTC, 0, HOLDOUT_TS, o)
    expect(pre.map((b) => b.vol)).toEqual([7, 7])
    expect(existsSync(missing)).toBe(false)
    expect(() => loadHourly(BTC, 0, HOLDOUT_TS + DAY, o)).toThrow(/hold-out/)
    expect(() => loadHourly('SOL-USDT-SWAP', 0, HOLDOUT_TS, o)).toThrow(/radar.db yedeği/)
  })

  it('runResearch holdout ayrımını bayraksız reddeder', () => {
    expect(() => runResearch({ strategy: alwaysLong, split: 'holdout', delay: 0, seed: 1, placeboDraws: 1, outDir: tmp() })).toThrow(/--holdout/)
  })
})

const DAY = 24 * HOUR_MS

describe('uçtan uca (always-long)', () => {
  it('sonuç dosyası + deneme günlüğü; al-tut ile birebir, oynaklık çarpanı ~1, plasebo 50', () => {
    const dir = tmp()
    const research = join(dir, 'c.db')
    const start = Date.UTC(2023, 10, 1)
    const n = 61 * 24
    const rng = makeRng(11)
    const walk = (p0: number): Bar[] => {
      let p = p0
      return bars(Array.from({ length: n }, () => (p *= 1 + 0.005 * gauss(rng))), start)
    }
    researchDb(research, { [BTC]: walk(30000), [ETH]: walk(2000) })
    const lines: string[] = []
    const out = runResearch({
      strategy: alwaysLong, split: 'train', delay: 1, seed: 3, placeboDraws: 5, outDir: dir,
      researchDbPath: research, fundingDbPath: join(dir, 'yok.db'), log: (l) => lines.push(l),
    })
    expect(out.to).toBe(Date.UTC(2024, 0, 1))
    expect(out.results.map((r) => r.variantId)).toEqual(['sym=BTC', 'sym=ETH'])
    for (const r of out.results) {
      expect(r.dates[0]).toBe('2020-01-01')
      expect(r.dates[r.dates.length - 1]).toBe('2023-12-31')
      expect(r.metrics.summary.totalReturn).toBeCloseTo(r.benchmarks.buyHold.summary.totalReturn, 12)
      expect(r.benchmarks.volMatched.factor).toBeCloseTo(1, 9)
      expect(r.placebo.percentile).toBe(50)
      expect(r.metrics.positions.trades).toBe(1)
      expect(r.metrics.short.totalReturn).toBe(0)
      const f = JSON.parse(readFileSync(join(dir, 'results', 'always-long', `${r.variantId}.train.d1.json`), 'utf8'))
      expect(f.split).toBe('train')
      expect(f.delay).toBe(1)
      expect(f.daily.length).toBe(f.dates.length)
    }
    const trials = readFileSync(join(dir, 'trials.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(trials.map((t) => t.variantId)).toEqual(['sym=BTC', 'sym=ETH'])
    expect(trials[0]).toMatchObject({ strategy: 'always-long', split: 'train', delay: 1, seed: 3, holdout: false })
    expect(out.realityCheck).not.toBeNull()
    expect(lines.some((l) => l.startsWith('Reality Check'))).toBe(true)
  })
})
