import type { AddressInfo, Server } from 'node:net'
import { createAdaptorServer } from '@hono/node-server'

type Fetch = Parameters<typeof createAdaptorServer>[0]['fetch']

export const LOOPBACK = '127.0.0.1'
const RETRY_START_MS = 5_000
const RETRY_MAX_MS = 60_000

/** Döngü adresinin eş adları: bunlar için ikinci dinleyici açılmaz. */
export const isLoopback = (host: string) => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host.toLowerCase())

export const hostUrl = (host: string, port: number) => `http://${host.includes(':') ? `[${host}]` : host}:${port}`

/** Tek deneme: dinlemeye başlayınca çözülür; hata olursa (ör. EADDRINUSE, EADDRNOTAVAIL) reddeder. */
export function listenOnce(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => { server.off('listening', onListening); reject(err) }
    const onListening = () => { server.off('error', onError); resolve() }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

/** 127.0.0.1 dinlenemediğinde konsola yazılacak Türkçe açıklama. */
export function loopbackErrorText(err: unknown, port: number): string {
  if ((err as NodeJS.ErrnoException | null)?.code === 'EADDRINUSE') return `Port ${port} kullanımda: Seviye Radar zaten çalışıyor olabilir`
  return `${hostUrl(LOOPBACK, port)} dinlenemedi: ${err instanceof Error ? err.message : String(err)}`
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
  /** 127.0.0.1'in dinlediği port (port 0 verildiyse atanan). */
  port: number
  close: () => Promise<void>
}

/**
 * Her zaman 127.0.0.1:port'ta dinler; olmazsa reddeder (çağıran başka bir şey açmadan çıkar).
 * host döngü değilse (ör. Tailscale adresi) aynı portta ikinci bir sunucu açar; dinlenemezse 5 sn → 60 sn beklemeyle
 * yeniden dener, uygulama bu sırada 127.0.0.1'de çalışır. Adresler yalnızca dinleme başarılı olunca yazılır.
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
  loopback.on('error', err => error(`[sunucu] ${loopUrl} hatası`, err))
  log(`Seviye Radar: ${loopUrl}`)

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
        extra.on('error', err => error(`[sunucu] ${url} hatası`, err))
        log(`Seviye Radar: ${url}`)
      }, (err: NodeJS.ErrnoException) => {
        if (closed) return
        const why = err.code === 'EADDRNOTAVAIL' ? 'adres bu bilgisayarda yok, Tailscale kapalı olabilir' : (err.code ?? err.message)
        error(`[sunucu] ${url} dinlenemedi (${why}); ${wait / 1000} sn sonra yeniden denenecek. Arayüz ${loopUrl} adresinde açık.`)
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
