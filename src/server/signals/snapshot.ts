import type { DatabaseSync } from 'node:sqlite'
import type { InstrumentInfo, Level, Zone } from '../../shared/types.ts'
import { MIN } from '../../shared/time.ts'
import { ohlcRange } from '../db/tf.ts'
import { atr1hAt, composeLevels } from '../levels/compose.ts'
import { buildZones, zoneTolerance } from '../levels/confluence.ts'
import type { DeepTracker } from '../levels/deep.ts'
import type { LevelSettings } from '../levels/engine.ts'
import type { NpocTracker } from '../levels/npoc.ts'

export interface Snapshot { levels: Level[]; zones: Zone[]; staticZones: Zone[]; tol1h: number }

/**
 * [openTs, closeTs) mumu için tetik anındaki seviyeler (spec §10.1): sabit seviyeler, nPOC ve VA
 * mum AÇILIŞINA göre; VWAP kapanıştaki değeriyle. staticZones VWAP ailesi hariç (kırılım için).
 * levelShift (yalnızca replay'in kontrol denemesi; canlıda yok, varsayılan 0): bölgeler kurulmadan önce her seviyenin
 * fiyatı (1 + levelShift) ile çarpılır; 0 iken yol aynen eskisi gibidir.
 */
export function snapshotAt(
  d: { db: DatabaseSync; symbol: string; inst: InstrumentInfo; tracker: NpocTracker; deep: DeepTracker; settings: LevelSettings; levelShift?: number },
  openTs: number, closeTs: number,
): Snapshot {
  const open = ohlcRange(d.db, d.symbol, openTs, closeTs)?.o
  if (open === undefined) return { levels: [], zones: [], staticZones: [], tol1h: 0 }
  const atOpen = [...d.tracker.npocLevelsAt(open, openTs, d.settings.npoc), ...d.deep.levelsAt(open, openTs, d.settings)]
  const composed = composeLevels(d, openTs, atOpen, closeTs)
  const shift = d.levelShift ?? 0
  const levels = shift === 0 ? composed : composed.map(l => ({ ...l, price: l.price * (1 + shift) }))
  const tol1h = zoneTolerance(open, atr1hAt(d.db, d.symbol, openTs - MIN), d.settings.confluencePct, d.settings.atrMult)
  return {
    levels,
    zones: buildZones(levels, tol1h),
    staticZones: buildZones(levels.filter(l => l.family !== 'vwap'), tol1h),
    tol1h,
  }
}
