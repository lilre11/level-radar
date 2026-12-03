import { describe, expect, it } from 'vitest'
import { Bus } from '../../src/server/bus.ts'
import type { Ticker } from '../../src/shared/types.ts'

const tick: Ticker = { symbol: 'BTC-USDT-SWAP', last: 100, open24h: 90, ts: 1 }

describe('Bus', () => {
  it('emit abonelere yükü iletir', () => {
    const bus = new Bus()
    const got: Ticker[] = []
    bus.on('ticker', (p) => got.push(p))
    bus.emit('ticker', tick)
    expect(got).toEqual([tick])
  })
  it('dönen fonksiyon aboneliği kaldırır', () => {
    const bus = new Bus()
    let n = 0
    const off = bus.on('ticker', () => n++)
    bus.emit('ticker', tick)
    off()
    bus.emit('ticker', tick)
    expect(n).toBe(1)
  })
  it('başka anahtardaki dinleyiciyi tetiklemez', () => {
    const bus = new Bus()
    let n = 0
    bus.on('oi', () => n++)
    bus.emit('ticker', tick)
    expect(n).toBe(0)
  })
})
