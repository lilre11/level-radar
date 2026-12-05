import type { DatabaseSync } from 'node:sqlite'
import type { Level } from '../../shared/types.ts'
import { HOUR, MIN, tfStart } from '../../shared/time.ts'
import { listManualLevels } from '../db/levels.ts'
import { ohlcRange, openAt, queryTfCandles } from '../db/tf.ts'
import { isBucketComplete } from '../market/aggregate.ts'
import { atrWilder } from '../market/indicators.ts'
import { vwapSince } from '../market/vwap.ts'
import type { LevelSettings } from './engine.ts'
import type { NpocTracker } from './npoc.ts'
import { computeStaticLevels } from './sources.ts'

/**
 * Seviye listesi: sabit seviyeler ve önceki-gün VA `asOf`'a göre, nPOC çağıranın verdiği listeden,
 * VWAP_D/VWAP_W gün/hafta başından `vwapTo`'ya (hariç) kadar; kaynak anahtarlarıyla süzülür.
 */
export function composeLevels(
  d: { db: DatabaseSync; symbol: string; tracker: NpocTracker; settings: LevelSettings },
  asOf: number, npoc: Level[], vwapTo: number,
): Level[] {
  const { db, symbol } = d
  const all: Level[] = computeStaticLevels(symbol, asOf, (f, t) => ohlcRange(db, symbol, f, t), (f, t) => openAt(db, symbol, f, t))
  all.push(...npoc)
  all.push(...d.tracker.prevDayValueArea(asOf))
  const dayStart = tfStart(asOf, '1d')
  const weekStart = tfStart(asOf, '1w')
  const vd = vwapSince(db, symbol, dayStart, vwapTo)
  if (vd !== null) all.push({ id: `VWAP_D:${dayStart}`, symbol, kind: 'VWAP_D', family: 'vwap', price: vd, label: 'VWAP-G' })
  const vw = vwapSince(db, symbol, weekStart, vwapTo)
  if (vw !== null) all.push({ id: `VWAP_W:${weekStart}`, symbol, kind: 'VWAP_W', family: 'vwap', price: vw, label: 'VWAP-H' })
  for (const m of listManualLevels(db, symbol)) {
    all.push({ id: `MANUAL:${m.id}`, symbol, kind: 'MANUAL', family: 'manual', price: m.price, label: m.label })
  }
  return all.filter(l => d.settings.sources[l.family])
}

/** Son 100 tamamlanmış 1h mumdan ATR14; lastClosed1mTs = son kapanmış 1m mumun başlangıcı. */
export function atr1hAt(db: DatabaseSync, symbol: string, lastClosed1mTs: number): number | null {
  const bars = queryTfCandles(db, symbol, '1h', lastClosed1mTs - 101 * HOUR, lastClosed1mTs + MIN)
    .filter(c => isBucketComplete(c.ts, '1h', lastClosed1mTs)).slice(-100)
  return atrWilder(bars, 14)
}
