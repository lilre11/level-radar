import { describe, expect, it } from 'vitest'
import { instId, parseRoute } from '../../src/web/route.ts'

describe('parseRoute', () => {
  it('defaults to BTC / panel', () => {
    expect(parseRoute('')).toEqual({ sym: 'BTC', tab: 'panel', sig: null })
  })
  it('reads valid values', () => {
    expect(parseRoute('?s=ETH&t=system')).toEqual({ sym: 'ETH', tab: 'system', sig: null })
  })
  it('signals tab', () => {
    expect(parseRoute('?t=signals')).toEqual({ sym: 'BTC', tab: 'signals', sig: null })
    expect(parseRoute('?s=ETH&t=signals')).toEqual({ sym: 'ETH', tab: 'signals', sig: null })
  })
  it('alerts tab', () => {
    expect(parseRoute('?t=alerts')).toEqual({ sym: 'BTC', tab: 'alerts', sig: null })
  })
  it('invalid s falls back to the default', () => {
    expect(parseRoute('?s=DOGE&t=system')).toEqual({ sym: 'BTC', tab: 'system', sig: null })
  })
  it('invalid t falls back to the default', () => {
    expect(parseRoute('?s=ETH&t=xyz')).toEqual({ sym: 'ETH', tab: 'panel', sig: null })
  })
  it('sig: selected signal id', () => {
    expect(parseRoute('?t=signals&sig=12')).toEqual({ sym: 'BTC', tab: 'signals', sig: 12 })
    expect(parseRoute('?sig=3')).toEqual({ sym: 'BTC', tab: 'panel', sig: 3 })
  })
  it('invalid sig is ignored', () => {
    for (const v of ['abc', '0', '-4', '1.5', '', '12x', '99999999999999999999']) expect(parseRoute(`?sig=${v}`).sig).toBeNull()
  })
  it('instId', () => {
    expect(instId('ETH')).toBe('ETH-USDT-SWAP')
  })
})
