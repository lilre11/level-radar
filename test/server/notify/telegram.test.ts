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

// No real network: a real grammy Bot with a fake transformer that captures all API calls.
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

/** Imitates Telegram: records calls, serves injected updates to getUpdates, errors can be injected. */
class FakeTelegram {
  calls: Call[] = []
  unauthorized = false
  offline = false // getMe/getUpdates give a network error (HttpError)
  serverError: number | null = null // getUpdates ok:false + this code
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
  nudge(): void { this.wake?.() } // ends the pending getUpdates with an empty response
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
      message: { message_id: msgId, date: 1, chat: { id: chatId, type: 'private', first_name: 'x' }, text: 'signal' },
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
        if ((payload as { timeout?: number }).timeout === undefined) return { ok: true, result: [] } as never // the final confirmation of bot.stop()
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
let clock: number // fake clock; advances 5 s on every now() call, tests can jump it forward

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
    now: () => (clock += 5_000), // so the queue flows without waiting for its 1 s gap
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
  expect(JSON.stringify(errorLog.mock.calls)).not.toContain('FAKE-TEST-TOKEN') // the token does not leak into the log
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('TelegramNotifier: disabled and unbound', () => {
  it('no token → disabled, no bot is created, no calls', async () => {
    const n = make({ token: null })
    await n.start()
    expect(n.status).toBe('disabled')
    expect(factoryCalls).toBe(0)
    bus.emit('signal:new', addSignal())
    await new Promise(r => setTimeout(r, 20))
    expect(tg.calls).toEqual([])
  })

  it('no chat → unbound: /start replies with the ID, no signal is sent, /test is ignored', async () => {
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
  it('a sent signal → a single audible message + 2 buttons, the message ID is recorded', async () => {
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
    expect(p.text).toContain('🟢 LONG · BTC · 1h · Confidence 72')
    expect(p.reply_markup.inline_keyboard).toEqual([[
      { text: '✅ Took it', callback_data: `t:${s.id}` },
      { text: '❌ Skipped', callback_data: `k:${s.id}` },
    ]])
    expect(p.reply_parameters).toBeUndefined()
    expect(getSignal(db, s.id)!.telegramMsgId).toBe(1000)
  })

  it('no message or update for a sent: false candidate', async () => {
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
    expect(sends()[0]!.payload.text).toContain('Confidence 72')
    expect(getSignal(db, cand.id)!.telegramMsgId).toBeNull()
  })

  it('update → a silent message as a reply to the signal message', async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    bus.emit('signal:new', s)
    bus.emit('signal:update', { signal: s, update: update(s) })
    await vi.waitFor(() => expect(sends()).toHaveLength(2))
    const sig = sends()[0]!.payload
    const upd = sends()[1]!.payload
    expect(sig.text).toContain('LONG')
    expect(upd.text).toBe(`🎯 TP1 hit · BTC LONG #${s.id} · +1.8R — consider moving the stop to entry`)
    expect(upd.disable_notification).toBe(true)
    expect(upd.reply_parameters).toMatchObject({ message_id: 1000 })
    expect(upd.reply_markup).toBeUndefined()
  })

  it('the update of a signal whose message was sent earlier replies to the recorded message ID', async () => {
    const n = make()
    await n.start()
    const s = addSignal({ telegramMsgId: 55 })
    bus.emit('signal:update', { signal: { ...s }, update: update(s, 'sl') })
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.reply_parameters).toMatchObject({ message_id: 55 })
  })

  it('the balance in the signal settings is reflected in the Size line of the message', async () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('positionSettings', ?)").run(JSON.stringify({ balance: 5000, riskPct: 2, feePct: 0.05 }))
    const n = make()
    await n.start()
    bus.emit('signal:new', addSignal())
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.text).toContain('Size:')
  })
})

describe('TelegramNotifier: button presses', () => {
  it('t: → taken, answerCallbackQuery is called, the buttons show the choice', async () => {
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
    expect(edit.reply_markup.inline_keyboard).toEqual([[{ text: '✅ Took it', callback_data: `t:${s.id}` }]])
  })

  it('k: → skipped, button ❌ Skipped', async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    tg.press(OWNER, `k:${s.id}`)
    await vi.waitFor(() => expect(tg.of('editMessageReplyMarkup')).toHaveLength(1))
    expect(getSignal(db, s.id)!.userAction).toBe('skipped')
    expect(tg.of('editMessageReplyMarkup')[0]!.payload.reply_markup.inline_keyboard).toEqual([[{ text: '❌ Skipped', callback_data: `k:${s.id}` }]])
  })

  it('a press from a foreign chat is ignored (no record, no answer)', async () => {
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

  it('late press: even if answerCallbackQuery gives 400 the record and button update continue, the error is logged', async () => {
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

  it('unknown signal or malformed data: no record, the button is not updated, the press is still answered', async () => {
    const n = make()
    await n.start()
    tg.press(OWNER, 't:99999')
    tg.press(OWNER, 'm:1h')
    await vi.waitFor(() => expect(tg.of('answerCallbackQuery')).toHaveLength(2))
    expect(tg.of('editMessageReplyMarkup')).toHaveLength(0)
  })
})

describe('TelegramNotifier: /test (P2-K8)', () => {
  it('from the configured chat: the last stored signal with a TEST label, no buttons', async () => {
    const n = make()
    await n.start()
    addSignal({ direction: 'short', entry: 94310, sl: 94700, tp1: 93500, tp2: null })
    const last = addSignal({ score: 61 })
    tg.text(OWNER, '/test')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    const p = sends()[0]!.payload
    expect(p.text.split('\n')[0]).toBe('🧪 TEST')
    expect(p.text).toContain('Confidence 61')
    expect(p.reply_markup).toBeUndefined()
    expect(getSignal(db, last.id)!.telegramMsgId).toBeNull() // does not touch the real signal's record
  })

  it('a fixed sample signal if there is no stored signal', async () => {
    const n = make()
    await n.start()
    tg.text(OWNER, '/test')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    const p = sends()[0]!.payload
    expect(p.text.split('\n')[0]).toBe('🧪 TEST')
    expect(p.text).toContain('BTC')
    expect(p.reply_markup).toBeUndefined()
  })

  it('/test from a foreign chat is ignored', async () => {
    const n = make()
    await n.start()
    tg.text(FOREIGN, '/test')
    tg.text(OWNER, '/start')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.chat_id).toBe(OWNER)
    expect(sends()[0]!.payload.text).toContain('already connected')
    await new Promise(r => setTimeout(r, 20))
    expect(sends()).toHaveLength(1)
  })
})

describe('TelegramNotifier: errors and lifecycle', () => {
  it('bot API 401 → error, the process stays up; restarts after 60 s', async () => {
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

  it('getUpdates network error → error; running on the next successful call (grammy retries on its own)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const n = make()
    await n.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(n.status).toBe('running')
    tg.offline = true
    tg.nudge()
    await vi.advanceTimersByTimeAsync(1)
    expect(n.status).toBe('error')
    expect(factoryCalls).toBe(1) // the retry is in grammy; no new Bot is created
    tg.offline = false
    await vi.advanceTimersByTimeAsync(3_100) // grammy retries getUpdates after 3 s
    tg.nudge() // success is seen when the long-poll response arrives (in reality at most 30 s)
    await vi.advanceTimersByTimeAsync(1)
    expect(n.status).toBe('running')
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('fetch failed')
  })

  it('getUpdates 5xx → error; running once it recovers', async () => {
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

  it('offline startup (getMe network error) → error; running when the network returns', async () => {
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

  it('unbound: error when the network drops, unbound when it returns', async () => {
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

  it('stop(): later signals are not sent, the pending restart is cancelled', async () => {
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

  it('signal events after stop() produce no message', async () => {
    const n = make()
    await n.start()
    await n.stop()
    bus.emit('signal:new', addSignal())
    await new Promise(r => setTimeout(r, 20))
    expect(sends()).toHaveLength(0)
  })
})

const MIN = 60_000
const signalSends = (): Call[] => sends().filter(c => c.payload.text.includes('Confidence '))
const settle = (): Promise<unknown> => new Promise(r => setTimeout(r, 20))

describe('TelegramNotifier: send-time checks', () => {
  it('a signal that resolved while queued is not sent, nor is its later update', async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    bus.emit('signal:new', s)
    // the queue's first attempt is one microtask later: the signal resolves by then
    updateSignalOutcome(db, s.id, { state: 'sl', rGross: -1, rNet: -1.1, resolvedAt: 1 })
    bus.emit('signal:update', { signal: getSignal(db, s.id)!, update: update(s, 'sl') })
    const control = addSignal({ score: 61 })
    bus.emit('signal:new', control)
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    await settle()
    expect(sends()).toHaveLength(1)
    expect(sends()[0]!.payload.text).toContain('Confidence 61')
    expect(getSignal(db, s.id)!.telegramMsgId).toBeNull()
    expect(JSON.stringify(errorLog.mock.calls)).toContain(`signal #${s.id} not sent: resolved while queued (sl)`)
  })

  it("a signal that hit TP1 while queued (state still open) is not sent", async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    bus.emit('signal:new', s)
    updateSignalOutcome(db, s.id, { tp1Hit: true })
    bus.emit('signal:update', { signal: getSignal(db, s.id)!, update: update(s, 'tp1') })
    await settle()
    expect(sends()).toHaveLength(0)
    expect(JSON.stringify(errorLog.mock.calls)).toContain('resolved while queued (tp1)')
  })

  it('a signal sent 6 min after the candle close has a late warning as its first line', async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    clock = s.ts + 6 * MIN
    bus.emit('signal:new', s)
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    const lines = sends()[0]!.payload.text.split('\n')
    expect(lines[0]).toBe('\u26A0\uFE0F 6 min late')
    expect(lines[1]).toContain('🟢 LONG')
  })

  it('no late line for a signal sent within 5 min', async () => {
    const n = make()
    await n.start()
    const s = addSignal()
    clock = s.ts + 3 * MIN
    bus.emit('signal:new', s)
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.text).not.toContain('late')
  })
})

describe('TelegramNotifier: /start while connected', () => {
  it('while connected, /start from a foreign chat gets no reply, from the own chat it does', async () => {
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

describe('TelegramNotifier: /mute and /unmute', () => {
  it('/mute 30 → the next signal is without notification; audible after 30 min', async () => {
    clock = Date.UTC(2026, 11, 5, 10, 0) // 13:00 TRT
    const n = make()
    await n.start()
    tg.text(OWNER, '/mute 30')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.text).toBe('Signals will be silent until 13:30 TRT. To unmute: /unmute')
    expect(kvGet<number>(db, 'telegramMuteUntil')).toBeGreaterThan(clock)

    bus.emit('signal:new', addSignal())
    await vi.waitFor(() => expect(sends()).toHaveLength(2))
    expect(sends()[1]!.payload.disable_notification).toBe(true)

    clock += 31 * MIN
    bus.emit('signal:new', addSignal())
    await vi.waitFor(() => expect(sends()).toHaveLength(3))
    expect(sends()[2]!.payload.disable_notification).toBe(false)
  })

  it('/mute without an argument is 60 min; /unmute clears it and the signal is audible again', async () => {
    const n = make()
    await n.start()
    tg.text(OWNER, '/mute')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    const until = kvGet<number>(db, 'telegramMuteUntil')!
    expect(until - clock).toBeGreaterThan(59 * MIN)
    expect(until - clock).toBeLessThanOrEqual(60 * MIN)

    tg.text(OWNER, '/unmute')
    await vi.waitFor(() => expect(sends()).toHaveLength(2))
    expect(sends()[1]!.payload.text).toBe('Sound notifications are on')
    bus.emit('signal:new', addSignal())
    await vi.waitFor(() => expect(sends()).toHaveLength(3))
    expect(sends()[2]!.payload.disable_notification).toBe(false)
  })

  it('invalid argument → usage text, the mute period does not change', async () => {
    const n = make()
    await n.start()
    for (const bad of ['/mute 0', '/mute 1441', '/mute abc', '/mute 1.5', '/mute -5']) tg.text(OWNER, bad)
    await vi.waitFor(() => expect(sends()).toHaveLength(5))
    for (const c of sends()) expect(c.payload.text).toContain('Usage: /mute')
    expect(kvGet(db, 'telegramMuteUntil')).toBeUndefined()
  })

  it('/mute and /unmute from a foreign chat are ignored', async () => {
    const n = make()
    await n.start()
    tg.text(FOREIGN, '/mute 30')
    tg.text(FOREIGN, '/unmute')
    tg.text(OWNER, '/test')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    await settle()
    expect(sends()).toHaveLength(1)
    expect(sends()[0]!.payload.chat_id).toBe(OWNER)
    expect(kvGet(db, 'telegramMuteUntil')).toBeUndefined()
  })
})

describe('TelegramNotifier: flood guard', () => {
  it('the 7th signal within 30 min goes silently and a single warning arrives; /unmute clears it', async () => {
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
    const notices = sends().filter(c => c.payload.text.includes('More than 6 signals'))
    expect(notices).toHaveLength(1)
    expect(notices[0]!.payload.text).toBe('More than 6 signals in the last 30 min: the next 30 min will be silent. To unmute: /unmute')
    expect(notices[0]!.payload.disable_notification).toBe(false)
    expect(kvGet<number>(db, 'telegramMuteUntil')).toBeGreaterThan(clock)

    tg.text(OWNER, '/unmute')
    await vi.waitFor(() => expect(sends()).toHaveLength(10))
    expect(kvGet(db, 'telegramMuteUntil')).toBe(0)
  })

  it('signals 6 min apart (at most 5 in the window) do not trigger the guard', async () => {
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

describe('TelegramNotifier: level touch alert', () => {
  const ALERT_TS = Date.UTC(2026, 11, 4, 11, 0)
  function addAlert(over: Partial<LevelAlert> = {}): LevelAlert {
    const a: Omit<LevelAlert, 'id'> = {
      ts: ALERT_TS, symbol: SYM, side: 'from_below', price: 94210, zoneLow: 94200, zoneHigh: 94210,
      members: [lvl('PDL:1', 94200, 'PDL')], nextAbove: 95000, nextBelow: null, sent: false, touchNo: 1, retest: false, ...over,
    }
    return { ...a, id: insertAlert(db, a) }
  }

  it('a fresh alert → a single audible message (no buttons), sent is marked after sending', async () => {
    const n = make()
    await n.start()
    const a = addAlert()
    clock = ALERT_TS + MIN + 10_000 // 10 s after the candle close
    bus.emit('alert:new', a)
    await vi.waitFor(() => expect(getAlert(db, a.id)!.sent).toBe(true))
    expect(sends()).toHaveLength(1)
    const p = sends()[0]!.payload
    expect(p.chat_id).toBe(OWNER)
    expect(p.text).toBe('🔔 BTC 94,200.0–94,210.0 zone touched from below (PDL) — touch 1. Above: 95,000.0')
    expect(p.disable_notification).toBeFalsy()
    expect(p.reply_markup).toBeUndefined()
  })

  describe('trade plan', () => {
    const open: AlertPlan = { dir: 'long', entry: 94205, tp: 95000, sl: 92615, feeR: 0.05, skip: null }
    const skipPlan: AlertPlan = { dir: 'long', entry: 94205, skip: 'no_key_level', feeR: null }

    it('the plan line is in the message; goes audibly, the Telegram ID is written to the alert', async () => {
      const n = make()
      await n.start()
      const a = addAlert({ plan: open })
      clock = ALERT_TS + MIN + 10_000
      bus.emit('alert:new', a)
      await vi.waitFor(() => expect(getAlert(db, a.id)!.telegramMsgId).toBe(1000))
      const p = sends()[0]!.payload
      expect(p.text.split('\n')[1]).toBe('➡️ Long · Entry 94,205.0 · TP 95,000.0 (+0.84%) · SL 92,615.0 (−1.69%) · fee 0.05R')
      expect(p.disable_notification).toBeFalsy()
      expect(getAlert(db, a.id)!.sent).toBe(true)
    })

    it('a no-trade alert goes silently (even without the guard or /mute) and does not enter the flood counter', async () => {
      const n = make()
      await n.start()
      clock = ALERT_TS + MIN
      // 14 no-trade alerts: the guard (12) is not triggered, no flood warning
      for (let i = 0; i < 14; i++) bus.emit('alert:new', addAlert({ ts: ALERT_TS + 10 * MIN, plan: skipPlan }))
      await vi.waitFor(() => expect(sends()).toHaveLength(14))
      expect(sends().every(c => c.payload.disable_notification === true)).toBe(true)
      expect(sends()[0]!.payload.text.split('\n')[1]).toBe('➡️ No trade (no non-VWAP zone in the trade direction)')
      // the next alert with a plan is still audible
      bus.emit('alert:new', addAlert({ ts: ALERT_TS + 10 * MIN, plan: open }))
      await vi.waitFor(() => expect(sends()).toHaveLength(15))
      expect(sends()[14]!.payload.disable_notification).toBeFalsy()
      expect(getAlert(db, 1)!.telegramMsgId).toBe(1000)
    })

    it('when the plan resolves a silent reply goes to the alert message', async () => {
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
      expect(r.text).toBe('🎯 TP hit · +0.45R net')
      expect(r.disable_notification).toBe(true)
      expect(r.reply_parameters).toMatchObject({ message_id: 1000 })
    })

    it('stop outcome; a reply to the recorded ID of an alert whose message was sent earlier', async () => {
      const n = make()
      await n.start()
      const a = addAlert({ plan: open, telegramMsgId: 55 })
      saveAlertOutcome(db, a.id, { result: 'sl', ts: ALERT_TS + 5 * MIN, rNet: -1.05 })
      bus.emit('alert:resolved', getAlert(db, a.id)!)
      await vi.waitFor(() => expect(sends()).toHaveLength(1))
      expect(sends()[0]!.payload.text).toBe('🛑 Stopped out · −1.05R net')
      expect(sends()[0]!.payload.reply_parameters).toMatchObject({ message_id: 55 })
    })

    it('if the alert was never sent (no message ID) no reply is sent either', async () => {
      const n = make()
      await n.start()
      const a = addAlert({ plan: open })
      saveAlertOutcome(db, a.id, { result: 'tp', ts: ALERT_TS + 5 * MIN, rNet: 0.45 })
      bus.emit('alert:resolved', getAlert(db, a.id)!)
      // then a signal: the queue is running and the reply never went out
      bus.emit('signal:new', addSignal())
      await vi.waitFor(() => expect(sends()).toHaveLength(1))
      expect(sends()[0]!.payload.text).toContain('LONG')
    })

    it('old alert (no plan): the message is unchanged, the ID is still recorded', async () => {
      const n = make()
      await n.start()
      const a = addAlert()
      clock = ALERT_TS + MIN + 10_000
      bus.emit('alert:new', a)
      await vi.waitFor(() => expect(getAlert(db, a.id)!.telegramMsgId).toBe(1000))
      expect(sends()[0]!.payload.text.split('\n')).toHaveLength(1)
    })
  })

  it('if the last ticker is fresh the "Now" line is added; if older than 1 min it is not', async () => {
    const n = make()
    await n.start()
    clock = ALERT_TS + MIN
    bus.emit('ticker', { symbol: SYM, last: 94100, open24h: 0, ts: clock })
    const a = addAlert()
    clock += 10_000
    bus.emit('alert:new', a)
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.text.split('\n')[1]).toBe('💲 Now: 94,100.0 · 100.0 below the zone (0.11%)')

    const b = addAlert({ ts: ALERT_TS + 2 * MIN })
    clock = ALERT_TS + 3 * MIN + 10_000 // the last ticker was ~2 min ago
    bus.emit('alert:new', b)
    await vi.waitFor(() => expect(sends()).toHaveLength(2))
    expect(sends()[1]!.payload.text).not.toContain('Now:')
  })

  it('an old backfilled alert (more than 5 min after the close) is not sent, it stays recorded', async () => {
    const n = make()
    await n.start()
    const a = addAlert()
    clock = ALERT_TS + MIN + 6 * MIN
    bus.emit('alert:new', a)
    // then a fresh signal: the queue is running and the alert message never went out
    bus.emit('signal:new', addSignal())
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    expect(sends()[0]!.payload.text).toContain('LONG')
    expect(getAlert(db, a.id)!.sent).toBe(false)
  })

  it('an alert that went stale while waiting in the queue is dropped at send time', async () => {
    const n = make()
    await n.start()
    const a = addAlert()
    clock = ALERT_TS + MIN + 10_000
    bus.emit('alert:new', a)
    clock = ALERT_TS + MIN + 10 * MIN // 10 min passed before sending
    bus.emit('signal:new', addSignal())
    await vi.waitFor(() => expect(sends().length).toBeGreaterThan(0))
    expect(sends().every(c => !String(c.payload.text).includes('touched'))).toBe(true)
    expect(getAlert(db, a.id)!.sent).toBe(false)
  })

  it('during /mute an alert goes without notification', async () => {
    clock = ALERT_TS + MIN
    const n = make()
    await n.start()
    tg.text(OWNER, '/mute 30')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    const a = addAlert()
    bus.emit('alert:new', a)
    await vi.waitFor(() => expect(sends()).toHaveLength(2))
    expect(sends()[1]!.payload.disable_notification).toBe(true)
  })

  describe('flood guard: separate counter for alerts (12 / 30 min)', () => {
    // The fake clock advances 5 s on every now() call: ts is in the future so alerts are not counted as 'stale'.
    const fresh = (): LevelAlert => addAlert({ ts: ALERT_TS + 10 * MIN })
    const alertSends = (): Call[] => sends().filter(c => c.payload.text.includes('touched'))

    it('the 13th alert goes silently, a single flood warning arrives; /unmute clears it', async () => {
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
      const notices = sends().filter(c => c.payload.text.includes('More than 12 alerts'))
      expect(notices).toHaveLength(1)
      expect(notices[0]!.payload.text).toBe('More than 12 alerts in the last 30 min: the next 30 min will be silent. To unmute: /unmute')
      expect(notices[0]!.payload.disable_notification).toBe(false)
      expect(kvGet<number>(db, 'telegramAlertFloodUntil')).toBeGreaterThan(clock)

      tg.text(OWNER, '/unmute')
      await vi.waitFor(() => expect(sends()).toHaveLength(16))
      expect(kvGet(db, 'telegramAlertFloodUntil')).toBe(0)
      expect(kvGet(db, 'telegramMuteUntil')).toBe(0)
    })

    it('an alert flood does not silence a signal; 6 signals do not enter the alert counter', async () => {
      const n = make()
      await n.start()
      clock = ALERT_TS + MIN
      for (let i = 0; i < 13; i++) bus.emit('alert:new', fresh())
      await vi.waitFor(() => expect(sends()).toHaveLength(14)) // 13 alerts + warning
      bus.emit('signal:new', addSignal())
      await vi.waitFor(() => expect(signalSends()).toHaveLength(1))
      expect(signalSends()[0]!.payload.disable_notification).toBe(false)
      expect(kvGet(db, 'telegramMuteUntil')).toBeUndefined()
    })

    it('with 6 signals sent, 12 alerts still go audibly (counters are independent)', async () => {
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

    it('/mute silences both signals and alerts', async () => {
      const n = make()
      await n.start()
      clock = ALERT_TS + MIN
      tg.text(OWNER, '/mute 30')
      await vi.waitFor(() => expect(sends()).toHaveLength(1))
      bus.emit('alert:new', fresh())
      bus.emit('signal:new', addSignal())
      await vi.waitFor(() => expect(sends()).toHaveLength(3))
      expect(sends()[1]!.payload.disable_notification).toBe(true)
      expect(sends()[2]!.payload.disable_notification).toBe(true)
    })
  })

  it('no alert is sent while no chat is connected', async () => {
    const n = make({ chatId: null })
    await n.start()
    clock = ALERT_TS + MIN
    bus.emit('alert:new', addAlert())
    await new Promise(r => setTimeout(r, 30))
    expect(sends()).toHaveLength(0)
  })
})
