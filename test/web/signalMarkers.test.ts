import { describe, expect, it } from 'vitest'
import type { Signal } from '../../src/shared/signals.ts'
import { formatPoints, priceToR, scorePartLabel } from '../../src/web/signalFormat.ts'
import { planRange, signalCandleWindow, signalInRange, signalLines, signalMarkers } from '../../src/web/chart/signalOverlays.ts'

const HOUR = 3_600_000
const SHIFT = 3 * HOUR
const T0 = Date.UTC(2026, 11, 1, 20, 30) // tetik mumunun açılışı (15m)

const sig = (p: Partial<Signal> = {}): Signal => ({
  id: 7, ts: T0 + 15 * 60_000, symbol: 'BTC-USDT-SWAP', tf: '15m', trigger: 'reaction', direction: 'long', entry: 100, sl: 99, tp1: 102, tp2: 104,
  score: 51, scoreParts: [], zoneMembers: [], families: ['daily'], levelsSnapshot: [], notes: [], paramVersion: 1, sent: true,
  reasons: [], primaryState: null, state: 'open', tp1Hit: false, rGross: null, rNet: null, mfeR: 0, maeR: 0, resolvedAt: null,
  lastCheckedTs: 0, userAction: null, telegramMsgId: null, ...p,
})

describe('signalMarkers', () => {
  it('zaman = tetik mumunun açılışı + TR kaydırması (saniye); kapanış değil', () => {
    const [m] = signalMarkers([sig()], '15m', SHIFT)
    expect(m!.time).toBe((T0 + SHIFT) / 1000)
  })
  it('long: altta yukarı ok; short: üstte aşağı ok; kimlik sinyal kimliği', () => {
    const [l, s] = signalMarkers([sig({ id: 1 }), sig({ id: 2, direction: 'short' })], '15m', SHIFT)
    expect(l).toMatchObject({ id: '1', position: 'belowBar', shape: 'arrowUp' })
    expect(s).toMatchObject({ id: '2', position: 'aboveBar', shape: 'arrowDown' })
  })
  it('yalnızca gönderilmiş sinyaller', () => {
    expect(signalMarkers([sig({ id: 1, sent: false }), sig({ id: 2 })], '15m', SHIFT).map(m => m.id)).toEqual(['2'])
  })
  it('grafik zaman dilimi daha büyükse işaretçi içeren çubuğun açılışına oturur', () => {
    const [h] = signalMarkers([sig()], '1h', SHIFT)
    expect(h!.time).toBe((Date.UTC(2026, 11, 1, 20, 0) + SHIFT) / 1000)
    const [d] = signalMarkers([sig()], '1d', SHIFT)
    expect(d!.time).toBe((Date.UTC(2026, 11, 1, 0, 0) + SHIFT) / 1000)
  })
  it('4h sinyal: tetik mumu 4h açılışı', () => {
    const open = Date.UTC(2026, 11, 1, 16, 0)
    const [m] = signalMarkers([sig({ tf: '4h', ts: open + 4 * HOUR })], '4h', SHIFT)
    expect(m!.time).toBe((open + SHIFT) / 1000)
  })
  it('zamana göre artan sıralı döner', () => {
    const a = sig({ id: 1, ts: T0 + 3 * 15 * 60_000 })
    const b = sig({ id: 2, ts: T0 + 15 * 60_000 })
    expect(signalMarkers([a, b], '15m', SHIFT).map(m => m.id)).toEqual(['2', '1'])
  })
})

describe('signalMarkers: yüklü mum aralığı (F2)', () => {
  const M15 = 15 * 60_000
  const t0 = (T0 + SHIFT) / 1000 // sig() işaretçisinin çubuk zamanı
  const range = { from: t0 - 10 * M15 / 1000, to: t0 + 10 * M15 / 1000 }
  it('ilk çubuktan önceki ve son çubuktan sonraki sinyaller düşer; aralıktakiler (uçlar dahil) kalır', () => {
    const before = sig({ id: 1, ts: T0 - 11 * M15 + M15 })
    const first = sig({ id: 2, ts: T0 - 10 * M15 + M15 })
    const inside = sig({ id: 3 })
    const last = sig({ id: 4, ts: T0 + 10 * M15 + M15 })
    const after = sig({ id: 5, ts: T0 + 11 * M15 + M15 })
    expect(signalMarkers([before, first, inside, last, after], '15m', SHIFT, range).map(m => m.id)).toEqual(['2', '3', '4'])
  })
  it('aralık verilmezse süzülmez (sinyal anı grafiği)', () => {
    expect(signalMarkers([sig({ ts: T0 - 9999 * M15 })], '15m', SHIFT)).toHaveLength(1)
  })
  it('boş aralık (mum yok): işaretçi yok', () => {
    expect(signalMarkers([sig()], '15m', SHIFT, null)).toEqual([])
  })
  it('4h sinyal daha ince zaman diliminde: çubuk zamanı 4h açılışıdır, aralığa göre süzülür', () => {
    const open = Date.UTC(2026, 11, 1, 16, 0)
    const s4 = sig({ tf: '4h', ts: open + 4 * HOUR })
    const at = (open + SHIFT) / 1000
    expect(signalMarkers([s4], '15m', SHIFT, { from: at - 3600, to: at + 3600 }).map(m => m.id)).toEqual(['7'])
    expect(signalMarkers([s4], '15m', SHIFT, { from: at + 900, to: at + 7200 })).toEqual([])
  })
})

describe('signalInRange / planRange (F3)', () => {
  const at = (T0 + SHIFT) / 1000
  it('tetik çubuğu aralıktaysa true, değilse false, aralık yoksa false', () => {
    expect(signalInRange(sig(), '15m', SHIFT, { from: at, to: at + 900 })).toBe(true)
    expect(signalInRange(sig(), '15m', SHIFT, { from: at + 900, to: at + 1800 })).toBe(false)
    expect(signalInRange(sig(), '15m', SHIFT, { from: at - 1800, to: at - 900 })).toBe(false)
    expect(signalInRange(sig(), '15m', SHIFT, null)).toBe(false)
  })
  it('plan aralığı: giriş, SL, TP1 ve varsa TP2 arasındaki en düşük / en yüksek fiyat', () => {
    expect(planRange(sig())).toEqual({ lo: 99, hi: 104 })
    expect(planRange(sig({ tp2: null }))).toEqual({ lo: 99, hi: 102 })
    expect(planRange(sig({ direction: 'short', entry: 100, sl: 101, tp1: 98, tp2: 95 }))).toEqual({ lo: 95, hi: 101 })
  })
})

describe('signalLines', () => {
  it('giriş, SL, TP1, TP2', () => {
    expect(signalLines(sig()).map(l => [l.title, l.price])).toEqual([['Giriş', 100], ['SL', 99], ['TP1', 102], ['TP2', 104]])
  })
  it('TP2 yoksa 3 çizgi', () => {
    expect(signalLines(sig({ tp2: null })).map(l => l.title)).toEqual(['Giriş', 'SL', 'TP1'])
  })
  it('stiller ve renkler: SL kesikli negatif, TP pozitif, giriş nötr', () => {
    const [e, sl, tp1] = signalLines(sig())
    expect(e).toMatchObject({ style: 'solid', color: 'var(--text-2)' })
    expect(sl).toMatchObject({ style: 'dashed', color: 'var(--neg)' })
    expect(tp1).toMatchObject({ style: 'solid', color: 'var(--pos)' })
  })
})

describe('signalCandleWindow', () => {
  const M15 = 15 * 60_000
  it('tetik mumu penceredeki ilk/son çubuk arasında; açık sinyalde 40 mum sonrası', () => {
    const w = signalCandleWindow(sig())
    expect(w.triggerOpen).toBe(T0)
    expect(w.from).toBe(T0 - 40 * M15)
    expect(w.to).toBe(T0 + 41 * M15)
  })
  it('sonuçlanmış sinyalde sonuç anından 3 mum sonrasına kadar (en az 20, en çok 120)', () => {
    expect(signalCandleWindow(sig({ resolvedAt: T0 + 50 * M15 })).to).toBe(T0 + 54 * M15)
    expect(signalCandleWindow(sig({ resolvedAt: T0 + M15 })).to).toBe(T0 + 21 * M15)
    expect(signalCandleWindow(sig({ resolvedAt: T0 + 9000 * M15 })).to).toBe(T0 + 121 * M15)
  })
  it('limit = penceredeki çubuk sayısı (sunucu sınırının altında)', () => {
    for (const r of [null, T0 + M15, T0 + 50 * M15, T0 + 9000 * M15]) {
      const w = signalCandleWindow(sig({ resolvedAt: r }))
      expect(w.limit).toBe((w.to - w.from) / M15)
      expect(w.limit).toBeLessThanOrEqual(1500)
    }
  })
  it('pencere şimdiye bağlı değil: eski sinyal de aynı pencereyi verir', () => {
    const old = sig({ ts: T0 - 400 * 24 * 3_600_000 + 15 * 60_000 })
    expect(signalCandleWindow(old).limit).toBe(81)
  })
})

describe('priceToR', () => {
  it('long ve short için R çarpanı', () => {
    expect(priceToR(sig(), 102)).toBe(2)
    expect(priceToR(sig(), 99)).toBe(-1)
    expect(priceToR(sig({ direction: 'short', entry: 100, sl: 101 }), 98)).toBe(2)
    expect(priceToR(sig({ direction: 'short', entry: 100, sl: 101 }), 101)).toBe(-1)
  })
})

describe('scorePartLabel', () => {
  it('tetik ve kırılıma duyarlı etiketler', () => {
    expect(scorePartLabel('trigger', 'crt')).toBe('Tetik: CRT süpürmesi')
    expect(scorePartLabel('oi', 'reaction')).toBe('OI düşüşü ≥ %0,5 (30 dk)')
    expect(scorePartLabel('oi', 'breakout')).toBe('OI artışı ≥ %0,5 (30 dk)')
    expect(scorePartLabel('macro', 'reaction')).toBe('±30 dk makro olay')
    expect(scorePartLabel('yeni_anahtar', 'reaction')).toBe('yeni_anahtar')
  })
})

describe('formatPoints', () => {
  it('işaretli puan', () => {
    expect([formatPoints(25), formatPoints(0), formatPoints(-15)]).toEqual(['+25', '0', '−15'])
  })
})
