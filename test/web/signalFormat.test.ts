import { describe, expect, it } from 'vitest'
import type { Signal } from '../../src/shared/signals.ts'
import {
  DEFAULT_FILTER, applySignalEvent, dateToTs, distSegments, formatCi, formatDecimal, formatDecimalOne, formatPercent, formatR, hitCount,
  matchesClientFilter, matchesServerFilter, orderBreakdown, parseDecimal, reasonLabel, signalQuery, stateLabel, triggerLabel,
  wilson, zoneTags, type SignalFilter,
} from '../../src/web/signalFormat.ts'

const sig = (p: Partial<Signal> = {}): Signal => ({
  id: 1, ts: 1_000, symbol: 'BTC-USDT-SWAP', tf: '15m', trigger: 'reaction', direction: 'long', entry: 100, sl: 99, tp1: 102, tp2: null,
  score: 51, scoreParts: [], zoneMembers: [], families: ['daily'], levelsSnapshot: [], notes: [], paramVersion: 1, sent: true,
  reasons: [], primaryState: null, state: 'open', tp1Hit: false, rGross: null, rNet: null, mfeR: 0, maeR: 0, resolvedAt: null,
  lastCheckedTs: 0, userAction: null, telegramMsgId: null, ...p,
})
const filter = (p: Partial<SignalFilter> = {}): SignalFilter => ({ ...DEFAULT_FILTER, ...p })

describe('etiketler', () => {
  it('durum etiketleri', () => {
    expect(stateLabel('open')).toBe('Açık')
    expect(stateLabel('tp1')).toBe('TP1')
    expect(stateLabel('tp2')).toBe('TP2')
    expect(stateLabel('be')).toBe('Başa baş')
    expect(stateLabel('sl')).toBe('Stop')
    expect(stateLabel('timeout')).toBe('Zaman aşımı')
    expect(stateLabel('ambiguous')).toBe('Belirsiz')
  })
  it('tetik etiketleri', () => {
    expect(triggerLabel('reaction')).toBe('Seviye tepkisi')
    expect(triggerLabel('crt')).toBe('CRT süpürmesi')
    expect(triggerLabel('breakout')).toBe('Kırılım kabulü')
  })
  it('gerekçe etiketleri', () => {
    expect(reasonLabel('filtered')).toBe('TP1 < 1,5R')
    expect(reasonLabel('low_score')).toBe('düşük puan')
    expect(reasonLabel('conflict')).toBe('zıt yön çakışması')
    expect(reasonLabel('dedup')).toBe('tekrar (4 sa)')
    expect(reasonLabel('sl_too_wide')).toBe('SL > %3')
    expect(reasonLabel('no_target')).toBe('hedef yok')
    expect(reasonLabel('data_gap')).toBe('veri boşluğu')
  })
})

describe('sayı biçimi', () => {
  it('R: işaretli, virgüllü, gerçek eksi', () => {
    expect(formatR(1.8, 1)).toBe('+1,8R')
    expect(formatR(-1, 1)).toBe('−1,0R')
    expect(formatR(2.1)).toBe('+2,10R')
    expect(formatR(-1)).toBe('−1,00R')
  })
  it('R: sıfır işaretsiz, null tire', () => {
    expect(formatR(0)).toBe('0,00R')
    expect(formatR(-0.001)).toBe('0,00R')
    expect(formatR(null)).toBe('—')
  })
  it('yüzde değeri API\'den 0-100 gelir', () => {
    expect(formatPercent(11.111)).toBe('%11,1')
    expect(formatPercent(0)).toBe('%0,0')
    expect(formatPercent(null)).toBe('—')
  })
  it('ondalık ayrıştırma: Türkçe virgül ve binlik nokta', () => {
    expect(parseDecimal('0,05')).toBe(0.05)
    expect(parseDecimal('5.000')).toBe(5000)
    expect(parseDecimal('1.234,5')).toBe(1234.5)
    expect(parseDecimal(' 5 000 ')).toBe(5000)
    expect(parseDecimal('0.125')).toBe(0.125)
    expect(parseDecimal('1.5')).toBe(1.5)
    expect(parseDecimal('abc')).toBeNull()
    expect(parseDecimal('')).toBeNull()
    expect(parseDecimal('1,2,3')).toBeNull()
  })
  it('ondalık biçim', () => {
    expect(formatDecimal(5000)).toBe('5.000')
    expect(formatDecimal(0.05)).toBe('0,05')
    expect(formatDecimal(1)).toBe('1')
    expect(formatDecimalOne(3.1)).toBe('3,1')
  })
})

describe('isabet aralığı', () => {
  it('Wilson %95', () => {
    expect(wilson(0, 0)).toBeNull()
    const [lo, hi] = wilson(0, 1)!
    expect(lo).toBeCloseTo(0, 5)
    expect(hi).toBeCloseTo(79.35, 1)
    expect(formatCi(0, 1)).toBe('%0–79')
    expect(formatCi(5, 10)).toBe('%24–76')
    expect(formatCi(0, 0)).toBeNull()
  })
  it('oran + karar sayısından isabet sayısı', () => {
    expect(hitCount(33.3333, 3)).toBe(1)
    expect(hitCount(null, 0)).toBe(0)
  })
})

describe('bölge etiketleri', () => {
  it('bölge üyeleri anlık görüntüden etiket ve aileye çevrilir; bulunmayan atlanır', () => {
    const s = sig({
      zoneMembers: ['a', 'x', 'b'],
      levelsSnapshot: [
        { id: 'b', symbol: 'BTC-USDT-SWAP', kind: 'PDH', family: 'daily', price: 1, label: 'PDH' },
        { id: 'a', symbol: 'BTC-USDT-SWAP', kind: 'VWAP-W', family: 'vwap', price: 1, label: 'VWAP-H' },
      ] as Signal['levelsSnapshot'],
    })
    expect(zoneTags(s)).toEqual([{ label: 'VWAP-H', family: 'vwap' }, { label: 'PDH', family: 'daily' }])
  })
})

describe('dağılım sırası', () => {
  it('zaman dilimi, tetik, aile sırası', () => {
    const row = (trigger: 'reaction' | 'breakout' | 'crt', tf: '15m' | '1h' | '4h', family: 'daily' | 'weekly' | 'va') =>
      ({ trigger, tf, family })
    const rows = [row('reaction', '4h', 'daily'), row('reaction', '15m', 'va'), row('breakout', '15m', 'weekly'), row('reaction', '15m', 'daily')]
    expect(orderBreakdown(rows as never)).toEqual([
      row('breakout', '15m', 'weekly'), row('reaction', '15m', 'daily'), row('reaction', '15m', 'va'), row('reaction', '4h', 'daily'),
    ])
  })
})

describe('sonuç çubuğu', () => {
  it('toplamlardan segment sayıları; TP1/BE birleşik', () => {
    const segs = distSegments({
      n: 10, decided: 6, tp1Pct: null, tp2Pct: 100 / 6, slPct: 50, avgRGross: null, avgRNet: null, ambiguous: 1, timeout: 2, open: 1,
    })
    expect(segs).toEqual([
      { key: 'sl', count: 3 }, { key: 'tp1be', count: 2 }, { key: 'tp2', count: 1 },
      { key: 'timeout', count: 2 }, { key: 'ambiguous', count: 1 }, { key: 'open', count: 1 },
    ])
  })
  it('boş toplamda segment yok', () => {
    expect(distSegments({ n: 0, decided: 0, tp1Pct: null, tp2Pct: null, slPct: null, avgRGross: null, avgRNet: null, ambiguous: 0, timeout: 0, open: 0 })).toEqual([])
  })
})

describe('süzgeç', () => {
  it('API sorgusu', () => {
    expect(signalQuery(filter()).toString()).toBe('sent=sent')
    const q = signalQuery(filter({ scope: 'mine', showUnsent: true, symbol: 'ETH-USDT-SWAP', trigger: 'crt', tf: '1h', version: 3, from: 10, to: 20 }))
    expect(Object.fromEntries(q)).toEqual({ sent: 'all', taken: 'taken', symbol: 'ETH-USDT-SWAP', trigger: 'crt', tf: '1h', version: '3', from: '10', to: '20' })
  })
  it('istatistik sorgusu yalnızca sunucunun desteklediği alanları taşır ve her zaman gönderilenleri sayar', () => {
    const q = signalQuery(filter({ scope: 'mine', showUnsent: true, tf: '1h', symbol: 'BTC-USDT-SWAP', version: 2 }), true)
    expect(Object.fromEntries(q)).toEqual({ sent: 'sent', taken: 'taken', version: '2' })
  })
  it('sunucu süzgeci', () => {
    expect(matchesServerFilter(sig({ sent: false }), filter())).toBe(false)
    expect(matchesServerFilter(sig({ sent: false }), filter({ showUnsent: true }))).toBe(true)
    expect(matchesServerFilter(sig({ userAction: null }), filter({ scope: 'mine' }))).toBe(false)
    expect(matchesServerFilter(sig({ userAction: 'taken' }), filter({ scope: 'mine' }))).toBe(true)
    expect(matchesServerFilter(sig({ symbol: 'ETH-USDT-SWAP' }), filter({ symbol: 'BTC-USDT-SWAP' }))).toBe(false)
    expect(matchesServerFilter(sig({ tf: '4h' }), filter({ tf: '1h' }))).toBe(false)
    expect(matchesServerFilter(sig({ trigger: 'crt' }), filter({ trigger: 'crt' }))).toBe(true)
    expect(matchesServerFilter(sig({ paramVersion: 2 }), filter({ version: 3 }))).toBe(false)
    expect(matchesServerFilter(sig({ ts: 50 }), filter({ from: 60 }))).toBe(false)
    expect(matchesServerFilter(sig({ ts: 50 }), filter({ to: 50 }))).toBe(false)
    expect(matchesServerFilter(sig({ ts: 50 }), filter({ from: 50, to: 51 }))).toBe(true)
  })
  it('istemci süzgeci: aile ve durum', () => {
    expect(matchesClientFilter(sig({ families: ['daily', 'vwap'] }), filter({ family: 'vwap' }))).toBe(true)
    expect(matchesClientFilter(sig({ families: ['daily'] }), filter({ family: 'vwap' }))).toBe(false)
    expect(matchesClientFilter(sig({ state: 'sl' }), filter({ state: 'tp2' }))).toBe(false)
    expect(matchesClientFilter(sig({ state: 'sl' }), filter({ state: 'sl' }))).toBe(true)
  })
  it('tarih alanı TSİ gün sınırına çevrilir', () => {
    expect(dateToTs('2026-12-04', false)).toBe(Date.UTC(2026, 11, 3, 21))
    expect(dateToTs('2026-12-04', true)).toBe(Date.UTC(2026, 11, 4, 21))
    expect(dateToTs('', false)).toBeNull()
    expect(dateToTs('2026-13-45', false)).toBeNull()
    expect(dateToTs('0202-12-04', false)).toBeNull() // yıl yazılırken gelen ara değer
  })
})

describe('SSE olayı uygulama', () => {
  const upd = { signalId: 1, ts: 2, state: 'sl' as const, price: 1, rGross: -1, rNet: -1.2 }
  it('yeni sinyal başa eklenir; süzgece uymayan eklenmez', () => {
    const rows = [sig({ id: 5 })]
    expect(applySignalEvent(rows, { kind: 'new', signal: sig({ id: 6 }) }, filter(), false).map(s => s.id)).toEqual([6, 5])
    expect(applySignalEvent(rows, { kind: 'new', signal: sig({ id: 6, sent: false }) }, filter(), false).map(s => s.id)).toEqual([5])
    expect(applySignalEvent(rows, { kind: 'new', signal: sig({ id: 6, sent: false }) }, filter({ showUnsent: true }), false).map(s => s.id)).toEqual([6, 5])
  })
  it('güncelleme yerinde değişir', () => {
    const rows = [sig({ id: 7 }), sig({ id: 1, state: 'open' })]
    const out = applySignalEvent(rows, { kind: 'update', signal: sig({ id: 1, state: 'sl' }), update: upd }, filter(), false)
    expect(out.map(s => [s.id, s.state])).toEqual([[7, 'open'], [1, 'sl']])
  })
  it('güncelleme sonrası süzgece uymayan satır çıkar; yeni uyan satır sıralı girer', () => {
    const rows = [sig({ id: 9, userAction: 'taken' }), sig({ id: 3, userAction: 'taken' })]
    const f = filter({ scope: 'mine' })
    expect(applySignalEvent(rows, { kind: 'update', signal: sig({ id: 3, userAction: null }), update: upd }, f, false).map(s => s.id)).toEqual([9])
    expect(applySignalEvent(rows, { kind: 'update', signal: sig({ id: 5, userAction: 'taken' }), update: upd }, f, false).map(s => s.id)).toEqual([9, 5, 3])
  })
  it('sayfalama bitmemişken yüklü pencerenin altına düşen kayıt eklenmez', () => {
    const rows = [sig({ id: 9 }), sig({ id: 7 })]
    const ev = { kind: 'update' as const, signal: sig({ id: 2 }), update: upd }
    expect(applySignalEvent(rows, ev, filter(), true).map(s => s.id)).toEqual([9, 7])
    expect(applySignalEvent(rows, ev, filter(), false).map(s => s.id)).toEqual([9, 7, 2])
  })
})
