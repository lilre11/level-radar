import type { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { serveStatic } from '@hono/node-server/serve-static'
import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { InstrumentInfo, Tf } from '../../shared/types.ts'
import { MIN, tfStart } from '../../shared/time.ts'
import type { Bus } from '../bus.ts'
import { lastCandleTs } from '../db/candles.ts'
import { listAlerts } from '../db/alerts.ts'
import type { AlertQuery } from '../db/alerts.ts'
import { addManualLevel, deleteManualLevel } from '../db/levels.ts'
import { getSignal, listSignals, listSignalUpdates, setUserAction } from '../db/signals.ts'
import type { SignalQuery } from '../db/signals.ts'
import { queryTfCandles } from '../db/tf.ts'
import type { LevelEngine } from '../levels/engine.ts'
import type { PositionSettings } from '../signals/settings.ts'
import { currentParamVersion, loadPositionSettings, loadSignalSettings, savePositionSettings } from '../signals/settings.ts'
import { computeStats } from '../signals/stats.ts'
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

const API_TFS: readonly Tf[] = ['1m', '5m', '15m', '1h', '4h', '1d', '1w', '1M']
const DEFAULT_LIMIT = 500
const MAX_LIMIT = 1500
const MAX_LABEL = 40
const SIGNAL_TFS: readonly string[] = ['1m', '5m', '15m', '1h', '4h']
const SIGNAL_TRIGGERS: readonly string[] = ['reaction', 'crt', 'breakout']
const SIGNAL_DEFAULT_LIMIT = 50
const SIGNAL_MAX_LIMIT = 200
/** İstatistik için fiilen sınırsız (kişisel araç: satır sayısı küçük). */
const STATS_ROW_LIMIT = 1_000_000

/** Sorgudaki tam sayı (≥ min): yoksa null, geçersizse 'bad'. */
function uint(raw: string | undefined, min: number): number | null | 'bad' {
  if (raw === undefined) return null
  return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) && Number(raw) >= min ? Number(raw) : 'bad'
}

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
    // end (isteğe bağlı, UTC ms): yalnızca bu andan önceki 1m mumlarla oluşan son `limit` çubuk; yoksa en son çubuklar.
    const end = uint(c.req.query('end'), 0)
    if (end === 'bad') return bad('end ms cinsinden bir tam sayı olmalı')

    const lastTs = lastCandleTs(d.db, symbol)
    if (lastTs === null) return c.json([])
    const toTs = Math.min(lastTs + MIN, end ?? Infinity)
    if (toTs <= 0) return c.json([])
    let fromTs = tfStart(toTs - 1, tf as Tf)
    for (let i = 1; i < limit; i++) fromTs = tfStart(fromTs - 1, tf as Tf)
    return c.json(queryTfCandles(d.db, symbol, tf as Tf, fromTs, toTs).slice(-limit))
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

  /** Süzgeç sorgusu (liste ve istatistik ortak). Geçersiz parametrede hata iletisi döner. */
  const signalFilter = (c: Context, withPaging: boolean): Omit<SignalQuery, 'limit'> | string => {
    const q: Omit<SignalQuery, 'limit'> = {}
    const symbol = c.req.query('symbol')
    if (symbol !== undefined) {
      if (!known.has(symbol)) return 'Bilinmeyen sembol'
      q.symbol = symbol
    }
    const sent = c.req.query('sent') ?? 'sent'
    if (sent !== 'all' && sent !== 'sent' && sent !== 'unsent') return 'sent şunlardan biri olmalı: all, sent, unsent'
    if (sent !== 'all') q.sent = sent === 'sent'
    const taken = c.req.query('taken') ?? 'all'
    if (taken !== 'all' && taken !== 'taken') return 'taken şunlardan biri olmalı: all, taken'
    if (taken === 'taken') q.taken = true
    const version = uint(c.req.query('version'), 1)
    if (version === 'bad') return 'version 1 ya da daha büyük bir tam sayı olmalı'
    if (version !== null) q.paramVersion = version
    if (!withPaging) return q

    const tf = c.req.query('tf')
    if (tf !== undefined) {
      if (!SIGNAL_TFS.includes(tf)) return `tf şunlardan biri olmalı: ${SIGNAL_TFS.join(', ')}`
      q.tf = tf as SignalQuery['tf']
    }
    const trigger = c.req.query('trigger')
    if (trigger !== undefined) {
      if (!SIGNAL_TRIGGERS.includes(trigger)) return `trigger şunlardan biri olmalı: ${SIGNAL_TRIGGERS.join(', ')}`
      q.trigger = trigger as SignalQuery['trigger']
    }
    for (const [name, key, min] of [['from', 'fromTs', 0], ['to', 'toTs', 0], ['beforeId', 'beforeId', 1]] as const) {
      const v = uint(c.req.query(name), min)
      if (v === 'bad') return `${name} geçersiz`
      if (v !== null) q[key] = v
    }
    return q
  }

  app.get('/api/signals', c => {
    const q = signalFilter(c, true)
    if (typeof q === 'string') return bad(q)
    const limit = uint(c.req.query('limit'), 1)
    if (limit === 'bad') return bad('limit 1 ya da daha büyük bir tam sayı olmalı')
    return c.json(listSignals(d.db, { ...q, limit: Math.min(limit ?? SIGNAL_DEFAULT_LIMIT, SIGNAL_MAX_LIMIT) }))
  })

  // Seviye dokunma alarmları, en yeni başta; `to` hariç.
  app.get('/api/alerts', c => {
    const q: Omit<AlertQuery, 'limit'> = {}
    const symbol = c.req.query('symbol')
    if (symbol !== undefined) {
      if (!known.has(symbol)) return bad('Bilinmeyen sembol')
      q.symbol = symbol
    }
    for (const [name, key] of [['from', 'fromTs'], ['to', 'toTs']] as const) {
      const v = uint(c.req.query(name), 0)
      if (v === 'bad') return bad(`${name} geçersiz`)
      if (v !== null) q[key] = v
    }
    const limit = uint(c.req.query('limit'), 1)
    if (limit === 'bad') return bad('limit 1 ya da daha büyük bir tam sayı olmalı')
    return c.json(listAlerts(d.db, { ...q, limit: Math.min(limit ?? SIGNAL_DEFAULT_LIMIT, SIGNAL_MAX_LIMIT) }))
  })

  // /stats, :id'den önce tanımlanmalı.
  app.get('/api/signals/stats', c => {
    const q = signalFilter(c, false)
    if (typeof q === 'string') return bad(q)
    return c.json(computeStats(listSignals(d.db, { ...q, limit: STATS_ROW_LIMIT })))
  })

  app.get('/api/signals/:id', c => {
    const raw = c.req.param('id')
    const signal = /^\d+$/.test(raw) ? getSignal(d.db, Number(raw)) : null
    if (!signal) return c.json({ error: 'Sinyal bulunamadı' }, 404)
    return c.json({ signal, updates: listSignalUpdates(d.db, signal.id) })
  })

  app.post('/api/signals/:id/action', async c => {
    const raw = c.req.param('id')
    if (!/^\d+$/.test(raw)) return c.json({ error: 'Sinyal bulunamadı' }, 404)
    let body: unknown
    try { body = await c.req.json() } catch { return bad('Geçersiz JSON') }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return bad('Gövde bir nesne olmalı')
    const { action } = body as Record<string, unknown>
    if (action !== 'taken' && action !== 'skipped' && action !== null) return bad("action 'taken', 'skipped' ya da null olmalı")
    const id = Number(raw)
    if (!setUserAction(d.db, id, action)) return c.json({ error: 'Sinyal bulunamadı' }, 404)
    return c.json(getSignal(d.db, id))
  })

  app.get('/api/settings/position', c => c.json(loadPositionSettings(d.db)))

  // Eksik alanlar mevcut değeri korur; doğrulamayı savePositionSettings yapar.
  app.put('/api/settings/position', async c => {
    let body: unknown
    try { body = await c.req.json() } catch { return bad('Geçersiz JSON') }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return bad('Gövde bir nesne olmalı')
    const { balance, riskPct, feePct } = { ...loadPositionSettings(d.db), ...body as Record<string, unknown> }
    try {
      savePositionSettings(d.db, { balance, riskPct, feePct } as PositionSettings)
    } catch (err) {
      return bad(err instanceof Error ? err.message : 'Geçersiz ayar')
    }
    return c.json(loadPositionSettings(d.db))
  })

  // P2-K5: salt okunur; yazan arayüz Aşama 3'te.
  app.get('/api/settings/signal', c => {
    const settings = loadSignalSettings(d.db)
    return c.json({ settings, paramVersion: currentParamVersion(d.db, d.engine.settings(), settings, Date.now()) })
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
