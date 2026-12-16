import type { DatabaseSync } from 'node:sqlite'
import { insertFunding, insertOi } from '../../db/series.ts'
import { DAY, HOUR } from '../../../shared/time.ts'
import type { FundingSample, InstrumentInfo } from '../../../shared/types.ts'
import type { OkxRest } from './rest.ts'

/**
 * Verified (live call + OKX Trading Statistics docs):
 * GET /api/v5/rubik/stat/contracts/open-interest-history?instId&period(5m|1H|1D)&end&limit(≤100)
 * row = [ts, oi(contracts), oiCcy(coin), oiUsd]; `end` = STRICTLY older than ts; newest to oldest.
 */
const OI_PATH = '/api/v5/rubik/stat/contracts/open-interest-history'
const OI_PLANS = [
  { bar: '1H', period: '1h', spanMs: 60 * DAY },
  { bar: '5m', period: '5m', spanMs: 5 * DAY },
] as const

/** Requests outside OKX retention return an empty page; stops at an empty page. */
export async function backfillOiHistory(rest: OkxRest, db: DatabaseSync, inst: InstrumentInfo, now: number): Promise<void> {
  for (const plan of OI_PLANS) {
    const from = now - plan.spanMs
    let end = now + 1
    for (;;) {
      const rows = await rest.get<string[]>(OI_PATH, { instId: inst.instId, period: plan.bar, end, limit: 100 })
      if (rows.length === 0) break
      let oldest = end
      for (const row of rows) {
        const ts = Number(row[0])
        oldest = Math.min(oldest, ts)
        const coin = Number(row[2])
        const oiCoin = Number.isFinite(coin) ? coin : Number(row[1]) * inst.ctVal
        if (ts >= from && Number.isFinite(oiCoin)) insertOi(db, { symbol: inst.instId, ts, period: plan.period, oiCoin })
      }
      if (oldest >= end || oldest <= from) break
      end = oldest
    }
  }
}

/**
 * Verified: GET /api/v5/public/funding-rate-history?instId&after&limit(≤100)
 * row = { fundingRate, realizedRate, fundingTime, ... }; `after` = STRICTLY older than fundingTime; newest to oldest.
 */
const FUNDING_PATH = '/api/v5/public/funding-rate-history'
const FUNDING_SPAN_MS = 90 * DAY

export async function backfillFundingHistory(rest: OkxRest, db: DatabaseSync, inst: InstrumentInfo, now: number): Promise<void> {
  const from = now - FUNDING_SPAN_MS
  const found: Array<{ ts: number; rate: number }> = []
  let after: number | null = null
  for (;;) {
    const rows: Array<{ fundingTime: string; fundingRate: string; realizedRate: string }> = await rest.get(
      FUNDING_PATH, after === null ? { instId: inst.instId, limit: 100 } : { instId: inst.instId, limit: 100, after },
    )
    if (rows.length === 0) break
    let oldest: number = after ?? Infinity
    for (const r of rows) {
      const ts = Number(r.fundingTime)
      oldest = Math.min(oldest, ts)
      if (ts >= from) found.push({ ts, rate: Number(r.realizedRate || r.fundingRate) })
    }
    if (oldest === after || oldest <= from) break
    after = oldest
  }
  found.sort((a, b) => a.ts - b.ts)
  found.forEach((f, i) => {
    const sample: FundingSample = {
      symbol: inst.instId, ts: f.ts, kind: 'settled', rate: f.rate, premium: null,
      intervalH: i === 0 ? 8 : (f.ts - found[i - 1].ts) / HOUR, fundingTime: f.ts,
    }
    insertFunding(db, sample)
  })
}
