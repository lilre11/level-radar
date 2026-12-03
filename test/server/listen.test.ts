import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { hostUrl, isLoopback, listenOnce, loopbackErrorText, startServers } from '../../src/server/listen.ts'

const ok = () => new Response('ok')
const opened: Server[] = []

/** Testin portu tutması için düz bir TCP sunucusu. */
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
  it('HOST 127.0.0.1: tek sunucu dinler, istek işlenir, adres dinlemeden sonra yazılır', async () => {
    const r = recorder()
    const s = await startServers({ host: '127.0.0.1', port: 0, fetch: ok, ...r.opts })
    expect(await (await fetch(`http://127.0.0.1:${s.port}/`)).text()).toBe('ok')
    expect(r.logs).toEqual([`Seviye Radar: http://127.0.0.1:${s.port}`])
    expect(r.timers).toEqual([])
    await s.close()
  })

  it.each(['localhost', 'LOCALHOST', '::1', '[::1]'])('HOST %j döngü sayılır: ikinci dinleyici açılmaz', async host => {
    const r = recorder()
    const s = await startServers({ host, port: 0, fetch: ok, ...r.opts })
    await new Promise(res => setTimeout(res, 100)) // ikinci dinleyici açılsaydı bu sürede yazar ya da hata verirdi
    expect(r.logs).toEqual([`Seviye Radar: http://127.0.0.1:${s.port}`])
    expect(r.errors).toEqual([])
    expect(r.timers).toEqual([])
    await s.close()
  })

  it('127.0.0.1 portu kullanımdaysa EADDRINUSE ile reddeder; ikinci adres denenmez, adres yazılmaz', async () => {
    const b = await block('127.0.0.1')
    const r = recorder()
    const err = await startServers({ host: '127.0.0.2', port: b.port, fetch: ok, ...r.opts }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'EADDRINUSE' })
    expect(loopbackErrorText(err, b.port)).toBe(`Port ${b.port} kullanımda: Seviye Radar zaten çalışıyor olabilir`)
    expect(r.logs).toEqual([])
    expect(r.errors).toEqual([])
    const other = await block('127.0.0.2', b.port) // ikinci adres hiç tutulmadı
    await other.close()
  })

  it('ikinci adres dinlenemezse 5 sn → 60 sn beklemeyle yeniden dener; 127.0.0.1 bu sırada çalışır', async () => {
    const b = await block('127.0.0.2')
    const r = recorder()
    const s = await startServers({ host: '127.0.0.2', port: b.port, fetch: ok, ...r.opts })
    expect(s.port).toBe(b.port)
    expect(r.logs).toEqual([`Seviye Radar: http://127.0.0.1:${b.port}`])
    expect(await (await fetch(`http://127.0.0.1:${b.port}/`)).text()).toBe('ok')

    for (let i = 0; i < 6; i++) {
      await vi.waitFor(() => expect(r.timers).toHaveLength(i + 1))
      if (i < 5) r.timers[i]!.fn()
    }
    expect(r.timers.map(t => t.ms)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000])
    expect(r.errors[0]).toBe(
      `[sunucu] http://127.0.0.2:${b.port} dinlenemedi (EADDRINUSE); 5 sn sonra yeniden denenecek. Arayüz http://127.0.0.1:${b.port} adresinde açık.`,
    )
    expect(r.logs).toHaveLength(1)

    await b.close()
    r.timers[5]!.fn()
    await vi.waitFor(() => expect(r.logs).toHaveLength(2))
    expect(r.logs[1]).toBe(`Seviye Radar: http://127.0.0.2:${b.port}`)
    expect(await (await fetch(`http://127.0.0.2:${b.port}/`)).text()).toBe('ok')
    expect(r.timers).toHaveLength(6)
    await s.close()
  })
})

describe('listenOnce', () => {
  it('bu bilgisayarda olmayan adres reddedilir (ör. Tailscale kapalı)', async () => {
    const s = createServer()
    await expect(listenOnce(s, '192.0.2.1', 0)).rejects.toMatchObject({ code: 'EADDRNOTAVAIL' })
  })
})

describe('isLoopback', () => {
  it('127.0.0.1, localhost ve ::1 (köşeli parantezli, harfe duyarsız) döngüdür; diğerleri değil', () => {
    for (const h of ['127.0.0.1', 'localhost', 'LocalHost', '::1', '[::1]']) expect(isLoopback(h)).toBe(true)
    for (const h of ['127.0.0.2', '100.64.0.5', 'laptop', '::2']) expect(isLoopback(h)).toBe(false)
  })
})

describe('hostUrl', () => {
  it('IPv6 adresi köşeli parantezle yazılır', () => {
    expect(hostUrl('::1', 8787)).toBe('http://[::1]:8787')
    expect(hostUrl('100.64.0.5', 8787)).toBe('http://100.64.0.5:8787')
  })
})
