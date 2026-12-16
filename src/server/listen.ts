import type { AddressInfo, Server } from 'node:net'
import { createAdaptorServer } from '@hono/node-server'

type Fetch = Parameters<typeof createAdaptorServer>[0]['fetch']

export const LOOPBACK = '127.0.0.1'
const RETRY_START_MS = 5_000
const RETRY_MAX_MS = 60_000

/** Aliases of the loopback address: no second listener is opened for them. */
export const isLoopback = (host: string) => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host.toLowerCase())

export const hostUrl = (host: string, port: number) => `http://${host.includes(':') ? `[${host}]` : host}:${port}`

/** Single attempt: resolves once listening starts; rejects on error (e.g. EADDRINUSE, EADDRNOTAVAIL). */
export function listenOnce(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => { server.off('listening', onListening); reject(err) }
    const onListening = () => { server.off('error', onError); resolve() }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

/** Explanation printed to the console when 127.0.0.1 cannot be listened on. */
export function loopbackErrorText(err: unknown, port: number): string {
  if ((err as NodeJS.ErrnoException | null)?.code === 'EADDRINUSE') return `Port ${port} is in use: Level Radar may already be running`
  return `Cannot listen on ${hostUrl(LOOPBACK, port)}: ${err instanceof Error ? err.message : String(err)}`
}

export interface ServeOptions {
  host: string
  port: number
  fetch: Fetch
  log?: (msg: string) => void
  error?: (msg: string, err?: unknown) => void
  setTimeoutFn?: typeof setTimeout
  clearTimeoutFn?: typeof clearTimeout
}

export interface Servers {
  /** The port 127.0.0.1 listens on (the assigned one if port 0 was given). */
  port: number
  close: () => Promise<void>
}

/**
 * Always listens on 127.0.0.1:port; rejects if that fails (the caller exits without opening anything else).
 * If host is not loopback (e.g. a Tailscale address) it opens a second server on the same port; if that cannot listen it
 * retries with a 5 s → 60 s backoff, and the app runs on 127.0.0.1 meanwhile. Addresses are logged only once listening succeeds.
 */
export async function startServers(o: ServeOptions): Promise<Servers> {
  const log = o.log ?? console.log
  const error = o.error ?? console.error
  const setT = o.setTimeoutFn ?? setTimeout
  const clearT = o.clearTimeoutFn ?? clearTimeout

  const loopback = createAdaptorServer({ fetch: o.fetch })
  await listenOnce(loopback, LOOPBACK, o.port)
  const port = (loopback.address() as AddressInfo).port
  const loopUrl = hostUrl(LOOPBACK, port)
  loopback.on('error', err => error(`[server] ${loopUrl} error`, err))
  log(`Level Radar: ${loopUrl}`)

  const servers = [loopback]
  let timer: ReturnType<typeof setTimeout> | null = null
  let closed = false
  if (!isLoopback(o.host)) {
    const extra = createAdaptorServer({ fetch: o.fetch })
    servers.push(extra)
    const url = hostUrl(o.host, port)
    let wait = RETRY_START_MS
    const attempt = () => {
      timer = null
      listenOnce(extra, o.host, port).then(() => {
        if (closed) { extra.close(); return }
        extra.on('error', err => error(`[server] ${url} error`, err))
        log(`Level Radar: ${url}`)
      }, (err: NodeJS.ErrnoException) => {
        if (closed) return
        const why = err.code === 'EADDRNOTAVAIL' ? 'address is not on this computer, Tailscale may be off' : (err.code ?? err.message)
        error(`[server] cannot listen on ${url} (${why}); retrying in ${wait / 1000} s. The UI is available at ${loopUrl}.`)
        timer = setT(attempt, wait)
        wait = Math.min(wait * 2, RETRY_MAX_MS)
      })
    }
    attempt()
  }

  return {
    port,
    close: async () => {
      closed = true
      if (timer !== null) clearT(timer)
      timer = null
      await Promise.all(servers.map(s => new Promise<void>(resolve => {
        if (!s.listening) return resolve()
        if ('closeAllConnections' in s) s.closeAllConnections()
        s.close(() => resolve())
      })))
    },
  }
}
