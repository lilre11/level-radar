import { describe, expect, it, vi } from 'vitest'
import { ReconnectingSocket } from '../../../src/server/feeds/socket.ts'
import type { StreamStatus } from '../../../src/shared/types.ts'

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  readyState = 0
  closed = false
  url: string
  constructor(url: string) { this.url = url; FakeWebSocket.instances.push(this) }
  send(t: string) { this.sent.push(t) }
  close() { this.closed = true; this.readyState = 3 }
  open() { this.readyState = 1; this.onopen?.() }
  message(t: string) { this.onmessage?.({ data: t }) }
  drop() { this.readyState = 3; this.onclose?.() }
}

interface Timer { id: number; at: number; fn: () => void }

function harness(extra: { onOpen?: (s: ReconnectingSocket) => void; onMessage?: (t: string, at: number) => void } = {}) {
  FakeWebSocket.instances = []
  let clock = 0
  let nextId = 1
  const timers = new Map<number, Timer>()
  const delays: number[] = []
  const statuses: StreamStatus[] = []
  const setTimeoutFn = ((fn: () => void, ms: number) => {
    const id = nextId++
    timers.set(id, { id, at: clock + ms, fn })
    delays.push(ms)
    return id
  }) as unknown as typeof setTimeout
  const clearTimeoutFn = ((id: number) => { timers.delete(id) }) as unknown as typeof clearTimeout
  const advance = (ms: number) => {
    const end = clock + ms
    for (;;) {
      const due = [...timers.values()].filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (!due) break
      timers.delete(due.id)
      clock = due.at
      due.fn()
    }
    clock = end
  }
  const sock = new ReconnectingSocket({
    name: 'okx-public', url: 'wss://x', idlePingMs: 20_000, pingText: 'ping', isPong: (t) => t === 'pong',
    onOpen: extra.onOpen ?? (() => {}),
    onMessage: extra.onMessage ?? (() => {}),
    onStatus: (s) => statuses.push({ ...s }),
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    now: () => clock, setTimeoutFn, clearTimeoutFn,
  })
  const last = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!
  return { sock, advance, delays, statuses, timers, last, count: () => FakeWebSocket.instances.length }
}

describe('ReconnectingSocket', () => {
  it('açılışta onOpen çağırır ve durumu bağlı yapar', () => {
    let opened = 0
    const h = harness({ onOpen: () => { opened++ } })
    h.sock.start()
    h.last().open()
    expect(opened).toBe(1)
    expect(h.sock.status).toMatchObject({ connected: true, connectedSince: 0, reconnects: 0 })
  })

  it('20 sn mesaj yoksa ping gönderir; 20 sn daha yoksa kapatıp 1000 ms sonra yeniden bağlanır', () => {
    const h = harness()
    h.sock.start()
    const ws = h.last()
    ws.open()
    h.advance(20_000)
    expect(ws.sent).toEqual(['ping'])
    h.advance(20_000)
    expect(ws.closed).toBe(true)
    expect(h.sock.status.connected).toBe(false)
    expect(h.count()).toBe(1)
    h.advance(1000)
    expect(h.count()).toBe(2)
    expect(h.sock.status.reconnects).toBe(1)
  })

  it('mesaj (pong dahil) boşta zamanlayıcısını sıfırlar ve lastMessageAt günceller', () => {
    const got: string[] = []
    const h = harness({ onMessage: (t) => got.push(t) })
    h.sock.start()
    const ws = h.last()
    ws.open()
    h.advance(20_000)
    ws.message('pong')
    expect(h.sock.status.lastMessageAt).toBe(20_000)
    h.advance(19_999)
    expect(ws.closed).toBe(false)
    h.advance(1)
    expect(ws.sent).toEqual(['ping', 'ping'])
    h.advance(19_999)
    expect(ws.closed).toBe(false)
    h.advance(1)
    expect(ws.closed).toBe(true)
    expect(got).toEqual([])
  })

  it('art arda bağlantı hatalarında bekleme 1000, 2000, 4000 olur', () => {
    const h = harness()
    h.sock.start()
    h.delays.length = 0
    h.last().drop()
    h.advance(1000); h.last().drop()
    h.advance(2000); h.last().drop()
    h.advance(4000)
    expect(h.sock.status.reconnects).toBe(3)
    expect(h.count()).toBe(4)
    expect(h.delays).toEqual([1000, 2000, 4000])
  })

  it('bekleme 60 sn ile sınırlanır', () => {
    const h = harness()
    h.sock.start()
    const seen: number[] = []
    for (let i = 0; i < 9; i++) {
      h.delays.length = 0
      h.last().drop()
      seen.push(h.delays[0]!)
      h.advance(h.delays[0]!)
    }
    expect(seen).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000])
  })

  it('60 sn açık kalan bağlantıdan sonra bekleme 1000e döner', () => {
    const h = harness()
    h.sock.start()
    h.last().drop(); h.advance(1000)
    h.last().drop(); h.advance(2000)
    h.last().open()
    h.advance(30_000)
    h.last().message('x')
    h.advance(30_000)
    h.last().message('x')
    h.delays.length = 0
    h.last().drop()
    expect(h.delays).toEqual([1000])
  })

  it('stop tüm zamanlayıcıları temizler ve yeniden bağlanmaz', () => {
    const h = harness()
    h.sock.start()
    const ws = h.last()
    ws.open()
    h.advance(20_000)
    h.sock.stop()
    expect(h.timers.size).toBe(0)
    expect(ws.closed).toBe(true)
    h.advance(300_000)
    expect(h.count()).toBe(1)
    expect(h.sock.status.connected).toBe(false)
  })

  it('stop sonrası bekleyen yeniden bağlanma da iptal edilir', () => {
    const h = harness()
    h.sock.start()
    h.last().drop()
    h.sock.stop()
    expect(h.timers.size).toBe(0)
    h.advance(10_000)
    expect(h.count()).toBe(1)
  })

  it('reconnect() hemen yeni bağlantı açar', () => {
    const h = harness()
    h.sock.start()
    const first = h.last()
    first.open()
    h.sock.reconnect()
    expect(first.closed).toBe(true)
    expect(h.count()).toBe(2)
    expect(h.sock.status.reconnects).toBe(1)
  })

  it('her durum değişiminde onStatus çağrılır', () => {
    const h = harness()
    h.sock.start()
    h.last().open()
    h.last().drop()
    expect(h.statuses.map((s) => s.connected)).toEqual([true, false])
  })

  it('send: bağlanırken false (fırlatmaz), kopukken false, açıkken true', () => {
    const h = harness()
    h.sock.start()
    expect(h.sock.send('x')).toBe(false)
    expect(h.last().sent).toEqual([])
    h.last().open()
    expect(h.sock.send('hello')).toBe(true)
    expect(h.last().sent).toEqual(['hello'])
    h.last().drop()
    expect(h.sock.send('y')).toBe(false)
    expect(h.last().sent).toEqual(['hello'])
  })

  it('onMessage fırlatırsa hata loglanır, soket açık kalır ve sonraki mesajlar işlenir', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const got: string[] = []
      const h = harness({ onMessage: (t) => { if (t === 'bozuk') throw new TypeError('x'); got.push(t) } })
      h.sock.start()
      const ws = h.last()
      ws.open()
      expect(() => ws.message('bozuk')).not.toThrow()
      ws.message('iyi')
      expect(got).toEqual(['iyi'])
      expect(h.sock.status.connected).toBe(true)
      expect(ws.closed).toBe(false)
      expect(h.count()).toBe(1)
      expect(errors).toHaveBeenCalledWith('[okx-public] mesaj işlenemedi', expect.any(TypeError))
    } finally { errors.mockRestore() }
  })

  it('onOpen fırlatırsa hata loglanır, bağlantı ve mesajlar sürer', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const got: string[] = []
      const h = harness({ onOpen: () => { throw new Error('abone olunamadı') }, onMessage: (t) => got.push(t) })
      h.sock.start()
      expect(() => h.last().open()).not.toThrow()
      h.last().message('a')
      expect(got).toEqual(['a'])
      expect(h.sock.status.connected).toBe(true)
      expect(errors).toHaveBeenCalledWith('[okx-public] açılış işlenemedi', expect.any(Error))
    } finally { errors.mockRestore() }
  })
})
