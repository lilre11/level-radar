import type { Candle, Tf } from '../../shared/types.ts'
import { MIN, tfStart, tfEnd } from '../../shared/time.ts'

/** Takes 1m candles (ascending ts) in order and merges them into tf buckets; partial buckets are included. */
export class Aggregator {
  readonly out: Candle[] = []
  private cur: Candle | null = null
  private allTaker = true
  private anyCoverage = false
  private allCovered = true

  private readonly tf: Tf

  constructor(tf: Tf) {
    this.tf = tf
  }

  add(ts: number, o: number, h: number, l: number, c: number, volCoin: number, volQuote: number,
    takerBuyCoin: number | null, takerCoverage: number | null): void {
    const start = tfStart(ts, this.tf)
    let cur = this.cur
    if (cur === null || cur.ts !== start) {
      this.finish()
      cur = { ts: start, o, h, l, c, volCoin: 0, volQuote: 0, takerBuyCoin: 0, takerCoverage: null }
      this.cur = cur
      this.allTaker = true
      this.anyCoverage = false
      this.allCovered = true
      this.out.push(cur)
    }
    if (h > cur.h) cur.h = h
    if (l < cur.l) cur.l = l
    cur.c = c
    cur.volCoin += volCoin
    cur.volQuote += volQuote
    if (takerBuyCoin === null) this.allTaker = false
    else cur.takerBuyCoin! += takerBuyCoin
    if (takerCoverage !== null) this.anyCoverage = true
    if (takerCoverage !== 1) this.allCovered = false
  }

  /** Closes the last bucket and returns the result. */
  result(): Candle[] {
    this.finish()
    this.cur = null
    return this.out
  }

  private finish(): void {
    const k = this.cur
    if (!k) return
    if (!this.allTaker) k.takerBuyCoin = null
    k.takerCoverage = !this.anyCoverage ? null : this.allCovered ? 1 : 0
  }
}

export function aggregate(candles1m: Candle[], tf: Tf): Candle[] {
  const agg = new Aggregator(tf)
  for (const k of candles1m) {
    agg.add(k.ts, k.o, k.h, k.l, k.c, k.volCoin, k.volQuote, k.takerBuyCoin, k.takerCoverage)
  }
  return agg.result()
}

/** Whether the bucket is completely filled up to the last closed 1m candle. */
export function isBucketComplete(start: number, tf: Tf, lastClosed1mTs: number): boolean {
  return tfEnd(start, tf) <= lastClosed1mTs + MIN
}
