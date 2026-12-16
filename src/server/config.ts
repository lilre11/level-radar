import { isIP } from 'node:net'

export interface Config {
  host: string; port: number; dbPath: string; symbols: string[]; allowedHosts: string[]
  telegramToken: string | null // from the environment only; never written to logs, the database or responses
  telegramChatId: number | null
}

/** Strips whitespace and square brackets; removes the ::ffff: prefix. */
function normalizeHost(raw: string): string {
  let h = raw.trim().replace(/^\[(.*)\]$/, '$1').trim()
  if (/^::ffff:/i.test(h)) h = h.slice(7)
  return h
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const host = normalizeHost(env.HOST ?? '') || '127.0.0.1'
  // Unspecified (wildcard) addresses: 0, 0.0.0.0, ::, ::0, 0:0:0:0:0:0:0:0 ...
  if (/^[0:.]+$/.test(host)) {
    throw new Error('HOST cannot be 0.0.0.0: the interface has no login screen')
  }

  let port = 8787
  if (env.PORT !== undefined) {
    port = Number(env.PORT)
    if (!/^\d+$/.test(env.PORT) || port < 1 || port > 65535) throw new Error(`PORT must be an integer between 1 and 65535: ${env.PORT}`)
  }

  const symbols = env.SYMBOLS
    ? env.SYMBOLS.split(',').map(s => s.trim()).filter(Boolean)
    : ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']

  // Host header allowlist (DNS rebinding / CSRF defence); name comparison is case-insensitive.
  const bound = isIP(host) === 6 ? `[${host}]` : host
  const allowedHosts = [...new Set([
    `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `${bound}:${port}`,
    ...(env.ALLOWED_HOSTS ?? '').split(',').map(s => s.trim()).filter(Boolean),
  ].map(h => h.toLowerCase()))]

  const telegramToken = env.TELEGRAM_BOT_TOKEN?.trim() || null
  let telegramChatId: number | null = null
  const rawChat = env.TELEGRAM_CHAT_ID?.trim()
  if (rawChat) {
    // Group/channel IDs are negative. The value is not logged (a token may have been pasted by mistake).
    if (/^-?\d+$/.test(rawChat) && Number.isSafeInteger(Number(rawChat))) telegramChatId = Number(rawChat)
    else console.warn('[config] TELEGRAM_CHAT_ID is not an integer; treating the Telegram chat as not connected')
  }

  return { host, port, dbPath: env.DB_PATH || 'data/radar.db', symbols, allowedHosts, telegramToken, telegramChatId }
}
