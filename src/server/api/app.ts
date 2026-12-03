import type { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { serveStatic } from '@hono/node-server/serve-static'
import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { InstrumentInfo, Tf } from '../../shared/types.ts'
import { MIN, tfStart } from '../../shared/time.ts'
import type { Bus } from '../bus.ts'
import { lastCandleTs } from '../db/candles.ts'
import { addManualLevel, deleteManualLevel } from '../db/levels.ts'
import { queryTfCandles } from '../db/tf.ts'
import type { LevelEngine } from '../levels/engine.ts'
import type { Health } from '../system/health.ts'
import { sseHandler } from './sse.ts'

interface Deps {
  db: DatabaseSync
  bus: Bus
  engine: LevelEngine
  health: Health
  instruments: InstrumentInfo[]
  staticDir?: string
  /** İzin verilen Host başlıkları (host:port). */
  allowedHosts: string[]
}

const API_TFS: readonly Tf[] = ['15m', '1h', '4h', '1d', '1w', '1M']
const DEFAULT_LIMIT = 500
const MAX_LIMIT = 1500
const MAX_LABEL = 40

export function createApi(d: Deps): Hono {
  const app = new Hono()
  const known = new Set(d.instruments.map(i => i.instId))
  const bad = (msg: string) => Response.json({ error: msg }, { status: 400 })

  const allowedHosts = new Set(d.allowedHosts)
  const allowedOrigins = new Set(d.allowedHosts.map(h => `http://${h}`))

  // DNS rebinding ve CSRF: Host izin listesinde olmalı; değiştiren isteklerde JSON içerik türü ve aynı kökenli Origin.
  app.use('*', async (c, next) => {
    const host = c.req.header('host')?.toLowerCase()
    if (!host || !allowedHosts.has(host)) return c.json({ error: 'Host izinli değil' }, 403)
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
        return c.json({ error: 'Content-Type application/json olmalı' }, 415)
      }
      const origin = c.req.header('origin')
      if (origin !== undefined && !allowedOrigins.has(origin)) return c.json({ error: 'Origin izinli değil' }, 403)
    }
    await next()
  })

  app.onError((err, c) => {
    console.error('[api]', c.req.method, c.req.path, err)
    return c.json({ error: 'Sunucu hatası' }, 500)
  })

  app.get('/api/instruments', c => c.json(d.instruments))

  app.get('/api/candles', c => {
    const symbol = c.req.query('symbol') ?? ''
    const tf = c.req.query('tf') ?? ''
    const limitRaw = c.req.query('limit')
    if (!known.has(symbol)) return bad('Bilinmeyen sembol')
    if (!API_TFS.includes(tf as Tf)) return bad(`tf şunlardan biri olmalı: ${API_TFS.join(', ')}`)
    const limit = limitRaw === undefined ? DEFAULT_LIMIT : /^\d+$/.test(limitRaw) ? Number(limitRaw) : NaN
    if (!(limit >= 1 && limit <= MAX_LIMIT)) return bad(`limit 1-${MAX_LIMIT} arasında olmalı`)

    const lastTs = lastCandleTs(d.db, symbol)
    if (lastTs === null) return c.json([])
    let fromTs = tfStart(lastTs, tf as Tf)
    for (let i = 1; i < limit; i++) fromTs = tfStart(fromTs - 1, tf as Tf)
    return c.json(queryTfCandles(d.db, symbol, tf as Tf, fromTs, lastTs + MIN).slice(-limit))
  })

  app.get('/api/levels', c => {
    const symbol = c.req.query('symbol') ?? ''
    if (!known.has(symbol)) return bad('Bilinmeyen sembol')
    return c.json(d.engine.get(symbol))
  })

  app.post('/api/levels/manual', async c => {
    let body: unknown
    try { body = await c.req.json() } catch { return bad('Geçersiz JSON') }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return bad('Gövde bir nesne olmalı')
    const { symbol, price, label = '' } = body as Record<string, unknown>
    if (typeof symbol !== 'string' || !known.has(symbol)) return bad('Bilinmeyen sembol')
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return bad('Fiyat sıfırdan büyük sonlu bir sayı olmalı')
    if (typeof label !== 'string') return bad('Etiket metin olmalı')
    const text = label.trim()
    if (text.length > MAX_LABEL) return bad(`Etiket en çok ${MAX_LABEL} karakter olabilir`)
    const id = addManualLevel(d.db, symbol, price, text)
    d.engine.recompute(symbol)
    return c.json({ id }, 201)
  })

  app.delete('/api/levels/manual/:id', c => {
    const raw = c.req.param('id')
    if (!/^\d+$/.test(raw)) return c.json({ error: 'Seviye bulunamadı' }, 404)
    const id = Number(raw)
    const row = d.db.prepare('SELECT symbol FROM levels_manual WHERE id = ?').get(id) as { symbol: string } | undefined
    if (!row || !deleteManualLevel(d.db, id)) return c.json({ error: 'Seviye bulunamadı' }, 404)
    d.engine.recompute(row.symbol)
    return c.body(null, 204)
  })

  app.get('/api/system', c => c.json(d.health.snapshot()))

  app.get('/api/stream', sseHandler(d.bus))

  app.all('/api/*', c => c.json({ error: 'Bulunamadı' }, 404))

  if (d.staticDir) {
    const root = relative(process.cwd(), d.staticDir) || '.'
    const indexPath = join(d.staticDir, 'index.html')
    app.use('*', serveStatic({ root }))
    app.get('*', c => c.html(readFileSync(indexPath, 'utf8')))
  }
  return app
}
