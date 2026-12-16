import { existsSync } from 'node:fs'
import type { Http2Bindings, HttpBindings } from '@hono/node-server'
import { loadConfig } from './config.ts'
import { loopbackErrorText, startServers } from './listen.ts'
import { startApp, WEB_DIR } from './startup.ts'

type Handler = (req: Request, env: HttpBindings | Http2Bindings) => Response | Promise<Response>

const cfg = loadConfig(process.env)
if (!existsSync(WEB_DIR)) console.warn('The web UI is not built: run `npm run build` first')

// The port is taken before the database and feeds: a second `npm start` exits immediately without opening anything.
// Until the app is set up, requests get a calm 503.
let handle: Handler = () => new Response('Level Radar is starting; refresh the page in a few seconds.', {
  status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '5' },
})
try {
  await startServers({ host: cfg.host, port: cfg.port, fetch: (req, env) => handle(req, env) })
} catch (err) {
  console.error(loopbackErrorText(err, cfg.port))
  process.exit(1)
}

const app = await startApp(cfg)
handle = (req, env) => app.api.fetch(req, env)
void app.ready.then(() => console.log('Data is up to date, levels computed'))

let stopping = false
const shutdown = async (signal: string) => {
  if (stopping) return
  stopping = true
  console.log(`${signal} received, shutting down...`)
  try {
    await app.stop()
  } finally {
    process.exit(0)
  }
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
