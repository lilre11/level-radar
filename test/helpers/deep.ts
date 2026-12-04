import type { DatabaseSync } from 'node:sqlite'
import type { Candle } from '../../src/shared/types.ts'
import { HOUR } from '../../src/shared/time.ts'
import { upsertCandles1h } from '../../src/server/db/candles1h.ts'
import { kvSet } from '../../src/server/db/kv.ts'
import { deepReadyKey } from '../../src/server/levels/deep.ts'
import { makeHourlyCandles } from './candles.ts'

/** [from, to) aralığında o=h=l=c=base saatlik mumlar; marks'taki saatlerde verilen alanlar üzerine yazılır. */
export function hourlyFlat(from: number, to: number, base: number, marks: Record<number, Partial<Candle>> = {}): Candle[] {
  return makeHourlyCandles(from, (to - from) / HOUR, i => ({ o: base, h: base, l: base, c: base, ...marks[from + i * HOUR] }))
}

/**
 * Ortak derin seviye tohumu: 2026-01-01'den asOf'a (2026-12-04 00:00, hariç) 60.000'de 1H mumlar + hazır bayrağı.
 * Düşük fitiller: 2026-08 49.000 (hiç tekrar ziyaret edilmez), 2026-09 52.000 (2026-10'daki 51.500 dokunur),
 * 2026-10 51.500 (dokunulmaz), 2026-11 53.000 (dokunulmaz ama önceki ay). Yıl kapanmadığı için yıl seviyesi yok.
 * ensure(asOf) sonrası levelsAt(price, asOf) ±%15 içinde tam olarak NML:2026-08 (49.000) ve NML:2026-10 (51.500) verir;
 * diğer her şey 60.000 civarındadır (%20 uzakta).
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
