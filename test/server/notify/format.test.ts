import { describe, it, expect } from 'vitest'
import { alertMessage, escapeHtml, signalMessage, updateMessage, startReply } from '../../../src/server/notify/format.ts'
import type { Level, InstrumentInfo } from '../../../src/shared/types.ts'
import type { Signal, SignalUpdate } from '../../../src/shared/signals.ts'
import type { LevelAlert } from '../../../src/shared/alerts.ts'

const SYM = 'BTC-USDT-SWAP'
const inst: InstrumentInfo = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const lvl = (id: string, kind: Level['kind'], family: Level['family'], price: number, label: string): Level =>
  ({ id, symbol: SYM, kind, family, price, label })

function mk(over: Partial<Signal> = {}): Signal {
  return {
    id: 128, ts: Date.UTC(2026, 11, 4, 11, 0), symbol: SYM, tf: '1h', trigger: 'reaction', direction: 'long',
    entry: 94310, sl: 93880, tp1: 95100, tp2: 96400, score: 72,
    scoreParts: [
      { key: 'trigger', points: 25 }, { key: 'families', points: 8 }, { key: 'liq', points: 10 },
      { key: 'oi', points: 10 }, { key: 'funding', points: 0 }, { key: 'volume', points: null }, { key: 'macro', points: null },
    ],
    zoneMembers: ['PDL:1', 'NPOC_W:1'], families: ['daily', 'npoc'],
    levelsSnapshot: [lvl('PDL:1', 'PDL', 'daily', 94200, 'PDL'), lvl('NPOC_W:1', 'NPOC_W', 'npoc', 94250, 'haftalık nPOC')],
    notes: [], paramVersion: 1, sent: true, reasons: [], primaryState: null,
    state: 'open', tp1Hit: false, rGross: null, rNet: null, mfeR: 0, maeR: 0, resolvedAt: null,
    lastCheckedTs: 0, userAction: null, telegramMsgId: null,
    ...over,
  }
}
const pos = { balance: 5000, riskPct: 2, feePct: 0.05 } // risk 100 $

describe('escapeHtml', () => {
  it('& < > kaçışlanır; & önce', () => {
    expect(escapeHtml('a<b>&c')).toBe('a&lt;b&gt;&amp;c')
    expect(escapeHtml('&lt;')).toBe('&amp;lt;')
  })
})

describe('signalMessage (spec 12.3)', () => {
  it('örnek sinyal satırları, Türkçe sayılarla', () => {
    const { text, buttons } = signalMessage(mk(), { inst, pos })
    expect(text.split('\n')).toEqual([
      '🟢 LONG · BTC · 1h · Güven 72',
      'Tetik: Seviye tepkisi — PDL 94.200,0 (+ haftalık nPOC · 2 aile)',
      'Giriş 94.310,0 · SL 93.880,0 (−%0,46)',
      'TP1 95.100,0 (1,8R) · TP2 96.400,0 (4,9R)',
      'Destek: Likidasyon +10 · OI +10',
      'Boyut: 23 kontrat = 0,23 BTC ≈ 21.691 $ · risk 100 $ · ≥ 4,4x',
    ])
    expect(buttons).toEqual([{ text: '✅ Girdim', data: 't:128' }, { text: '❌ Geçtim', data: 'k:128' }])
  })

  it('short: kırmızı, SL yukarıda, ETH kısa adı; TP2 yoksa yalnızca TP1', () => {
    const s = mk({
      symbol: 'ETH-USDT-SWAP', direction: 'short', entry: 3000, sl: 3030, tp1: 2940, tp2: null,
      zoneMembers: ['PDH:1'], families: ['daily'], levelsSnapshot: [lvl('PDH:1', 'PDH', 'daily', 3010, 'PDH')],
      scoreParts: [{ key: 'trigger', points: 25 }],
    })
    const { text } = signalMessage(s, { inst: { instId: 'ETH-USDT-SWAP', ctVal: 0.1, tickSz: 0.01, lotSz: 1 }, pos: { balance: null, riskPct: 1, feePct: 0.05 } })
    expect(text.split('\n')).toEqual([
      '🔴 SHORT · ETH · 1h · Güven 72',
      'Tetik: Seviye tepkisi — PDH 3.010,00',
      'Giriş 3.000,00 · SL 3.030,00 (+%1,00)',
      'TP1 2.940,00 (2,0R)',
    ])
  })

  it('bakiye yokken pozisyon satırı yok; hacimsiz puan bileşeni yoksa Destek satırı yok', () => {
    const { text } = signalMessage(mk({ scoreParts: [{ key: 'trigger', points: 25 }, { key: 'oi', points: null }] }),
      { inst, pos: { balance: null, riskPct: 1, feePct: 0.05 } })
    expect(text).not.toContain('Boyut:')
    expect(text).not.toContain('Destek:')
  })

  it('pozisyon boyutu hesaplanamazsa (risk bir lota yetmez) satır yok', () => {
    const { text } = signalMessage(mk(), { inst, pos: { balance: 100, riskPct: 1, feePct: 0.05 } })
    expect(text).not.toContain('Boyut:')
  })

  it('test: başa TEST satırı, buton yok', () => {
    const { text, buttons } = signalMessage(mk(), { inst, pos, test: true })
    expect(text.split('\n')[0]).toBe('🧪 TEST')
    expect(text.split('\n')[1]).toBe('🟢 LONG · BTC · 1h · Güven 72')
    expect(buttons).toEqual([])
  })

  it('etiketler HTML kaçışlanır', () => {
    const s = mk({ zoneMembers: ['M:1'], families: ['manual'], levelsSnapshot: [lvl('M:1', 'MANUAL', 'manual', 94200, '<b>R&D</b>')] })
    const { text } = signalMessage(s, { inst, pos })
    expect(text).toContain('Tetik: Seviye tepkisi — &lt;b&gt;R&amp;D&lt;/b&gt; 94.200,0')
    expect(text).not.toContain('<b>')
  })

  it('metin 4096 karakteri geçmez ve yarım varlık (&amp) bırakmaz', () => {
    const s = mk({ zoneMembers: ['M:1'], families: ['manual'], levelsSnapshot: [lvl('M:1', 'MANUAL', 'manual', 94200, '&'.repeat(5000))] })
    const { text } = signalMessage(s, { inst, pos })
    expect(text.length).toBeLessThanOrEqual(4096)
    expect(text).toMatch(/(&amp;)+…$/)
  })
})

describe('updateMessage', () => {
  const u = (state: SignalUpdate['state'], rGross: number | null): SignalUpdate =>
    ({ signalId: 128, ts: 0, state, price: 95100, rGross, rNet: null })

  it('TP1 (iki hedefli): izleyici ara güncellemede rGross vermez, R plandan hesaplanır ve kuyruk yazılır', () => {
    expect(updateMessage(mk(), u('tp1', null))).toBe('🎯 TP1 geldi · BTC LONG #128 · +1,8R — stopu girişe çekmeyi düşün')
  })
  it('TP1 (tek hedefli, nihai): rGross kullanılır ve "stopu çek" kuyruğu yazılmaz', () => {
    expect(updateMessage(mk({ tp2: null }), u('tp1', 1.8))).toBe('🎯 TP1 geldi · BTC LONG #128 · +1,8R')
  })
  it('TP2, SL, BE, zaman aşımı, belirsiz', () => {
    expect(updateMessage(mk(), u('tp2', 4.86))).toBe('🏁 TP2 geldi · BTC LONG #128 · +4,9R')
    expect(updateMessage(mk({ direction: 'short' }), u('sl', -1))).toBe('🛑 Stop oldu · BTC SHORT #128 · −1,0R')
    expect(updateMessage(mk(), u('be', 0))).toBe('⚖️ Başa baş (BE) · BTC LONG #128 · TP1 sonrası stop girişte kapandı')
    expect(updateMessage(mk(), u('timeout', -0.3))).toBe('⏱ Zaman aşımı · BTC LONG #128 · −0,3R')
    expect(updateMessage(mk(), u('ambiguous', -1))).toBe('❓ Belirsiz · BTC LONG #128 — aynı dakikada hem SL hem TP1 görüldü, sıra bilinmiyor (kazanç sayılmaz)')
  })
  it('R yoksa R parçası yazılmaz', () => {
    expect(updateMessage(mk(), u('timeout', null))).toBe('⏱ Zaman aşımı · BTC LONG #128')
  })
})

describe('startReply (P2-K1)', () => {
  it('sohbet kimliğini ve .env yönergesini verir', () => {
    const t = startReply(123456789, false)
    expect(t).toContain('<code>123456789</code>')
    expect(t).toContain('TELEGRAM_CHAT_ID')
    expect(t).toContain('.env')
    expect(t).toContain('yeniden başlat')
  })
  it('zaten yapılandırılmışsa bunu da söyler', () => {
    const t = startReply(-100200, true)
    expect(t).toContain('<code>-100200</code>')
    expect(t).toContain('zaten')
  })
})

describe('alertMessage (seviye dokunma alarmı)', () => {
  const alert = (over: Partial<LevelAlert> = {}): LevelAlert => ({
    id: 1, ts: 0, symbol: SYM, side: 'from_below', price: 97310, zoneLow: 97250, zoneHigh: 97310,
    members: [lvl('W:1', 'WO', 'weekly', 97250, 'Haftalık açılış'), lvl('N:1', 'NPOC_W', 'npoc', 97310, 'nPOC')],
    nextAbove: 98100, nextBelow: 96400, sent: false, touchNo: 1, retest: false, ...over,
  })

  it('bölge, yön, üyeler ve komşu bölgeler; işlem planı yok', () => {
    expect(alertMessage(alert(), { inst })).toBe(
      '🔔 BTC 97.250,0–97.310,0 bölgesine aşağıdan dokundu (Haftalık açılış, nPOC) — 1. dokunma. Üstte: 98.100,0 · Altta: 96.400,0\n➡️ Long düşün · Güven: Düşük (son 24 saatte ilk dokunma, seviye henüz sınanmadı)',
    )
    expect(alertMessage(alert(), { inst })).not.toMatch(/Giriş|SL|TP/)
  })

  it('yukarıdan; tek seviyeli bölge "seviyesine"; eksik komşu satırdan düşer, ikisi de yoksa nokta ve komşu kısmı yok', () => {
    const one = alert({ side: 'from_above', zoneLow: 97250, zoneHigh: 97250, members: [lvl('W:1', 'WO', 'weekly', 97250, 'Haftalık açılış')], nextBelow: null })
    expect(alertMessage(one, { inst })).toBe(
      '🔔 BTC 97.250,0 seviyesine yukarıdan dokundu (Haftalık açılış) — 1. dokunma. Üstte: 98.100,0\n➡️ Short düşün · Güven: Düşük (son 24 saatte ilk dokunma, seviye henüz sınanmadı)',
    )
    expect(alertMessage({ ...one, nextAbove: null }, { inst })).toBe(
      '🔔 BTC 97.250,0 seviyesine yukarıdan dokundu (Haftalık açılış) — 1. dokunma\n➡️ Short düşün · Güven: Düşük (son 24 saatte ilk dokunma, seviye henüz sınanmadı)',
    )
  })

  it('2. dokunma + retest: dokunma bilgisi başlıkta, ikinci satırda yön ve güven', () => {
    const one = alert({ zoneLow: 97250, zoneHigh: 97250, members: [lvl('V:1', 'VWAP_D', 'vwap', 97250, 'VWAP')], nextAbove: null, nextBelow: null })
    expect(alertMessage({ ...one, touchNo: 2, retest: true }, { inst })).toBe(
      '🔔 BTC 97.250,0 seviyesine aşağıdan dokundu (VWAP) — 2. dokunma, retest\n➡️ Short düşün · Güven: Yüksek (seviye aşağı kırıldı, şimdi aşağıdan geri test ediliyor)',
    )
    expect(alertMessage({ ...one, side: 'from_above', touchNo: 2, retest: true }, { inst }).split('\n')[1]).toBe('➡️ Long düşün · Güven: Yüksek (seviye yukarı kırıldı, şimdi yukarıdan geri test ediliyor)')
    expect(alertMessage({ ...one, touchNo: 2 }, { inst }).split('\n')[1]).toBe('➡️ Long düşün · Güven: Orta (son 24 saatte 2. dokunma)')
  })

  it('price verilirse üçüncü satırda bölgeye uzaklık; verilmezse satır yok', () => {
    const zone = alert() // 97.250–97.310
    expect(alertMessage(zone, { inst, price: 97150 }).split('\n')[2]).toBe('💲 Şu an: 97.150,0 · bölgenin 100,0 altında (%0,10)')
    expect(alertMessage(zone, { inst, price: 97410 }).split('\n')[2]).toBe('💲 Şu an: 97.410,0 · bölgenin 100,0 üstünde (%0,10)')
    expect(alertMessage(zone, { inst, price: 97300 }).split('\n')[2]).toBe('💲 Şu an: 97.300,0 · bölgenin içinde')
    const one = alert({ zoneLow: 97250, zoneHigh: 97250 })
    expect(alertMessage(one, { inst, price: 97200 }).split('\n')[2]).toBe('💲 Şu an: 97.200,0 · seviyenin 50,0 altında (%0,05)')
    expect(alertMessage(one, { inst, price: 97250 }).split('\n')[2]).toBe('💲 Şu an: 97.250,0 · tam seviyede')
    expect(alertMessage(zone, { inst, price: null }).split('\n')).toHaveLength(2)
  })

  it('etiketler HTML kaçışlanır; dörtten fazla üye "+N" ile kısalır; test başlığı', () => {
    const many = alert({ members: Array.from({ length: 6 }, (_, i) => lvl(`m${i}`, 'PDL', 'daily', 97250 + i, i === 0 ? 'A<B' : `L${i}`)) })
    const text = alertMessage(many, { inst, test: true })
    expect(text.split('\n')[0]).toBe('🧪 TEST')
    expect(text).toContain('(A&lt;B, L1, L2, L3, +2)')
    expect(text.split('\n')).toHaveLength(3)
  })
})
