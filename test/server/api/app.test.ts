import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { Bus } from '../../../src/server/bus.ts'
import { LevelEngine } from '../../../src/server/levels/engine.ts'
import { Health } from '../../../src/server/system/health.ts'
import { createApi } from '../../../src/server/api/app.ts'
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

let db: DatabaseSync
let bus: Bus
let engine: LevelEngine
let health: Health
let app: ReturnType<typeof createApi>
let dir: string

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
  app = createApi({ db, bus, engine, health, instruments, staticDir })
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'radar-api-')); setup() })
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.useRealTimers() })

const post = (body: unknown) => app.request('/api/levels/manual', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
})

describe('GET /api/instruments', () => {
  it('enstrümanları döner', async () => {
    const res = await app.request('/api/instruments')
    expect(await res.json()).toEqual(instruments)
  })
})

describe('GET /api/candles', () => {
  it('son 3 saatlik mumu artan sırada döner', async () => {
    const res = await app.request(`/api/candles?symbol=${BTC}&tf=1h&limit=3`)
    expect(res.status).toBe(200)
    const body = await res.json() as Candle[]
    expect(body).toHaveLength(3)
    const last = START + 10 * DAY - HOUR
    expect(body.map(c => c.ts)).toEqual([last - 2 * HOUR, last - HOUR, last])
  })

  it('1w ve 1M kabul edilir', async () => {
    const w = await app.request(`/api/candles?symbol=${BTC}&tf=1w&limit=2`)
    expect(w.status).toBe(200)
    expect((await w.json() as Candle[]).length).toBeGreaterThan(0)
    expect((await app.request(`/api/candles?symbol=${BTC}&tf=1M`)).status).toBe(200)
  })

  it('verisi olmayan sembol boş dizi döner', async () => {
    const res = await app.request(`/api/candles?symbol=${ETH}&tf=1h`)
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
    const res = await app.request(`/api/candles?${q}`)
    expect(res.status).toBe(400)
    expect(await res.json()).toHaveProperty('error')
  })
})

describe('/api/levels', () => {
  it('bilinmeyen sembol 400', async () => {
    expect((await app.request('/api/levels?symbol=XXX')).status).toBe(400)
  })

  it('geçerli POST 201 ve sonraki /api/levels yanıtında MANUAL:<id>', async () => {
    const res = await post({ symbol: BTC, price: 123.5, label: '  hedef  ' })
    expect(res.status).toBe(201)
    const { id } = await res.json() as { id: number }
    const payload = await (await app.request(`/api/levels?symbol=${BTC}`)).json() as LevelsPayload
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
    expect((await app.request(`/api/levels/manual/${id}`, { method: 'DELETE' })).status).toBe(204)
    expect(spy).toHaveBeenCalled()
    const payload = await (await app.request(`/api/levels?symbol=${BTC}`)).json() as LevelsPayload
    expect(payload.levels.some(l => l.id === `MANUAL:${id}`)).toBe(false)
    expect((await app.request(`/api/levels/manual/${id}`, { method: 'DELETE' })).status).toBe(404)
    expect((await app.request('/api/levels/manual/9999', { method: 'DELETE' })).status).toBe(404)
    expect((await app.request('/api/levels/manual/abc', { method: 'DELETE' })).status).toBe(404)
  })
})

describe('/api/system', () => {
  it('durum özetini döner', async () => {
    const st: StreamStatus = { name: 'okx-public', connected: true, connectedSince: 1, lastMessageAt: 2, reconnects: 0 }
    health = new Health({
      bus, db, dbPath: ':memory:', feedStatuses: () => [st], symbols: [BTC, ETH], licenceNotice: 'NOTICE', now: () => NOW,
    })
    health.start()
    app = createApi({ db, bus, engine, health, instruments })
    bus.emit('backfill:progress', { symbol: BTC, doneMs: 5, totalMs: 10 })
    const s = await (await app.request('/api/system')).json() as Record<string, unknown>
    expect(s.streams).toEqual([st])
    expect(s.backfill).toEqual([{ symbol: BTC, doneMs: 5, totalMs: 10 }])
    expect(s.licenceNotice).toBe('NOTICE')
    expect(s.dbSizeBytes).toBe(0)
    expect(s.gaps).toEqual([])
    // BTC: veri başlangıcı 7 gün öncesinden eski değil, NOW'a kadar tam → 0; ETH verisiz → 0
    expect(s.missingMinutes7d).toEqual({ [BTC]: 0, [ETH]: 0 })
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
    const res = await app.request('/api/stream', { signal: ac.signal })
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

  it('istemci kapanınca abonelikler bırakılır', async () => {
    const s = await connect()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await s.close()
    await new Promise(r => setTimeout(r, 20))
    bus.emit('ticker', { symbol: BTC, last: 1, open24h: 1, ts: 1 })
    bus.emit('levels:update', { symbol: BTC, levels: [], zones: [], tol: 1, price: null })
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('15 sn\'de bir yorum satırı (kalp atışı) gönderilir', async () => {
    vi.useFakeTimers()
    const res = await app.request('/api/stream')
    const reader = res.body!.getReader()
    const p = reader.read()
    await vi.advanceTimersByTimeAsync(15_000)
    const { value } = await p
    expect(new TextDecoder().decode(value)).toMatch(/^: /)
    await reader.cancel()
  })
})

describe('statik dosyalar', () => {
  it('staticDir yokken bilinmeyen yol 404', async () => {
    expect((await app.request('/nope')).status).toBe(404)
  })

  it('staticDir ile dosya, SPA yedeği ve /api 404 JSON', async () => {
    writeFileSync(join(dir, 'index.html'), '<html>spa</html>')
    writeFileSync(join(dir, 'a.txt'), 'dosya')
    setup(dir)
    expect(await (await app.request('/a.txt')).text()).toBe('dosya')
    expect(await (await app.request('/baska/yol')).text()).toContain('spa')
    const r = await app.request('/api/yok')
    expect(r.status).toBe(404)
    expect(await r.json()).toHaveProperty('error')
  })
})
