import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import { Bus } from '../../../src/server/bus.ts'
import { getSignal, insertSignal, insertSignalUpdate } from '../../../src/server/db/signals.ts'
import { insertAlert } from '../../../src/server/db/alerts.ts'
import type { LevelAlert } from '../../../src/shared/alerts.ts'
import { kvSet } from '../../../src/server/db/kv.ts'
import { DEFAULT_SIGNAL_SETTINGS } from '../../../src/server/signals/settings.ts'
import type { Signal, SignalUpdate } from '../../../src/shared/signals.ts'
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

function sigRow(over: Partial<Omit<Signal, 'id'>> = {}): Omit<Signal, 'id'> {
  return {
    ts: 1000, symbol: BTC, tf: '1h', trigger: 'reaction', direction: 'long',
    entry: 100, sl: 95, tp1: 110, tp2: 120, score: 70, scoreParts: [{ key: 'x', points: 10 }],
    zoneMembers: ['a'], families: ['daily'], levelsSnapshot: [], notes: [],
    paramVersion: 1, sent: true, reasons: [], primaryState: null,
    state: 'open', tp1Hit: false, rGross: null, rNet: null, mfeR: 0, maeR: 0,
    resolvedAt: null, lastCheckedTs: 999, userAction: null, telegramMsgId: null,
    ...over,
  }
}
const add = (over: Partial<Omit<Signal, 'id'>> = {}) => insertSignal(db, sigRow(over))
const ids = async (path: string) => (await (await call(path)).json() as Signal[]).map(s => s.id)
const put = (path: string, body: unknown) => call(path, { method: 'PUT', body: JSON.stringify(body) })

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

  it('end: o andan önceki 1m mumlarla biten son N çubuk', async () => {
    const end = START + 3 * DAY + 5 * HOUR
    const res = await call(`/api/candles?symbol=${BTC}&tf=1h&limit=3&end=${end}`)
    expect(res.status).toBe(200)
    const body = await res.json() as Candle[]
    expect(body.map(c => c.ts)).toEqual([end - 3 * HOUR, end - 2 * HOUR, end - HOUR])
  })

  it('end: hizasız uçta son çubuk kısmi; hiçbir mum end ve sonrasını içermez', async () => {
    const end = START + 3 * DAY + 5 * HOUR + 30 * 60_000
    const body = await (await call(`/api/candles?symbol=${BTC}&tf=1h&limit=2&end=${end}`)).json() as Candle[]
    expect(body.map(c => c.ts)).toEqual([START + 3 * DAY + 4 * HOUR, START + 3 * DAY + 5 * HOUR])
    expect(body[1]!.c).toBe(100 + (end - START) / 60_000 - 1)
  })

  it('end: veriden sonraysa end verilmemiş gibi; veriden öncesiyse boş dizi', async () => {
    const all = await (await call(`/api/candles?symbol=${BTC}&tf=1h&limit=5`)).json()
    expect(await (await call(`/api/candles?symbol=${BTC}&tf=1h&limit=5&end=${START + 99 * DAY}`)).json()).toEqual(all)
    expect(await (await call(`/api/candles?symbol=${BTC}&tf=1h&limit=5&end=${START}`)).json()).toEqual([])
    expect(await (await call(`/api/candles?symbol=${BTC}&tf=1h&limit=5&end=0`)).json()).toEqual([])
  })

  it('end ile de limit 1500 ile sınırlı', async () => {
    upsertCandles(db, ETH, makeCandles(START, 20 * 24 * 60)) // 1920 adet 15m çubuk
    const end = START + 18 * DAY
    const body = await (await call(`/api/candles?symbol=${ETH}&tf=15m&limit=1500&end=${end}`)).json() as Candle[]
    expect(body).toHaveLength(1500)
    expect(body.at(-1)!.ts).toBe(end - 15 * 60_000)
    expect((await call(`/api/candles?symbol=${ETH}&tf=15m&limit=1501&end=${end}`)).status).toBe(400)
  })

  it.each(['abc', '-5', '1.5', '', '1e3', '99999999999999999999'])('geçersiz end 400: %s', async v => {
    const res = await call(`/api/candles?symbol=${BTC}&tf=1h&end=${v}`)
    expect(res.status).toBe(400)
    expect(await res.json()).toHaveProperty('error')
  })

  it.each([
    `symbol=XXX&tf=1h`,
    `symbol=${BTC}&tf=2h`,
    `symbol=${BTC}&tf=3m`,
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
    expect(s.profiles1s).toEqual({ done: 0, pending: 0, running: false, lastError: null }) // profileStatus verilmediyse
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

  it('profiles1s: 1 sn profil yeniden kurulumunun durumunu yansıtır', () => {
    const st = { done: 3, pending: 5, running: true, lastError: null }
    const h = new Health({
      bus, db, dbPath: ':memory:', feedStatuses: () => [], symbols: [BTC], licenceNotice: 'NOTICE', now: () => NOW,
      profileStatus: () => st,
    })
    expect(h.snapshot().profiles1s).toEqual(st)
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

  it('signal:new → signal, signal:update → signalUpdate olayı (gönderilmemiş aday dahil)', async () => {
    const s = await connect()
    const sg = { ...sigRow(), id: 7, sent: false } as Signal
    const update: SignalUpdate = { signalId: 7, ts: 5, state: 'sl', price: 95, rGross: -1, rNet: -1.1 }
    bus.emit('signal:new', sg)
    bus.emit('signal:update', { signal: sg, update })
    expect(parse(await s.next())).toEqual({ event: 'signal', data: sg })
    expect(parse(await s.next())).toEqual({ event: 'signalUpdate', data: { signal: sg, update } })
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

describe('GET /api/signals', () => {
  it('varsayılan: yalnız gönderilenler, yeniden eskiye', async () => {
    const a = add(); const b = add({ sent: false }); const c = add()
    expect(await ids('/api/signals')).toEqual([c, a])
    expect(await ids('/api/signals?sent=all')).toEqual([c, b, a])
    expect(await ids('/api/signals?sent=unsent')).toEqual([b])
    expect(await ids('/api/signals?sent=sent')).toEqual([c, a])
  })

  it('süzgeçler: symbol, tf, trigger, taken, version, from/to', async () => {
    const a = add({ symbol: ETH, ts: 100 })
    const b = add({ tf: '15m', ts: 200, userAction: 'taken' })
    const c = add({ trigger: 'crt', ts: 300, paramVersion: 2, userAction: 'skipped' })
    expect(await ids(`/api/signals?symbol=${ETH}`)).toEqual([a])
    expect(await ids('/api/signals?tf=15m')).toEqual([b])
    expect(await ids('/api/signals?trigger=crt')).toEqual([c])
    expect(await ids('/api/signals?taken=taken')).toEqual([b])
    expect(await ids('/api/signals?taken=all')).toEqual([c, b, a])
    expect(await ids('/api/signals?version=2')).toEqual([c])
    expect(await ids('/api/signals?from=200&to=300')).toEqual([b]) // to hariç
  })

  it('sayfalama: limit ve beforeId; limit 200 ile sınırlanır', async () => {
    const all = Array.from({ length: 5 }, () => add())
    expect(await ids('/api/signals?limit=2')).toEqual([all[4], all[3]])
    expect(await ids(`/api/signals?limit=2&beforeId=${all[3]}`)).toEqual([all[2], all[1]])
    expect(await ids('/api/signals?limit=100000')).toHaveLength(5)
    for (let i = 0; i < 250; i++) add()
    expect(await ids('/api/signals?limit=100000')).toHaveLength(200)
    expect(await ids('/api/signals')).toHaveLength(50)
  })

  it('geçersiz parametre 400', async () => {
    for (const q of [
      'symbol=XRP', 'tf=1d', 'trigger=x', 'sent=maybe', 'taken=skipped', 'version=abc', 'version=0', 'from=abc', 'to=-1',
      'limit=0', 'limit=abc', 'limit=1.5', 'beforeId=abc', 'beforeId=0',
    ]) {
      const res = await call(`/api/signals?${q}`)
      expect(res.status, q).toBe(400)
      expect(await res.json()).toHaveProperty('error')
    }
  })
})

describe('GET /api/signals/:id', () => {
  it('sinyal ve güncellemeleri', async () => {
    const id = add()
    insertSignalUpdate(db, { signalId: id, ts: 5, state: 'sl', price: 95, rGross: -1, rNet: -1.1 })
    const res = await call(`/api/signals/${id}`)
    expect(res.status).toBe(200)
    const body = await res.json() as { signal: Signal; updates: SignalUpdate[] }
    expect(body.signal).toEqual(getSignal(db, id))
    expect(body.updates).toEqual([{ signalId: id, ts: 5, state: 'sl', price: 95, rGross: -1, rNet: -1.1 }])
  })

  it('olmayan ya da geçersiz kimlik 404', async () => {
    expect((await call('/api/signals/999')).status).toBe(404)
    expect((await call('/api/signals/abc')).status).toBe(404)
  })
})

describe('GET /api/signals/stats', () => {
  it('computeStats çıktısı; varsayılan yalnız gönderilenler', async () => {
    add({ state: 'sl', rGross: -1, rNet: -1.1, resolvedAt: 2 })
    add({ state: 'tp2', tp1Hit: true, rGross: 3, rNet: 2.9, resolvedAt: 3 })
    add({ sent: false, state: 'sl', rGross: -1, rNet: -1.1, resolvedAt: 2 })
    const res = await call('/api/signals/stats')
    expect(res.status).toBe(200)
    const body = await res.json() as { totals: Record<string, number | null>; breakdown: Array<Record<string, unknown>> }
    expect(body.totals).toMatchObject({ n: 2, decided: 2, slPct: 50, tp2Pct: 50, tp1Pct: 50, open: 0 })
    expect(body.breakdown).toHaveLength(1)
    expect(body.breakdown[0]).toMatchObject({ trigger: 'reaction', tf: '1h', family: 'daily', n: 2, lowSample: true })
    const all = await (await call('/api/signals/stats?sent=all')).json() as typeof body
    expect(all.totals.n).toBe(3)
  })

  it('süzgeçler: symbol, version, taken', async () => {
    add()
    add({ symbol: ETH, paramVersion: 2 })
    add({ userAction: 'taken' })
    const n = async (q: string) => ((await (await call(`/api/signals/stats?${q}`)).json()) as { totals: { n: number } }).totals.n
    expect(await n(`symbol=${ETH}`)).toBe(1)
    expect(await n('version=2')).toBe(1)
    expect(await n('taken=taken')).toBe(1)
    expect(await n('')).toBe(3)
  })

  it('geçersiz parametre 400; /stats bir kimlik sayılmaz', async () => {
    for (const q of ['symbol=XRP', 'sent=x', 'taken=x', 'version=abc']) {
      expect((await call(`/api/signals/stats?${q}`)).status, q).toBe(400)
    }
    expect((await call('/api/signals/stats')).status).toBe(200)
  })
})

describe('POST /api/signals/:id/action', () => {
  const act = (id: number | string, body: unknown) =>
    call(`/api/signals/${id}/action`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })

  it('taken / skipped / null kaydeder ve sinyali döner', async () => {
    const id = add()
    for (const action of ['taken', 'skipped', null] as const) {
      const res = await act(id, { action })
      expect(res.status).toBe(200)
      expect((await res.json() as Signal).userAction).toBe(action)
      expect(getSignal(db, id)!.userAction).toBe(action)
    }
  })

  it('geçersiz eylem 400', async () => {
    const id = add()
    for (const body of [{ action: 'maybe' }, { action: 1 }, {}, [], 'null', '{bozuk', { action: undefined }]) {
      expect((await act(id, body)).status, JSON.stringify(body)).toBe(400)
    }
    expect(getSignal(db, id)!.userAction).toBeNull()
  })

  it('olmayan ya da geçersiz kimlik 404', async () => {
    expect((await act(999, { action: 'taken' })).status).toBe(404)
    expect((await act('abc', { action: 'taken' })).status).toBe(404)
  })

  it('JSON içerik türü zorunlu (güvenlik ara katmanı)', async () => {
    const id = add()
    const res = await app.request(`/api/signals/${id}/action`, {
      method: 'POST', headers: { host: 'localhost:8787', 'content-type': 'text/plain' }, body: '{"action":"taken"}',
    })
    expect(res.status).toBe(415)
  })
})

describe('/api/settings', () => {
  it('position: varsayılan, PUT ile kaydet, tekrar oku', async () => {
    expect(await (await call('/api/settings/position')).json()).toEqual({ balance: null, riskPct: 1, feePct: 0.05 })
    const res = await put('/api/settings/position', { balance: 5000, riskPct: 0.5, feePct: 0.04 })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ balance: 5000, riskPct: 0.5, feePct: 0.04 })
    expect(await (await call('/api/settings/position')).json()).toEqual({ balance: 5000, riskPct: 0.5, feePct: 0.04 })
    expect((await put('/api/settings/position', { balance: null, riskPct: 0.5, feePct: 0.04 })).status).toBe(200)
  })

  it('position: doğrulama hatasında 400 ve kayıt değişmez', async () => {
    for (const body of [
      { balance: 0, riskPct: 1, feePct: 0.05 },
      { balance: -5, riskPct: 1, feePct: 0.05 },
      { balance: '5000', riskPct: 1, feePct: 0.05 },
      { balance: 100, riskPct: 0, feePct: 0.05 },
      { balance: 100, riskPct: 11, feePct: 0.05 },
      { balance: 100, riskPct: '1', feePct: 0.05 },
      { balance: 100, riskPct: 1, feePct: 0.6 },
      { balance: 100, riskPct: 1, feePct: -0.01 },
      [], 'x', null,
    ]) {
      const res = await put('/api/settings/position', body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(await res.json()).toHaveProperty('error')
    }
    expect((await put('/api/settings/position', '{bozuk')).status).toBe(400)
    expect(await (await call('/api/settings/position')).json()).toEqual({ balance: null, riskPct: 1, feePct: 0.05 })
  })

  it('position: eksik alanlar mevcut değeri korur', async () => {
    await put('/api/settings/position', { balance: 1000, riskPct: 2, feePct: 0.05 })
    const res = await put('/api/settings/position', { riskPct: 0.5 })
    expect(await res.json()).toEqual({ balance: 1000, riskPct: 0.5, feePct: 0.05 })
  })

  it('signal: salt okunur ayarlar ve parametre sürümü', async () => {
    const res = await call('/api/settings/signal')
    expect(res.status).toBe(200)
    const body = await res.json() as { settings: unknown; paramVersion: number }
    expect(body.settings).toEqual(DEFAULT_SIGNAL_SETTINGS)
    expect(body.paramVersion).toBe(1)
    kvSet(db, 'signalSettings', { minScore: 60 })
    const next = await (await call('/api/settings/signal')).json() as { settings: { minScore: number }; paramVersion: number }
    expect(next.settings.minScore).toBe(60)
    expect(next.paramVersion).toBe(2)
    expect((await put('/api/settings/signal', {})).status).toBe(404) // yazan uç yok (P2-K5)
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

describe('GET /api/alerts', () => {
  const alertRow = (over: Partial<Omit<LevelAlert, 'id'>> = {}): Omit<LevelAlert, 'id'> => ({
    ts: 1000, symbol: BTC, side: 'from_below', price: 100.4, zoneLow: 100, zoneHigh: 100.5,
    members: [{ id: 'MANUAL:1', symbol: BTC, kind: 'MANUAL', family: 'manual', price: 100, label: 'destek' }],
    nextAbove: 110, nextBelow: null, sent: false, touchNo: 1, retest: false, plan: null, outcome: null, telegramMsgId: null, ...over,
  })
  const aids = async (path: string) => (await (await call(path)).json() as LevelAlert[]).map(a => a.id)

  it('en yeni başta, LevelAlert biçiminde', async () => {
    const a = insertAlert(db, alertRow({ ts: 100 }))
    const b = insertAlert(db, alertRow({ ts: 300, sent: true }))
    const c = insertAlert(db, alertRow({ ts: 200 }))
    const res = await call('/api/alerts')
    expect(res.status).toBe(200)
    const body = await res.json() as LevelAlert[]
    expect(body.map(x => x.id)).toEqual([b, c, a])
    expect(body[0]).toEqual({ id: b, ...alertRow({ ts: 300, sent: true }) })
  })

  it('plan, sonuç ve Telegram kimliği döner (eski satırlarda null)', async () => {
    const plan = { dir: 'long', entry: 99, tp: 110, sl: 77, feeR: 0.05, skip: null } as const
    const old = insertAlert(db, alertRow({ ts: 100 }))
    const withPlan = insertAlert(db, alertRow({ ts: 200, plan, outcome: { result: 'tp', ts: 260, rNet: 0.45 }, telegramMsgId: 77 }))
    const skipped = insertAlert(db, alertRow({ ts: 300, plan: { dir: 'short', entry: 99, skip: 'no_key_level', feeR: null } }))
    const body = await (await call('/api/alerts')).json() as LevelAlert[]
    expect(body.find(x => x.id === old)).toMatchObject({ plan: null, outcome: null, telegramMsgId: null })
    expect(body.find(x => x.id === withPlan)).toMatchObject({ plan, outcome: { result: 'tp', ts: 260, rNet: 0.45 }, telegramMsgId: 77 })
    expect(body.find(x => x.id === skipped)!.plan).toEqual({ dir: 'short', entry: 99, skip: 'no_key_level', feeR: null })
  })

  it('süzgeçler: symbol, from/to (to hariç), limit', async () => {
    const a = insertAlert(db, alertRow({ ts: 100, symbol: ETH }))
    const b = insertAlert(db, alertRow({ ts: 200 }))
    const c = insertAlert(db, alertRow({ ts: 300 }))
    expect(await aids(`/api/alerts?symbol=${ETH}`)).toEqual([a])
    expect(await aids('/api/alerts?from=200&to=300')).toEqual([b])
    expect(await aids('/api/alerts?limit=1')).toEqual([c])
    for (let i = 0; i < 250; i++) insertAlert(db, alertRow())
    expect(await aids('/api/alerts?limit=100000')).toHaveLength(200)
    expect(await aids('/api/alerts')).toHaveLength(50)
  })

  it('geçersiz parametre 400', async () => {
    for (const q of ['symbol=XRP', 'from=abc', 'to=-1', 'limit=0', 'limit=abc', 'limit=1.5']) {
      expect((await call(`/api/alerts?${q}`)).status, q).toBe(400)
    }
  })
})
