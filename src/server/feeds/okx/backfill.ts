import type { DatabaseSync } from 'node:sqlite'
import { findMissingMinutes, upsertCandles } from '../../db/candles.ts'
import { parseCandleRow } from './normalize.ts'
import type { OkxRest } from './rest.ts'

/**
 * [fromTs, toTs) aralığını toTs'ten geriye sayfalayıp yazar (sayfa başına).
 * OKX `after=X` → ts < X olan kayıtlar, yeniden eskiye sıralı, en çok 300.
 */
export async function backfillCandles(
  rest: OkxRest, db: DatabaseSync, instId: string, fromTs: number, toTs: number,
  onProgress?: (doneMs: number, totalMs: number) => void,
): Promise<number> {
  let cursor = toTs
  let written = 0
  while (cursor > fromTs) {
    const rows = await rest.get<string[]>('/api/v5/market/history-candles', {
      instId, bar: '1m', limit: 300, after: cursor,
    })
    if (rows.length === 0) break
    const parsed = rows.map(parseCandleRow)
    const oldest = Math.min(...parsed.map(p => p.candle.ts))
    if (oldest >= cursor) break // imleç ilerlemedi
    const keep = parsed
      .filter(p => p.confirm && p.candle.ts >= fromTs && p.candle.ts < toTs)
      .map(p => p.candle)
    if (keep.length > 0) {
      upsertCandles(db, instId, keep)
      written += keep.length
    }
    cursor = oldest
    onProgress?.(toTs - Math.max(cursor, fromTs), toTs - fromTs)
  }
  return written
}

/** Eksik dakika aralıklarını tek tek geri doldurur; yazılan toplam satırı döner. */
export async function fillMissing(
  rest: OkxRest, db: DatabaseSync, instId: string, fromTs: number, toTs: number,
): Promise<number> {
  let total = 0
  for (const gap of findMissingMinutes(db, instId, fromTs, toTs)) {
    total += await backfillCandles(rest, db, instId, gap.from, gap.to)
  }
  return total
}
