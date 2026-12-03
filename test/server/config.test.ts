import { describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/server/config.ts'

describe('loadConfig', () => {
  it('varsayılanları döner', () => {
    expect(loadConfig({})).toEqual({
      host: '127.0.0.1', port: 8787, dbPath: 'data/radar.db',
      symbols: ['BTC-USDT-SWAP', 'ETH-USDT-SWAP'],
      allowedHosts: ['127.0.0.1:8787', 'localhost:8787', '[::1]:8787'],
    })
  })

  it.each(['0.0.0.0', '::', '0.0.0.0 ', ' :: ', '[::]', '::0', '0:0:0:0:0:0:0:0', '0', '0.0', '::ffff:0.0.0.0', '[0:0:0:0:0:0:0:0]'])('HOST %j reddedilir', host => {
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

  it('geçerli HOST kabul edilir ve boş HOST varsayılana döner', () => {
    expect(loadConfig({ HOST: ' 127.0.0.2 ' }).host).toBe('127.0.0.2')
    expect(loadConfig({ HOST: '::1' }).host).toBe('::1')
    expect(loadConfig({ HOST: '' }).host).toBe('127.0.0.1')
  })

  it('allowedHosts: bağlı host ve ALLOWED_HOSTS eklenir', () => {
    const c = loadConfig({ HOST: '100.64.0.5', PORT: '9000', ALLOWED_HOSTS: ' pc.tail.ts.net:9000, ,x:1 ' })
    expect(c.allowedHosts).toEqual([
      '127.0.0.1:9000', 'localhost:9000', '[::1]:9000', '100.64.0.5:9000', 'pc.tail.ts.net:9000', 'x:1',
    ])
  })

  it('allowedHosts küçük harfe çevrilir (Host karşılaştırması harfe duyarsız)', () => {
    const c = loadConfig({ HOST: 'LAPTOP', ALLOWED_HOSTS: 'LAPTOP:8787,Pc.Tail.ts.NET:8787' })
    expect(c.allowedHosts).toEqual(['127.0.0.1:8787', 'localhost:8787', '[::1]:8787', 'laptop:8787', 'pc.tail.ts.net:8787'])
  })
})
