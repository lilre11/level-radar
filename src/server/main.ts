import { existsSync } from 'node:fs'
import { serve } from '@hono/node-server'
import { loadConfig } from './config.ts'
import { startApp, WEB_DIR } from './startup.ts'

const cfg = loadConfig(process.env)
if (!existsSync(WEB_DIR)) console.warn('Arayüz derlenmemiş: önce `npm run build` çalıştırın')

const app = await startApp(cfg)
serve({ fetch: app.api.fetch, hostname: cfg.host, port: cfg.port })
const shownHost = cfg.host.includes(':') ? `[${cfg.host}]` : cfg.host
console.log(`Seviye Radar: http://${shownHost}:${cfg.port}`)
void app.ready.then(() => console.log('Veriler güncel, seviyeler hesaplandı'))

let stopping = false
const shutdown = async (signal: string) => {
  if (stopping) return
  stopping = true
  console.log(`${signal} alındı, kapatılıyor...`)
  try {
    await app.stop()
  } finally {
    process.exit(0)
  }
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
