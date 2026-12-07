import { describe, expect, it } from 'vitest'
import { instId, parseRoute } from '../../src/web/route.ts'

describe('parseRoute', () => {
  it('varsayılan BTC / panel', () => {
    expect(parseRoute('')).toEqual({ sym: 'BTC', tab: 'panel', sig: null })
  })
  it('geçerli değerleri okur', () => {
    expect(parseRoute('?s=ETH&t=sistem')).toEqual({ sym: 'ETH', tab: 'sistem', sig: null })
  })
  it('sinyaller sekmesi', () => {
    expect(parseRoute('?t=sinyaller')).toEqual({ sym: 'BTC', tab: 'sinyaller', sig: null })
    expect(parseRoute('?s=ETH&t=sinyaller')).toEqual({ sym: 'ETH', tab: 'sinyaller', sig: null })
  })
  it('alarmlar sekmesi', () => {
    expect(parseRoute('?t=alarmlar')).toEqual({ sym: 'BTC', tab: 'alarmlar', sig: null })
  })
  it('geçersiz s varsayılana düşer', () => {
    expect(parseRoute('?s=DOGE&t=sistem')).toEqual({ sym: 'BTC', tab: 'sistem', sig: null })
  })
  it('geçersiz t varsayılana düşer', () => {
    expect(parseRoute('?s=ETH&t=xyz')).toEqual({ sym: 'ETH', tab: 'panel', sig: null })
  })
  it('sig: seçili sinyal kimliği', () => {
    expect(parseRoute('?t=sinyaller&sig=12')).toEqual({ sym: 'BTC', tab: 'sinyaller', sig: 12 })
    expect(parseRoute('?sig=3')).toEqual({ sym: 'BTC', tab: 'panel', sig: 3 })
  })
  it('geçersiz sig yok sayılır', () => {
    for (const v of ['abc', '0', '-4', '1.5', '', '12x', '99999999999999999999']) expect(parseRoute(`?sig=${v}`).sig).toBeNull()
  })
  it('instId', () => {
    expect(instId('ETH')).toBe('ETH-USDT-SWAP')
  })
})
