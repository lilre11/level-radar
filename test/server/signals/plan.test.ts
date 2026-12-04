import { describe, it, expect } from 'vitest'
import { selectTargets, applyStops, rMultiple, netR, resolveConflicts, primaryState, positionSize } from '../../../src/server/signals/plan.ts'
import type { TriggerHit } from '../../../src/server/signals/triggers.ts'
import type { Zone, InstrumentInfo } from '../../../src/shared/types.ts'

const zone = (low: number, high: number, id = `L${low}`): Zone => ({
  low, high, mid: (low + high) / 2, score: 1,
  members: [{ id, symbol: 'BTC-USDT-SWAP', kind: 'PDH', family: 'daily', price: low, label: id }],
})
const hit = (direction: 'long' | 'short', entry: number, z: Zone, extra: Partial<TriggerHit> = {}): TriggerHit =>
  ({ trigger: 'reaction', direction, zone: z, entry, slBase: direction === 'long' ? entry - 100 : entry + 100, ...extra })

describe('selectTargets (spec 10.3)', () => {
  it('long: yukarıdaki bölgelerin yakın kenarı (alt), en yakın TP1 sonraki TP2', () => {
    const tz = zone(990, 995, 'TRIG')
    const zs = [tz, zone(1100, 1110, 'B'), zone(1200, 1210, 'C'), zone(1300, 1310, 'D')]
    expect(selectTargets(hit('long', 1000, tz), zs, 5)).toEqual({ tp1: 1100, tp2: 1200 })
  })

  it('short: aşağıdaki bölgelerin yakın kenarı (üst)', () => {
    const tz = zone(1005, 1010, 'TRIG')
    const zs = [tz, zone(890, 900, 'B'), zone(800, 810, 'C'), zone(1100, 1110, 'UP')]
    expect(selectTargets(hit('short', 1000, tz), zs, 5)).toEqual({ tp1: 900, tp2: 810 })
  })

  it('tetik bölgesi üye kimliğiyle atlanır (nesne farklı olsa da)', () => {
    const tz = zone(1100, 1110, 'TRIG')
    const rebuilt = { ...zone(1099, 1111, 'TRIG') }
    const zs = [rebuilt, zone(1200, 1210, 'B')]
    expect(selectTargets(hit('long', 1000, tz), zs, 5)).toEqual({ tp1: 1200, tp2: null })
  })

  it('yakın kenarı girişe tolTf\'den yakın bölge atlanır; tam tolTf mesafesi dahil', () => {
    const tz = zone(900, 905, 'TRIG')
    const near = zone(1004, 1010, 'NEAR')
    const edge = zone(1005, 1010, 'EDGE')
    const far = zone(1200, 1210, 'FAR')
    expect(selectTargets(hit('long', 1000, tz), [near, edge, far], 5)).toEqual({ tp1: 1005, tp2: 1200 })
  })

  it('TP2 yoksa tp2 null', () => {
    const tz = zone(990, 995, 'TRIG')
    expect(selectTargets(hit('long', 1000, tz), [tz, zone(1100, 1110, 'B')], 5)).toEqual({ tp1: 1100, tp2: null })
  })

  it('hiç hedef yoksa null', () => {
    const tz = zone(990, 995, 'TRIG')
    expect(selectTargets(hit('long', 1000, tz), [tz, zone(800, 810, 'DOWN')], 5)).toBeNull()
  })

  it('targetsOverride varsa o kullanılır', () => {
    const tz = zone(990, 995, 'TRIG')
    const h = hit('long', 1000, tz, { targetsOverride: { tp1: 1050, tp2: null } })
    expect(selectTargets(h, [zone(1100, 1110, 'B')], 5)).toEqual({ tp1: 1050, tp2: null })
  })
})

describe('applyStops (spec 10.4)', () => {
  const z = zone(100, 102)
  it('long: SL = slBase - 0,25×ATR', () => {
    const r = applyStops(hit('long', 1000, z, { slBase: 980 }), 20)
    expect(r).toEqual({ sl: 975 })
  })

  it('short: SL = slBase + 0,25×ATR', () => {
    const r = applyStops(hit('short', 1000, z, { slBase: 1020 }), 20)
    expect(r).toEqual({ sl: 1025 })
  })

  it('mesafe 0,3×ATR\'den küçükse genişletilir', () => {
    // tamponlu SL 994,5 / 1005,5 (mesafe 5,5 < 0,3 × 20 = 6) -> 994 / 1006
    expect(applyStops(hit('long', 1000, z, { slBase: 999.5 }), 20)).toEqual({ sl: 994 })
    expect(applyStops(hit('short', 1000, z, { slBase: 1000.5 }), 20)).toEqual({ sl: 1006 })
  })

  it('slBase girişin yanlış tarafındaysa (mesafe yeterli olsa da) minimum mesafeyle yeniden kurulur', () => {
    expect(applyStops(hit('long', 1000, z, { slBase: 1020 }), 20)).toEqual({ sl: 994 })
    expect(applyStops(hit('short', 1000, z, { slBase: 980 }), 20)).toEqual({ sl: 1006 })
  })

  it('mesafe giriş fiyatının %3\'ünden büyükse sl_too_wide', () => {
    expect(applyStops(hit('long', 1000, z, { slBase: 960 }), 20)).toEqual({ reason: 'sl_too_wide' })
    expect(applyStops(hit('long', 1000, z, { slBase: 975 }), 20)).toEqual({ sl: 970 }) // tam %3 dahil
    expect(applyStops(hit('long', 1000, z, { slBase: 974 }), 20)).toEqual({ reason: 'sl_too_wide' })
  })
})

describe('rMultiple / netR', () => {
  it('long ve short', () => {
    expect(rMultiple('long', 100, 90, 120)).toBeCloseTo(2)
    expect(rMultiple('long', 100, 90, 95)).toBeCloseTo(-0.5)
    expect(rMultiple('short', 100, 110, 80)).toBeCloseTo(2)
    expect(rMultiple('short', 100, 110, 112)).toBeCloseTo(-1.2)
  })

  it('netR: giriş 100000, SL 99500, ücret %0,05 -> maliyet 0,2R (2 × 0,0005 × 100000 / 500)', () => {
    expect(netR(2, 100000, 99500, 0.05)).toBeCloseTo(1.8)
    expect(netR(-1, 100000, 99500, 0.05)).toBeCloseTo(-1.2)
  })

  it('netR: SL 99750 -> maliyet 0,4R', () => {
    expect(netR(2, 100000, 99750, 0.05)).toBeCloseTo(1.6)
  })
})

describe('resolveConflicts (spec 10.4)', () => {
  it('aynı yönde 15m + 4h -> 4h kalır, 15m superseded', () => {
    const r = resolveConflicts([
      { tf: '15m', trigger: 'reaction', direction: 'long' },
      { tf: '4h', trigger: 'reaction', direction: 'long' },
    ])
    expect(r).toEqual({ keep: [1], conflict: [], superseded: [0] })
  })

  it('aynı TF\'de CRT + tepki + kırılım -> CRT', () => {
    const r = resolveConflicts([
      { tf: '1h', trigger: 'reaction', direction: 'short' },
      { tf: '1h', trigger: 'crt', direction: 'short' },
      { tf: '1h', trigger: 'breakout', direction: 'short' },
    ])
    expect(r).toEqual({ keep: [1], conflict: [], superseded: [0, 2] })
  })

  it('TF, tetik türünden önce gelir', () => {
    const r = resolveConflicts([
      { tf: '1h', trigger: 'crt', direction: 'long' },
      { tf: '4h', trigger: 'reaction', direction: 'long' },
    ])
    expect(r).toEqual({ keep: [1], conflict: [], superseded: [0] })
  })

  it('tepki ve kırılım eşit: ilk aday kalır', () => {
    const r = resolveConflicts([
      { tf: '1h', trigger: 'breakout', direction: 'long' },
      { tf: '1h', trigger: 'reaction', direction: 'long' },
    ])
    expect(r).toEqual({ keep: [0], conflict: [], superseded: [1] })
  })

  it('long + short -> ikisi de conflict', () => {
    const r = resolveConflicts([
      { tf: '1h', trigger: 'reaction', direction: 'long' },
      { tf: '1h', trigger: 'reaction', direction: 'short' },
    ])
    expect(r).toEqual({ keep: [], conflict: [0, 1], superseded: [] })
  })

  it('zıt yönlerde yön başına tek aday: kaybedenler superseded, kazananlar conflict', () => {
    const r = resolveConflicts([
      { tf: '15m', trigger: 'reaction', direction: 'long' },
      { tf: '4h', trigger: 'reaction', direction: 'long' },
      { tf: '1h', trigger: 'crt', direction: 'short' },
    ])
    expect(r).toEqual({ keep: [], conflict: [1, 2], superseded: [0] })
  })

  it('boş girdi', () => {
    expect(resolveConflicts([])).toEqual({ keep: [], conflict: [], superseded: [] })
  })
})

describe('primaryState', () => {
  it('öncelik: data_gap > no_target > sl_too_wide > conflict > filtered > dedup > low_score', () => {
    expect(primaryState(['low_score', 'dedup', 'filtered', 'conflict', 'sl_too_wide', 'no_target', 'data_gap'])).toBe('data_gap')
    expect(primaryState(['low_score', 'dedup', 'filtered', 'conflict', 'sl_too_wide', 'no_target'])).toBe('no_target')
    expect(primaryState(['low_score', 'dedup', 'filtered', 'conflict', 'sl_too_wide'])).toBe('sl_too_wide')
    expect(primaryState(['low_score', 'dedup', 'filtered', 'conflict'])).toBe('conflict')
    expect(primaryState(['low_score', 'dedup', 'filtered'])).toBe('filtered')
    expect(primaryState(['low_score', 'dedup'])).toBe('dedup')
    expect(primaryState(['low_score'])).toBe('low_score')
  })

  it('boş liste null', () => {
    expect(primaryState([])).toBeNull()
  })
})

describe('positionSize (spec 10.6)', () => {
  const inst: InstrumentInfo = { instId: 'BTC-USDT-SWAP', ctVal: 0.01, tickSz: 0.1, lotSz: 0.01 }

  it('bakiye 10000, %1, giriş 94310, SL 93880 -> 23,25 kontrat', () => {
    const r = positionSize(94310, 93880, inst, { balance: 10000, riskPct: 1 })!
    expect(r.contracts).toBeCloseTo(23.25, 10)
    expect(r.coin).toBeCloseTo(0.2325, 10)
    expect(r.notional).toBeCloseTo(21927.075, 6)
    expect(r.minLeverage).toBeCloseTo(2.1927075, 6)
    expect(r.coin * 430).toBeLessThanOrEqual(100) // risk yukarı yuvarlanmaz
  })

  it('short için aynı büyüklük', () => {
    const r = positionSize(93880, 94310, inst, { balance: 10000, riskPct: 1 })!
    expect(r.contracts).toBeCloseTo(23.25, 10)
  })

  it('lotSz katına aşağı yuvarlar', () => {
    const r = positionSize(100, 90, { instId: 'X', ctVal: 1, tickSz: 0.1, lotSz: 1 }, { balance: 1000, riskPct: 1.55 })!
    expect(r.contracts).toBe(1) // 15,5 USDT risk / 10 = 1,55 -> 1
  })

  it('bakiye yoksa null', () => {
    expect(positionSize(94310, 93880, inst, { balance: null, riskPct: 1 })).toBeNull()
  })

  it('bakiye 0 ya da risk % 0 ise null', () => {
    expect(positionSize(94310, 93880, inst, { balance: 0, riskPct: 1 })).toBeNull()
    expect(positionSize(94310, 93880, inst, { balance: 10000, riskPct: 0 })).toBeNull()
  })

  it('kayan nokta: 0,3 / 0,1 = 2,9999999999999996 -> 3 lot', () => {
    // risk 0,3 USDT, mesafe 1, ctVal 1, lotSz 0,1
    const r = positionSize(11, 10, { instId: 'X', ctVal: 1, tickSz: 0.1, lotSz: 0.1 }, { balance: 30, riskPct: 1 })!
    expect(r.contracts).toBeCloseTo(0.3, 10)
    expect(r.notional).toBeCloseTo(3.3, 10)
  })

  it('entry === sl ise null', () => {
    expect(positionSize(94310, 94310, inst, { balance: 10000, riskPct: 1 })).toBeNull()
  })

  it('sonuç lotSz\'den küçükse null', () => {
    expect(positionSize(94310, 80000, inst, { balance: 10, riskPct: 1 })).toBeNull()
  })
})
