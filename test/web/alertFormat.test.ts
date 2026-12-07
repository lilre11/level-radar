import { describe, expect, it } from 'vitest'
import type { LevelAlert } from '../../src/shared/alerts.ts'
import { alertMarkers } from '../../src/web/chart/alertOverlays.ts'
import { alertQuery, formatNextZone, formatZoneRange, memberTags, SIDE_LABEL } from '../../src/web/alertFormat.ts'

const SHIFT = 3 * 3_600_000
const T0 = Date.UTC(2026, 11, 1, 20, 7) // 20:07 UTC (1m mum açılışı)

const alert = (p: Partial<LevelAlert> = {}): LevelAlert => ({
  id: 1, ts: T0, symbol: 'BTC-USDT-SWAP', side: 'from_below', price: 95_000, zoneLow: 95_000, zoneHigh: 95_120.5,
  members: [{ id: 'a', symbol: 'BTC-USDT-SWAP', kind: 'PDH', family: 'daily', price: 95_000, label: 'PDH' }],
  nextAbove: 96_000, nextBelow: null, sent: true, touchNo: 1, retest: false, ...p,
})

describe('alert biçimleri', () => {
  it('bölge aralığı', () => {
    expect(formatZoneRange(95_000, 95_120.5, 0.1)).toBe('95.000,0 – 95.120,5')
    expect(formatZoneRange(95_000, 95_000, 0.1)).toBe('95.000,0')
  })
  it('sonraki bölge: fiyat ya da —', () => {
    expect(formatNextZone(96_000, 0.1)).toBe('96.000,0')
    expect(formatNextZone(null, 0.1)).toBe('—')
  })
  it('yön etiketleri', () => {
    expect(SIDE_LABEL.from_below).toContain('Aşağıdan')
    expect(SIDE_LABEL.from_above).toContain('Yukarıdan')
  })
  it('üye etiketleri', () => {
    expect(memberTags(alert())).toEqual([{ label: 'PDH', family: 'daily' }])
  })
  it('sorgu: sembol boşsa eklenmez', () => {
    expect(alertQuery('', 200).toString()).toBe('limit=200')
    expect(alertQuery('ETH-USDT-SWAP', 50).toString()).toBe('symbol=ETH-USDT-SWAP&limit=50')
  })
})

describe('alertMarkers', () => {
  it('aşağıdan çubuğun üstünde ▼, yukarıdan altında ▲; id a önekli', () => {
    const [a, b] = alertMarkers([alert({ id: 3 }), alert({ id: 4, side: 'from_above', ts: T0 + 15 * 60_000 })], '1m', SHIFT)
    expect(a).toMatchObject({ id: 'a3', position: 'aboveBar', shape: 'arrowDown' })
    expect(b).toMatchObject({ id: 'a4', position: 'belowBar', shape: 'arrowUp' })
  })
  it('zaman dilimi çubuğunun açılışına oturur, TSİ kaydırmalı', () => {
    const [m] = alertMarkers([alert()], '1h', SHIFT)
    expect(m!.time).toBe((Date.UTC(2026, 11, 1, 20, 0) + SHIFT) / 1000)
  })
  it('yüklü aralığın dışındakiler düşer; aralık null ise hiç', () => {
    const t = (T0 - 7 * 60_000 + SHIFT) / 1000
    expect(alertMarkers([alert()], '1h', SHIFT, { from: t, to: t })).toHaveLength(1)
    expect(alertMarkers([alert()], '1h', SHIFT, { from: t + 1, to: t + 2 })).toHaveLength(0)
    expect(alertMarkers([alert()], '1h', SHIFT, null)).toHaveLength(0)
  })
  it('zamana göre artan sıralı', () => {
    const ms = alertMarkers([alert({ id: 1, ts: T0 + 120_000 }), alert({ id: 2 })], '1m', SHIFT)
    expect(ms.map(m => m.id)).toEqual(['a2', 'a1'])
  })
})
