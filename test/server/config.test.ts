import { describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/server/config.ts'

describe('loadConfig', () => {
  it('varsayılanları döner', () => {
    expect(loadConfig({})).toEqual({
      host: '127.0.0.1', port: 8787, dbPath: 'data/radar.db',
      symbols: ['BTC-USDT-SWAP', 'ETH-USDT-SWAP'],
    })
  })

  it.each(['0.0.0.0', '::'])('HOST %s reddedilir', host => {
    expect(() => loadConfig({ HOST: host })).toThrow('HOST 0.0.0.0 olamaz: arayüzün giriş ekranı yok')
  })

  it('PORT 1-65535 tam sayı olmalı', () => {
    expect(loadConfig({ PORT: '9000' }).port).toBe(9000)
    for (const p of ['0', '65536', 'abc', '80.5', '']) {
      expect(() => loadConfig({ PORT: p })).toThrow()
    }
  })

  it('SYMBOLS virgüllü liste olarak okunur', () => {
    expect(loadConfig({ SYMBOLS: 'BTC-USDT-SWAP, SOL-USDT-SWAP' }).symbols).toEqual(['BTC-USDT-SWAP', 'SOL-USDT-SWAP'])
  })

  it('DB_PATH okunur', () => {
    expect(loadConfig({ DB_PATH: 'x.db' }).dbPath).toBe('x.db')
  })
})
