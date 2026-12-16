import type { DatabaseSync } from 'node:sqlite'
import type { Candle } from '../../../shared/types.ts'
import { findMissingMinutes, upsertCandles } from '../../db/candles.ts'
import { parseCandleRow } from './normalize.ts'
import type { OkxRest } from './rest.ts'

export type PageResult = 'reachedFrom' | 'emptyPage' | 'stalled' | 'stopped'

/**
 * Pages the [fromTs, toTs) range backwards from toTs; passes each page's confirmed candles within the range to `onPage`.
 * OKX `after=X` → records with ts < X, newest to oldest, at most `limit`.
 * Returns: cursor reached fromTs → 'reachedFrom'; empty page → 'emptyPage'; cursor did not advance → 'stalled';
 * `shouldStop` true → 'stopped' (checked before every page request and after the response, before `onPage`).
 */
export async function pageHistoryCandles(
  rest: OkxRest, instId: string, bar: '1m' | '1H', limit: number, fromTs: number, toTs: number,
  onPage: (confirmed: Candle[]) => void,
  o: { onProgress?: (doneMs: number, totalMs: number) => void; shouldStop?: () => boolean } = {},
): Promise<PageResult> {
  let cursor = toTs
  while (cursor > fromTs) {
    if (o.shouldStop?.()) return 'stopped'
    const rows = await rest.get<string[]>('/api/v5/market/history-candles', { instId, bar, limit, after: cursor })
    if (o.shouldStop?.()) return 'stopped' // stopped while waiting for the response: the DB may be closed
    if (rows.length === 0) return 'emptyPage'
    const parsed = rows.map(parseCandleRow)
    const oldest = Math.min(...parsed.map(p => p.candle.ts))
    if (oldest >= cursor) return 'stalled' // cursor did not advance
    onPage(parsed.filter(p => p.confirm && p.candle.ts >= fromTs && p.candle.ts < toTs).map(p => p.candle))
    cursor = oldest
    o.onProgress?.(toTs - Math.max(cursor, fromTs), toTs - fromTs)
  }
  return 'reachedFrom'
}

/** Pages the [fromTs, toTs) 1m range backwards from toTs and writes it (per page); returns the number of rows written. */
export async function backfillCandles(
  rest: OkxRest, db: DatabaseSync, instId: string, fromTs: number, toTs: number,
  onProgress?: (doneMs: number, totalMs: number) => void,
): Promise<number> {
  let written = 0
  await pageHistoryCandles(rest, instId, '1m', 300, fromTs, toTs, keep => {
    if (keep.length > 0) {
      upsertCandles(db, instId, keep)
      written += keep.length
    }
  }, { onProgress })
  return written
}

/** Backfills the missing minute ranges one by one; returns the total rows written. */
export async function fillMissing(
  rest: OkxRest, db: DatabaseSync, instId: string, fromTs: number, toTs: number,
): Promise<number> {
  let total = 0
  for (const gap of findMissingMinutes(db, instId, fromTs, toTs)) {
    total += await backfillCandles(rest, db, instId, gap.from, gap.to)
  }
  return total
}
