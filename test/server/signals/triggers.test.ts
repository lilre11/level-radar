import { describe, it, expect } from 'vitest'
import { detectReaction, crtStep, crtHit } from '../../../src/server/signals/triggers.ts'
import type { CrtState } from '../../../src/server/signals/triggers.ts'
import type { Candle, Zone } from '../../../src/shared/types.ts'

const bar = (o: number, h: number, l: number, c: number): Candle => ({ ts: 0, o, h, l, c, volCoin: 1, volQuote: 1, takerBuyCoin: null, takerCoverage: null })
const zone = (low: number, high: number, id = `L${low}`): Zone => ({
  low, high, mid: (low + high) / 2, score: 1,
  members: [{ id, symbol: 'BTC-USDT-SWAP', kind: 'PDH', family: 'daily', price: low, label: id }],
})

describe('detectReaction (spec 10.2a)', () => {
  const res = zone(100, 102)

  it('resistance: short if it opens below, wicks into the zone and closes below it', () => {
    const hits = detectReaction(bar(98, 101, 97, 99), [res], 1)
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ trigger: 'reaction', direction: 'short', entry: 99, slBase: 101, zone: res })
  })

  it('does not trigger if the candle did not open below the zone', () => {
    expect(detectReaction(bar(101, 101.5, 97, 99), [res], 1)).toEqual([])
  })

  it('does not trigger if the wick did not reach Z.low', () => {
    expect(detectReaction(bar(98, 99.9, 97, 99), [res], 1)).toEqual([])
  })

  it('does not trigger if the wick exceeds Z.high + tolTf; triggers exactly at the boundary', () => {
    expect(detectReaction(bar(98, 103.5, 97, 99), [res], 1)).toEqual([])
    expect(detectReaction(bar(98, 103, 97, 99), [res], 1)).toHaveLength(1)
  })

  it('does not trigger if the close is not below Z.low', () => {
    expect(detectReaction(bar(98, 101, 97, 100.5), [res], 1)).toEqual([])
    expect(detectReaction(bar(98, 101, 97, 100), [res], 1)).toEqual([])
  })

  it('support: long if it opens above, wicks into the zone and closes above it', () => {
    const hits = detectReaction(bar(104, 105, 101.5, 103), [res], 1)
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ trigger: 'reaction', direction: 'long', entry: 103, slBase: 101.5 })
  })

  it('support: does not trigger if the wick goes below Z.low - tolTf or the candle opens inside', () => {
    expect(detectReaction(bar(104, 105, 98.5, 103), [res], 1)).toEqual([])
    expect(detectReaction(bar(101.5, 105, 101, 103), [res], 1)).toEqual([])
    expect(detectReaction(bar(104, 105, 99, 103), [res], 1)).toHaveLength(1)
  })

  it('of two eligible zones the one nearer the wick tip is chosen, the other goes into note (B is nearer)', () => {
    const a = zone(100, 101, 'A')
    const b = zone(101.5, 102.5, 'B')
    const hits = detectReaction(bar(98, 101.6, 97, 99), [a, b], 1)
    expect(hits).toHaveLength(1)
    expect(hits[0]!.zone).toBe(b)
    expect(hits[0]!.note).toContain('100')
  })

  it('of two eligible zones the one nearer the wick tip is chosen (A is nearer)', () => {
    const a = zone(100, 102, 'A')
    const b = zone(99, 99.5, 'B')
    const hits = detectReaction(bar(98, 101.9, 97, 98.5), [b, a], 3)
    expect(hits).toHaveLength(1)
    expect(hits[0]!.zone).toBe(a)
    expect(hits[0]!.note).toContain('99')
  })

  it('no note if there is a single eligible zone', () => {
    expect(detectReaction(bar(98, 101, 97, 99), [res], 1)[0]!.note).toBeUndefined()
  })
})

describe('crtStep (spec 10.2b)', () => {
  const m = bar(100, 110, 90, 105)

  it('the first candle becomes the mother, no signal', () => {
    const r = crtStep({ mother: null }, m)
    expect(r.sweep).toBeNull()
    expect(r.state.mother).toBe(m)
  })

  it('short sweep: against the previous mother; the sweep candle becomes the new mother', () => {
    const b = bar(105, 112, 95, 108)
    const r = crtStep({ mother: m }, b)
    expect(r.sweep).toEqual({ direction: 'short', mother: m, bothEnds: false })
    expect(r.state.mother).toBe(b)
  })

  it('long sweep', () => {
    const b = bar(95, 105, 88, 95)
    const r = crtStep({ mother: m }, b)
    expect(r.sweep).toEqual({ direction: 'long', mother: m, bothEnds: false })
    expect(r.state.mother).toBe(b)
  })

  it('bothEnds if both extremes are swept at once', () => {
    const r = crtStep({ mother: m }, bar(100, 112, 88, 100))
    expect(r.sweep?.bothEnds).toBe(true)
    expect(r.sweep?.mother).toBe(m)
  })

  it('an inside candle does not change the mother and produces no sweep', () => {
    const r = crtStep({ mother: m }, bar(100, 108, 92, 100))
    expect(r.sweep).toBeNull()
    expect(r.state.mother).toBe(m)
  })

  it('if the close is outside the mother\'s range there is no sweep but the mother is updated', () => {
    const b = bar(105, 112, 100, 111)
    const r = crtStep({ mother: m }, b)
    expect(r.sweep).toBeNull()
    expect(r.state.mother).toBe(b)
  })

  it('a high exactly equal to the mother\'s high counts as a sweep (boundary included)', () => {
    const r = crtStep({ mother: m }, bar(105, 110, 95, 108))
    expect(r.sweep?.direction).toBe('short')
  })

  it('does not mutate the input state', () => {
    const s: CrtState = { mother: m }
    crtStep(s, bar(105, 112, 95, 108))
    expect(s.mother).toBe(m)
  })
})

describe('crtHit (spec 10.2b)', () => {
  const m = bar(100, 110, 90, 105)

  it('short: the swept extreme is inside the zone; tp1 is the mother 50%, tp2 the opposite extreme', () => {
    const b = bar(105, 112, 95, 108)
    const { sweep } = crtStep({ mother: m }, b)
    const z = zone(109.5, 111)
    const hit = crtHit(sweep!, b, [z], 1)
    expect(hit).not.toBeNull()
    expect(hit).toMatchObject({ trigger: 'crt', direction: 'short', entry: 108, slBase: 112, zone: z })
    expect(hit!.targetsOverride).toEqual({ tp1: 100, tp2: 90 })
  })

  it('long: tp1 50%, tp2 the upper extreme; slBase is the low of the sweep candle', () => {
    const b = bar(95, 105, 88, 95)
    const { sweep } = crtStep({ mother: m }, b)
    const z = zone(89, 90.5)
    const hit = crtHit(sweep!, b, [z], 1)
    expect(hit).toMatchObject({ trigger: 'crt', direction: 'long', entry: 95, slBase: 88 })
    expect(hit!.targetsOverride).toEqual({ tp1: 100, tp2: 110 })
  })

  it('valid if the zone edge is within tolTf (boundary included), null if farther', () => {
    const b = bar(105, 112, 95, 108)
    const { sweep } = crtStep({ mother: m }, b)
    expect(crtHit(sweep!, b, [zone(111.5, 112)], 2)).not.toBeNull()
    expect(crtHit(sweep!, b, [zone(112, 113)], 2)).not.toBeNull()
    expect(crtHit(sweep!, b, [zone(120, 121)], 2)).toBeNull()
    expect(crtHit(sweep!, b, [], 2)).toBeNull()
  })

  it('the nearest zone is chosen', () => {
    const b = bar(105, 112, 95, 108)
    const { sweep } = crtStep({ mother: m }, b)
    const far = zone(111, 111.5, 'far')
    const near = zone(109, 110.5, 'near')
    expect(crtHit(sweep!, b, [far, near], 2)!.zone).toBe(near)
  })

  it('if the entry is already past 50% the single target = the opposite extreme', () => {
    const b = bar(105, 112, 95, 98) // close 98 < mid 100
    const { sweep } = crtStep({ mother: m }, b)
    const hit = crtHit(sweep!, b, [zone(109.5, 111)], 1)
    expect(hit!.targetsOverride).toEqual({ tp1: 90, tp2: null })
  })

  it('long: if the entry is past 50% the single target is the upper extreme', () => {
    const b = bar(95, 105, 88, 102)
    const { sweep } = crtStep({ mother: m }, b)
    const hit = crtHit(sweep!, b, [zone(89, 90.5)], 1)
    expect(hit!.targetsOverride).toEqual({ tp1: 110, tp2: null })
  })

  it('null if bothEnds', () => {
    const b = bar(100, 112, 88, 100)
    const { sweep } = crtStep({ mother: m }, b)
    expect(crtHit(sweep!, b, [zone(109.5, 111)], 5)).toBeNull()
  })
})
