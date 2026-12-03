export interface Config { host: string; port: number; dbPath: string; symbols: string[] }

export function loadConfig(env: Record<string, string | undefined>): Config {
  const host = env.HOST || '127.0.0.1'
  if (host === '0.0.0.0' || host === '::') throw new Error('HOST 0.0.0.0 olamaz: arayüzün giriş ekranı yok')

  let port = 8787
  if (env.PORT !== undefined) {
    port = Number(env.PORT)
    if (!/^\d+$/.test(env.PORT) || port < 1 || port > 65535) throw new Error(`PORT 1-65535 arasında bir tam sayı olmalı: ${env.PORT}`)
  }

  const symbols = env.SYMBOLS
    ? env.SYMBOLS.split(',').map(s => s.trim()).filter(Boolean)
    : ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']

  return { host, port, dbPath: env.DB_PATH || 'data/radar.db', symbols }
}
