import { describe, expect, it } from 'vitest'
import { instId, parseRoute } from '../../src/web/route.ts'

describe('parseRoute', () => {
  it('varsayılan BTC / panel', () => {
    expect(parseRoute('')).toEqual({ sym: 'BTC', tab: 'panel' })
  })
  it('geçerli değerleri okur', () => {
    expect(parseRoute('?s=ETH&t=sistem')).toEqual({ sym: 'ETH', tab: 'sistem' })
  })
  it('sinyaller sekmesi', () => {
    expect(parseRoute('?t=sinyaller')).toEqual({ sym: 'BTC', tab: 'sinyaller' })
    expect(parseRoute('?s=ETH&t=sinyaller')).toEqual({ sym: 'ETH', tab: 'sinyaller' })
  })
  it('geçersiz s varsayılana düşer', () => {
    expect(parseRoute('?s=DOGE&t=sistem')).toEqual({ sym: 'BTC', tab: 'sistem' })
  })
  it('geçersiz t varsayılana düşer', () => {
    expect(parseRoute('?s=ETH&t=xyz')).toEqual({ sym: 'ETH', tab: 'panel' })
  })
  it('instId', () => {
    expect(instId('ETH')).toBe('ETH-USDT-SWAP')
  })
})
