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

/** Sonradan geri alınamayan akışlar: çevrimdışı kalınan süre gap olarak kaydedilir. */
export const UNRECOVERABLE_STREAMS = ['okx:liquidations', 'okx:funding-predicted', 'okx:oi-1m', 'okx:trades-taker']
const OFFLINE_GAP_MIN_MS = 60_000
const RACE_WINDOW_MIN = 10
/** history-candles tek istekte en çok 300 satır verir; parça = tek istek, böylece yarım kalan çalışma bitişik bir önek bırakır. */
const CHUNK_MS = 300 * MIN
/** Süreklilik taraması: DB'deki en eski mumdan (en çok bu kadar geriye) delik aranır. */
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
  /** Çevrimdışı kalınan sürenin başlangıcı; yoksa kv 'lastAlive' kullanılır. */
  offlineFrom?: number
}

const queues = new WeakMap<DatabaseSync, Promise<void>>()

/** Aynı DB için çağrılar sıraya girer: ikincisi birincinin bitmesini bekler (hata sırayı bozmaz). */
export function catchUp(d: CatchUpDeps): Promise<void> {
  // Gap'ler çağrı anında, kuyruğa girmeden ve REST'ten önce yazılır: heartbeat lastAlive'ı ezemez, sonraki hata gap'i silmez.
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
  // Hata olursa ingest tutulu kalır (ara bellek korunur); sonraki başarılı çağrı release eder.
  d.ingest.hold()
  const toBySymbol = new Map<string, number>()
  for (const inst of d.instruments) {
    const last = lastCandleTs(d.db, inst.instId)
    const first = firstCandleTs(d.db, inst.instId)
    const to = tfStart(d.now(), '1m')
    toBySymbol.set(inst.instId, to)
    const from = last !== null ? last + MIN : tfStart(d.now() - (d.initialDays ?? 400) * DAY, '1d')
    // Eskiden yeniye parçalar: ilerleme DB'de bitişik kalır, tekrar çalışma kaldığı yerden sürer.
    for (let chunkFrom = from; chunkFrom < to; chunkFrom += CHUNK_MS) {
      const chunkTo = Math.min(chunkFrom + CHUNK_MS, to)
      await backfillCandles(d.rest, d.db, inst.instId, chunkFrom, chunkTo)
      d.bus.emit('backfill:progress', { symbol: inst.instId, doneMs: chunkTo - from, totalMs: to - from })
    }
    // lastCandleTs'in gerisinde kalan delikler (ör. canlı mum bağlantı kopukken yazıldı) için.
    const scanFrom = first === null ? from : Math.min(from, Math.max(first, d.now() - CONTINUITY_LOOKBACK_MS))
    await fillMissing(d.rest, d.db, inst.instId, scanFrom, to)
  }
  d.ingest.release()
  // Yarış penceresi: release öncesi/sonrası kapanan dakikalar.
  for (const inst of d.instruments) {
    await fillMissing(d.rest, d.db, inst.instId, toBySymbol.get(inst.instId)! - RACE_WINDOW_MIN * MIN, tfStart(d.now(), '1m'))
  }
  if (d.candlesOnly) return

  // Seviyeler için gereken mumlar tamam; geçmiş OI/funding alınamazsa yakalama yine başarılı sayılır.
  try {
    for (const inst of d.instruments) {
      await backfillOiHistory(d.rest, d.db, inst, d.now())
      await backfillFundingHistory(d.rest, d.db, inst, d.now())
    }
  } catch (err) {
    console.error('[yakalama] OI/funding geçmişi alınamadı', err)
  }
}

/** `lastAlive`'ı hemen ve sonra dakikada bir yazar; dönen fonksiyon durdurur. */
export function startHeartbeat(db: DatabaseSync, now: () => number, setIntervalFn: typeof setInterval = setInterval): () => void {
  const beat = () => kvSet(db, 'lastAlive', now())
  beat()
  const handle = setIntervalFn(beat, HEARTBEAT_MS)
  return () => clearInterval(handle)
}
