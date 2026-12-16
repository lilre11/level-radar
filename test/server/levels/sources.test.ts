import { describe, it, expect } from 'vitest'
import { computeStaticLevels } from '../../../src/server/levels/sources.ts'
import type { Ohlc } from '../../../src/shared/types.ts'
import { DAY } from '../../../src/shared/time.ts'

// A known OHLC derived from the start of each period: o = from/DAY, h = o+10, l = o-10
const q = (from: number, to: number): Ohlc | null => {
  const o = from / DAY
  return { o, h: o + 10, l: o - 10, c: o, volCoin: to - from }
}
const byKind = (ls: ReturnType<typeof computeStaticLevels>) => Object.fromEntries(ls.map(l => [l.kind, l]))

describe('computeStaticLevels', () => {
  it("Thursday: PDH is the previous day's high, id is the previous day's start", () => {
    const now = Date.UTC(2026, 11, 3, 10)
    const k = byKind(computeStaticLevels('BTC-USDT-SWAP', now, q))
    const prev = Date.UTC(2026, 11, 2)
    expect(k.PDH!.price).toBe(prev / DAY + 10)
    expect(k.PDH!.id).toBe('PDH:' + prev)
    expect(k.PDL!.price).toBe(prev / DAY - 10)
    expect(k.DO!.price).toBe(Date.UTC(2026, 11, 3) / DAY)
    expect(k.DO!.id).toBe('DO:' + Date.UTC(2026, 11, 3))
    expect(k.PDH).toMatchObject({ symbol: 'BTC-USDT-SWAP', family: 'daily', label: 'PDH' })
    expect(k.PWH).toMatchObject({ family: 'weekly', id: 'PWH:' + Date.UTC(2026, 10, 23) })
    expect(k.WO).toMatchObject({ family: 'weekly', label: 'WO', id: 'WO:' + Date.UTC(2026, 10, 30) })
    expect(k.MONH).toMatchObject({ family: 'weekly', label: 'Mon H', id: 'MONH:' + Date.UTC(2026, 10, 30) })
    expect(k.MONL).toMatchObject({ label: 'Mon L' })
    expect(k.PMH).toMatchObject({ family: 'monthly', label: 'PMH', id: 'PMH:' + Date.UTC(2026, 10, 1) })
    expect(k.PML).toBeDefined()
    expect(k.MO).toMatchObject({ family: 'monthly', id: 'MO:' + Date.UTC(2026, 11, 1) })
    expect(k.YO).toMatchObject({ family: 'monthly', label: 'YO', id: 'YO:' + Date.UTC(2026, 0, 1) })
  })

  it('Monday 10:00: no Monday range; Tuesday 00:00: 30 November H/L', () => {
    const mon = byKind(computeStaticLevels('X', Date.UTC(2026, 10, 30, 10), q))
    expect(mon.MONH).toBeUndefined()
    expect(mon.MONL).toBeUndefined()
    const tue = byKind(computeStaticLevels('X', Date.UTC(2026, 11, 1), q))
    const m = Date.UTC(2026, 10, 30)
    expect(tue.MONH!.price).toBe(m / DAY + 10)
    expect(tue.MONL!.price).toBe(m / DAY - 10)
  })

  it("year start: YO is that day's first open, PMH is the December 2026 high", () => {
    const k = byKind(computeStaticLevels('X', Date.UTC(2027, 0, 1, 0, 5), q))
    expect(k.YO!.price).toBe(Date.UTC(2027, 0, 1) / DAY)
    expect(k.PMH!.price).toBe(Date.UTC(2026, 11, 1) / DAY + 10)
    expect(k.PMH!.id).toBe('PMH:' + Date.UTC(2026, 11, 1))
  })

  it('q is null everywhere → []', () => {
    expect(computeStaticLevels('X', Date.UTC(2026, 11, 3, 10), () => null)).toEqual([])
  })

  it('if only one period is null, only those derived from it are skipped', () => {
    const prevDay = Date.UTC(2026, 11, 2)
    const k = byKind(computeStaticLevels('X', Date.UTC(2026, 11, 3, 10), (f, t) => (f === prevDay ? null : q(f, t))))
    expect(k.PDH).toBeUndefined()
    expect(k.PDL).toBeUndefined()
    expect(k.DO).toBeDefined()
    expect(k.PWH).toBeDefined()
  })
})
