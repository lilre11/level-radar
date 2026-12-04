import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { Bus } from '../../../src/server/bus.ts'
import { LevelEngine } from '../../../src/server/levels/engine.ts'
import { Health } from '../../../src/server/system/health.ts'
import { createApi } from '../../../src/server/api/app.ts'
import { loadConfig } from '../../../src/server/config.ts'
import { DAY, HOUR } from '../../../src/shared/time.ts'
import type { Candle, InstrumentInfo, LevelsPayload, StreamStatus } from '../../../src/shared/types.ts'
import { makeCandles } from '../../helpers/candles.ts'

const BTC = 'BTC-USDT-SWAP'
const ETH = 'ETH-USDT-SWAP'
const instruments: InstrumentInfo[] = [
  { instId: BTC, ctVal: 0.01, tickSz: 0.1, lotSz: 1 },
  { instId: ETH, ctVal: 0.1, tickSz: 0.01, lotSz: 1 },
]
const START = Date.UTC(2026, 0, 1)
const NOW = START + 10 * DAY
const ALLOWED = ['localhost:8787', '127.0.0.1:8787', 'pc.tail.ts.net:8787']
const JSON_H = { 'content-type': 'application/json' }

let db: DatabaseSync
let bus: Bus
let engine: LevelEngine
let health: Health
let app: ReturnType<typeof createApi>
let dir: string

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  if (!headers.has('host')) headers.set('host', 'localhost:8787')
  if (init.method && init.method !== 'GET' && !headers.has('content-type')) headers.set('content-type', 'application/json')
  return app.request(path, { ...init, headers })
}

function setup(staticDir?: string) {
  db = openDb(':memory:')
  bus = new Bus()
  upsertCandles(db, BTC, makeCandles(START, 10 * 24 * 60, i => ({ o: 100 + i, h: 101 + i, l: 99 + i, c: 100 + i })))
  engine = new LevelEngine({ db, bus, instruments, now: () => NOW })
  engine.init()
  health = new Health({
    bus, db, dbPath: ':memory:', feedStatuses: () => [], symbols: [BTC, ETH],
    licenceNotice: 'NOTICE', now: () => NOW,
  })
  health.start()
  app = createApi({ db, bus, engine, health, instruments, staticDir, allowedHosts: ALLOWED })
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'radar-api-')); setup() })
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.useRealTimers() })

const post = (body: unknown, headers: Record<string, string> = {}) => call('/api/levels/manual', {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
})

describe('GET /api/instruments', () => {
  it('enstrümanları döner', async () => {
    const res = await call('/api/instruments')
    expect(await res.json()).toEqual(instruments)
  })
})

describe('GET /api/candles', () => {
  it('son 3 saatlik mumu artan sırada döner', async () => {
    const res = await call(`/api/candles?symbol=${BTC}&tf=1h&limit=3`)
    expect(res.status).toBe(200)
    const body = await res.json() as Candle[]
    expect(body).toHaveLength(3)
    const last = START + 10 * DAY - HOUR
    expect(body.map(c => c.ts)).toEqual([last - 2 * HOUR, last - HOUR, last])
  })

  it('1w ve 1M kabul edilir', async () => {
    const w = await call(`/api/candles?symbol=${BTC}&tf=1w&limit=2`)
    expect(w.status).toBe(200)
    expect((await w.json() as Candle[]).length).toBeGreaterThan(0)
    expect((await call(`/api/candles?symbol=${BTC}&tf=1M`)).status).toBe(200)
  })

  it('verisi olmayan sembol boş dizi döner', async () => {
    const res = await call(`/api/candles?symbol=${ETH}&tf=1h`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([])
  })

  it.each([
    `symbol=XXX&tf=1h`,
    `symbol=${BTC}&tf=2h`,
    `symbol=${BTC}&tf=1m`,
    `symbol=${BTC}&tf=1h&limit=0`,
    `symbol=${BTC}&tf=1h&limit=1501`,
    `symbol=${BTC}&tf=1h&limit=abc`,
    `tf=1h`,
  ])('geçersiz sorgu 400: %s', async q => {
    const res = await call(`/api/candles?${q}`)
    expect(res.status).toBe(400)
    expect(await res.json()).toHaveProperty('error')
  })
})

describe('/api/levels', () => {
  it('bilinmeyen sembol 400', async () => {
    expect((await call('/api/levels?symbol=XXX')).status).toBe(400)
  })

  it('geçerli POST 201 ve sonraki /api/levels yanıtında MANUAL:<id>', async () => {
    const res = await post({ symbol: BTC, price: 123.5, label: '  hedef  ' })
    expect(res.status).toBe(201)
    const { id } = await res.json() as { id: number }
    const payload = await (await call(`/api/levels?symbol=${BTC}`)).json() as LevelsPayload
    const lv = payload.levels.find(l => l.id === `MANUAL:${id}`)
    expect(lv).toMatchObject({ price: 123.5, label: 'hedef' })
  })

  it('etiket isteğe bağlı', async () => {
    expect((await post({ symbol: BTC, price: 5 })).status).toBe(201)
  })

  it.each([
    ['negatif fiyat', { symbol: BTC, price: -1, label: '' }],
    ['sıfır fiyat', { symbol: BTC, price: 0, label: '' }],
    ['string fiyat', { symbol: BTC, price: '5', label: '' }],
    ['null fiyat', { symbol: BTC, price: null, label: '' }],
    ['bilinmeyen sembol', { symbol: 'XXX', price: 5, label: '' }],
    ['uzun etiket', { symbol: BTC, price: 5, label: 'x'.repeat(41) }],
    ['sayı etiket', { symbol: BTC, price: 5, label: 3 }],
    ['dizi gövde', [1]],
  ])('%s → 400', async (_n, body) => {
    const res = await post(body)
    expect(res.status).toBe(400)
    expect(await res.json()).toHaveProperty('error')
  })

  it('bozuk JSON → 400', async () => {
    expect((await post('{nope')).status).toBe(400)
  })

  it('DELETE: var olan 204 ve yeniden hesap, yoksa 404', async () => {
    const { id } = await (await post({ symbol: BTC, price: 77, label: '' })).json() as { id: number }
    const spy = vi.spyOn(engine, 'recompute')
    expect((await call(`/api/levels/manual/${id}`, { method: 'DELETE' })).status).toBe(204)
    expect(spy).toHaveBeenCalled()
    const payload = await (await call(`/api/levels?symbol=${BTC}`)).json() as LevelsPayload
    expect(payload.levels.some(l => l.id === `MANUAL:${id}`)).toBe(false)
    expect((await call(`/api/levels/manual/${id}`, { method: 'DELETE' })).status).toBe(404)
    expect((await call('/api/levels/manual/9999', { method: 'DELETE' })).status).toBe(404)
    expect((await call('/api/levels/manual/abc', { method: 'DELETE' })).status).toBe(404)
  })
})

describe('/api/system', () => {
  it('durum özetini döner', async () => {
    const st: StreamStatus = { name: 'okx-public', connected: true, connectedSince: 1, lastMessageAt: 2, reconnects: 0 }
    health = new Health({
      bus, db, dbPath: ':memory:', feedStatuses: () => [st], symbols: [BTC, ETH], licenceNotice: 'NOTICE', now: () => NOW,
    })
    health.start()
    app = createApi({ db, bus, engine, health, instruments, allowedHosts: ALLOWED })
    bus.emit('backfill:progress', { symbol: BTC, doneMs: 5, totalMs: 10 })
    const s = await (await call('/api/system')).json() as Record<string, unknown>
    expect(s.streams).toEqual([st])
    expect(s.backfill).toEqual([{ symbol: BTC, doneMs: 5, totalMs: 10 }])
    expect(s.licenceNotice).toBe('NOTICE')
    expect(s.telegram).toBe('disabled') // telegramStatus verilmediyse
    expect(s.dbSizeBytes).toBe(0)
    expect(s.gaps).toEqual([])
    // BTC: veri başlangıcı 7 gün öncesinden eski değil, NOW'a kadar tam → 0; ETH verisiz → 0
    expect(s.missingMinutes7d).toEqual({ [BTC]: 0, [ETH]: 0 })
  })

  it('telegram: bildirim katmanının durumunu yansıtır', () => {
    const h = new Health({
      bus, db, dbPath: ':memory:', feedStatuses: () => [], symbols: [BTC], licenceNotice: 'NOTICE', now: () => NOW,
      telegramStatus: () => 'running',
    })
    expect(h.snapshot().telegram).toBe('running')
  })

  it('missingMinutes7d: son 7 gündeki eksik dakikaları sayar', () => {
    db.prepare('DELETE FROM candles_1m WHERE symbol = ? AND ts >= ? AND ts < ?').run(BTC, NOW - 2 * HOUR, NOW - HOUR)
    expect(health.snapshot().missingMinutes7d[BTC]).toBe(60)
  })

  it('missingMinutes7d: veri başlangıcından itibaren sayılır', () => {
    db.prepare('DELETE FROM candles_1m WHERE symbol = ?').run(BTC)
    upsertCandles(db, BTC, makeCandles(NOW - 2 * HOUR, 120))
    expect(health.snapshot().missingMinutes7d[BTC]).toBe(0)
  })
})

describe('GET /api/stream', () => {
  async function connect() {
    const ac = new AbortController()
    const res = await call('/api/stream', { signal: ac.signal })
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const reader = res.body!.getReader()
    const dec = new TextDecoder()
    let buf = ''
    const next = async (): Promise<string> => {
      while (!buf.includes('\n\n')) {
        const { value, done } = await reader.read()
        if (done) throw new Error('stream bitti')
        buf += dec.decode(value, { stream: true })
      }
      const i = buf.indexOf('\n\n')
      const chunk = buf.slice(0, i)
      buf = buf.slice(i + 2)
      return chunk
    }
    return { next, close: () => reader.cancel() }
  }
  const parse = (chunk: string) => ({
    event: /^event: (.*)$/m.exec(chunk)?.[1],
    data: JSON.parse(/^data: (.*)$/m.exec(chunk)![1]!),
  })

  it('ticker → price olayı', async () => {
    const s = await connect()
    bus.emit('ticker', { symbol: BTC, last: 100, open24h: 90, ts: 1 })
    const e = parse(await s.next())
    expect(e.event).toBe('price')
    expect(e.data).toEqual({ symbol: BTC, last: 100, open24h: 90, ts: 1 })
    await s.close()
  })

  it('candle, levels ve system olayları', async () => {
    const s = await connect()
    const candle = makeCandles(START, 1)[0]!
    bus.emit('candle1m:forming', { symbol: BTC, candle })
    bus.emit('candle1m:stored', { symbol: BTC, candle, live: true })
    const lv: LevelsPayload = { symbol: BTC, levels: [], zones: [], tol: 1, price: null }
    bus.emit('levels:update', lv)
    const st: StreamStatus = { name: 'x', connected: false, connectedSince: null, lastMessageAt: null, reconnects: 1 }
    bus.emit('stream:status', st)
    const got = [parse(await s.next()), parse(await s.next()), parse(await s.next()), parse(await s.next())]
    expect(got[0]).toEqual({ event: 'candle', data: { symbol: BTC, candle, closed: false } })
    expect(got[1]).toEqual({ event: 'candle', data: { symbol: BTC, candle, closed: true } })
    expect(got[2]).toEqual({ event: 'levels', data: lv })
    expect(got[3]).toEqual({ event: 'system', data: st })
    await s.close()
  })

  it('catchup:done → catchup, backfill:progress → backfill olayı', async () => {
    const s = await connect()
    bus.emit('catchup:done', { reason: 'uyanma', candlesOnly: false, at: 123 })
    bus.emit('backfill:progress', { symbol: BTC, doneMs: 5, totalMs: 10 })
    expect(parse(await s.next())).toEqual({ event: 'catchup', data: { reason: 'uyanma', candlesOnly: false, at: 123 } })
    expect(parse(await s.next())).toEqual({ event: 'backfill', data: { symbol: BTC, doneMs: 5, totalMs: 10 } })
    await s.close()
  })

  it('price sembol başına 250 ms pencerede kısılır, sonuncu gönderilir', async () => {
    const s = await connect()
    const t = (last: number) => bus.emit('ticker', { symbol: BTC, last, open24h: 1, ts: last })
    t(1); t(2); t(3)
    bus.emit('ticker', { symbol: ETH, last: 50, open24h: 1, ts: 50 })
    const a = parse(await s.next()); const b = parse(await s.next())
    expect([a.data.last, b.data.last].sort((x, y) => x - y)).toEqual([1, 50])
    const c = parse(await s.next())
    expect(c.data).toMatchObject({ symbol: BTC, last: 3 })
    await s.close()
  })

  /** bus.on aboneliklerini sayar: canlı abonelik sayısını döner. */
  function countSubs() {
    const orig = bus.on.bind(bus)
    const state = { live: 0, total: 0 }
    vi.spyOn(bus, 'on').mockImplementation(((k: never, fn: never) => {
      state.live++; state.total++
      const un = orig(k, fn)
      return () => { state.live--; un() }
    }) as typeof bus.on)
    return state
  }

  it('istemci kapanınca tüm abonelikler bırakılır', async () => {
    const subs = countSubs()
    const s = await connect()
    expect(subs.total).toBeGreaterThanOrEqual(5)
    expect(subs.live).toBe(subs.total)
    await s.close()
    await new Promise(r => setTimeout(r, 20))
    expect(subs.live).toBe(0)
  })

  it('HEAD 200 text/event-stream döner ve abonelik bırakmaz', async () => {
    const subs = countSubs()
    for (let i = 0; i < 3; i++) {
      const res = await call('/api/stream', { method: 'HEAD' })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/event-stream')
      expect(res.body).toBeNull()
    }
    await new Promise(r => setTimeout(r, 20))
    expect(subs.live).toBe(0)
  })

  it('bekleyen price zamanlayıcısı abort ile temizlenir ve sonra yazılmaz', async () => {
    vi.useFakeTimers()
    const subs = countSubs()
    const res = await call('/api/stream')
    const reader = res.body!.getReader()
    const t = (last: number) => bus.emit('ticker', { symbol: BTC, last, open24h: 1, ts: last })
    t(1); t(2) // 1 hemen gider, 2 bekler (250 ms zamanlayıcı + 15 sn kalp atışı)
    expect(vi.getTimerCount()).toBe(2)
    await reader.cancel()
    await vi.advanceTimersByTimeAsync(0)
    expect(subs.live).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('15 sn\'de bir adlandırılmış ping olayı (kalp atışı) gönderilir', async () => {
    vi.useFakeTimers()
    const res = await call('/api/stream')
    const reader = res.body!.getReader()
    const p = reader.read()
    await vi.advanceTimersByTimeAsync(15_000)
    const { value } = await p
    expect(new TextDecoder().decode(value)).toBe('event: ping\ndata: {}\n\n')
    await reader.cancel()
  })
})

describe('statik dosyalar', () => {
  it('staticDir yokken bilinmeyen yol 404', async () => {
    expect((await call('/nope')).status).toBe(404)
  })

  it('staticDir ile dosya, SPA yedeği ve /api 404 JSON', async () => {
    writeFileSync(join(dir, 'index.html'), '<html>spa</html>')
    writeFileSync(join(dir, 'a.txt'), 'dosya')
    setup(dir)
    expect(await (await call('/a.txt')).text()).toBe('dosya')
    expect(await (await call('/baska/yol')).text()).toContain('spa')
    const r = await call('/api/yok')
    expect(r.status).toBe(404)
    expect(await r.json()).toHaveProperty('error')
  })
})

describe('hata işleyici', () => {
  it('beklenmeyen hata JSON 500 döner ve sunucuda loglanır', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(engine, 'get').mockImplementation(() => { throw new Error('boom') })
    const res = await call(`/api/levels?symbol=${BTC}`)
    expect(res.status).toBe(500)
    expect(await res.json()).toHaveProperty('error')
    expect(log).toHaveBeenCalled()
    log.mockRestore()
  })

  it('index.html yoksa SPA yedeği JSON 500 döner', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    setup(dir)
    const res = await call('/baska')
    expect(res.status).toBe(500)
    expect(await res.json()).toHaveProperty('error')
    log.mockRestore()
  })
})

describe('Host / Origin / Content-Type koruması', () => {
  it('yanlış Host: GET ve POST 403', async () => {
    const g = await call('/api/instruments', { headers: { host: 'evil.example:8787' } })
    expect(g.status).toBe(403)
    expect(await g.json()).toHaveProperty('error')
    expect((await post({ symbol: BTC, price: 5 }, { host: 'evil.example:8787' })).status).toBe(403)
    expect((await call('/api/stream', { headers: { host: 'evil.example:8787' } })).status).toBe(403)
  })

  it('Host başlığı yoksa 403', async () => {
    const res = await app.request('/api/instruments')
    expect(res.status).toBe(403)
  })

  it('izinli Host 200 (ALLOWED_HOSTS girdisi dahil)', async () => {
    expect((await call('/api/instruments', { headers: { host: 'pc.tail.ts.net:8787' } })).status).toBe(200)
    expect((await call('/api/instruments', { headers: { host: '127.0.0.1:8787' } })).status).toBe(200)
  })

  it('Host karşılaştırması büyük/küçük harfe duyarsız', async () => {
    expect((await call('/api/instruments', { headers: { host: 'PC.Tail.TS.net:8787' } })).status).toBe(200)
    expect((await call('/api/instruments', { headers: { host: 'LOCALHOST:8787' } })).status).toBe(200)
    // İzin listesi büyük harfli verilse de (config küçültür) eşleşir; Origin da küçük harfle kabul edilir.
    app = createApi({ db, bus, engine, health, instruments, allowedHosts: loadConfig({ ALLOWED_HOSTS: 'LAPTOP:8787' }).allowedHosts })
    expect((await call('/api/instruments', { headers: { host: 'laptop:8787' } })).status).toBe(200)
    expect((await call('/api/instruments', { headers: { host: 'Laptop:8787' } })).status).toBe(200)
    expect((await post({ symbol: BTC, price: 5 }, { host: 'laptop:8787', origin: 'http://laptop:8787' })).status).toBe(201)
  })

  it('POST text/plain 415', async () => {
    const res = await post(JSON.stringify({ symbol: BTC, price: 5 }), { 'content-type': 'text/plain' })
    expect(res.status).toBe(415)
    expect(await res.json()).toHaveProperty('error')
  })

  it('DELETE de JSON içerik türü ister', async () => {
    const res = await app.request('/api/levels/manual/1', { method: 'DELETE', headers: { host: 'localhost:8787' } })
    expect(res.status).toBe(415)
  })

  it('yabancı Origin 403, izinli Origin 201', async () => {
    expect((await post({ symbol: BTC, price: 5 }, { origin: 'http://evil.example' })).status).toBe(403)
    expect((await post({ symbol: BTC, price: 5 }, { origin: 'https://localhost:8787' })).status).toBe(403)
    expect((await post({ symbol: BTC, price: 5 }, { origin: 'http://localhost:8787' })).status).toBe(201)
    expect((await post({ symbol: BTC, price: 5 }, { origin: 'http://pc.tail.ts.net:8787', host: 'pc.tail.ts.net:8787' })).status).toBe(201)
  })
})

describe('statik dosya yol geçişi', () => {
  it('üst dizindeki dosya sızmaz', async () => {
    const pub = join(dir, 'public')
    mkdirSync(pub)
    writeFileSync(join(pub, 'index.html'), '<html>spa</html>')
    writeFileSync(join(dir, 'secret.txt'), 'GIZLI-ICERIK')
    setup(pub)
    for (const path of ['/..%2fsecret.txt', '/%2e%2e/secret.txt', '/../secret.txt', '/%2e%2e%2fsecret.txt', '/..%5csecret.txt']) {
      const res = await call(path)
      expect(await res.text()).not.toContain('GIZLI-ICERIK')
    }
  })
})
