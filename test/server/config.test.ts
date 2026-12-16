import { describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../../src/server/config.ts'

describe('loadConfig', () => {
  it('returns the defaults', () => {
    expect(loadConfig({})).toEqual({
      host: '127.0.0.1', port: 8787, dbPath: 'data/radar.db',
      symbols: ['BTC-USDT-SWAP', 'ETH-USDT-SWAP'],
      allowedHosts: ['127.0.0.1:8787', 'localhost:8787', '[::1]:8787'],
      telegramToken: null, telegramChatId: null,
    })
  })

  it('Telegram: the token is trimmed, null if empty; the chat ID is converted to an integer (group IDs are negative)', () => {
    expect(loadConfig({ TELEGRAM_BOT_TOKEN: ' 1:abc ', TELEGRAM_CHAT_ID: ' 4242 ' })).toMatchObject({ telegramToken: '1:abc', telegramChatId: 4242 })
    expect(loadConfig({ TELEGRAM_BOT_TOKEN: '  ', TELEGRAM_CHAT_ID: '' })).toMatchObject({ telegramToken: null, telegramChatId: null })
    expect(loadConfig({ TELEGRAM_CHAT_ID: '-1001234567890' }).telegramChatId).toBe(-1001234567890)
  })

  it('TELEGRAM_CHAT_ID is null + a warning if not a number (the value is not logged)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const bad of ['abc', '12.5', '1e3', '0x10', '4242abc']) expect(loadConfig({ TELEGRAM_CHAT_ID: bad }).telegramChatId).toBeNull()
    expect(warn).toHaveBeenCalledTimes(5)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('abc')
    warn.mockRestore()
  })

  it.each(['0.0.0.0', '::', '0.0.0.0 ', ' :: ', '[::]', '::0', '0:0:0:0:0:0:0:0', '0', '0.0', '::ffff:0.0.0.0', '[0:0:0:0:0:0:0:0]'])('HOST %j is rejected', host => {
    expect(() => loadConfig({ HOST: host })).toThrow('HOST cannot be 0.0.0.0: the interface has no login screen')
  })

  it('PORT must be an integer from 1 to 65535', () => {
    expect(loadConfig({ PORT: '9000' }).port).toBe(9000)
    for (const p of ['0', '65536', 'abc', '80.5', '']) {
      expect(() => loadConfig({ PORT: p })).toThrow()
    }
  })

  it('SYMBOLS is read as a comma-separated list', () => {
    expect(loadConfig({ SYMBOLS: 'BTC-USDT-SWAP, SOL-USDT-SWAP' }).symbols).toEqual(['BTC-USDT-SWAP', 'SOL-USDT-SWAP'])
  })

  it('DB_PATH is read', () => {
    expect(loadConfig({ DB_PATH: 'x.db' }).dbPath).toBe('x.db')
  })

  it('a valid HOST is accepted and an empty HOST falls back to the default', () => {
    expect(loadConfig({ HOST: ' 127.0.0.2 ' }).host).toBe('127.0.0.2')
    expect(loadConfig({ HOST: '::1' }).host).toBe('::1')
    expect(loadConfig({ HOST: '' }).host).toBe('127.0.0.1')
  })

  it('allowedHosts: the bound host and ALLOWED_HOSTS are added', () => {
    const c = loadConfig({ HOST: '100.64.0.5', PORT: '9000', ALLOWED_HOSTS: ' pc.tail.ts.net:9000, ,x:1 ' })
    expect(c.allowedHosts).toEqual([
      '127.0.0.1:9000', 'localhost:9000', '[::1]:9000', '100.64.0.5:9000', 'pc.tail.ts.net:9000', 'x:1',
    ])
  })

  it('allowedHosts is lowercased (Host comparison is case-insensitive)', () => {
    const c = loadConfig({ HOST: 'LAPTOP', ALLOWED_HOSTS: 'LAPTOP:8787,Pc.Tail.ts.NET:8787' })
    expect(c.allowedHosts).toEqual(['127.0.0.1:8787', 'localhost:8787', '[::1]:8787', 'laptop:8787', 'pc.tail.ts.net:8787'])
  })
})
