import type { DatabaseSync } from 'node:sqlite'
import { statSync } from 'node:fs'
import type { GapRow, StreamStatus } from '../../shared/types.ts'
import { DAY, MIN, tfStart } from '../../shared/time.ts'
import type { Bus } from '../bus.ts'
import { findMissingMinutes, firstCandleTs } from '../db/candles.ts'
import { listGaps } from '../db/gaps.ts'
import type { ProfileRebuildStatus } from '../levels/profileRebuild.ts'

export interface SystemStatus {
  streams: StreamStatus[]
  gaps: GapRow[]
  backfill: Array<{ symbol: string; doneMs: number; totalMs: number }>
  missingMinutes7d: Record<string, number>
  dbSizeBytes: number
  licenceNotice: string
  telegram: string // 'disabled' | 'unbound' | 'running' | 'error'
  /** Rebuild of the 1 s profiles of closed days. */
  profiles1s: ProfileRebuildStatus
}

interface Deps {
  bus: Bus
  db: DatabaseSync
  dbPath: string
  feedStatuses: () => StreamStatus[]
  symbols: string[]
  licenceNotice: string
  telegramStatus?: () => string
  profileStatus?: () => ProfileRebuildStatus
  now?: () => number
}

function fileSize(path: string): number {
  try { return statSync(path).size } catch { return 0 }
}

/** Summary of feeds, gaps, backfill and data integrity for the System page. */
export class Health {
  private readonly d: Deps
  private readonly now: () => number
  private readonly backfill = new Map<string, { symbol: string; doneMs: number; totalMs: number }>()

  constructor(d: Deps) {
    this.d = d
    this.now = d.now ?? Date.now
  }

  start(): void {
    this.d.bus.on('backfill:progress', p => { this.backfill.set(p.symbol, p) })
  }

  snapshot(): SystemStatus {
    const { db, dbPath } = this.d
    const to = tfStart(this.now(), '1m')
    const missingMinutes7d: Record<string, number> = {}
    for (const symbol of this.d.symbols) {
      const first = firstCandleTs(db, symbol)
      const from = first === null ? to : Math.max(first, tfStart(this.now() - 7 * DAY, '1m'))
      missingMinutes7d[symbol] = from >= to
        ? 0
        : findMissingMinutes(db, symbol, from, to).reduce((n, r) => n + (r.to - r.from) / MIN, 0)
    }
    return {
      streams: this.d.feedStatuses(),
      gaps: listGaps(db, 50),
      backfill: [...this.backfill.values()],
      missingMinutes7d,
      dbSizeBytes: dbPath === ':memory:' ? 0 : fileSize(dbPath) + fileSize(`${dbPath}-wal`),
      licenceNotice: this.d.licenceNotice,
      telegram: this.d.telegramStatus?.() ?? 'disabled',
      profiles1s: this.d.profileStatus?.() ?? { done: 0, pending: 0, running: false, lastError: null },
    }
  }
}
