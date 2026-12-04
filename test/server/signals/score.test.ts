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
  it('tek aile: 0', () => expect(pts(parts({ zone: zoneOf('daily', 'daily') }), 'families')).toBe(0))
  it('iki aile: +8', () => expect(pts(parts({ zone: zoneOf('daily', 'vwap') }), 'families')).toBe(8))
  it('beş aile: en çok +24', () => {
    expect(pts(parts({ zone: zoneOf('daily', 'weekly', 'monthly', 'npoc', 'vwap') }), 'families')).toBe(24)
  })
})

describe('htf', () => {
  it('haftalık aile varsa +10', () => expect(pts(parts({ zone: zoneOf('daily', 'weekly') }), 'htf')).toBe(10))
  it('aylık aile varsa +10', () => expect(pts(parts({ zone: zoneOf('monthly') }), 'htf')).toBe(10))
  it('yalnızca günlük: 0', () => expect(pts(parts({ zone: zoneOf('daily', 'npoc') }), 'htf')).toBe(0))
})

describe('tf4h', () => {
  it('4h: +5', () => expect(pts(parts({ tf: '4h' }), 'tf4h')).toBe(5))
  it('1h: 0', () => expect(pts(parts({ tf: '1h' }), 'tf4h')).toBe(0))
})

describe('liq (OKX, son 60 dk, late=0)', () => {
  it('tepki + LONG: long likidasyon >= 1 M$ -> +10', () => {
    const db = openDb(':memory:')
    liq(db, { liqSide: 'long', notionalUsd: 600_000 })
    liq(db, { liqSide: 'long', notionalUsd: 400_000, ts: closeTs - 50 * MIN, qtyCoin: 4 })
    expect(pts(parts({ db }), 'liq')).toBe(10)
  })
  it('1 M$ altı: 0', () => {
    const db = openDb(':memory:')
    liq(db, { notionalUsd: 999_999 })
    expect(pts(parts({ db }), 'liq')).toBe(0)
  })
  it('geç gelen (late) likidasyon sayılmaz', () => {
    const db = openDb(':memory:')
    liq(db, { late: true, notionalUsd: 5_000_000 })
    expect(pts(parts({ db }), 'liq')).toBe(0)
  })
  it('60 dk dışındaki ve yanlış taraftaki likidasyon sayılmaz', () => {
    const db = openDb(':memory:')
    liq(db, { ts: closeTs - 61 * MIN, notionalUsd: 5_000_000 })
    liq(db, { liqSide: 'short', notionalUsd: 5_000_000, qtyCoin: 11 })
    expect(pts(parts({ db }), 'liq')).toBe(0)
  })
  it('başka sembol / Bybit sayılmaz', () => {
    const db = openDb(':memory:')
    liq(db, { symbol: 'ETH-USDT-SWAP', notionalUsd: 5_000_000 })
    liq(db, { venue: 'bybit', notionalUsd: 5_000_000, qtyCoin: 11 })
    expect(pts(parts({ db }), 'liq')).toBe(0)
  })
  it('CRT + SHORT: short likidasyon aranır', () => {
    const db = openDb(':memory:')
    liq(db, { liqSide: 'short', notionalUsd: 2_000_000 })
    expect(pts(parts({ db, trigger: 'crt', direction: 'short' }), 'liq')).toBe(10)
  })
  it('kırılımda taraf tersine döner: LONG -> short likidasyon', () => {
    const db = openDb(':memory:')
    liq(db, { liqSide: 'short', notionalUsd: 2_000_000 })
    expect(pts(parts({ db, trigger: 'breakout', direction: 'long' }), 'liq')).toBe(10)
    const db2 = openDb(':memory:')
    liq(db2, { liqSide: 'long', notionalUsd: 2_000_000 })
    expect(pts(parts({ db: db2, trigger: 'breakout', direction: 'long' }), 'liq')).toBe(0)
  })
  it('pencereyi kesen okx:liquidations boşluğu -> null', () => {
    const db = openDb(':memory:')
    liq(db, { notionalUsd: 5_000_000 })
    addGap(db, { stream: 'okx:liquidations', fromTs: closeTs - 70 * MIN, toTs: closeTs - 59 * MIN, reason: 'outage' })
    expect(pts(parts({ db }), 'liq')).toBeNull()
  })
  it('pencereyi kesmeyen ya da başka akımın boşluğu null yapmaz', () => {
    const db = openDb(':memory:')
    addGap(db, { stream: 'okx:liquidations', fromTs: closeTs - 120 * MIN, toTs: closeTs - 60 * MIN, reason: 'outage' })
    addGap(db, { stream: 'okx:oi-1m', fromTs: closeTs - 30 * MIN, toTs: closeTs - 20 * MIN, reason: 'outage' })
    expect(pts(parts({ db }), 'liq')).toBe(0)
  })
})

describe('oi (30 dk coin OI değişimi, 1m kayıtlar)', () => {
  const seed = (db: DatabaseSync, startOi: number, endOi: number): void => {
    insertOi(db, { symbol: SYM, ts: closeTs - 30 * MIN, period: '1m', oiCoin: startOi })
    insertOi(db, { symbol: SYM, ts: closeTs - 15 * MIN, period: '1m', oiCoin: (startOi + endOi) / 2 })
    insertOi(db, { symbol: SYM, ts: closeTs - 1 * MIN, period: '1m', oiCoin: endOi })
  }
  it('tepkide %1 düşüş -> +10', () => {
    const db = openDb(':memory:'); seed(db, 10000, 9900)
    expect(pts(parts({ db }), 'oi')).toBe(10)
  })
  it('tepkide artış -> 0', () => {
    const db = openDb(':memory:'); seed(db, 10000, 10100)
    expect(pts(parts({ db }), 'oi')).toBe(0)
  })
  it('tepkide %0,4 düşüş (eşik altı) -> 0', () => {
    const db = openDb(':memory:'); seed(db, 10000, 9960)
    expect(pts(parts({ db }), 'oi')).toBe(0)
  })
  it('kırılımda %1 artış -> +10; düşüş -> 0', () => {
    const db = openDb(':memory:'); seed(db, 10000, 10100)
    expect(pts(parts({ db, trigger: 'breakout' }), 'oi')).toBe(10)
    const db2 = openDb(':memory:'); seed(db2, 10000, 9900)
    expect(pts(parts({ db: db2, trigger: 'breakout' }), 'oi')).toBe(0)
  })
  it('OI kaydı yok -> null', () => {
    expect(pts(parts(), 'oi')).toBeNull()
  })
  it('30 dk önceki örnek yok (yalnızca son dakikalar) -> null', () => {
    const db = openDb(':memory:')
    insertOi(db, { symbol: SYM, ts: closeTs - 5 * MIN, period: '1m', oiCoin: 10000 })
    insertOi(db, { symbol: SYM, ts: closeTs - 1 * MIN, period: '1m', oiCoin: 9000 })
    expect(pts(parts({ db }), 'oi')).toBeNull()
  })
  it('son örnek bayat (>3 dk) -> null', () => {
    const db = openDb(':memory:')
    insertOi(db, { symbol: SYM, ts: closeTs - 30 * MIN, period: '1m', oiCoin: 10000 })
    insertOi(db, { symbol: SYM, ts: closeTs - 10 * MIN, period: '1m', oiCoin: 9000 })
    expect(pts(parts({ db }), 'oi')).toBeNull()
  })
})

describe('funding (8 saate normalize tahmini oran)', () => {
  const fund = (db: DatabaseSync, rate: number, intervalH = 8, ts = closeTs - 2 * MIN): void =>
    insertFunding(db, { symbol: SYM, ts, kind: 'predicted', rate, premium: null, intervalH, fundingTime: closeTs + 3 * 3.6e6 })
  it('LONG, r8 <= -0,0002 -> +10', () => {
    const db = openDb(':memory:'); fund(db, -0.0003)
    expect(pts(parts({ db, direction: 'long' }), 'funding')).toBe(10)
  })
  it('LONG, r8 -0,0001 -> 0', () => {
    const db = openDb(':memory:'); fund(db, -0.0001)
    expect(pts(parts({ db, direction: 'long' }), 'funding')).toBe(0)
  })
  it('SHORT, r8 >= 0,0005 -> +10; 0,0004 -> 0', () => {
    const db = openDb(':memory:'); fund(db, 0.0006)
    expect(pts(parts({ db, direction: 'short' }), 'funding')).toBe(10)
    const db2 = openDb(':memory:'); fund(db2, 0.0004)
    expect(pts(parts({ db: db2, direction: 'short' }), 'funding')).toBe(0)
  })
  it('yön uyuşmazlığı -> 0', () => {
    const db = openDb(':memory:'); fund(db, 0.0006)
    expect(pts(parts({ db, direction: 'long' }), 'funding')).toBe(0)
  })
  it('1 saatlik aralık: oran 8 ile çarpılarak normalize edilir', () => {
    const db = openDb(':memory:'); fund(db, 0.0001, 1) // r8 = 0.0008
    expect(pts(parts({ db, direction: 'short' }), 'funding')).toBe(10)
  })
  it('4 saatlik aralık: oran 2 ile çarpılır', () => {
    const db = openDb(':memory:'); fund(db, -0.00015, 4) // r8 = -0.0003
    expect(pts(parts({ db, direction: 'long' }), 'funding')).toBe(10)
  })
  it('son 10 dk\'da örnek yok -> null', () => {
    expect(pts(parts(), 'funding')).toBeNull()
    const db = openDb(':memory:'); fund(db, -0.001, 8, closeTs - 11 * MIN)
    expect(pts(parts({ db }), 'funding')).toBeNull()
  })
  it('son örnek kullanılır', () => {
    const db = openDb(':memory:'); fund(db, -0.001, 8, closeTs - 8 * MIN); fund(db, 0, 8, closeTs - 1 * MIN)
    expect(pts(parts({ db, direction: 'long' }), 'funding')).toBe(0)
  })
})

describe('volume', () => {
  it('>= 2x ortalama -> +5', () => expect(pts(parts({ bar: candle(20) }), 'volume')).toBe(5))
  it('2x altı -> 0', () => expect(pts(parts({ bar: candle(19.9) }), 'volume')).toBe(0))
  it('20 mumdan az -> null', () => expect(pts(parts({ prevBars: prev20().slice(0, 19) }), 'volume')).toBeNull())
  it('yalnızca son 20 mum ortalamaya girer', () => {
    const prev = [candle(1000), ...prev20(10)]
    expect(pts(parts({ bar: candle(20), prevBars: prev }), 'volume')).toBe(5)
  })
})

describe('taker', () => {
  it('tepki/CRT: bileşen yok', () => {
    expect(pts(parts({ trigger: 'reaction' }), 'taker')).toBeUndefined()
    expect(pts(parts({ trigger: 'crt' }), 'taker')).toBeUndefined()
  })
  it('kırılım LONG, alıcı payı >= 0,55 ve kapsam tam -> +5', () => {
    expect(pts(parts({ trigger: 'breakout', direction: 'long', bar: candle(10, 5.5, 1) }), 'taker')).toBe(5)
    expect(pts(parts({ trigger: 'breakout', direction: 'long', bar: candle(10, 5.4, 1) }), 'taker')).toBe(0)
  })
  it('kırılım SHORT, alıcı payı <= 0,45 -> +5', () => {
    expect(pts(parts({ trigger: 'breakout', direction: 'short', bar: candle(10, 4.5, 1) }), 'taker')).toBe(5)
    expect(pts(parts({ trigger: 'breakout', direction: 'short', bar: candle(10, 4.6, 1) }), 'taker')).toBe(0)
  })
  it('kapsam eksik ya da bilinmiyor -> null', () => {
    expect(pts(parts({ trigger: 'breakout', bar: candle(10, 8, 0) }), 'taker')).toBeNull()
    expect(pts(parts({ trigger: 'breakout', bar: candle(10, 8, null) }), 'taker')).toBeNull()
    expect(pts(parts({ trigger: 'breakout', bar: candle(10, null, 1) }), 'taker')).toBeNull()
  })
  it('hacim 0 -> null', () => {
    expect(pts(parts({ trigger: 'breakout', bar: candle(0, 0, 1) }), 'taker')).toBeNull()
  })
})

describe('macro', () => {
  it('bu aşamada her zaman null', () => {
    expect(pts(parts(), 'macro')).toBeNull()
  })
})

describe('totalScore', () => {
  it('null bileşenleri atlar', () => {
    expect(totalScore([{ key: 'a', points: 30 }, { key: 'b', points: null }, { key: 'c', points: 8 }, { key: 'd', points: 0 }])).toBe(38)
  })
  it('örnek: CRT + 2 aile + haftalık + 4h + likidasyon = 63', () => {
    const db = openDb(':memory:')
    liq(db, { liqSide: 'long', notionalUsd: 1_500_000 })
    const ps = parts({ db, trigger: 'crt', tf: '4h', direction: 'long', zone: zoneOf('daily', 'weekly') })
    // oi / funding / macro: veri yok -> null; volume 0
    expect(pts(ps, 'oi')).toBeNull()
    expect(pts(ps, 'funding')).toBeNull()
    expect(pts(ps, 'volume')).toBe(0)
    expect(totalScore(ps)).toBe(30 + 8 + 10 + 5 + 10)
    expect(totalScore(ps)).toBe(63)
  })
})
