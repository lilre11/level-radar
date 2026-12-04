import { isIP } from 'node:net'

export interface Config {
  host: string; port: number; dbPath: string; symbols: string[]; allowedHosts: string[]
  telegramToken: string | null // yalnızca ortamdan; günlüğe, veritabanına, yanıtlara yazılmaz
  telegramChatId: number | null
}

/** Boşluk ve köşeli parantezleri atar; ::ffff: önekini soyar. */
function normalizeHost(raw: string): string {
  let h = raw.trim().replace(/^\[(.*)\]$/, '$1').trim()
  if (/^::ffff:/i.test(h)) h = h.slice(7)
  return h
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const host = normalizeHost(env.HOST ?? '') || '127.0.0.1'
  // Belirsiz (wildcard) adresler: 0, 0.0.0.0, ::, ::0, 0:0:0:0:0:0:0:0 ...
  if (/^[0:.]+$/.test(host)) {
    throw new Error('HOST 0.0.0.0 olamaz: arayüzün giriş ekranı yok')
  }

  let port = 8787
  if (env.PORT !== undefined) {
    port = Number(env.PORT)
    if (!/^\d+$/.test(env.PORT) || port < 1 || port > 65535) throw new Error(`PORT 1-65535 arasında bir tam sayı olmalı: ${env.PORT}`)
  }

  const symbols = env.SYMBOLS
    ? env.SYMBOLS.split(',').map(s => s.trim()).filter(Boolean)
    : ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']

  // Host başlığı izin listesi (DNS rebinding / CSRF savunması); ad karşılaştırması harfe duyarsız.
  const bound = isIP(host) === 6 ? `[${host}]` : host
  const allowedHosts = [...new Set([
    `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `${bound}:${port}`,
    ...(env.ALLOWED_HOSTS ?? '').split(',').map(s => s.trim()).filter(Boolean),
  ].map(h => h.toLowerCase()))]

  const telegramToken = env.TELEGRAM_BOT_TOKEN?.trim() || null
  let telegramChatId: number | null = null
  const rawChat = env.TELEGRAM_CHAT_ID?.trim()
  if (rawChat) {
    // Grup/kanal kimlikleri negatiftir. Değer yazılmaz (yanlışlıkla token yapıştırılmış olabilir).
    if (/^-?\d+$/.test(rawChat) && Number.isSafeInteger(Number(rawChat))) telegramChatId = Number(rawChat)
    else console.warn('[config] TELEGRAM_CHAT_ID bir tam sayı değil; Telegram sohbeti bağlı değil sayılıyor')
  }

  return { host, port, dbPath: env.DB_PATH || 'data/radar.db', symbols, allowedHosts, telegramToken, telegramChatId }
}
