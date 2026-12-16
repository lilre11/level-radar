import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { hostUrl, isLoopback, listenOnce, loopbackErrorText, startServers } from '../../src/server/listen.ts'

const ok = () => new Response('ok')
const opened: Server[] = []

/** A plain TCP server so the test can hold the port. */
async function block(host: string, port = 0): Promise<{ port: number; close: () => Promise<void> }> {
  const s = createServer()
  opened.push(s)
  await listenOnce(s, host, port)
  return { port: (s.address() as AddressInfo).port, close: () => new Promise(r => s.close(() => r())) }
}

afterEach(async () => {
  await Promise.all(opened.splice(0).map(s => new Promise<void>(r => (s.listening ? s.close(() => r()) : r()))))
})

function recorder() {
  const logs: string[] = []
  const errors: string[] = []
  const timers: Array<{ fn: () => void; ms: number }> = []
  return {
    logs, errors, timers,
    opts: {
      log: (m: string) => { logs.push(m) },
      error: (m: string) => { errors.push(m) },
      setTimeoutFn: ((fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length }) as unknown as typeof setTimeout,
      clearTimeoutFn: (() => {}) as unknown as typeof clearTimeout,
    },
  }
}

describe('startServers', () => {
  it('HOST 127.0.0.1: a single server listens, requests are handled, the address is logged after listening', async () => {
    const r = recorder()
    const s = await startServers({ host: '127.0.0.1', port: 0, fetch: ok, ...r.opts })
    expect(await (await fetch(`http://127.0.0.1:${s.port}/`)).text()).toBe('ok')
    expect(r.logs).toEqual([`Level Radar: http://127.0.0.1:${s.port}`])
    expect(r.timers).toEqual([])
    await s.close()
  })

  it.each(['localhost', 'LOCALHOST', '::1', '[::1]'])('HOST %j counts as loopback: no second listener is opened', async host => {
    const r = recorder()
    const s = await startServers({ host, port: 0, fetch: ok, ...r.opts })
    await new Promise(res => setTimeout(res, 100)) // a second listener would have logged or errored within this time
    expect(r.logs).toEqual([`Level Radar: http://127.0.0.1:${s.port}`])
    expect(r.errors).toEqual([])
    expect(r.timers).toEqual([])
    await s.close()
  })

  it('rejects with EADDRINUSE if the 127.0.0.1 port is in use; the second address is not tried, no address is logged', async () => {
    const b = await block('127.0.0.1')
    const r = recorder()
    const err = await startServers({ host: '127.0.0.2', port: b.port, fetch: ok, ...r.opts }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'EADDRINUSE' })
    expect(loopbackErrorText(err, b.port)).toBe(`Port ${b.port} is in use: Level Radar may already be running`)
    expect(r.logs).toEqual([])
    expect(r.errors).toEqual([])
    const other = await block('127.0.0.2', b.port) // the second address was never held
    await other.close()
  })

  it('if the second address cannot listen, retries with a 5 s → 60 s backoff; 127.0.0.1 keeps working meanwhile', async () => {
    const b = await block('127.0.0.2')
    const r = recorder()
    const s = await startServers({ host: '127.0.0.2', port: b.port, fetch: ok, ...r.opts })
    expect(s.port).toBe(b.port)
    expect(r.logs).toEqual([`Level Radar: http://127.0.0.1:${b.port}`])
    expect(await (await fetch(`http://127.0.0.1:${b.port}/`)).text()).toBe('ok')

    for (let i = 0; i < 6; i++) {
      await vi.waitFor(() => expect(r.timers).toHaveLength(i + 1))
      if (i < 5) r.timers[i]!.fn()
    }
    expect(r.timers.map(t => t.ms)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000])
    expect(r.errors[0]).toBe(
      `[server] cannot listen on http://127.0.0.2:${b.port} (EADDRINUSE); retrying in 5 s. The UI is available at http://127.0.0.1:${b.port}.`,
    )
    expect(r.logs).toHaveLength(1)

    await b.close()
    r.timers[5]!.fn()
    await vi.waitFor(() => expect(r.logs).toHaveLength(2))
    expect(r.logs[1]).toBe(`Level Radar: http://127.0.0.2:${b.port}`)
    expect(await (await fetch(`http://127.0.0.2:${b.port}/`)).text()).toBe('ok')
    expect(r.timers).toHaveLength(6)
    await s.close()
  })
})

describe('listenOnce', () => {
  it('an address not on this computer is rejected (e.g. Tailscale off)', async () => {
    const s = createServer()
    await expect(listenOnce(s, '192.0.2.1', 0)).rejects.toMatchObject({ code: 'EADDRNOTAVAIL' })
  })
})

describe('isLoopback', () => {
  it('127.0.0.1, localhost and ::1 (bracketed, case-insensitive) are loopback; others are not', () => {
    for (const h of ['127.0.0.1', 'localhost', 'LocalHost', '::1', '[::1]']) expect(isLoopback(h)).toBe(true)
    for (const h of ['127.0.0.2', '100.64.0.5', 'laptop', '::2']) expect(isLoopback(h)).toBe(false)
  })
})

describe('hostUrl', () => {
  it('an IPv6 address is written in square brackets', () => {
    expect(hostUrl('::1', 8787)).toBe('http://[::1]:8787')
    expect(hostUrl('100.64.0.5', 8787)).toBe('http://100.64.0.5:8787')
  })
})
