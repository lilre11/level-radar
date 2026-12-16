import type { Level, LevelFamily } from './types.ts'

export const SIGNAL_TFS = ['1m', '5m', '15m', '1h', '4h'] as const
export const TRIGGERS = ['reaction', 'crt', 'breakout'] as const
export type SignalTf = typeof SIGNAL_TFS[number]
export type Trigger = typeof TRIGGERS[number]
export type Direction = 'long' | 'short'
export type Reason = 'no_target' | 'sl_too_wide' | 'conflict' | 'filtered' | 'dedup' | 'low_score' | 'data_gap'
export type SignalState = 'open' | 'tp1' | 'tp2' | 'be' | 'sl' | 'timeout' | 'ambiguous'
export type ScorePart = { key: string; points: number | null } // null = unknown (does not count toward the score)

export interface Signal {
  id: number
  ts: number // close of the trigger candle
  symbol: string
  tf: SignalTf
  trigger: Trigger
  direction: Direction
  entry: number
  sl: number
  tp1: number
  tp2: number | null
  score: number
  scoreParts: ScorePart[]
  zoneMembers: string[] // level IDs
  families: LevelFamily[]
  levelsSnapshot: Level[]
  notes: string[] // rationale extras: "also on 15m", other eligible zones (spec §10.2(a), §10.4)
  paramVersion: number
  sent: boolean
  reasons: Reason[]
  primaryState: Reason | null
  state: SignalState
  tp1Hit: boolean
  rGross: number | null
  rNet: number | null
  mfeR: number
  maeR: number
  resolvedAt: number | null
  lastCheckedTs: number
  userAction: 'taken' | 'skipped' | null
  telegramMsgId: number | null
}

export interface SignalUpdate {
  signalId: number
  ts: number
  state: SignalState
  price: number
  rGross: number | null
  rNet: number | null
}
