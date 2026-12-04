import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bot, HttpError } from 'grammy'
import type { Transformer } from 'grammy'
import { Bus } from '../../../src/server/bus.ts'
import { openDb } from '../../../src/server/db/db.ts'
import { getSignal, insertSignal } from '../../../src/server/db/signals.ts'
import { TelegramNotifier } from '../../../src/server/notify/telegram.ts'
import type { InstrumentInfo } from '../../../src/shared/types.ts'
import type { Level } from '../../../src/shared/types.ts'
import type { Signal, SignalUpdate } from '../../../src/shared/signals.ts'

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

function make(o: { token?: string | null; chatId?: number | null } = {}): TelegramNotifier {
  let clock = 0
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
