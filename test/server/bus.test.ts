import { describe, expect, it, vi } from 'vitest'
import { Bus } from '../../src/server/bus.ts'
import type { Ticker } from '../../src/shared/types.ts'

const tick: Ticker = { symbol: 'BTC-USDT-SWAP', last: 100, open24h: 90, ts: 1 }

describe('Bus', () => {
  it('emit delivers the payload to subscribers', () => {
    const bus = new Bus()
    const got: Ticker[] = []
    bus.on('ticker', (p) => got.push(p))
    bus.emit('ticker', tick)
    expect(got).toEqual([tick])
  })
  it('the returned function unsubscribes', () => {
    const bus = new Bus()
    let n = 0
    const off = bus.on('ticker', () => n++)
    bus.emit('ticker', tick)
    off()
    bus.emit('ticker', tick)
    expect(n).toBe(1)
  })
  it('does not trigger a listener on another key', () => {
    const bus = new Bus()
    let n = 0
    bus.on('oi', () => n++)
    bus.emit('ticker', tick)
    expect(n).toBe(0)
  })
  it('a throwing listener does not leak out of emit, the others still run', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bus = new Bus()
    const boom = new Error('boom')
    let ran = 0
    bus.on('ticker', () => { throw boom })
    bus.on('ticker', () => { ran++ })
    expect(() => bus.emit('ticker', tick)).not.toThrow()
    expect(ran).toBe(1)
    expect(spy).toHaveBeenCalledWith('[bus] listener error', 'ticker', boom)
    spy.mockRestore()
  })
})
