// Kullanım: npm run verify:levels
// Yerel 1m mumlardan toplanan 1d/1w/1M/4h barları OKX'in UTC hizalı barlarıyla karşılaştırır.
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Bus } from '../src/server/bus.ts'
import { firstCandleTs, lastCandleTs } from '../src/server/db/candles.ts'
import { openDb } from '../src/server/db/db.ts'
import { queryTfCandles } from '../src/server/db/tf.ts'
import { OkxRest, fetchInstrument } from '../src/server/feeds/okx/rest.ts'
import { parseCandleRow } from '../src/server/feeds/okx/normalize.ts'
import { CandleIngest } from '../src/server/market/ingest.ts'
import { isBucketComplete } from '../src/server/market/aggregate.ts'
import { Recorder } from '../src/server/market/recorder.ts'
import { catchUp } from '../src/server/system/catchup.ts'
import { compareBars } from '../src/server/verify/compareBars.ts'
import { tfEnd } from '../src/shared/time.ts'
import type { Candle, Tf } from '../src/shared/types.ts'

const SYMBOLS = ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']
const BARS: Array<[okxBar: string, tf: Tf, count: number]> = [['1Dutc', '1d', 30], ['1Wutc', '1w', 12], ['1Mutc', '1M', 6], ['4H', '4h', 60]]
const PROGRESS_EVERY_MS = 5000

const dbPath = process.env.DB_PATH ?? 'data/radar.db'
mkdirSync(dirname(dbPath), { recursive: true })
const db = openDb(dbPath)
const rest = new OkxRest()
const bus = new Bus()
const ingest = new CandleIngest({ bus, db, recorder: new Recorder({ bus, db }) })

const lastPrinted = new Map<string, number>()
bus.on('backfill:progress', ({ symbol, doneMs, totalMs }) => {
  const now = Date.now()
  if (now - (lastPrinted.get(symbol) ?? 0) < PROGRESS_EVERY_MS && doneMs < totalMs) return
  lastPrinted.set(symbol, now)
  console.log(`geri doldurma ${symbol}: %${((doneMs / totalMs) * 100).toFixed(1)}`)
})

const iso = (ts: number) => new Date(ts).toISOString()

async function fetchRemote(instId: string, bar: string, count: number): Promise<Candle[]> {
  const rows = await rest.get<string[]>('/api/v5/market/history-candles', { instId, bar, limit: Math.min(count, 300) })
  return rows.map(parseCandleRow).filter(r => r.confirm).map(r => r.candle).sort((a, b) => a.ts - b.ts)
}

let failed = false
try {
  const instruments = await Promise.all(SYMBOLS.map(s => fetchInstrument(rest, s)))
  await catchUp({ rest, db, bus, ingest, instruments, now: Date.now, candlesOnly: true })

  console.log('\nsembol           bar    karşılaştırılan  eşleşen  uyuşmazlık')
  for (const inst of instruments) {
    const first = firstCandleTs(db, inst.instId)
    const last = lastCandleTs(db, inst.instId)
    if (first === null || last === null) throw new Error(`${inst.instId}: yerel mum yok`)
    for (const [okxBar, tf, count] of BARS) {
      const remote = (await fetchRemote(inst.instId, okxBar, count))
        .filter(b => b.ts >= first && isBucketComplete(b.ts, tf, last))
      const local = remote.length ? queryTfCandles(db, inst.instId, tf, remote[0].ts, tfEnd(remote[remote.length - 1].ts, tf)) : []
      const { matched, mismatches } = compareBars(local, remote, inst.tickSz)
      console.log(`${inst.instId.padEnd(16)} ${okxBar.padEnd(6)} ${String(remote.length).padStart(15)}  ${String(matched).padStart(7)}  ${String(mismatches.length).padStart(10)}`)
      for (const m of mismatches) console.log(`  ! ${iso(m.ts)} ${m.field} yerel=${m.local} uzak=${m.remote}`)
      if (mismatches.length > 0 || remote.length === 0) failed = true
      if (remote.length === 0) console.log(`  ! ${okxBar}: karşılaştırılacak kova yok`)
    }
  }
} finally {
  db.close()
}
console.log(failed ? '\nBAŞARISIZ' : '\nTÜM BARLAR EŞLEŞTİ')
process.exit(failed ? 1 : 0)
