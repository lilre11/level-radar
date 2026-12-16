import type { DatabaseSync } from 'node:sqlite'
import type { SignalTf, Trigger } from '../../shared/signals.ts'
import { kvGet, kvSet } from '../db/kv.ts'
import { upsertParamVersion } from '../db/signals.ts'
import type { LevelSettings } from '../levels/engine.ts'

export interface SignalSettings {
  /** Enabled triggers; all are off by default (no new signals are produced, level touch alerts still work); they stay selectable. */
  triggers: Trigger[]
  timeframes: SignalTf[]
  crtTimeframes: SignalTf[]
  bufferAtr: number
  minSlAtr: number
  maxSlPct: number
  minR: number
  minScore: number
  dedupHours: number
  timeoutBars: number
  breakoutAcceptBars: number
  breakoutRetestTo: number
  breakoutBufferPct: number
}

export const DEFAULT_SIGNAL_SETTINGS: SignalSettings = {
  triggers: [],
  timeframes: ['15m', '1h', '4h'],
  crtTimeframes: ['1h', '4h'],
  bufferAtr: 0.25,
  minSlAtr: 0.3,
  maxSlPct: 0.03,
  minR: 1.5,
  minScore: 50,
  dedupHours: 4,
  timeoutBars: 48,
  breakoutAcceptBars: 2,
  breakoutRetestTo: 14,
  breakoutBufferPct: 0.001,
}

export interface PositionSettings { balance: number | null; riskPct: number; feePct: number }

export const DEFAULT_POSITION_SETTINGS: PositionSettings = { balance: null, riskPct: 1, feePct: 0.05 }

/** P2-K5: kv `signalSettings` (the UI that writes it comes in Phase 3) on top of the defaults. */
export function loadSignalSettings(db: DatabaseSync): SignalSettings {
  return { ...DEFAULT_SIGNAL_SETTINGS, ...kvGet<Partial<SignalSettings>>(db, 'signalSettings') }
}

export function loadPositionSettings(db: DatabaseSync): PositionSettings {
  return { ...DEFAULT_POSITION_SETTINGS, ...kvGet<Partial<PositionSettings>>(db, 'positionSettings') }
}

const inRange = (v: number, lo: number, hi: number): boolean => Number.isFinite(v) && v >= lo && v <= hi

/** Balance null or > 0; risk 0.05–10%; fee 0–0.5% (per side). Throws and stores nothing if invalid. */
export function savePositionSettings(db: DatabaseSync, p: PositionSettings): void {
  if (p.balance !== null && !(Number.isFinite(p.balance) && p.balance > 0)) throw new Error('Balance must be empty or greater than zero')
  if (!inRange(p.riskPct, 0.05, 10)) throw new Error('Risk must be between 0.05% and 10%')
  if (!inRange(p.feePct, 0, 0.5)) throw new Error('Fee must be between 0% and 0.5%')
  kvSet(db, 'positionSettings', { balance: p.balance, riskPct: p.riskPct, feePct: p.feePct })
}

/** JSON with sorted keys: the key order of objects coming from kv must not produce a new version. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(',')}}`
  }
  return JSON.stringify(v)
}

/**
 * Spec §10.5: settings that affect the version = signal settings + level sources, nPOC bounds, confluence tolerance.
 * The profile row size is not a setting (a rowSizeFor constant); manual levels and balance/risk do not enter the version; the fee
 * (`feePct`) does, because it affects the net-R filter. The `gate` constant marks which R minR applies to ('net' = the R to TP1
 * with the round-trip fee deducted; before it was gross R).
 * The `profile` constant marks the profile method: 'D-1s' = closed daily profiles from 1 s candles (Task 18); when the method
 * changes a new version is created once, and the statistics separate before from after. The `deep` constant marks the deep
 * levels method ('1h-v1' = 1H candles from 2020); `levels.deep` is the distance limit.
 */
export function currentParamVersion(db: DatabaseSync, levels: LevelSettings, signal: SignalSettings, now: number): number {
  const json = stableJson({
    signal,
    profile: 'D-1s',
    deep: '1h-v1',
    gate: 'net',
    feePct: loadPositionSettings(db).feePct,
    levels: {
      sources: levels.sources, npoc: levels.npoc, deep: levels.deep, confluencePct: levels.confluencePct, atrMult: levels.atrMult,
    },
  })
  return upsertParamVersion(db, json, now)
}
