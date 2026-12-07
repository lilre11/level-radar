import { describe, it, expect } from 'vitest'
import { ALERT_DEDUP_HOURS, detectTouches, neighbourMids, touchDirection, touchPrice, touchReliability, touchReliabilityReason } from '../../../src/server/alerts/touch.ts'
import type { Level, Zone } from '../../../src/shared/types.ts'

const lvl = (id: string, price: number): Level => ({ id, symbol: 'BTC-USDT-SWAP', kind: 'PDL', family: 'daily', price, label: id })
const zone = (low: number, high = low): Zone => {
  const members = low === high ? [lvl(`z${low}`, low)] : [lvl(`z${low}`, low), lvl(`z${high}`, high)]
  return { low, high, mid: (low + high) / 2, score: members.length, members }
}

describe('detectTouches', () => {
  it('alttan: önceki kapanış bölgenin altında, mum bölgeye değer', () => {
    const z = zone(100, 101)
    expect(detectTouches(99, { l: 98.5, h: 100 }, [z])).toEqual([{ zone: z, side: 'from_below' }])
  })

  it('üstten: önceki kapanış bölgenin üstünde', () => {
    const z = zone(100, 101)
    expect(detectTouches(102, { l: 101, h: 102.5 }, [z])).toEqual([{ zone: z, side: 'from_above' }])
  })

  it('uçlara değmek yeter (kapalı aralık); tek seviyeli (genişliksiz) bölge de sayılır', () => {
    const z = zone(100)
    expect(detectTouches(99, { l: 99, h: 100 }, [z])).toHaveLength(1)
    expect(detectTouches(101, { l: 100, h: 101 }, [z])).toHaveLength(1)
  })

  it('mum bölgeye ulaşmazsa dokunma yok', () => {
    expect(detectTouches(98, { l: 97.5, h: 99.99 }, [zone(100, 101)])).toEqual([])
    expect(detectTouches(103, { l: 101.01, h: 103.5 }, [zone(100, 101)])).toEqual([])
  })

  it('önceki kapanış bölgenin içindeyse yeni alarm yok (uçlar dahil)', () => {
    const z = zone(100, 101)
    for (const prev of [100, 100.5, 101]) expect(detectTouches(prev, { l: 99, h: 102 }, [z])).toEqual([])
  })

  it('bir mum birden çok bölgeye değerse her bölge için bir dokunma', () => {
    const a = zone(100); const b = zone(105); const c = zone(120)
    const out = detectTouches(98, { l: 98, h: 106 }, [a, b, c])
    expect(out.map(t => [t.zone.low, t.side])).toEqual([[100, 'from_below'], [105, 'from_below']])
  })
})

describe('touchPrice', () => {
  it('alttan high, üstten low', () => {
    expect(touchPrice({ h: 10, l: 8 }, 'from_below')).toBe(10)
    expect(touchPrice({ h: 10, l: 8 }, 'from_above')).toBe(8)
  })
})

describe('neighbourMids', () => {
  it('kesin üstteki ve kesin alttaki en yakın bölgenin orta fiyatı', () => {
    const zs = [zone(90, 92), zone(100, 102), zone(110), zone(120, 124), zone(80)]
    expect(neighbourMids(zs[1]!, zs)).toEqual({ nextAbove: 110, nextBelow: 91 })
  })

  it('komşu yoksa null', () => {
    const only = zone(100)
    expect(neighbourMids(only, [only])).toEqual({ nextAbove: null, nextBelow: null })
    const zs = [zone(100), zone(110)]
    expect(neighbourMids(zs[0]!, zs)).toEqual({ nextAbove: 110, nextBelow: null })
    expect(neighbourMids(zs[1]!, zs)).toEqual({ nextAbove: null, nextBelow: 100 })
  })
})

it('dedup süresi 4 saat', () => {
  expect(ALERT_DEDUP_HOURS).toBe(4)
})

describe('touchDirection', () => {
  it('normal dokunuş: alttan Long, yukarıdan Short; retest ters (kırılımı izler)', () => {
    expect(touchDirection('from_below', false)).toBe('long')
    expect(touchDirection('from_above', false)).toBe('short')
    expect(touchDirection('from_below', true)).toBe('short')
    expect(touchDirection('from_above', true)).toBe('long')
  })
})

describe('touchReliability', () => {
  it('retest her zaman Yüksek; değilse 1 → Düşük, 2 → Orta, ≥3 → Yüksek', () => {
    expect(touchReliability(1, false)).toBe('Düşük')
    expect(touchReliability(2, false)).toBe('Orta')
    expect(touchReliability(3, false)).toBe('Yüksek')
    expect(touchReliability(7, false)).toBe('Yüksek')
    expect(touchReliability(1, true)).toBe('Yüksek')
    expect(touchReliability(2, true)).toBe('Yüksek')
  })
})

describe('touchReliabilityReason', () => {
  it('retestte kırılım yönü, değilse dokunma sayısı', () => {
    expect(touchReliabilityReason(2, true, 'from_below')).toBe('seviye aşağı kırıldı, şimdi aşağıdan geri test ediliyor')
    expect(touchReliabilityReason(2, true, 'from_above')).toBe('seviye yukarı kırıldı, şimdi yukarıdan geri test ediliyor')
    expect(touchReliabilityReason(1, false, 'from_above')).toBe('son 24 saatte ilk dokunma, seviye henüz sınanmadı')
    expect(touchReliabilityReason(2, false, 'from_above')).toBe('son 24 saatte 2. dokunma')
    expect(touchReliabilityReason(4, false, 'from_below')).toBe('son 24 saatte 4. dokunma, seviye sık sınanıyor ve zayıflıyor')
  })
})
