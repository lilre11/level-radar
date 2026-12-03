import { describe, expect, it } from 'vitest'
import { mergeLiveCandle, toBar, TR_OFFSET_S, type Bar } from '../../src/web/chart/liveMerge.ts'
import { HOUR, MIN } from '../../src/shared/time.ts'
import { makeCandles } from '../helpers/candles.ts'

const H0 = Date.UTC(2026, 0, 12, 10)
const one = (ts: number, o: number, h: number, l: number, c: number) => makeCandles(ts, 1, () => ({ o, h, l, c }))[0]!
const sec = (ms: number) => ms / 1000 + TR_OFFSET_S

describe('toBar', () => {
  it('zaman TSİ için +3 sa kaydırılmış saniye', () => {
    expect(toBar(one(H0, 1, 2, 0.5, 1.5))).toEqual({ time: sec(H0), open: 1, high: 2, low: 0.5, close: 1.5 })
  })
})

describe('mergeLiveCandle', () => {
  const bars: Bar[] = [
    { time: sec(H0 - HOUR), open: 90, high: 95, low: 85, close: 92 },
    { time: sec(H0), open: 100, high: 105, low: 98, close: 101 },
  ]

  it('aynı kova: açılış korunur, yüksek/düşük genişler, kapanış güncellenir; girdi değişmez', () => {
    const before = structuredClone(bars)
    const m = mergeLiveCandle(bars, one(H0 + 30 * MIN, 101, 107, 99, 106), '1h')!
    expect(m.bar).toEqual({ time: sec(H0), open: 100, high: 107, low: 98, close: 106 })
    expect(m.bars).toEqual([bars[0], m.bar])
    expect(bars).toEqual(before)
  })

  it('yeni kova: 1m mumun değerleriyle yeni çubuk açılır', () => {
    const m = mergeLiveCandle(bars, one(H0 + HOUR + 2 * MIN, 106, 108, 104, 107), '1h')!
    expect(m.bar).toEqual({ time: sec(H0 + HOUR), open: 106, high: 108, low: 104, close: 107 })
    expect(m.bars).toEqual([...bars, m.bar])
  })

  it('son çubuktan eski kova yok sayılır', () => {
    expect(mergeLiveCandle(bars, one(H0 - 5 * MIN, 1, 1, 1, 1), '1h')).toBeNull()
  })

  it('çubuk yoksa yok sayılır', () => {
    expect(mergeLiveCandle([], one(H0, 1, 1, 1, 1), '1h')).toBeNull()
  })

  it('1G: kova UTC gün sınırına göre (TSİ kaydırması kovalamadan sonra uygulanır)', () => {
    const day = Date.UTC(2026, 0, 12)
    const daily: Bar[] = [{ time: sec(day), open: 100, high: 110, low: 90, close: 105 }]
    // 23:59 UTC (TSİ 02:59 ertesi gün) hâlâ aynı UTC günü
    expect(mergeLiveCandle(daily, one(day + 24 * HOUR - MIN, 105, 112, 104, 111), '1d')!.bar)
      .toEqual({ time: sec(day), open: 100, high: 112, low: 90, close: 111 })
    // 00:00 UTC yeni gün
    expect(mergeLiveCandle(daily, one(day + 24 * HOUR, 111, 113, 110, 112), '1d')!.bar)
      .toEqual({ time: sec(day + 24 * HOUR), open: 111, high: 113, low: 110, close: 112 })
  })
})
