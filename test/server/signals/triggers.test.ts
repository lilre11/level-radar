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

  it('direnç: aşağıdan açılıp bölgeye fitil atıp altında kapanırsa short', () => {
    const hits = detectReaction(bar(98, 101, 97, 99), [res], 1)
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ trigger: 'reaction', direction: 'short', entry: 99, slBase: 101, zone: res })
  })

  it('mum bölgenin altından açılmadıysa tetiklenmez', () => {
    expect(detectReaction(bar(101, 101.5, 97, 99), [res], 1)).toEqual([])
  })

  it('fitil Z.low a ulaşmadıysa tetiklenmez', () => {
    expect(detectReaction(bar(98, 99.9, 97, 99), [res], 1)).toEqual([])
  })

  it('fitil Z.high + tolTf i aşarsa tetiklenmez; tam sınırda tetiklenir', () => {
    expect(detectReaction(bar(98, 103.5, 97, 99), [res], 1)).toEqual([])
    expect(detectReaction(bar(98, 103, 97, 99), [res], 1)).toHaveLength(1)
  })

  it('kapanış Z.low un altında değilse tetiklenmez', () => {
    expect(detectReaction(bar(98, 101, 97, 100.5), [res], 1)).toEqual([])
    expect(detectReaction(bar(98, 101, 97, 100), [res], 1)).toEqual([])
  })

  it('destek: yukarıdan açılıp bölgeye fitil atıp üstünde kapanırsa long', () => {
    const hits = detectReaction(bar(104, 105, 101.5, 103), [res], 1)
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ trigger: 'reaction', direction: 'long', entry: 103, slBase: 101.5 })
  })

  it('destek: fitil Z.low - tolTf in altına inerse ya da mum içeriden açılırsa tetiklenmez', () => {
    expect(detectReaction(bar(104, 105, 98.5, 103), [res], 1)).toEqual([])
    expect(detectReaction(bar(101.5, 105, 101, 103), [res], 1)).toEqual([])
    expect(detectReaction(bar(104, 105, 99, 103), [res], 1)).toHaveLength(1)
  })

  it('iki uygun bölgeden fitil ucuna yakın olan seçilir, diğeri note a yazılır (B yakın)', () => {
    const a = zone(100, 101, 'A')
    const b = zone(101.5, 102.5, 'B')
    const hits = detectReaction(bar(98, 101.6, 97, 99), [a, b], 1)
    expect(hits).toHaveLength(1)
    expect(hits[0]!.zone).toBe(b)
    expect(hits[0]!.note).toContain('100')
  })

  it('iki uygun bölgeden fitil ucuna yakın olan seçilir (A yakın)', () => {
    const a = zone(100, 102, 'A')
    const b = zone(99, 99.5, 'B')
    const hits = detectReaction(bar(98, 101.9, 97, 98.5), [b, a], 3)
    expect(hits).toHaveLength(1)
    expect(hits[0]!.zone).toBe(a)
    expect(hits[0]!.note).toContain('99')
  })

  it('tek uygun bölge varsa note yok', () => {
    expect(detectReaction(bar(98, 101, 97, 99), [res], 1)[0]!.note).toBeUndefined()
  })
})

describe('crtStep (spec 10.2b)', () => {
  const m = bar(100, 110, 90, 105)

  it('ilk mum anne olur, sinyal yok', () => {
    const r = crtStep({ mother: null }, m)
    expect(r.sweep).toBeNull()
    expect(r.state.mother).toBe(m)
  })

  it('short süpürme: önceki anneye göre; süpürme mumu yeni anne olur', () => {
    const b = bar(105, 112, 95, 108)
    const r = crtStep({ mother: m }, b)
    expect(r.sweep).toEqual({ direction: 'short', mother: m, bothEnds: false })
    expect(r.state.mother).toBe(b)
  })

  it('long süpürme', () => {
    const b = bar(95, 105, 88, 95)
    const r = crtStep({ mother: m }, b)
    expect(r.sweep).toEqual({ direction: 'long', mother: m, bothEnds: false })
    expect(r.state.mother).toBe(b)
  })

  it('iki uç birden süpürülürse bothEnds', () => {
    const r = crtStep({ mother: m }, bar(100, 112, 88, 100))
    expect(r.sweep?.bothEnds).toBe(true)
    expect(r.sweep?.mother).toBe(m)
  })

  it('iç mum anneyi değiştirmez ve süpürme üretmez', () => {
    const r = crtStep({ mother: m }, bar(100, 108, 92, 100))
    expect(r.sweep).toBeNull()
    expect(r.state.mother).toBe(m)
  })

  it('kapanış annenin aralığı dışındaysa süpürme yok ama anne güncellenir', () => {
    const b = bar(105, 112, 100, 111)
    const r = crtStep({ mother: m }, b)
    expect(r.sweep).toBeNull()
    expect(r.state.mother).toBe(b)
  })

  it('yükseği tam annenin yükseğine eşitse süpürme sayılır (sınır dahil)', () => {
    const r = crtStep({ mother: m }, bar(105, 110, 95, 108))
    expect(r.sweep?.direction).toBe('short')
  })

  it('girdi durumunu değiştirmez', () => {
    const s: CrtState = { mother: m }
    crtStep(s, bar(105, 112, 95, 108))
    expect(s.mother).toBe(m)
  })
})

describe('crtHit (spec 10.2b)', () => {
  const m = bar(100, 110, 90, 105)

  it('short: süpürülen uç bölge içinde; tp1 anne %50, tp2 karşı uç', () => {
    const b = bar(105, 112, 95, 108)
    const { sweep } = crtStep({ mother: m }, b)
    const z = zone(109.5, 111)
    const hit = crtHit(sweep!, b, [z], 1)
    expect(hit).not.toBeNull()
    expect(hit).toMatchObject({ trigger: 'crt', direction: 'short', entry: 108, slBase: 112, zone: z })
    expect(hit!.targetsOverride).toEqual({ tp1: 100, tp2: 90 })
  })

  it('long: tp1 %50, tp2 üst uç; slBase süpürme mumunun düşüğü', () => {
    const b = bar(95, 105, 88, 95)
    const { sweep } = crtStep({ mother: m }, b)
    const z = zone(89, 90.5)
    const hit = crtHit(sweep!, b, [z], 1)
    expect(hit).toMatchObject({ trigger: 'crt', direction: 'long', entry: 95, slBase: 88 })
    expect(hit!.targetsOverride).toEqual({ tp1: 100, tp2: 110 })
  })

  it('bölge kenarı tolTf mesafesindeyse geçerli (sınır dahil), uzaksa null', () => {
    const b = bar(105, 112, 95, 108)
    const { sweep } = crtStep({ mother: m }, b)
    expect(crtHit(sweep!, b, [zone(111.5, 112)], 2)).not.toBeNull()
    expect(crtHit(sweep!, b, [zone(112, 113)], 2)).not.toBeNull()
    expect(crtHit(sweep!, b, [zone(120, 121)], 2)).toBeNull()
    expect(crtHit(sweep!, b, [], 2)).toBeNull()
  })

  it('en yakın bölge seçilir', () => {
    const b = bar(105, 112, 95, 108)
    const { sweep } = crtStep({ mother: m }, b)
    const far = zone(111, 111.5, 'far')
    const near = zone(109, 110.5, 'near')
    expect(crtHit(sweep!, b, [far, near], 2)!.zone).toBe(near)
  })

  it('giriş zaten %50 yi geçtiyse tek hedef = karşı uç', () => {
    const b = bar(105, 112, 95, 98) // kapanış 98 < mid 100
    const { sweep } = crtStep({ mother: m }, b)
    const hit = crtHit(sweep!, b, [zone(109.5, 111)], 1)
    expect(hit!.targetsOverride).toEqual({ tp1: 90, tp2: null })
  })

  it('long: giriş %50 yi geçtiyse tek hedef üst uç', () => {
    const b = bar(95, 105, 88, 102)
    const { sweep } = crtStep({ mother: m }, b)
    const hit = crtHit(sweep!, b, [zone(89, 90.5)], 1)
    expect(hit!.targetsOverride).toEqual({ tp1: 110, tp2: null })
  })

  it('bothEnds ise null', () => {
    const b = bar(100, 112, 88, 100)
    const { sweep } = crtStep({ mother: m }, b)
    expect(crtHit(sweep!, b, [zone(109.5, 111)], 5)).toBeNull()
  })
})
