import type { DatabaseSync } from 'node:sqlite'
import type { Candle } from '../../../shared/types.ts'
import { DAY, HOUR, tfStart } from '../../../shared/time.ts'
import { fillHourlyGaps, newestCandle1hTs, oldestCandle1hTs, upsertCandles1h } from '../../db/candles1h.ts'
import { kvGet, kvSet } from '../../db/kv.ts'
import { DEEP_START, deepReadyKey } from '../../levels/deep.ts'
import { pageHistoryCandles } from './backfill.ts'
import type { PageResult } from './backfill.ts'
import type { OkxRest } from './rest.ts'

/** A backward step ending in an empty page counts as ready if the oldest candle is older than DEEP_START + this duration (real listing time ~21 h). */
const EMPTY_PAGE_TOLERANCE = 7 * DAY

const iso = (ts: number) => new Date(ts).toISOString()
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * Syncs the symbol's 1H store: first the newly closed hours (forward), then a backfill to DEEP_START if there is no ready flag,
 * then gap filling. The flag is set only if the backward step truly reached DEEP_START (or the start of OKX's history: an empty page and the oldest candle at most 7 days after DEEP_START)
 * and only after the gaps are filled; partial data sets no flag. An error in the forward step is logged and the backward step
 * continues in the same round; if the backward step throws, what was written stays.
 */
export async function syncHourly(
  rest: OkxRest, db: DatabaseSync, instId: string, now: number, shouldStop?: () => boolean,
): Promise<{ added: number; complete: boolean }> {
  const readyKey = deepReadyKey(instId)
  const hourStart = tfStart(now, '1h') // the forming hour is excluded: closed hours only
  let added = 0

  // 1. Forward: newly closed hours. Collected in memory and written only once the range is fully reached (no intermediate gap).
  const newest = newestCandle1hTs(db, instId)
  if (newest !== null && newest + HOUR < hourStart) {
    const pages: Candle[] = []
    let end: PageResult | null = null
    try {
      end = await pageHistoryCandles(rest, instId, '1H', 300, newest + HOUR, hourStart, c => { pages.push(...c) }, { shouldStop })
    } catch (err) {
      if (shouldStop?.()) return { added, complete: false }
      console.warn(`[deep] ${instId} 1H forward sync failed, will retry next round: ${errText(err)}`)
    }
    if (end === 'stopped') return { added, complete: false } // the DB may be closed: left untouched
    if (end === 'reachedFrom' && pages.length > 0) {
      upsertCandles1h(db, instId, pages)
      added += pages.length
    }
    if (end === 'emptyPage' || end === 'stalled') {
      console.warn(`[deep] ${instId} 1H forward sync ended with ${end} (${iso(newest + HOUR)} → ${iso(hourStart)}); will retry next round`)
    }
  }

  // 2. Backward: if there is no ready flag, written page by page from the oldest record to DEEP_START.
  const wasReady = kvGet<boolean>(db, readyKey) === true
  let reachedStart = wasReady
  if (!reachedStart) {
    const oldest = oldestCandle1hTs(db, instId)
    console.log(`[deep] ${instId} 1H history downloading: ${iso(oldest ?? hourStart).slice(0, 10)} → ${iso(DEEP_START).slice(0, 10)}`)
    const end = await pageHistoryCandles(rest, instId, '1H', 300, DEEP_START, oldest ?? hourStart, c => {
      if (c.length === 0) return
      upsertCandles1h(db, instId, c)
      added += c.length
    }, { shouldStop })
    if (end === 'stopped') return { added, complete: false }
    // An empty page counts as ready only if it is truly the start of history (oldest candle within the first days of DEEP_START);
    // a transient empty response must not freeze a partial store forever: the next round retries the backward step.
    const oldestNow = oldestCandle1hTs(db, instId)
    const listedEarly = oldestNow !== null && oldestNow < DEEP_START + EMPTY_PAGE_TOLERANCE
    reachedStart = end === 'reachedFrom' || (end === 'emptyPage' && listedEarly)
    if (end === 'emptyPage' && !listedEarly) {
      const from = oldestNow === null ? 'store empty' : `oldest candle ${iso(oldestNow)}`
      console.warn(`[deep] ${instId} 1H history ended with an empty page but ${from}; not marked ready, will retry next round`)
    }
    if (end === 'stalled') console.warn(`[deep] ${instId} 1H backfill stalled (cursor did not advance); will retry next round`)
  }

  // 3. Gaps (the whole store), 4. the flag only after that.
  fillHourlyGaps(db, instId)
  if (reachedStart) kvSet(db, readyKey, true)
  if (reachedStart && !wasReady) {
    const n = (db.prepare('SELECT COUNT(*) AS n FROM candles_1h WHERE symbol = ?').get(instId) as { n: number }).n
    console.log(`[deep] ${instId} 1H history complete (${n} candles); deep levels ready`)
  }
  return { added, complete: reachedStart }
}
