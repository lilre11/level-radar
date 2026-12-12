import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bot, HttpError } from 'grammy'
import type { Transformer } from 'grammy'
import { Bus } from '../../../src/server/bus.ts'
import { openDb } from '../../../src/server/db/db.ts'
import { kvGet } from '../../../src/server/db/kv.ts'
import { getAlert, insertAlert, saveAlertOutcome } from '../../../src/server/db/alerts.ts'
import { getSignal, insertSignal, updateSignalOutcome } from '../../../src/server/db/signals.ts'
import { TelegramNotifier } from '../../../src/server/notify/telegram.ts'
import type { InstrumentInfo } from '../../../src/shared/types.ts'
import type { Level } from '../../../src/shared/types.ts'
import type { Signal, SignalUpdate } from '../../../src/shared/signals.ts'
import type { AlertPlan, LevelAlert } from '../../../src/shared/alerts.ts'

// Gerçek ağ yok: gerçek grammy Bot'u, tüm API çağrılarını yakalayan sahte transformer ile.
const TOKEN = '123456:FAKE-TEST-TOKEN-NOT-REAL'
const OWNER = 4242
const FOREIGN = 999
const SYM = 'BTC-USDT-SWAP'
const inst: InstrumentInfo = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const lvl = (id: string, price: number, label: string): Level => ({ id, symbol: SYM, kind: 'PDL', family: 'daily', price, label })

function mk(over: Partial<Signal> = {}): Omit<Signal, 'id'> {
  return {
    ts: Date.UTC(2026, 11, 4, 11, 0), symbol: SYM, tf: '1h', trigger: 'reaction', direction: 'long',
    entry: 94310, sl: 93880, tp1: 95100, tp2: 96400, score: 72,
    scoreParts: [{ key: 'trigger', points: 25 }], zoneMembers: ['PDL:1'], families: ['daily'],
    levelsSnapshot: [lvl('PDL:1', 94200, 'PDL')],
    notes: [], paramVersion: 1, sent: true, reasons: [], primaryState: null,
    state: 'open', tp1Hit: false, rGross: null, rNet: null, mfeR: 0, maeR: 0, resolvedAt: null,
    lastCheckedTs: 0, userAction: null, telegramMsgId: null,
    ...over,
  }
}

interface Call { method: string; payload: Record<string, any> }

/** Telegram'ı taklit eder: çağrıları kaydeder, getUpdates'e enjekte edilen güncellemeleri verir, hata enjekte edilebilir. */
class FakeTelegram {
  calls: Call[] = []
  unauthorized = false
  offline = false // getMe/getUpdates ağ hatası (HttpError) verir
  serverError: number | null = null // getUpdates ok:false + bu kod
  private updates: unknown[] = []
  private wake: (() => void) | null = null
  private failures = new Map<string, { error_code: number; description: string; parameters?: { retry_after: number } }[]>()
  private nextMsgId = 1000
  private nextUpdateId = 1

  of(method: string): Call[] { return this.calls.filter(c => c.method === method) }
  failNext(method: string, error_code: number, description: string): void {
    this.failures.set(method, [...(this.failures.get(method) ?? []), { error_code, description }])
  }
  inject(update: Record<string, unknown>): void {
    this.updates.push({ update_id: this.nextUpdateId++, ...update })
    this.wake?.()
  }
  nudge(): void { this.wake?.() } // bekleyen getUpdates'i boş yanıtla bitirir
  text(chatId: number, text: string): void {
    const cmd = text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]!.length }] : undefined
    this.inject({ message: {
      message_id: 1, date: 1, chat: { id: chatId, type: 'private', first_name: 'x' },
      from: { id: chatId, is_bot: false, first_name: 'x' }, text, entities: cmd,
    } })
  }
  press(chatId: number, data: string, msgId = 777): void {
    this.inject({ callback_query: {
      id: `cb-${this.nextUpdateId}`, chat_instance: 'ci', data, from: { id: chatId, is_bot: false, first_name: 'x' },
      message: { message_id: msgId, date: 1, chat: { id: chatId, type: 'private', first_name: 'x' }, text: 'sinyal' },
    } })
  }

  readonly transformer: Transformer = async (_prev, method, payload, signal) => {
    this.calls.push({ method, payload: payload as Record<string, any> })
    const fail = this.failures.get(method)?.shift()
    if (fail) return { ok: false, ...fail } as never
    switch (method) {
      case 'getMe':
        if (this.offline) throw new HttpError("Network request for 'getMe' failed!", new Error('fetch failed'))
        if (this.unauthorized) return { ok: false, error_code: 401, description: 'Unauthorized' } as never
        return { ok: true, result: { id: 1, is_bot: true, first_name: 'radar', username: 'radar_test_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } } as never
      case 'deleteWebhook': return { ok: true, result: true } as never
      case 'getUpdates': {
        if ((payload as { timeout?: number }).timeout === undefined) return { ok: true, result: [] } as never // bot.stop() son onayı
        if (this.offline) throw new HttpError("Network request for 'getUpdates' failed!", new Error('fetch failed'))
        if (this.serverError !== null) return { ok: false, error_code: this.serverError, description: 'Bad Gateway' } as never
        if (this.updates.length === 0) {
          await new Promise<void>(resolve => {
            this.wake = resolve
            signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          this.wake = null
        }
        return { ok: true, result: this.updates.splice(0) } as never
      }
      case 'sendMessage': {
        const p = payload as { chat_id: number; text: string }
        return { ok: true, result: { message_id: this.nextMsgId++, date: 1, chat: { id: p.chat_id, type: 'private' }, text: p.text } } as never
      }
      default: return { ok: true, result: true } as never
    }
  }
}

let tg: FakeTelegram
let bus: Bus
let db: ReturnType<typeof openDb>
let notifiers: TelegramNotifier[] = []
let errorLog: ReturnType<typeof vi.spyOn>
let factoryCalls: number
let clock: number // sahte saat; her now() çağrısında 5 sn ilerler, testler ileri atlatabilir

function make(o: { token?: string | null; chatId?: number | null } = {}): TelegramNotifier {
  const n = new TelegramNotifier({
    db, bus, instruments: [inst],
    token: o.token === undefined ? TOKEN : o.token,
    chatId: o.chatId === undefined ? OWNER : o.chatId,
    botFactory: token => {
      factoryCalls++
      const bot = new Bot(token)
      bot.api.config.use(tg.transformer)
      return bot
    },
    now: () => (clock += 5_000), // kuyruğun 1 sn aralığı beklemeden akması için
  })
  notifiers.push(n)
  return n
}

function addSignal(over: Partial<Signal> = {}): Signal {
  const s = mk(over)
  return { ...s, id: insertSignal(db, s) }
}

const update = (s: Signal, state: SignalUpdate['state'] = 'tp1'): SignalUpdate =>
  ({ signalId: s.id, ts: 1, state, price: s.tp1, rGross: state === 'tp1' ? null : 1.8, rNet: state === 'tp1' ? null : 1.7 })

const sends = (): Call[] => tg.of('sendMessage')

beforeEach(() => {
  tg = new FakeTelegram()
  bus = new Bus()
  db = openDb(':memory:')
  notifiers = []
  factoryCalls = 0
  clock = 0
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await Promise.all(notifiers.map(n => n.stop()))
  expect(JSON.stringify(errorLog.mock.calls)).not.toContain('FAKE-TEST-TOKEN') // token günlüğe sızmaz
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('TelegramNotifier: devre dışı ve bağlanmamış', () => {
  it('token yok → disabled, bot kurulmaz, hiçbir çağrı yok', async () => {
    const n = make({ token: null })
    await n.start()
    expect(n.status).toBe('disabled')
    expect(factoryCalls).toBe(0)
    bus.emit('signal:new', addSignal())
    await new Promise(r => setTimeout(r, 20))
    expect(tg.calls).toEqual([])
  })

  it('sohbet yok → unbound: /start kimliği yanıtlar, sinyal gitmez, /test yok sayılır', async () => {
    const n = make({ chatId: null })
    await n.start()
    expect(n.status).toBe('unbound')
    bus.emit('signal:new', addSignal())
    tg.text(FOREIGN, '/test')
    tg.text(FOREIGN, '/start')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    const m = sends()[0]!.payload
    expect(m.chat_id).toBe(FOREIGN)
    expect(m.parse_mode).toBe('HTML')
    expect(m.text).toContain(`<code>${FOREIGN}</code>`)
    expect(m.text).toContain('TELEGRAM_CHAT_ID')
    await new Promise(r => setTimeout(r, 20))
    expect(sends()).toHaveLength(1)
  })
})

describe('TelegramNotifier: running', () => {
  it('gönderilen sinyal → tek sesli mesaj + 2 buton, mesaj kimliği kaydedilir', async () => {
    const n = make()
    await n.start()
    expect(n.status).toBe('running')
    const s = addSignal()
    bus.emit('signal:new', s)
    await vi.waitFor(() => expect(getSignal(db, s.id)!.telegramMsgId).not.toBeNull())
    expect(sends()).toHaveLength(1)
    const p = sends()[0]!.payload
    expect(p.chat_id).toBe(OWNER)
    expect(p.parse_mode).toBe('HTML')
    expect(p.disable_notification).toBeFalsy()
    expect(p.text).toContain('🟢 LONG · BTC · 1h · Güven 72')
    expect(p.reply_markup.inline_keyboard).toEqual([[
      { text: '✅ Girdim', callback_data: `t:${s.id}` },
      { text: '❌ Geçtim', callback_data: `k:${s.id}` },
    ]])
    expect(p.reply_parameters).toBeUndefined()
    expect(getSignal(db, s.id)!.telegramMsgId).toBe(1000)
  })

  it('sent: false aday için mesaj da güncelleme de yok', async () => {
    const n = make()
    await n.start()
    const cand = addSignal({ sent: false })
    bus.emit('signal:new', cand)
    bus.emit('signal:update', { signal: cand, update: update(cand) })
    const control = addSignal()
    bus.emit('signal:new', control)
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    await new Promise(r => setTimeout(r, 20))
    expect(sends()).toHaveLength(1)
    expect(sends()[0]!.payload.text).toContain('Güven 72')
    expect(getSignal(db, cand.id)!.telegramMsgId).toBeNull()
  })

  it('güncelleme → sinyal mesajına yanıt olarak sessiz mesaj', async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    bus.emit('signal:new', s)
    bus.emit('signal:update', { signal: s, update: update(s) })
    await vi.waitFor(() => expect(sends()).toHaveLength(2))
    const sig = sends()[0]!.payload
    const upd = sends()[1]!.payload
    expect(sig.text).toContain('LONG')
    expect(upd.text).toBe(`🎯 TP1 geldi · BTC LONG #${s.id} · +1,8R — stopu girişe çekmeyi düşün`)
    expect(upd.disable_notification).toBe(true)
    expect(upd.reply_parameters).toMatchObject({ message_id: 1000 })
    expect(upd.reply_markup).toBeUndefined()
  })

  it('mesajı daha önce gönderilmiş sinyalin güncellemesi kayıtlı mesaj kimliğine yanıt olur', async () => {
    const n = make()
    await n.start()
    const s = addSignal({ telegramMsgId: 55 })
    bus.emit('signal:update', { signal: { ...s }, update: update(s, 'sl') })
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.reply_parameters).toMatchObject({ message_id: 55 })
  })

  it('sinyal ayarlarındaki bakiye mesajdaki Boyut satırına yansır', async () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('positionSettings', ?)").run(JSON.stringify({ balance: 5000, riskPct: 2, feePct: 0.05 }))
    const n = make()
    await n.start()
    bus.emit('signal:new', addSignal())
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.text).toContain('Boyut:')
  })
})

describe('TelegramNotifier: buton basışları', () => {
  it('t: → taken, answerCallbackQuery çağrılır, düğmeler seçimi gösterir', async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    tg.press(OWNER, `t:${s.id}`, 777)
    await vi.waitFor(() => expect(tg.of('editMessageReplyMarkup')).toHaveLength(1))
    expect(getSignal(db, s.id)!.userAction).toBe('taken')
    const ans = tg.of('answerCallbackQuery')
    expect(ans).toHaveLength(1)
    expect(ans[0]!.payload.callback_query_id).toMatch(/^cb-/)
    const edit = tg.of('editMessageReplyMarkup')[0]!.payload
    expect(edit).toMatchObject({ chat_id: OWNER, message_id: 777 })
    expect(edit.reply_markup.inline_keyboard).toEqual([[{ text: '✅ Girdin', callback_data: `t:${s.id}` }]])
  })

  it('k: → skipped, düğme ❌ Geçtin', async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    tg.press(OWNER, `k:${s.id}`)
    await vi.waitFor(() => expect(tg.of('editMessageReplyMarkup')).toHaveLength(1))
    expect(getSignal(db, s.id)!.userAction).toBe('skipped')
    expect(tg.of('editMessageReplyMarkup')[0]!.payload.reply_markup.inline_keyboard).toEqual([[{ text: '❌ Geçtin', callback_data: `k:${s.id}` }]])
  })

  it('yabancı sohbetten basış yok sayılır (kayıt yok, answer yok)', async () => {
    const n = make()
    await n.start()
    const foreign = addSignal()
    const own = addSignal()
    tg.press(FOREIGN, `t:${foreign.id}`)
    tg.press(OWNER, `t:${own.id}`)
    await vi.waitFor(() => expect(tg.of('answerCallbackQuery')).toHaveLength(1))
    expect(getSignal(db, foreign.id)!.userAction).toBeNull()
    expect(getSignal(db, own.id)!.userAction).toBe('taken')
  })

  it('geç basış: answerCallbackQuery 400 verse de kayıt ve düğme güncellemesi sürer, hata günlüğe yazılır', async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    tg.failNext('answerCallbackQuery', 400, 'Bad Request: query is too old and response timeout expired or query ID is invalid')
    tg.press(OWNER, `t:${s.id}`)
    await vi.waitFor(() => expect(tg.of('editMessageReplyMarkup')).toHaveLength(1))
    expect(getSignal(db, s.id)!.userAction).toBe('taken')
    const logged = JSON.stringify(errorLog.mock.calls)
    expect(logged).toContain('400')
    expect(logged).toContain('query is too old')
  })

  it('bilinmeyen sinyal ya da bozuk veri: kayıt yok, düğme güncellenmez, basış yine de yanıtlanır', async () => {
    const n = make()
    await n.start()
    tg.press(OWNER, 't:99999')
    tg.press(OWNER, 'm:1h')
    await vi.waitFor(() => expect(tg.of('answerCallbackQuery')).toHaveLength(2))
    expect(tg.of('editMessageReplyMarkup')).toHaveLength(0)
  })
})

describe('TelegramNotifier: /test (P2-K8)', () => {
  it('yapılandırılmış sohbetten: son kayıtlı sinyal TEST etiketiyle, butonsuz', async () => {
    const n = make()
    await n.start()
    addSignal({ direction: 'short', entry: 94310, sl: 94700, tp1: 93500, tp2: null })
    const last = addSignal({ score: 61 })
    tg.text(OWNER, '/test')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    const p = sends()[0]!.payload
    expect(p.text.split('\n')[0]).toBe('🧪 TEST')
    expect(p.text).toContain('Güven 61')
    expect(p.reply_markup).toBeUndefined()
    expect(getSignal(db, last.id)!.telegramMsgId).toBeNull() // gerçek sinyalin kaydına dokunmaz
  })

  it('kayıtlı sinyal yoksa sabit örnek sinyal', async () => {
    const n = make()
    await n.start()
    tg.text(OWNER, '/test')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    const p = sends()[0]!.payload
    expect(p.text.split('\n')[0]).toBe('🧪 TEST')
    expect(p.text).toContain('BTC')
    expect(p.reply_markup).toBeUndefined()
  })

  it('yabancı sohbetten /test yok sayılır', async () => {
    const n = make()
    await n.start()
    tg.text(FOREIGN, '/test')
    tg.text(OWNER, '/start')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.chat_id).toBe(OWNER)
    expect(sends()[0]!.payload.text).toContain('zaten')
    await new Promise(r => setTimeout(r, 20))
    expect(sends()).toHaveLength(1)
  })
})

describe('TelegramNotifier: hata ve yaşam döngüsü', () => {
  it('bot API 401 → error, süreç ayakta; 60 sn sonra yeniden başlar', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    tg.unauthorized = true
    const n = make()
    await expect(n.start()).resolves.toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(n.status).toBe('error')
    expect(factoryCalls).toBe(1)
    expect(JSON.stringify(errorLog.mock.calls)).toContain('401')

    await vi.advanceTimersByTimeAsync(59_000)
    expect(factoryCalls).toBe(1)
    tg.unauthorized = false
    await vi.advanceTimersByTimeAsync(1_500)
    expect(factoryCalls).toBe(2)
    expect(n.status).toBe('running')
  })

  it('getUpdates ağ hatası → error; sonraki başarılı çağrıda running (grammy kendi yeniden dener)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const n = make()
    await n.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(n.status).toBe('running')
    tg.offline = true
    tg.nudge()
    await vi.advanceTimersByTimeAsync(1)
    expect(n.status).toBe('error')
    expect(factoryCalls).toBe(1) // yeniden deneme grammy'de; yeni Bot kurulmaz
    tg.offline = false
    await vi.advanceTimersByTimeAsync(3_100) // grammy 3 sn sonra getUpdates'i yeniden dener
    tg.nudge() // uzun yoklama yanıtı gelince (gerçekte en geç 30 sn) başarı görülür
    await vi.advanceTimersByTimeAsync(1)
    expect(n.status).toBe('running')
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('fetch failed')
  })

  it('getUpdates 5xx → error; düzelince running', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const n = make()
    await n.start()
    await vi.advanceTimersByTimeAsync(1)
    tg.serverError = 502
    tg.nudge()
    await vi.advanceTimersByTimeAsync(1)
    expect(n.status).toBe('error')
    tg.serverError = null
    await vi.advanceTimersByTimeAsync(3_100)
    tg.nudge()
    await vi.advanceTimersByTimeAsync(1)
    expect(n.status).toBe('running')
  })

  it('çevrimdışı açılış (getMe ağ hatası) → error; ağ gelince running', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    tg.offline = true
    const n = make()
    await n.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(n.status).toBe('error')
    expect(factoryCalls).toBe(1)
    tg.offline = false
    await vi.advanceTimersByTimeAsync(10_000)
    expect(n.status).toBe('running')
  })

  it('unbound: ağ kesilince error, dönünce unbound', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    tg.offline = true
    const n = make({ chatId: null })
    await n.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(n.status).toBe('error')
    tg.offline = false
    await vi.advanceTimersByTimeAsync(10_000)
    expect(n.status).toBe('unbound')
  })

  it('stop(): sonraki sinyaller gönderilmez, bekleyen yeniden başlatma iptal olur', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    tg.unauthorized = true
    const n = make()
    await n.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(n.status).toBe('error')
    await n.stop()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(factoryCalls).toBe(1)
  })

  it('stop() sonrası sinyal olayları mesaj üretmez', async () => {
    const n = make()
    await n.start()
    await n.stop()
    bus.emit('signal:new', addSignal())
    await new Promise(r => setTimeout(r, 20))
    expect(sends()).toHaveLength(0)
  })
})

const MIN = 60_000
const signalSends = (): Call[] => sends().filter(c => c.payload.text.includes('Güven '))
const settle = (): Promise<unknown> => new Promise(r => setTimeout(r, 20))

describe('TelegramNotifier: gönderim anı kontrolleri', () => {
  it('kuyruktayken sonuçlanan sinyal gönderilmez, sonraki güncellemesi de', async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    bus.emit('signal:new', s)
    // kuyruğun ilk denemesi bir mikro görev sonra: sinyal o ana kadar sonuçlanır
    updateSignalOutcome(db, s.id, { state: 'sl', rGross: -1, rNet: -1.1, resolvedAt: 1 })
    bus.emit('signal:update', { signal: getSignal(db, s.id)!, update: update(s, 'sl') })
    const control = addSignal({ score: 61 })
    bus.emit('signal:new', control)
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    await settle()
    expect(sends()).toHaveLength(1)
    expect(sends()[0]!.payload.text).toContain('Güven 61')
    expect(getSignal(db, s.id)!.telegramMsgId).toBeNull()
    expect(JSON.stringify(errorLog.mock.calls)).toContain(`sinyal #${s.id} gönderilmedi: kuyruktayken sonuçlandı (sl)`)
  })

  it("kuyruktayken TP1'i gelen (durum hâlâ open) sinyal gönderilmez", async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    bus.emit('signal:new', s)
    updateSignalOutcome(db, s.id, { tp1Hit: true })
    bus.emit('signal:update', { signal: getSignal(db, s.id)!, update: update(s, 'tp1') })
    await settle()
    expect(sends()).toHaveLength(0)
    expect(JSON.stringify(errorLog.mock.calls)).toContain('kuyruktayken sonuçlandı (tp1)')
  })

  it('mum kapanışından 6 dk sonra giden sinyalin ilk satırı gecikme uyarısı', async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    clock = s.ts + 6 * MIN
    bus.emit('signal:new', s)
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    const lines = sends()[0]!.payload.text.split('\n')
    expect(lines[0]).toBe('\u26A0\uFE0F 6 dk gecikmeli')
    expect(lines[1]).toContain('🟢 LONG')
  })

  it('5 dk içinde giden sinyalde gecikme satırı yok', async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    clock = s.ts + 3 * MIN
    bus.emit('signal:new', s)
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.text).not.toContain('gecikmeli')
  })
})

describe('TelegramNotifier: /start bağlıyken', () => {
  it('bağlıyken yabancı sohbetten /start yanıtsız, kendi sohbetten yanıtlı', async () => {
    const n = make()
    await n.start()
    tg.text(FOREIGN, '/start')
    tg.text(OWNER, '/start')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    await settle()
    expect(sends()).toHaveLength(1)
    expect(sends()[0]!.payload.chat_id).toBe(OWNER)
  })
})

describe('TelegramNotifier: /sessiz ve /ac', () => {
  it('/sessiz 30 → sonraki sinyal bildirimsiz; 30 dk sonra sesli', async () => {
    clock = Date.UTC(2026, 11, 5, 10, 0) // 13:00 TSİ
    const n = make()
    await n.start()
    tg.text(OWNER, '/sessiz 30')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.text).toBe("Sinyaller 13:30 TSİ'ye kadar sessiz gelecek. Açmak için /ac")
    expect(kvGet<number>(db, 'telegramMuteUntil')).toBeGreaterThan(clock)

    bus.emit('signal:new', addSignal())
    await vi.waitFor(() => expect(sends()).toHaveLength(2))
    expect(sends()[1]!.payload.disable_notification).toBe(true)

    clock += 31 * MIN
    bus.emit('signal:new', addSignal())
    await vi.waitFor(() => expect(sends()).toHaveLength(3))
    expect(sends()[2]!.payload.disable_notification).toBe(false)
  })

  it('/sessiz argümansız 60 dk; /ac temizler ve sinyal yeniden sesli', async () => {
    const n = make()
    await n.start()
    tg.text(OWNER, '/sessiz')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    const until = kvGet<number>(db, 'telegramMuteUntil')!
    expect(until - clock).toBeGreaterThan(59 * MIN)
    expect(until - clock).toBeLessThanOrEqual(60 * MIN)

    tg.text(OWNER, '/ac')
    await vi.waitFor(() => expect(sends()).toHaveLength(2))
    expect(sends()[1]!.payload.text).toBe('Sesli bildirim açık')
    bus.emit('signal:new', addSignal())
    await vi.waitFor(() => expect(sends()).toHaveLength(3))
    expect(sends()[2]!.payload.disable_notification).toBe(false)
  })

  it('geçersiz argüman → kullanım metni, sessiz süre değişmez', async () => {
    const n = make()
    await n.start()
    for (const bad of ['/sessiz 0', '/sessiz 1441', '/sessiz abc', '/sessiz 1.5', '/sessiz -5']) tg.text(OWNER, bad)
    await vi.waitFor(() => expect(sends()).toHaveLength(5))
    for (const c of sends()) expect(c.payload.text).toContain('Kullanım: /sessiz')
    expect(kvGet(db, 'telegramMuteUntil')).toBeUndefined()
  })

  it('yabancı sohbetten /sessiz ve /ac yok sayılır', async () => {
    const n = make()
    await n.start()
    tg.text(FOREIGN, '/sessiz 30')
    tg.text(FOREIGN, '/ac')
    tg.text(OWNER, '/test')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    await settle()
    expect(sends()).toHaveLength(1)
    expect(sends()[0]!.payload.chat_id).toBe(OWNER)
    expect(kvGet(db, 'telegramMuteUntil')).toBeUndefined()
  })
})

describe('TelegramNotifier: taşma sigortası', () => {
  it('30 dk içinde 7. sinyal sessiz gider ve tek bir uyarı gelir; /ac temizler', async () => {
    const n = make()
    await n.start()
    for (let i = 0; i < 8; i++) bus.emit('signal:new', addSignal())
    await vi.waitFor(() => expect(sends()).toHaveLength(9))
    await settle()
    expect(sends()).toHaveLength(9)
    const sig = signalSends()
    expect(sig).toHaveLength(8)
    expect(sig.slice(0, 6).every(c => c.payload.disable_notification === false)).toBe(true)
    expect(sig[6]!.payload.disable_notification).toBe(true)
    expect(sig[7]!.payload.disable_notification).toBe(true)
    const notices = sends().filter(c => c.payload.text.includes("6'dan fazla sinyal"))
    expect(notices).toHaveLength(1)
    expect(notices[0]!.payload.text).toBe("Son 30 dk'da 6'dan fazla sinyal: sonraki 30 dk sessiz gelecek. Açmak için /ac")
    expect(notices[0]!.payload.disable_notification).toBe(false)
    expect(kvGet<number>(db, 'telegramMuteUntil')).toBeGreaterThan(clock)

    tg.text(OWNER, '/ac')
    await vi.waitFor(() => expect(sends()).toHaveLength(10))
    expect(kvGet(db, 'telegramMuteUntil')).toBe(0)
  })

  it('6 dk aralıklı sinyaller (pencerede en çok 5) sigortayı tetiklemez', async () => {
    const n = make()
    await n.start()
    for (let i = 1; i <= 7; i++) {
      bus.emit('signal:new', addSignal())
      await vi.waitFor(() => expect(sends()).toHaveLength(i))
      clock += 6 * MIN
    }
    expect(sends().every(c => c.payload.disable_notification === false)).toBe(true)
  })
})

describe('TelegramNotifier: seviye dokunma alarmı', () => {
  const ALERT_TS = Date.UTC(2026, 11, 4, 11, 0)
  function addAlert(over: Partial<LevelAlert> = {}): LevelAlert {
    const a: Omit<LevelAlert, 'id'> = {
      ts: ALERT_TS, symbol: SYM, side: 'from_below', price: 94210, zoneLow: 94200, zoneHigh: 94210,
      members: [lvl('PDL:1', 94200, 'PDL')], nextAbove: 95000, nextBelow: null, sent: false, touchNo: 1, retest: false, ...over,
    }
    return { ...a, id: insertAlert(db, a) }
  }

  it('taze alarm → tek sesli mesaj (buton yok), gönderince sent işaretlenir', async () => {
    const n = make()
    await n.start()
    const a = addAlert()
    clock = ALERT_TS + MIN + 10_000 // mum kapanışından 10 sn sonra
    bus.emit('alert:new', a)
    await vi.waitFor(() => expect(getAlert(db, a.id)!.sent).toBe(true))
    expect(sends()).toHaveLength(1)
    const p = sends()[0]!.payload
    expect(p.chat_id).toBe(OWNER)
    expect(p.text).toBe('🔔 BTC 94.200,0–94.210,0 bölgesine aşağıdan dokundu (PDL) — 1. dokunma. Üstte: 95.000,0')
    expect(p.disable_notification).toBeFalsy()
    expect(p.reply_markup).toBeUndefined()
  })

  describe('işlem planı', () => {
    const open: AlertPlan = { dir: 'long', entry: 94205, tp: 95000, sl: 92615, feeR: 0.05, skip: null }
    const skipPlan: AlertPlan = { dir: 'long', entry: 94205, skip: 'no_key_level', feeR: null }

    it('plan satırı mesajda; sesli gider, Telegram kimliği alarma yazılır', async () => {
      const n = make()
      await n.start()
      const a = addAlert({ plan: open })
      clock = ALERT_TS + MIN + 10_000
      bus.emit('alert:new', a)
      await vi.waitFor(() => expect(getAlert(db, a.id)!.telegramMsgId).toBe(1000))
      const p = sends()[0]!.payload
      expect(p.text.split('\n')[1]).toBe('➡️ Long · Giriş 94.205,0 · TP 95.000,0 (+%0,84) · SL 92.615,0 (−%1,69) · ücret 0,05R')
      expect(p.disable_notification).toBeFalsy()
      expect(getAlert(db, a.id)!.sent).toBe(true)
    })

    it('işlem yok alarmı sessiz gider (sigorta ya da /sessiz olmasa da) ve taşma sayacına girmez', async () => {
      const n = make()
      await n.start()
      clock = ALERT_TS + MIN
      // 14 işlem yok alarmı: sigorta (12) tetiklenmez, taşma uyarısı yok
      for (let i = 0; i < 14; i++) bus.emit('alert:new', addAlert({ ts: ALERT_TS + 10 * MIN, plan: skipPlan }))
      await vi.waitFor(() => expect(sends()).toHaveLength(14))
      expect(sends().every(c => c.payload.disable_notification === true)).toBe(true)
      expect(sends()[0]!.payload.text.split('\n')[1]).toBe('➡️ İşlem yok (yön tarafında VWAP-dışı bölge yok)')
      // sonraki planlı alarm hâlâ sesli
      bus.emit('alert:new', addAlert({ ts: ALERT_TS + 10 * MIN, plan: open }))
      await vi.waitFor(() => expect(sends()).toHaveLength(15))
      expect(sends()[14]!.payload.disable_notification).toBeFalsy()
      expect(getAlert(db, 1)!.telegramMsgId).toBe(1000)
    })

    it('plan sonuçlanınca alarm mesajına sessiz yanıt gider', async () => {
      const n = make()
      await n.start()
      const a = addAlert({ plan: open })
      clock = ALERT_TS + MIN + 10_000
      bus.emit('alert:new', a)
      await vi.waitFor(() => expect(getAlert(db, a.id)!.telegramMsgId).toBe(1000))
      saveAlertOutcome(db, a.id, { result: 'tp', ts: ALERT_TS + 5 * MIN, rNet: 0.45 })
      bus.emit('alert:resolved', getAlert(db, a.id)!)
      await vi.waitFor(() => expect(sends()).toHaveLength(2))
      const r = sends()[1]!.payload
      expect(r.text).toBe('🎯 TP geldi · +0,45R net')
      expect(r.disable_notification).toBe(true)
      expect(r.reply_parameters).toMatchObject({ message_id: 1000 })
    })

    it('stop sonucu; mesajı daha önce gönderilmiş alarmın kayıtlı kimliğine yanıt', async () => {
      const n = make()
      await n.start()
      const a = addAlert({ plan: open, telegramMsgId: 55 })
      saveAlertOutcome(db, a.id, { result: 'sl', ts: ALERT_TS + 5 * MIN, rNet: -1.05 })
      bus.emit('alert:resolved', getAlert(db, a.id)!)
      await vi.waitFor(() => expect(sends()).toHaveLength(1))
      expect(sends()[0]!.payload.text).toBe('🛑 Stop oldu · −1,05R net')
      expect(sends()[0]!.payload.reply_parameters).toMatchObject({ message_id: 55 })
    })

    it('alarm hiç gönderilmediyse (mesaj kimliği yok) yanıt da gitmez', async () => {
      const n = make()
      await n.start()
      const a = addAlert({ plan: open })
      saveAlertOutcome(db, a.id, { result: 'tp', ts: ALERT_TS + 5 * MIN, rNet: 0.45 })
      bus.emit('alert:resolved', getAlert(db, a.id)!)
      // ardından bir sinyal: kuyruk çalışıyor ve yanıt hiç gitmedi
      bus.emit('signal:new', addSignal())
      await vi.waitFor(() => expect(sends()).toHaveLength(1))
      expect(sends()[0]!.payload.text).toContain('LONG')
    })

    it('eski alarm (plan yok): mesaj değişmez, yine de kimlik kaydedilir', async () => {
      const n = make()
      await n.start()
      const a = addAlert()
      clock = ALERT_TS + MIN + 10_000
      bus.emit('alert:new', a)
      await vi.waitFor(() => expect(getAlert(db, a.id)!.telegramMsgId).toBe(1000))
      expect(sends()[0]!.payload.text.split('\n')).toHaveLength(1)
    })
  })

  it('son ticker taze ise "Şu an" satırı eklenir; 1 dk\'dan eskiyse eklenmez', async () => {
    const n = make()
    await n.start()
    clock = ALERT_TS + MIN
    bus.emit('ticker', { symbol: SYM, last: 94100, open24h: 0, ts: clock })
    const a = addAlert()
    clock += 10_000
    bus.emit('alert:new', a)
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.text.split('\n')[1]).toBe('💲 Şu an: 94.100,0 · bölgenin 100,0 altında (%0,11)')

    const b = addAlert({ ts: ALERT_TS + 2 * MIN })
    clock = ALERT_TS + 3 * MIN + 10_000 // son ticker ~2 dk önce
    bus.emit('alert:new', b)
    await vi.waitFor(() => expect(sends()).toHaveLength(2))
    expect(sends()[1]!.payload.text).not.toContain('Şu an')
  })

  it('geri doldurulan eski alarm (kapanıştan 5 dk fazla) gönderilmez, kayıtlı kalır', async () => {
    const n = make()
    await n.start()
    const a = addAlert()
    clock = ALERT_TS + MIN + 6 * MIN
    bus.emit('alert:new', a)
    // ardından taze bir sinyal: kuyruk çalışıyor ve alarm mesajı hiç gitmedi
    bus.emit('signal:new', addSignal())
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.text).toContain('LONG')
    expect(getAlert(db, a.id)!.sent).toBe(false)
  })

  it('kuyrukta beklerken bayatlayan alarm gönderim anında bırakılır', async () => {
    const n = make()
    await n.start()
    const a = addAlert()
    clock = ALERT_TS + MIN + 10_000
    bus.emit('alert:new', a)
    clock = ALERT_TS + MIN + 10 * MIN // gönderimden önce 10 dk geçti
    bus.emit('signal:new', addSignal())
    await vi.waitFor(() => expect(sends().length).toBeGreaterThan(0))
    expect(sends().every(c => !String(c.payload.text).includes('dokundu'))).toBe(true)
    expect(getAlert(db, a.id)!.sent).toBe(false)
  })

  it('/sessiz sırasında alarm bildirimsiz gider', async () => {
    clock = ALERT_TS + MIN
    const n = make()
    await n.start()
    tg.text(OWNER, '/sessiz 30')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    const a = addAlert()
    bus.emit('alert:new', a)
    await vi.waitFor(() => expect(sends()).toHaveLength(2))
    expect(sends()[1]!.payload.disable_notification).toBe(true)
  })

  describe('taşma sigortası: alarmların ayrı sayacı (12 / 30 dk)', () => {
    // Sahte saat her now() çağrısında 5 sn ilerler: alarmlar 'bayat' sayılmasın diye ts ileride.
    const fresh = (): LevelAlert => addAlert({ ts: ALERT_TS + 10 * MIN })
    const alertSends = (): Call[] => sends().filter(c => c.payload.text.includes('dokundu'))

    it('13. alarm sessiz gider, tek taşma uyarısı gelir; /ac temizler', async () => {
      const n = make()
      await n.start()
      clock = ALERT_TS + MIN
      for (let i = 0; i < 14; i++) bus.emit('alert:new', fresh())
      await vi.waitFor(() => expect(sends()).toHaveLength(15))
      await settle()
      expect(sends()).toHaveLength(15)
      const al = alertSends()
      expect(al).toHaveLength(14)
      expect(al.slice(0, 12).every(c => c.payload.disable_notification === false)).toBe(true)
      expect(al[12]!.payload.disable_notification).toBe(true)
      expect(al[13]!.payload.disable_notification).toBe(true)
      const notices = sends().filter(c => c.payload.text.includes("12'dan fazla alarm"))
      expect(notices).toHaveLength(1)
      expect(notices[0]!.payload.text).toBe("Son 30 dk'da 12'dan fazla alarm: sonraki 30 dk sessiz gelecek. Açmak için /ac")
      expect(notices[0]!.payload.disable_notification).toBe(false)
      expect(kvGet<number>(db, 'telegramAlertFloodUntil')).toBeGreaterThan(clock)

      tg.text(OWNER, '/ac')
      await vi.waitFor(() => expect(sends()).toHaveLength(16))
      expect(kvGet(db, 'telegramAlertFloodUntil')).toBe(0)
      expect(kvGet(db, 'telegramMuteUntil')).toBe(0)
    })

    it('alarm seli sinyali susturmaz; 6 sinyal alarm sayacına girmez', async () => {
      const n = make()
      await n.start()
      clock = ALERT_TS + MIN
      for (let i = 0; i < 13; i++) bus.emit('alert:new', fresh())
      await vi.waitFor(() => expect(sends()).toHaveLength(14)) // 13 alarm + uyarı
      bus.emit('signal:new', addSignal())
      await vi.waitFor(() => expect(signalSends()).toHaveLength(1))
      expect(signalSends()[0]!.payload.disable_notification).toBe(false)
      expect(kvGet(db, 'telegramMuteUntil')).toBeUndefined()
    })

    it('6 sinyal gönderilmişken 12 alarm yine sesli gider (sayaçlar bağımsız)', async () => {
      const n = make()
      await n.start()
      clock = ALERT_TS + MIN
      for (let i = 0; i < 6; i++) bus.emit('signal:new', addSignal())
      await vi.waitFor(() => expect(sends()).toHaveLength(6))
      for (let i = 0; i < 12; i++) bus.emit('alert:new', fresh())
      await vi.waitFor(() => expect(sends()).toHaveLength(18))
      await settle()
      expect(sends()).toHaveLength(18)
      expect(alertSends().every(c => c.payload.disable_notification === false)).toBe(true)
      expect(kvGet(db, 'telegramAlertFloodUntil')).toBeUndefined()
    })

    it('/sessiz hem sinyali hem alarmı susturur', async () => {
      const n = make()
      await n.start()
      clock = ALERT_TS + MIN
      tg.text(OWNER, '/sessiz 30')
      await vi.waitFor(() => expect(sends()).toHaveLength(1))
      bus.emit('alert:new', fresh())
      bus.emit('signal:new', addSignal())
      await vi.waitFor(() => expect(sends()).toHaveLength(3))
      expect(sends()[1]!.payload.disable_notification).toBe(true)
      expect(sends()[2]!.payload.disable_notification).toBe(true)
    })
  })

  it('sohbet bağlı değilken alarm gitmez', async () => {
    const n = make({ chatId: null })
    await n.start()
    clock = ALERT_TS + MIN
    bus.emit('alert:new', addAlert())
    await new Promise(r => setTimeout(r, 30))
    expect(sends()).toHaveLength(0)
  })
})
