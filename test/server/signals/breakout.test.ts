import { describe, it, expect } from 'vitest'
import { breakoutStep } from '../../../src/server/signals/breakout.ts'
import type { BreakoutBook } from '../../../src/server/signals/breakout.ts'
import type { TriggerHit } from '../../../src/server/signals/triggers.ts'
import type { Candle, Zone } from '../../../src/shared/types.ts'

const bar = (o: number, h: number, l: number, c: number): Candle => ({ ts: 0, o, h, l, c, volCoin: 1, volQuote: 1, takerBuyCoin: null, takerCoverage: null })
const zone = (low: number, high: number, ids: string[] = ['A']): Zone => ({
  low, high, mid: (low + high) / 2, score: 1,
  members: ids.map(id => ({ id, symbol: 'BTC-USDT-SWAP', kind: 'PDH' as const, family: 'daily' as const, price: low, label: id })),
})
const TOL = 1
const Z = zone(100, 102)
const EMPTY: BreakoutBook = { setups: [], barIdx: 0 }

/** Processes the candles in order; returns the hits of every step. */
function run(bars: Candle[], zones: Zone[] | ((i: number) => Zone[]) = [Z], book: BreakoutBook = EMPTY) {
  const hits: TriggerHit[][] = []
  for (let i = 0; i < bars.length; i++) {
    const r = breakoutStep(book, bars[i]!, typeof zones === 'function' ? zones(i) : zones, TOL)
    book = r.book
    hits.push(r.hits)
  }
  return { book, hits }
}
/** A candle above the zone, far from a retest (l > high + tol), closing on the breakout side. */
const away = () => bar(105, 106, 104, 105)
/** Retest candle: the wick reaches Z.high + tol and it closes above. */
const retest = () => bar(104, 104.5, 102.5, 103.5)

describe('breakoutStep (spec 10.2c) - long', () => {
  it('a close below Z.high x 1.001 is not a breakout; exactly at the boundary it counts', () => {
    expect(run([bar(101, 103, 100.5, 102.1)]).book.setups).toEqual([])
    const r = run([bar(101, 103, 100.5, 102.2)])
    expect(r.book.setups).toHaveLength(1)
    expect(r.book.setups[0]).toMatchObject({ key: 'A', direction: 'long', low: 100, high: 102, breakIdx: 0 })
    expect(r.book.setups[0]!.members.map(m => m.id)).toEqual(['A'])
    expect(r.book.barIdx).toBe(1)
    expect(run([bar(101, 103, 100.5, 102 * 1.001)]).book.setups).toHaveLength(1)
  })

  it('the key is built from the member IDs (sorted)', () => {
    const z = zone(100, 102, ['B', 'A'])
    const r = run([bar(101, 104, 100.5, 103)], [z])
    expect(r.book.setups[0]!.key).toBe('A|B')
    expect(r.book.setups[0]!.members.map(m => m.id).sort()).toEqual(['A', 'B'])
  })

  it('retest on the 3rd candle -> signal (slBase = min(Z.low, bar.l)), then the setup closes', () => {
    const { book, hits } = run([bar(101, 104, 100.5, 103), away(), away(), retest(), retest()])
    expect(hits[0]).toEqual([])
    expect(hits[1]).toEqual([])
    expect(hits[2]).toEqual([])
    expect(hits[3]).toHaveLength(1)
    expect(hits[3]![0]).toMatchObject({ trigger: 'breakout', direction: 'long', entry: 103.5, slBase: 100, zone: { low: 100, high: 102 } })
    expect(hits[4]).toEqual([]) // no second signal from the same setup
    expect(book.setups).toEqual([])
  })

  it('slBase: the wick tip if the retest wick goes below Z.low', () => {
    const deep = bar(104, 104, 99, 103) // l <= 102 + tol, c > 102
    const { hits } = run([bar(101, 104, 100.5, 103), away(), away(), deep])
    expect(hits[3]![0]!.slBase).toBe(99)
  })

  it('a retest on the 1st and 2nd candles gives no signal (acceptance window)', () => {
    const { hits, book } = run([bar(101, 104, 100.5, 103), retest(), retest()])
    expect(hits.flat()).toEqual([])
    expect(book.setups).toHaveLength(1)
  })

  it('a return on the 2nd candle (close <= Z.high) cancels the setup', () => {
    const back = bar(103, 103.5, 101, 101.9)
    const { hits, book } = run([bar(101, 104, 100.5, 103), away(), back, retest(), retest()])
    expect(hits.flat()).toEqual([])
    expect(book.setups).toEqual([])
  })

  it('any close back inside after acceptance cancels the setup', () => {
    const back = bar(103, 103.5, 100.5, 101.5)
    const { hits, book } = run([bar(101, 104, 100.5, 103), away(), away(), back, retest()])
    expect(hits.flat()).toEqual([])
    expect(book.setups).toEqual([])
  })

  it('the 14th candle still counts as a retest, the 15th drops', () => {
    const lead = [bar(101, 104, 100.5, 103), ...Array.from({ length: 12 }, away)] // breakout + k=1..12
    const ok = run([...lead, retest()]) // k = 13
    expect(ok.hits[13]).toHaveLength(1)
    const k14 = run([...lead, away(), retest()]) // k = 14
    expect(k14.hits[14]).toHaveLength(1)
    const k15 = run([...lead, away(), away(), retest()]) // k = 15
    expect(k15.hits.flat()).toEqual([])
    expect(k15.book.setups).toEqual([])
  })

  it('the setup drops at the 15th candle even without a retest', () => {
    const { book } = run([bar(101, 104, 100.5, 103), ...Array.from({ length: 15 }, away)])
    expect(book.setups).toEqual([])
  })

  it('while a setup is open, a second setup with the same key is not opened', () => {
    const { book } = run([bar(101, 104, 100.5, 103), bar(103, 106, 103, 105), bar(105, 108, 105, 107)])
    expect(book.setups).toHaveLength(1)
    expect(book.setups[0]!.breakIdx).toBe(0)
  })

  it('the level price is frozen at the breakout candle: even if the zone changes later, the retest is judged against the frozen edge', () => {
    const moved = zone(110, 112)
    const { hits } = run([bar(101, 104, 100.5, 103), away(), away(), retest()], i => (i === 0 ? [Z] : [moved]))
    expect(hits[3]).toHaveLength(1)
    expect(hits[3]![0]!.zone).toMatchObject({ low: 100, high: 102 })
  })

  it('members are frozen at the breakout candle: even if the zone dissolves later, the retest carries the same members and score', () => {
    const z = { ...zone(100, 102, ['PDH:1', 'PWH:1']), score: 2 }
    z.members[1] = { ...z.members[1]!, kind: 'PWH', family: 'weekly' }
    const { hits } = run([bar(101, 104, 100.5, 103), away(), away(), retest()], i => (i === 0 ? [z] : [zone(100, 102, ['PDH:2'])]))
    expect(hits[3]).toHaveLength(1)
    expect(hits[3]![0]!.zone.members.map(m => m.id)).toEqual(['PDH:1', 'PWH:1'])
    expect(hits[3]![0]!.zone.score).toBe(2)
  })

  it('no signal if the retest wick does not reach Z.high + tolTf', () => {
    const shy = bar(105, 106, 103.5, 105) // l > 103
    const { hits, book } = run([bar(101, 104, 100.5, 103), away(), away(), shy])
    expect(hits.flat()).toEqual([])
    expect(book.setups).toHaveLength(1)
  })

  it('for a retest the close must be on the breakout side (c > Z.high)', () => {
    const touch = bar(104, 104, 102.5, 102) // c == Z.high -> closed back inside
    const { hits, book } = run([bar(101, 104, 100.5, 103), away(), away(), touch])
    expect(hits.flat()).toEqual([])
    expect(book.setups).toEqual([])
  })
})

describe('breakoutStep - the condition of crossing the threshold on this candle', () => {
  it('candles far below / above the zone (the zone was never crossed) do not open a setup', () => {
    expect(run([bar(90, 91, 89, 90)]).book.setups).toEqual([]) // zone above: c <= low x 0.999 but not a breakout from below
    expect(run([bar(110, 111, 109, 110)]).book.setups).toEqual([]) // zone below
  })

  it('a candle that opens already beyond the threshold is not a breakout', () => {
    expect(run([bar(102.5, 104, 102.3, 103)]).book.setups).toEqual([])
    expect(run([bar(99.5, 99.6, 98, 99)]).book.setups).toEqual([])
  })
})

describe('breakoutStep (spec 10.2c) - short (mirror)', () => {
  const brk = () => bar(101, 101, 98, 99) // c <= 100 x 0.999 = 99.9
  const awayDn = () => bar(96, 97, 95, 96)
  const retestDn = () => bar(96, 99.5, 95.5, 97) // h >= 100 - 1, c < 100

  it('a close within 0.1 % is not a breakout', () => {
    expect(run([bar(101, 101, 99.5, 99.95)]).book.setups).toEqual([])
    const r = run([brk()])
    expect(r.book.setups[0]).toMatchObject({ direction: 'short', low: 100, high: 102, breakIdx: 0 })
  })

  it('retest on the 3rd candle -> short signal, slBase = max(Z.high, bar.h)', () => {
    const { hits, book } = run([brk(), awayDn(), awayDn(), retestDn()])
    expect(hits[3]).toHaveLength(1)
    expect(hits[3]![0]).toMatchObject({ trigger: 'breakout', direction: 'short', entry: 97, slBase: 102 })
    expect(book.setups).toEqual([])
  })

  it('slBase is the wick tip if the retest wick goes above Z.high', () => {
    const { hits } = run([brk(), awayDn(), awayDn(), bar(96, 103, 95.5, 97)])
    expect(hits[3]![0]!.slBase).toBe(103)
  })

  it('a return on the 2nd candle (close >= Z.low) cancels it', () => {
    const back = bar(98, 101, 97.5, 100.5)
    const { hits, book } = run([brk(), awayDn(), back, retestDn()])
    expect(hits.flat()).toEqual([])
    expect(book.setups).toEqual([])
  })

  it('drops at the 15th candle', () => {
    const { hits, book } = run([brk(), ...Array.from({ length: 13 }, awayDn), awayDn(), retestDn()])
    expect(hits.flat()).toEqual([])
    expect(book.setups).toEqual([])
  })
})
