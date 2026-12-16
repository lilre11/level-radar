import type { DatabaseSync } from 'node:sqlite'
import type { Candle } from '../../src/shared/types.ts'
import { HOUR } from '../../src/shared/time.ts'
import { upsertCandles1h } from '../../src/server/db/candles1h.ts'
import { kvSet } from '../../src/server/db/kv.ts'
import { deepReadyKey } from '../../src/server/levels/deep.ts'
import { makeHourlyCandles } from './candles.ts'

/** Hourly candles with o=h=l=c=base in [from, to); the fields given in marks override at those hours. */
export function hourlyFlat(from: number, to: number, base: number, marks: Record<number, Partial<Candle>> = {}): Candle[] {
  return makeHourlyCandles(from, (to - from) / HOUR, i => ({ o: base, h: base, l: base, c: base, ...marks[from + i * HOUR] }))
}

/**
 * Shared deep-level seed: 1H candles at 60,000 from 2026-01-01 to asOf (2026-12-04 00:00, exclusive) + the ready flag.
 * Low wicks: 2026-08 49,000 (never revisited), 2026-09 52,000 (touched by the 51,500 in 2026-10),
 * 2026-10 51,500 (untouched), 2026-11 53,000 (untouched but the previous month). The year is not closed, so there is no year level.
 * After ensure(asOf), levelsAt(price, asOf) within ±15% gives exactly NML:2026-08 (49,000) and NML:2026-10 (51,500);
 * everything else is around 60,000 (20% away).
 */
export function seedDeep(db: DatabaseSync, symbol: string): { asOf: number; price: number } {
  const asOf = Date.UTC(2026, 11, 4)
  upsertCandles1h(db, symbol, hourlyFlat(Date.UTC(2026, 0, 1), asOf, 60000, {
    [Date.UTC(2026, 7, 12, 5)]: { l: 49000 },
    [Date.UTC(2026, 8, 20, 3)]: { l: 52000 },
    [Date.UTC(2026, 9, 15, 7)]: { l: 51500 },
    [Date.UTC(2026, 10, 10, 0)]: { l: 53000 },
  }))
  kvSet(db, deepReadyKey(symbol), true)
  return { asOf, price: 50000 }
}
