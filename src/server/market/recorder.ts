import type { DatabaseSync } from 'node:sqlite'
import type { Bus } from '../bus.ts'
import { addGap } from '../db/gaps.ts'
import { UNRECOVERABLE_STREAMS } from '../system/catchup.ts'
import { insertFunding, insertLiquidation, insertOi } from '../db/series.ts'
import { MIN, tfStart } from '../../shared/time.ts'
import type { OiSample } from '../../shared/types.ts'

const FUNDING_EVERY_MS = 5 * MIN
const KEEP_MINUTES = 10
const PUBLIC = 'okx:public'
const MIN_OUTAGE_MS = 60_000

/** Records streams that cannot be fetched later (OI, predicted funding, liquidation); accumulates taker buys per minute. */
export class Recorder {
  private readonly bus: Bus
  private readonly db: DatabaseSync
  private readonly now: () => number
  private readonly oiPending = new Map<string, { minute: number; sample: OiSample }>()
  private readonly lastFundingTs = new Map<string, number>()
  private readonly buys = new Map<string, Map<number, number>>()
  private publicSince: number | null = null // start of the last known connection
  private publicDownAt: number | null = null // moment of disconnect; null while connected
  private wokeDuringOutage = false // a wake happened during the outage (offline rows were already written)

  constructor(d: { bus: Bus; db: DatabaseSync; now?: () => number }) {
    this.bus = d.bus
    this.db = d.db
    this.now = d.now ?? Date.now
  }

  start(): void {
    this.bus.on('oi', (s) => this.onOi(s))
    this.bus.on('funding', (f) => {
      const last = this.lastFundingTs.get(f.symbol)
      if (last !== undefined && f.ts - last < FUNDING_EVERY_MS) return
      insertFunding(this.db, f)
      this.lastFundingTs.set(f.symbol, f.ts)
    })
    this.bus.on('liquidation', (l) => { insertLiquidation(this.db, l) })
    this.bus.on('trade', (t) => {
      const minute = tfStart(t.ts, '1m')
      let m = this.buys.get(t.symbol)
      if (!m) this.buys.set(t.symbol, (m = new Map()))
      m.set(minute, (m.get(minute) ?? 0) + (t.side === 'buy' ? t.qtyCoin : 0))
      for (const k of m.keys()) if (k < minute - KEEP_MINUTES * MIN) m.delete(k)
    })
    this.bus.on('stream:status', (s) => {
      if (s.name !== PUBLIC) return
      if (s.connected && s.connectedSince !== null) {
        if (this.publicSince !== null && this.publicDownAt !== null) this.recordOutage(this.publicDownAt, this.now())
        this.wokeDuringOutage = false
        this.publicSince = s.connectedSince
        this.publicDownAt = null
      } else if (this.publicDownAt === null) {
        this.publicDownAt = this.now()
        this.wokeDuringOutage = false
      }
    })
    this.bus.on('system:wake', () => {
      if (this.publicDownAt !== null) this.wokeDuringOutage = true
    })
  }

  takerFor(symbol: string, minuteTs: number): { takerBuyCoin: number | null; takerCoverage: 0 | 1 | null } {
    if (this.publicSince === null) return { takerBuyCoin: null, takerCoverage: null }
    const covered = this.publicSince <= minuteTs && (this.publicDownAt === null || this.publicDownAt >= minuteTs + MIN)
    return { takerBuyCoin: this.buys.get(symbol)?.get(minuteTs) ?? 0, takerCoverage: covered ? 1 : 0 }
  }

  private recordOutage(fromTs: number, toTs: number): void {
    if (this.wokeDuringOutage || toTs - fromTs < MIN_OUTAGE_MS) return
    for (const stream of UNRECOVERABLE_STREAMS) addGap(this.db, { stream, fromTs, toTs, reason: 'outage' })
  }

  private onOi(s: OiSample): void {
    const minute = tfStart(s.ts, '1m')
    const cur = this.oiPending.get(s.symbol)
    if (cur && minute > cur.minute) insertOi(this.db, { ...cur.sample, ts: cur.minute, period: '1m' })
    if (!cur || minute >= cur.minute) this.oiPending.set(s.symbol, { minute, sample: s })
  }
}
