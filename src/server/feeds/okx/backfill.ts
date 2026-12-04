import type { DatabaseSync } from 'node:sqlite'
import type { Candle } from '../../../shared/types.ts'
import { findMissingMinutes, upsertCandles } from '../../db/candles.ts'
import { parseCandleRow } from './normalize.ts'
import type { OkxRest } from './rest.ts'

export type PageResult = 'reachedFrom' | 'emptyPage' | 'stalled' | 'stopped'

/**
 * [fromTs, toTs) aralığını toTs'ten geriye sayfalar; her sayfanın aralıktaki onaylı mumlarını `onPage`'e verir.
 * OKX `after=X` → ts < X olan kayıtlar, yeniden eskiye sıralı, en çok `limit`.
 * Dönüş: imleç fromTs'e ulaştı → 'reachedFrom'; boş sayfa → 'emptyPage'; imleç ilerlemedi → 'stalled';
 * `shouldStop` true → 'stopped' (her sayfa isteğinden önce ve yanıttan sonra, `onPage`'den önce denetlenir).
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
    if (o.shouldStop?.()) return 'stopped' // yanıt beklerken durduruldu: DB kapanmış olabilir
    if (rows.length === 0) return 'emptyPage'
    const parsed = rows.map(parseCandleRow)
    const oldest = Math.min(...parsed.map(p => p.candle.ts))
    if (oldest >= cursor) return 'stalled' // imleç ilerlemedi
    onPage(parsed.filter(p => p.confirm && p.candle.ts >= fromTs && p.candle.ts < toTs).map(p => p.candle))
    cursor = oldest
    o.onProgress?.(toTs - Math.max(cursor, fromTs), toTs - fromTs)
  }
  return 'reachedFrom'
}

/** [fromTs, toTs) 1m aralığını toTs'ten geriye sayfalayıp yazar (sayfa başına); yazılan satır sayısını döner. */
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
