import type { StreamStatus } from '../../shared/types.ts'

export interface SocketOptions {
  name: string; url: string; idlePingMs: number; pingText: string; isPong: (text: string) => boolean
  onOpen: (sock: ReconnectingSocket) => void
  onMessage: (text: string, receivedAt: number) => void
  onStatus?: (s: StreamStatus) => void
  WebSocketImpl?: typeof WebSocket; now?: () => number
  setTimeoutFn?: typeof setTimeout; clearTimeoutFn?: typeof clearTimeout
}

const BACKOFF_START_MS = 1000
const BACKOFF_MAX_MS = 60_000
const STABLE_MS = 60_000

type Timer = ReturnType<typeof setTimeout>

export class ReconnectingSocket {
  readonly status: StreamStatus
  private ws: WebSocket | null = null
  private idleTimer: Timer | null = null
  private reconnectTimer: Timer | null = null
  private backoff = BACKOFF_START_MS
  private stopped = true
  private started = false
  private readonly WS: typeof WebSocket
  private readonly now: () => number
  private readonly setT: typeof setTimeout
  private readonly clearT: typeof clearTimeout

  private readonly o: SocketOptions

  constructor(o: SocketOptions) {
    this.o = o
    this.WS = o.WebSocketImpl ?? WebSocket
    this.now = o.now ?? Date.now
    this.setT = o.setTimeoutFn ?? setTimeout
    this.clearT = o.clearTimeoutFn ?? clearTimeout
    this.status = { name: o.name, connected: false, connectedSince: null, lastMessageAt: null, reconnects: 0 }
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.connect()
  }

  stop(): void {
    this.stopped = true
    this.clearTimers()
    this.detach()
    this.markClosed()
  }

  /** Drops the current connection and reconnects right away (e.g. OKX 64008 notice). */
  reconnect(): void {
    if (this.stopped) return
    this.clearTimers()
    this.detach()
    this.markClosed()
    this.connect()
  }

  /** Sends only while the connection is open; returns true if sent. Never throws. */
  send(text: string): boolean {
    if (!this.ws || this.ws.readyState !== 1) return false
    this.ws.send(text)
    return true
  }

  private connect(): void {
    if (this.started) this.status.reconnects++
    this.started = true
    const ws = new this.WS(this.o.url)
    this.ws = ws
    ws.onopen = () => {
      this.status.connected = true
      this.status.connectedSince = this.now()
      this.emit()
      this.armIdle()
      try {
        this.o.onOpen(this)
      } catch (err) {
        console.error(`[${this.o.name}] failed to process open`, err)
      }
    }
    ws.onmessage = (e: MessageEvent) => {
      const at = this.now()
      this.status.lastMessageAt = at
      this.armIdle()
      const text = String(e.data)
      if (this.o.isPong(text)) return
      // A malformed/unexpected message must not take the process down: the error is logged, the socket stays open.
      try {
        this.o.onMessage(text, at)
      } catch (err) {
        console.error(`[${this.o.name}] failed to process message`, err)
      }
    }
    ws.onclose = () => this.handleClose(ws)
    ws.onerror = () => {} // onclose always follows
  }

  private handleClose(ws: WebSocket): void {
    if (this.ws !== ws) return
    this.detach()
    this.clearTimers()
    if (this.status.connectedSince !== null && this.now() - this.status.connectedSince >= STABLE_MS) {
      this.backoff = BACKOFF_START_MS
    }
    this.markClosed()
    if (this.stopped) return
    const delay = this.backoff
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS)
    this.reconnectTimer = this.setT(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
  }

  /** Idle ping: idlePingMs of silence → ping; another idlePingMs of silence → drop the connection. */
  private armIdle(): void {
    if (this.idleTimer) this.clearT(this.idleTimer)
    this.idleTimer = this.setT(() => {
      this.send(this.o.pingText)
      this.idleTimer = this.setT(() => {
        this.idleTimer = null
        const ws = this.ws
        if (!ws) return
        ws.close()
        this.handleClose(ws)
      }, this.o.idlePingMs)
    }, this.o.idlePingMs)
  }

  private clearTimers(): void {
    if (this.idleTimer) this.clearT(this.idleTimer)
    if (this.reconnectTimer) this.clearT(this.reconnectTimer)
    this.idleTimer = null
    this.reconnectTimer = null
  }

  private detach(): void {
    const ws = this.ws
    if (!ws) return
    this.ws = null
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
    try { ws.close() } catch { /* already closed */ }
  }

  private markClosed(): void {
    if (!this.status.connected && this.status.connectedSince === null) return
    this.status.connected = false
    this.status.connectedSince = null
    this.emit()
  }

  private emit(): void {
    this.o.onStatus?.({ ...this.status })
  }
}
