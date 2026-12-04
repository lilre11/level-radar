import { describe, expect, it } from 'vitest'
import { backfillPct, PRICE_STALE_MS, telegramView, topStatus, type StatusInput } from '../../src/web/topStatus.ts'
import type { StreamStatus } from '../../src/shared/types.ts'

const BTC = 'BTC-USDT-SWAP'
const ETH = 'ETH-USDT-SWAP'
const NOW = 1_000_000
const st = (name: string, connected: boolean): StreamStatus => ({ name, connected, connectedSince: null, lastMessageAt: null, reconnects: 0 })
const base = (p: Partial<StatusInput> = {}): StatusInput => ({
  connected: true,
  streams: { 'okx:public': st('okx:public', true) },
  priceAt: { [BTC]: NOW - 1_000 },
  backfill: {},
  ...p,
})

describe('topStatus', () => {
  it('her şey yolunda → canlı', () => {
    expect(topStatus(base(), BTC, NOW)).toEqual({ kind: 'live' })
  })

  it('SSE kopuksa yerel sunucu şeridi diğerlerinden önce gelir', () => {
    const s = base({ connected: false, streams: { 'okx:public': st('okx:public', false) }, backfill: { [BTC]: { symbol: BTC, doneMs: 1, totalMs: 10 } } })
    expect(topStatus(s, BTC, NOW)).toEqual({ kind: 'sse' })
  })

  it('okx:public kopuk → çevrimdışı', () => {
    expect(topStatus(base({ streams: { 'okx:public': st('okx:public', false) } }), BTC, NOW)).toEqual({ kind: 'offline' })
  })

  it('seçili sembolün son fiyatı 15 sn\'den eskiyse → çevrimdışı; tam 15 sn değil', () => {
    expect(topStatus(base({ priceAt: { [BTC]: NOW - PRICE_STALE_MS - 1 } }), BTC, NOW)).toEqual({ kind: 'offline' })
    expect(topStatus(base({ priceAt: { [BTC]: NOW - PRICE_STALE_MS } }), BTC, NOW)).toEqual({ kind: 'live' })
    expect(topStatus(base({ priceAt: { [BTC]: NOW - 60_000, [ETH]: NOW } }), ETH, NOW)).toEqual({ kind: 'live' })
  })

  it('akış durumu ya da fiyat henüz yoksa çevrimdışı sayılmaz', () => {
    expect(topStatus(base({ streams: {}, priceAt: {} }), BTC, NOW)).toEqual({ kind: 'live' })
  })

  it('geri doldurma %100 altındaysa şerit; %100 olunca kalkar; çevrimdışı önce gelir', () => {
    const half = { [BTC]: { symbol: BTC, doneMs: 100, totalMs: 100 }, [ETH]: { symbol: ETH, doneMs: 62, totalMs: 100 } }
    expect(topStatus(base({ backfill: half }), BTC, NOW)).toEqual({ kind: 'backfill', symbol: ETH, pct: 62 })
    const done = { [BTC]: { symbol: BTC, doneMs: 100, totalMs: 100 }, [ETH]: { symbol: ETH, doneMs: 100, totalMs: 100 } }
    expect(topStatus(base({ backfill: done }), BTC, NOW)).toEqual({ kind: 'live' })
    expect(topStatus(base({ backfill: half, streams: { 'okx:public': st('okx:public', false) } }), BTC, NOW)).toEqual({ kind: 'offline' })
  })
})

describe('backfillPct', () => {
  it('aşağı yuvarlar; toplam 0 ise %100', () => {
    expect(backfillPct({ doneMs: 999, totalMs: 1000 })).toBe(99)
    expect(backfillPct({ doneMs: 5, totalMs: 0 })).toBe(100)
  })
})

describe('telegramView', () => {
  it('sunucu durumuna göre nokta', () => {
    expect(telegramView('running', true)).toEqual({ cls: 'ok', txt: 'bağlı' })
    expect(telegramView('error', true)).toEqual({ cls: 'bad', txt: 'hata' })
    expect(telegramView('unbound', true)).toEqual({ cls: 'warn', txt: 'sohbet bağlı değil' })
    expect(telegramView('disabled', true)).toEqual({ cls: 'warn', txt: 'kapalı' })
  })
  it('SSE yok ya da durum okunmadı → bilinmiyor', () => {
    expect(telegramView('running', false)).toEqual({ cls: 'warn', txt: 'bilinmiyor' })
    expect(telegramView(null, true)).toEqual({ cls: 'warn', txt: 'bilinmiyor' })
    expect(telegramView('yeni', true)).toEqual({ cls: 'warn', txt: 'bilinmiyor' })
  })
})
