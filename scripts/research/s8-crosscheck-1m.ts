// S8 1m çapraz kontrolü (ön kayıt §12, yalnızca tanı): BTC/ETH işlemlerinde 1H kuralının belirsiz kaldığı mumlar
// (aynı mumda stop+hedef, E2 dolum mumu, E2'de dolumdan önce hedef+L* aynı mumda) data/radar.db candles_1m'den
// (SALT OKUNUR) dakika dakika yeniden çözülür. Dakika içinde de ikisi birden varsa stop önce sayılır.
// Her emir tek başına yeniden simüle edilir (zincirleme yok: yer açılması sonraki sinyalleri değiştirmez).
// Kullanım: node scripts/research/s8-crosscheck-1m.ts [--variant S8-01,..] [--from 2025-10-29] [--radar-db ..]
//   [--research-db ..] [--funding-db ..] [--out data/research]
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { DEFAULT_PATHS, HOLDOUT_TS, HOUR_MS, SPLITS, sealedUpper } from './data.ts'
import type { Bar, FundingEvent } from './data.ts'
import { DEFAULT_COSTS } from './pnl.ts'
import { s8Breakout } from './strategies/s8-breakout.ts'
import { loadUniverse, simulateTradeVariant } from './trade-run.ts'
import { runSleeve } from './trades.ts'
import type { IntrabarResolver, Side, Trade, TradeStrategy } from './trades.ts'

const MIN_MS = 60_000
export const CROSSCHECK_FROM = Date.UTC(2025, 9, 29)
const SYMBOLS = ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']

/** 1m mumlar (SALT OKUNUR, hold-out mühürlü): sembol -> ts -> mum. */
export function loadMinutes(path: string, symbols: string[], from: number, to: number): Map<string, Map<number, Bar>> {
  const out = new Map<string, Map<number, Bar>>()
  if (!existsSync(path)) throw new Error(`${path} yok`)
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const q = db.prepare('SELECT ts, o, h, l, c, vol_coin AS vol FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts')
    for (const s of symbols) {
      const m = new Map<number, Bar>()
      for (const r of q.all(s, from, sealedUpper(to, false)) as Record<string, unknown>[]) {
        m.set(Number(r.ts), { ts: Number(r.ts), o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c), vol: Number(r.vol) })
      }
      out.set(s, m)
    }
  } finally {
    db.close()
  }
  return out
}

export interface ResolverCounters {
  /** Stop ve hedefin (ya da hedef ve L*'ın) aynı dakikada olduğu durumlar. */
  bothMinute: number
}

/** 1H mumunun 60 dakikasından olay sırası; bir dakika bile eksikse null (çözülemedi, 1H sonucu korunur). */
export function minuteResolver(minutes: Map<string, Map<number, Bar>>, counters: ResolverCounters): IntrabarResolver {
  const hour = (symbol: string, ts: number): Bar[] | null => {
    const m = minutes.get(symbol)
    if (!m) return null
    const arr: Bar[] = []
    for (let k = 0; k < 60; k++) {
      const b = m.get(ts + k * MIN_MS)
      if (!b) return null
      arr.push(b)
    }
    return arr
  }
  const touches = (b: Bar, side: Side, stop: number, target: number): [boolean, boolean] =>
    [side > 0 ? b.l <= stop : b.h >= stop, side > 0 ? b.h >= target : b.l <= target]
  return {
    position(symbol, barTs, side, stop, target) {
      const arr = hour(symbol, barTs)
      if (!arr) return null
      for (const b of arr) {
        const [hs, ht] = touches(b, side, stop, target)
        if (hs && ht) counters.bothMinute++
        if (hs) return 'stop'
        if (ht) return 'target'
      }
      return null
    },
    pending(symbol, barTs, side, limit, stop, target) {
      const arr = hour(symbol, barTs)
      if (!arr) return null
      let filled = false
      for (const b of arr) {
        const [hs, ht] = touches(b, side, stop, target)
        if (!filled) {
          const hl = side > 0 ? b.l <= limit : b.h >= limit
          if (ht && hl) counters.bothMinute++
          if (ht) return { kind: 'cancel' }
          if (hl) {
            filled = true
            // Dolum dakikasında yalnızca stop sayılır (1H kuralının dakika karşılığı).
            if (hs) return { kind: 'fill', exit: 'stop' }
          }
        } else {
          if (hs && ht) counters.bothMinute++
          if (hs) return { kind: 'fill', exit: 'stop' }
          if (ht) return { kind: 'fill', exit: 'target' }
        }
      }
      return filled ? { kind: 'fill', exit: 'none' } : null
    },
  }
}

export interface CrossCheckRow {
  variantId: string
  /** Kapsamdaki emirler (dolan işlemler giriş zamanına, dolmayanlar sinyal zamanına göre). */
  orders: number
  trades: number
  ambiguousBars: number
  changed: number
  changedRate: number
  /** Değişim türleri, ör. "stop->target", "filled->cancel". */
  transitions: Record<string, number>
  /** Her iki çözümde de dolan işlemlerde ortalama net R farkı (1m − 1H). */
  meanDeltaRNet: number
  unresolved: number
  bothMinute: number
}

function outcomeKey(t: Trade | undefined, orderOutcome: string): string {
  return t ? t.reason : orderOutcome
}

export function crossCheck(
  strategy: TradeStrategy,
  bars: Record<string, Bar[]>,
  funding: Record<string, FundingEvent[]>,
  minutes: Map<string, Map<number, Bar>>,
  variantIds: string[] | undefined,
  window: { from: number; to: number },
  checkFrom: number,
): CrossCheckRow[] {
  const rows: CrossCheckRow[] = []
  for (const v of strategy.variants()) {
    if (variantIds && variantIds.length > 0 && !variantIds.includes(v.id)) continue
    const sleeves = simulateTradeVariant(strategy, bars, funding, v.id, v.params, { ...window, delay: 0, levelShift: 0, lookaheadCuts: 0 })
    const counters: ResolverCounters = { bothMinute: 0 }
    const resolver = minuteResolver(minutes, counters)
    const row: CrossCheckRow = {
      variantId: v.id, orders: 0, trades: 0, ambiguousBars: 0, changed: 0, changedRate: 0, transitions: {},
      meanDeltaRNet: NaN, unresolved: 0, bothMinute: 0,
    }
    let dSum = 0, dN = 0
    for (const s of sleeves) {
      const tradeBySignal = new Map(s.res.trades.map((t) => [t.signalTs, t]))
      const intentBySignal = new Map(s.signals.intents.map((x) => [x.signalTs, x]))
      for (const ord of s.res.orders) {
        const base = tradeBySignal.get(ord.signalTs)
        const when = base ? base.entryTs : ord.signalTs
        if (when < checkFrom || when >= window.to) continue
        const it = intentBySignal.get(ord.signalTs)
        if (!it) continue
        row.orders++
        if (base) row.trades++
        // Tek emirlik yeniden simülasyon; R notional'dan bağımsızdır.
        const one = runSleeve(bars[s.symbol], [it], {
          symbol: s.symbol, from: it.signalTs, to: Math.min(window.to, it.signalTs + 400 * HOUR_MS), delay: 0,
          costs: DEFAULT_COSTS, funding: funding[s.symbol], resolver,
        })
        const re = one.trades[0]
        const reOutcome = one.orders.find((x) => x.signalTs === it.signalTs)?.outcome ?? 'none'
        if (re) {
          row.ambiguousBars += re.ambiguousBars
          if (re.unresolvedBars > 0) row.unresolved++
        }
        const a = outcomeKey(base, ord.outcome), b = outcomeKey(re, reOutcome)
        if (a !== b) {
          row.changed++
          row.transitions[`${a}->${b}`] = (row.transitions[`${a}->${b}`] ?? 0) + 1
        }
        if (base && re) { dSum += re.rNet - base.rNet; dN++ }
      }
    }
    row.changedRate = row.orders > 0 ? row.changed / row.orders : 0
    row.meanDeltaRNet = dN > 0 ? dSum / dN : NaN
    row.bothMinute = counters.bothMinute
    rows.push(row)
  }
  return rows
}

function argOf(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

function main(): void {
  const args = process.argv.slice(2)
  const radarDb = argOf(args, '--radar-db') ?? DEFAULT_PATHS.radarDbPath
  const checkFrom = Date.parse(`${argOf(args, '--from') ?? '2025-10-29'}T00:00:00Z`)
  const win = { from: SPLITS.trainval.from, to: SPLITS.trainval.to }
  const log = (l: string): void => console.log(l)
  const { bars, funding, to } = loadUniverse(SYMBOLS, win.from, win.to, {
    researchDbPath: argOf(args, '--research-db'), radarDbPath: radarDb, fundingDbPath: argOf(args, '--funding-db'),
  }, log)
  const minutes = loadMinutes(radarDb, SYMBOLS, checkFrom, HOLDOUT_TS)
  const rows = crossCheck(s8Breakout, bars, funding, minutes, argOf(args, '--variant')?.split(','), { from: win.from, to }, checkFrom)
  for (const r of rows) {
    log(
      `${r.variantId}: emir ${r.orders} işlem ${r.trades} belirsiz mum ${r.ambiguousBars} değişen ${r.changed}` +
        ` (${(r.changedRate * 100).toFixed(1)}%) ${JSON.stringify(r.transitions)} ΔR net ${Number.isFinite(r.meanDeltaRNet) ? r.meanDeltaRNet.toFixed(3) : '-'}` +
        ` çözülemeyen ${r.unresolved} aynı-dakika ${r.bothMinute}`,
    )
  }
  const dir = join(argOf(args, '--out') ?? 'data/research', 'results', s8Breakout.name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'crosscheck-1m.json'), JSON.stringify({ time: new Date().toISOString(), from: checkFrom, rows }, null, 1))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
