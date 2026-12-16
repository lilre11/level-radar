import { describe, it, expect } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { openDb } from '../../../src/server/db/db.ts'
import { insertOi, insertFunding, insertLiquidation } from '../../../src/server/db/series.ts'
import { addGap } from '../../../src/server/db/gaps.ts'
import { scoreParts, totalScore } from '../../../src/server/signals/score.ts'
import type { Candle, Level, LevelFamily, Zone } from '../../../src/shared/types.ts'
import type { Direction, ScorePart, SignalTf, Trigger } from '../../../src/shared/signals.ts'
import { MIN } from '../../../src/shared/time.ts'

const SYM = 'BTC-USDT-SWAP'
const closeTs = Date.UTC(2026, 11, 1, 12)

const candle = (volCoin: number, takerBuyCoin: number | null = null, takerCoverage: 0 | 1 | null = null): Candle =>
  ({ ts: closeTs - 60 * MIN, o: 100, h: 101, l: 99, c: 100, volCoin, volQuote: volCoin * 100, takerBuyCoin, takerCoverage })
const prev20 = (vol = 10): Candle[] => Array.from({ length: 20 }, () => candle(vol))

const zoneOf = (...families: LevelFamily[]): Zone => {
  const members: Level[] = families.map((family, i) => ({ id: `L${i}`, symbol: SYM, kind: 'PDH', family, price: 100, label: `L${i}` }))
  return { low: 100, high: 100, mid: 100, score: 1, members }
}

interface Over { tf?: SignalTf; trigger?: Trigger; direction?: Direction; zone?: Zone; bar?: Candle; prevBars?: Candle[]; db?: DatabaseSync }
const parts = (o: Over = {}): ScorePart[] => scoreParts({
  db: o.db ?? openDb(':memory:'), symbol: SYM, tf: o.tf ?? '1h', trigger: o.trigger ?? 'reaction', direction: o.direction ?? 'long',
  zone: o.zone ?? zoneOf('daily'), bar: o.bar ?? candle(10), prevBars: o.prevBars ?? prev20(), closeTs,
})
const pts = (ps: ScorePart[], key: string): number | null | undefined => ps.find(p => p.key === key)?.points

const liq = (db: DatabaseSync, over: Partial<Parameters<typeof insertLiquidation>[1]> = {}): void => {
  insertLiquidation(db, { venue: 'okx', symbol: SYM, ts: closeTs - 10 * MIN, receivedAt: closeTs - 10 * MIN, liqSide: 'long', qtyCoin: 10, price: 100000, notionalUsd: 1_000_000, late: false, ...over })
}

describe('trigger', () => {
  it.each([['crt', 30], ['reaction', 25], ['breakout', 25]] as const)('%s -> %i', (trigger, p) => {
    expect(pts(parts({ trigger }), 'trigger')).toBe(p)
  })
})

describe('families', () => {
  it('single family: 0', () => expect(pts(parts({ zone: zoneOf('daily', 'daily') }), 'families')).toBe(0))
  it('two families: +8', () => expect(pts(parts({ zone: zoneOf('daily', 'vwap') }), 'families')).toBe(8))
  it('five families: at most +24', () => {
    expect(pts(parts({ zone: zoneOf('daily', 'weekly', 'monthly', 'npoc', 'vwap') }), 'families')).toBe(24)
  })
})

describe('htf', () => {
  it('+10 if there is a weekly family', () => expect(pts(parts({ zone: zoneOf('daily', 'weekly') }), 'htf')).toBe(10))
  it('+10 if there is a monthly family', () => expect(pts(parts({ zone: zoneOf('monthly') }), 'htf')).toBe(10))
  it('daily only: 0', () => expect(pts(parts({ zone: zoneOf('daily', 'npoc') }), 'htf')).toBe(0))
})

describe('tf4h', () => {
  it('4h: +5', () => expect(pts(parts({ tf: '4h' }), 'tf4h')).toBe(5))
  it('1h: 0', () => expect(pts(parts({ tf: '1h' }), 'tf4h')).toBe(0))
})

describe('liq (OKX, last 60 min, late=0)', () => {
  it('reaction + LONG: long liquidations >= 1 M$ -> +10', () => {
    const db = openDb(':memory:')
    liq(db, { liqSide: 'long', notionalUsd: 600_000 })
    liq(db, { liqSide: 'long', notionalUsd: 400_000, ts: closeTs - 50 * MIN, qtyCoin: 4 })
    expect(pts(parts({ db }), 'liq')).toBe(10)
  })
  it('below 1 M$: 0', () => {
    const db = openDb(':memory:')
    liq(db, { notionalUsd: 999_999 })
    expect(pts(parts({ db }), 'liq')).toBe(0)
  })
  it('a late liquidation is not counted', () => {
    const db = openDb(':memory:')
    liq(db, { late: true, notionalUsd: 5_000_000 })
    expect(pts(parts({ db }), 'liq')).toBe(0)
  })
  it('liquidations outside 60 min and on the wrong side are not counted', () => {
    const db = openDb(':memory:')
    liq(db, { ts: closeTs - 61 * MIN, notionalUsd: 5_000_000 })
    liq(db, { liqSide: 'short', notionalUsd: 5_000_000, qtyCoin: 11 })
    expect(pts(parts({ db }), 'liq')).toBe(0)
  })
  it('another symbol / Bybit is not counted', () => {
    const db = openDb(':memory:')
    liq(db, { symbol: 'ETH-USDT-SWAP', notionalUsd: 5_000_000 })
    liq(db, { venue: 'bybit', notionalUsd: 5_000_000, qtyCoin: 11 })
    expect(pts(parts({ db }), 'liq')).toBe(0)
  })
  it('CRT + SHORT: short liquidations are looked for', () => {
    const db = openDb(':memory:')
    liq(db, { liqSide: 'short', notionalUsd: 2_000_000 })
    expect(pts(parts({ db, trigger: 'crt', direction: 'short' }), 'liq')).toBe(10)
  })
  it('for a breakout the side flips: LONG -> short liquidations', () => {
    const db = openDb(':memory:')
    liq(db, { liqSide: 'short', notionalUsd: 2_000_000 })
    expect(pts(parts({ db, trigger: 'breakout', direction: 'long' }), 'liq')).toBe(10)
    const db2 = openDb(':memory:')
    liq(db2, { liqSide: 'long', notionalUsd: 2_000_000 })
    expect(pts(parts({ db: db2, trigger: 'breakout', direction: 'long' }), 'liq')).toBe(0)
  })
  it('an okx:liquidations gap overlapping the window -> null', () => {
    const db = openDb(':memory:')
    liq(db, { notionalUsd: 5_000_000 })
    addGap(db, { stream: 'okx:liquidations', fromTs: closeTs - 70 * MIN, toTs: closeTs - 59 * MIN, reason: 'outage' })
    expect(pts(parts({ db }), 'liq')).toBeNull()
  })
  it('a gap that does not overlap the window, or a gap of another feed, does not give null', () => {
    const db = openDb(':memory:')
    addGap(db, { stream: 'okx:liquidations', fromTs: closeTs - 120 * MIN, toTs: closeTs - 60 * MIN, reason: 'outage' })
    addGap(db, { stream: 'okx:oi-1m', fromTs: closeTs - 30 * MIN, toTs: closeTs - 20 * MIN, reason: 'outage' })
    expect(pts(parts({ db }), 'liq')).toBe(0)
  })
})

describe('oi (30 min coin OI change, 1m records)', () => {
  const seed = (db: DatabaseSync, startOi: number, endOi: number): void => {
    insertOi(db, { symbol: SYM, ts: closeTs - 30 * MIN, period: '1m', oiCoin: startOi })
    insertOi(db, { symbol: SYM, ts: closeTs - 15 * MIN, period: '1m', oiCoin: (startOi + endOi) / 2 })
    insertOi(db, { symbol: SYM, ts: closeTs - 1 * MIN, period: '1m', oiCoin: endOi })
  }
  it('for a reaction, a 1% drop -> +10', () => {
    const db = openDb(':memory:'); seed(db, 10000, 9900)
    expect(pts(parts({ db }), 'oi')).toBe(10)
  })
  it('for a reaction, a rise -> 0', () => {
    const db = openDb(':memory:'); seed(db, 10000, 10100)
    expect(pts(parts({ db }), 'oi')).toBe(0)
  })
  it('for a reaction, a 0.4% drop (below the threshold) -> 0', () => {
    const db = openDb(':memory:'); seed(db, 10000, 9960)
    expect(pts(parts({ db }), 'oi')).toBe(0)
  })
  it('for a breakout, a 1% rise -> +10; a drop -> 0', () => {
    const db = openDb(':memory:'); seed(db, 10000, 10100)
    expect(pts(parts({ db, trigger: 'breakout' }), 'oi')).toBe(10)
    const db2 = openDb(':memory:'); seed(db2, 10000, 9900)
    expect(pts(parts({ db: db2, trigger: 'breakout' }), 'oi')).toBe(0)
  })
  it('no OI record -> null', () => {
    expect(pts(parts(), 'oi')).toBeNull()
  })
  it('no sample from 30 min ago (only the last minutes) -> null', () => {
    const db = openDb(':memory:')
    insertOi(db, { symbol: SYM, ts: closeTs - 5 * MIN, period: '1m', oiCoin: 10000 })
    insertOi(db, { symbol: SYM, ts: closeTs - 1 * MIN, period: '1m', oiCoin: 9000 })
    expect(pts(parts({ db }), 'oi')).toBeNull()
  })
  it('the last sample is stale (>3 min) -> null', () => {
    const db = openDb(':memory:')
    insertOi(db, { symbol: SYM, ts: closeTs - 30 * MIN, period: '1m', oiCoin: 10000 })
    insertOi(db, { symbol: SYM, ts: closeTs - 10 * MIN, period: '1m', oiCoin: 9000 })
    expect(pts(parts({ db }), 'oi')).toBeNull()
  })
})

describe('funding (predicted rate normalised to 8 hours)', () => {
  const fund = (db: DatabaseSync, rate: number, intervalH = 8, ts = closeTs - 2 * MIN): void =>
    insertFunding(db, { symbol: SYM, ts, kind: 'predicted', rate, premium: null, intervalH, fundingTime: closeTs + 3 * 3.6e6 })
  it('LONG, r8 <= -0.0002 -> +10', () => {
    const db = openDb(':memory:'); fund(db, -0.0003)
    expect(pts(parts({ db, direction: 'long' }), 'funding')).toBe(10)
  })
  it('LONG, r8 -0.0001 -> 0', () => {
    const db = openDb(':memory:'); fund(db, -0.0001)
    expect(pts(parts({ db, direction: 'long' }), 'funding')).toBe(0)
  })
  it('SHORT, r8 >= 0.0005 -> +10; 0.0004 -> 0', () => {
    const db = openDb(':memory:'); fund(db, 0.0006)
    expect(pts(parts({ db, direction: 'short' }), 'funding')).toBe(10)
    const db2 = openDb(':memory:'); fund(db2, 0.0004)
    expect(pts(parts({ db: db2, direction: 'short' }), 'funding')).toBe(0)
  })
  it('direction mismatch -> 0', () => {
    const db = openDb(':memory:'); fund(db, 0.0006)
    expect(pts(parts({ db, direction: 'long' }), 'funding')).toBe(0)
  })
  it('1-hour interval: the rate is normalised by multiplying by 8', () => {
    const db = openDb(':memory:'); fund(db, 0.0001, 1) // r8 = 0.0008
    expect(pts(parts({ db, direction: 'short' }), 'funding')).toBe(10)
  })
  it('4-hour interval: the rate is multiplied by 2', () => {
    const db = openDb(':memory:'); fund(db, -0.00015, 4) // r8 = -0.0003
    expect(pts(parts({ db, direction: 'long' }), 'funding')).toBe(10)
  })
  it('no sample in the last 10 min -> null', () => {
    expect(pts(parts(), 'funding')).toBeNull()
    const db = openDb(':memory:'); fund(db, -0.001, 8, closeTs - 11 * MIN)
    expect(pts(parts({ db }), 'funding')).toBeNull()
  })
  it('the last sample is used', () => {
    const db = openDb(':memory:'); fund(db, -0.001, 8, closeTs - 8 * MIN); fund(db, 0, 8, closeTs - 1 * MIN)
    expect(pts(parts({ db, direction: 'long' }), 'funding')).toBe(0)
  })
})

describe('volume', () => {
  it('>= 2x average -> +5', () => expect(pts(parts({ bar: candle(20) }), 'volume')).toBe(5))
  it('below 2x -> 0', () => expect(pts(parts({ bar: candle(19.9) }), 'volume')).toBe(0))
  it('fewer than 20 candles -> null', () => expect(pts(parts({ prevBars: prev20().slice(0, 19) }), 'volume')).toBeNull())
  it('only the last 20 candles enter the average', () => {
    const prev = [candle(1000), ...prev20(10)]
    expect(pts(parts({ bar: candle(20), prevBars: prev }), 'volume')).toBe(5)
  })
})

describe('taker', () => {
  it('reaction/CRT: no component', () => {
    expect(pts(parts({ trigger: 'reaction' }), 'taker')).toBeUndefined()
    expect(pts(parts({ trigger: 'crt' }), 'taker')).toBeUndefined()
  })
  it('breakout LONG, taker share >= 0.55 and full coverage -> +5', () => {
    expect(pts(parts({ trigger: 'breakout', direction: 'long', bar: candle(10, 5.5, 1) }), 'taker')).toBe(5)
    expect(pts(parts({ trigger: 'breakout', direction: 'long', bar: candle(10, 5.4, 1) }), 'taker')).toBe(0)
  })
  it('breakout SHORT, taker share <= 0.45 -> +5', () => {
    expect(pts(parts({ trigger: 'breakout', direction: 'short', bar: candle(10, 4.5, 1) }), 'taker')).toBe(5)
    expect(pts(parts({ trigger: 'breakout', direction: 'short', bar: candle(10, 4.6, 1) }), 'taker')).toBe(0)
  })
  it('coverage incomplete or unknown -> null', () => {
    expect(pts(parts({ trigger: 'breakout', bar: candle(10, 8, 0) }), 'taker')).toBeNull()
    expect(pts(parts({ trigger: 'breakout', bar: candle(10, 8, null) }), 'taker')).toBeNull()
    expect(pts(parts({ trigger: 'breakout', bar: candle(10, null, 1) }), 'taker')).toBeNull()
  })
  it('volume 0 -> null', () => {
    expect(pts(parts({ trigger: 'breakout', bar: candle(0, 0, 1) }), 'taker')).toBeNull()
  })
})

describe('macro', () => {
  it('always null in this phase', () => {
    expect(pts(parts(), 'macro')).toBeNull()
  })
})

describe('totalScore', () => {
  it('skips null components', () => {
    expect(totalScore([{ key: 'a', points: 30 }, { key: 'b', points: null }, { key: 'c', points: 8 }, { key: 'd', points: 0 }])).toBe(38)
  })
  it('example: CRT + 2 families + weekly + 4h + liquidation = 63', () => {
    const db = openDb(':memory:')
    liq(db, { liqSide: 'long', notionalUsd: 1_500_000 })
    const ps = parts({ db, trigger: 'crt', tf: '4h', direction: 'long', zone: zoneOf('daily', 'weekly') })
    // oi / funding / macro: no data -> null; volume 0
    expect(pts(ps, 'oi')).toBeNull()
    expect(pts(ps, 'funding')).toBeNull()
    expect(pts(ps, 'volume')).toBe(0)
    expect(totalScore(ps)).toBe(30 + 8 + 10 + 5 + 10)
    expect(totalScore(ps)).toBe(63)
  })
})
