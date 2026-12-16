import type { DatabaseSync } from 'node:sqlite'
import type { Bus } from '../bus.ts'
import { firstCandleTs, lastCandleTs } from '../db/candles.ts'
import { addGap } from '../db/gaps.ts'
import { kvGet, kvSet } from '../db/kv.ts'
import { backfillCandles, fillMissing } from '../feeds/okx/backfill.ts'
import { backfillFundingHistory, backfillOiHistory } from '../feeds/okx/history.ts'
import type { OkxRest } from '../feeds/okx/rest.ts'
import type { CandleIngest } from '../market/ingest.ts'
import { DAY, MIN, tfStart } from '../../shared/time.ts'
import type { InstrumentInfo } from '../../shared/types.ts'

/** Feeds that cannot be recovered later: the time spent offline is recorded as a gap. */
export const UNRECOVERABLE_STREAMS = ['okx:liquidations', 'okx:funding-predicted', 'okx:oi-1m', 'okx:trades-taker']
const OFFLINE_GAP_MIN_MS = 60_000
const RACE_WINDOW_MIN = 10
/** history-candles returns at most 300 rows per request; chunk = one request, so an interrupted run leaves a contiguous prefix. */
const CHUNK_MS = 300 * MIN
/** Continuity scan: looks for holes from the oldest candle in the DB (at most this far back). */
const CONTINUITY_LOOKBACK_MS = 3 * DAY
const HEARTBEAT_MS = 60_000

export interface CatchUpDeps {
  rest: OkxRest
  db: DatabaseSync
  bus: Bus
  ingest: CandleIngest
  instruments: InstrumentInfo[]
  now: () => number
  initialDays?: number
  candlesOnly?: boolean
  /** Start of the offline period; if absent, kv 'lastAlive' is used. */
  offlineFrom?: number
}

const queues = new WeakMap<DatabaseSync, Promise<void>>()

/** Calls for the same DB are queued: the second waits for the first to finish (an error does not break the queue). */
export function catchUp(d: CatchUpDeps): Promise<void> {
  // Gaps are written at call time, before queuing and before REST: the heartbeat cannot overwrite lastAlive, and a later error does not erase the gap.
  if (!d.candlesOnly) recordOfflineGaps(d)
  const run = (queues.get(d.db) ?? Promise.resolve()).then(() => runCatchUp(d))
  queues.set(d.db, run.catch(() => {}))
  return run
}

function recordOfflineGaps(d: CatchUpDeps): void {
  const from = d.offlineFrom ?? kvGet<number>(d.db, 'lastAlive')
  const to = d.now()
  if (from === undefined || to - from < OFFLINE_GAP_MIN_MS) return
  for (const stream of UNRECOVERABLE_STREAMS) addGap(d.db, { stream, fromTs: from, toTs: to, reason: 'offline' })
}

async function runCatchUp(d: CatchUpDeps): Promise<void> {
  // On error ingest stays held (the buffer is kept); the next successful call releases it.
  d.ingest.hold()
  const toBySymbol = new Map<string, number>()
  for (const inst of d.instruments) {
    const last = lastCandleTs(d.db, inst.instId)
    const first = firstCandleTs(d.db, inst.instId)
    const to = tfStart(d.now(), '1m')
    toBySymbol.set(inst.instId, to)
    const from = last !== null ? last + MIN : tfStart(d.now() - (d.initialDays ?? 400) * DAY, '1d')
    // Chunks from oldest to newest: progress stays contiguous in the DB, and a re-run resumes where it left off.
    for (let chunkFrom = from; chunkFrom < to; chunkFrom += CHUNK_MS) {
      const chunkTo = Math.min(chunkFrom + CHUNK_MS, to)
      await backfillCandles(d.rest, d.db, inst.instId, chunkFrom, chunkTo)
      d.bus.emit('backfill:progress', { symbol: inst.instId, doneMs: chunkTo - from, totalMs: to - from })
    }
    // For holes behind lastCandleTs (e.g. a live candle was written while the connection was down).
    const scanFrom = first === null ? from : Math.min(from, Math.max(first, d.now() - CONTINUITY_LOOKBACK_MS))
    await fillMissing(d.rest, d.db, inst.instId, scanFrom, to)
  }
  d.ingest.release()
  // Race window: minutes that closed before/after release.
  for (const inst of d.instruments) {
    await fillMissing(d.rest, d.db, inst.instId, toBySymbol.get(inst.instId)! - RACE_WINDOW_MIN * MIN, tfStart(d.now(), '1m'))
  }
  if (d.candlesOnly) return

  // The candles needed for levels are done; if historical OI/funding cannot be fetched, the catch-up still counts as successful.
  try {
    for (const inst of d.instruments) {
      await backfillOiHistory(d.rest, d.db, inst, d.now())
      await backfillFundingHistory(d.rest, d.db, inst, d.now())
    }
  } catch (err) {
    console.error('[catch-up] could not fetch OI/funding history', err)
  }
}

/** Writes `lastAlive` immediately and then once a minute; the returned function stops it. */
export function startHeartbeat(db: DatabaseSync, now: () => number, setIntervalFn: typeof setInterval = setInterval): () => void {
  const beat = () => kvSet(db, 'lastAlive', now())
  beat()
  const handle = setIntervalFn(beat, HEARTBEAT_MS)
  return () => clearInterval(handle)
}
