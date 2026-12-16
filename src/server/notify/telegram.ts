import type { DatabaseSync } from 'node:sqlite'
import { Bot, GrammyError, InlineKeyboard } from 'grammy'
import type { Context, Transformer } from 'grammy'
import type { InstrumentInfo } from '../../shared/types.ts'
import type { Signal, SignalUpdate } from '../../shared/signals.ts'
import type { LevelAlert } from '../../shared/alerts.ts'
import type { Bus } from '../bus.ts'
import { getAlert, markAlertSent, setAlertTelegramMsgId } from '../db/alerts.ts'
import { kvGet, kvSet } from '../db/kv.ts'
import { getSignal, listSignals, setTelegramMsgId, setUserAction } from '../db/signals.ts'
import { loadPositionSettings } from '../signals/settings.ts'
import type { PositionSettings } from '../signals/settings.ts'
import { MIN } from '../../shared/time.ts'
import { MUTE_USAGE, UNMUTE_REPLY, alertMessage, alertOutcomeMessage, floodNotice, muteReply, signalMessage, startReply, updateMessage } from './format.ts'
import { SendQueue } from './queue.ts'
import type { SendJob } from './queue.ts'

/** The Bot surface in use; tests pass a real Bot with a fake transformer (no network). */
export type BotLike = Pick<Bot, 'api' | 'command' | 'on' | 'catch' | 'start' | 'stop'>
export type TelegramStatus = 'disabled' | 'unbound' | 'running' | 'error'

interface Deps {
  db: DatabaseSync
  bus: Bus
  instruments: InstrumentInfo[]
  token: string | null
  chatId: number | null
  botFactory?: (token: string) => BotLike
  now?: () => number
}

const RESTART_MS = 60_000
const LATE_MS = 5 * MIN // a signal sent this long after the candle close is marked "late"; an alert is not sent at all (stale)
const MUTE_KEY = 'telegramMuteUntil' // ms epoch; preserved across restarts
const MUTE_DEFAULT_MIN = 60
const MUTE_MAX_MIN = 1440
const FLOOD_WINDOW_MS = 30 * MIN
const FLOOD_MAX = 6 // more signals than this in the window → the next 30 min are silent
const ALERT_FLOOD_MAX = 12 // separate counter for alerts: more alerts than this in the window → only alerts are silent for the next 30 min
const ALERT_FLOOD_KEY = 'telegramAlertFloodUntil' // ms epoch; silences only alerts, cleared by /unmute
const SAMPLE_INST: InstrumentInfo = { instId: 'BTC-USDT-SWAP', ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
/** P2-K8: the fixed sample /test shows when there is no stored signal (the example in spec §12.3). */
const SAMPLE_SIGNAL: Signal = {
  id: 0, ts: Date.UTC(2026, 0, 1), symbol: SAMPLE_INST.instId, tf: '1h', trigger: 'reaction', direction: 'long',
  entry: 94310, sl: 93880, tp1: 95100, tp2: 96400, score: 72,
  scoreParts: [{ key: 'trigger', points: 25 }],
  zoneMembers: ['PDL:sample'], families: ['daily'],
  levelsSnapshot: [{ id: 'PDL:sample', symbol: SAMPLE_INST.instId, kind: 'PDL', family: 'daily', price: 94200, label: 'PDL' }],
  notes: [], paramVersion: 0, sent: false, reasons: [], primaryState: null,
  state: 'open', tp1Hit: false, rGross: null, rNet: null, mfeR: 0, maeR: 0, resolvedAt: null,
  lastCheckedTs: 0, userAction: null, telegramMsgId: null,
}

/** Only error_code/description are logged; a network error's message can carry the request URL (token). */
function describe(err: unknown): string {
  if (err instanceof GrammyError) return `${err.error_code}: ${err.description}`
  return err instanceof Error ? `network/unknown error (${err.name})` : 'unknown error'
}

/** Spec §12: Telegram notifications. Secrets are only given to the constructor; they are not stored or logged. */
export class TelegramNotifier {
  private readonly d: Deps
  private readonly queue: SendQueue
  private bot: BotLike | null = null
  private current: TelegramStatus
  private stopped = false
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private polling: Promise<void> = Promise.resolve()
  private offBus: Array<() => void> = []
  private readonly now: () => number
  private signalSentAt: number[] = [] // flood guard: times of successful signal sends (in memory)
  private alertSentAt: number[] = [] // separate counter for alerts
  private lastPrice = new Map<string, { price: number; at: number }>() // the "Now" price in the alert message (last ticker)

  constructor(d: Deps) {
    this.d = d
    this.now = d.now ?? Date.now
    this.current = 'disabled'
    this.queue = new SendQueue({ send: job => this.send(job), now: d.now, log: m => this.log(m) })
  }

  get status(): TelegramStatus { return this.current }

  /** Does not wait: long polling continues in the background; the status is set optimistically first and becomes `error` on failures such as 401. */
  async start(): Promise<void> {
    if (this.d.token === null || this.bot !== null || this.stopped) return
    if (this.d.chatId !== null) {
      this.offBus.push(
        this.d.bus.on('signal:new', s => this.onSignal(s)),
        this.d.bus.on('signal:update', ({ signal, update }) => this.onUpdate(signal, update)),
        this.d.bus.on('alert:new', a => this.onAlert(a)),
        this.d.bus.on('alert:resolved', a => this.onAlertResolved(a)),
        this.d.bus.on('ticker', t => this.lastPrice.set(t.symbol, { price: t.last, at: this.now() })),
      )
    }
    this.launch(this.d.token)
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.restartTimer !== null) clearTimeout(this.restartTimer)
    this.restartTimer = null
    for (const off of this.offBus) off()
    this.offBus = []
    this.queue.stop()
    try {
      await this.bot?.stop()
    } catch (err) {
      this.log(`[telegram] error while stopping: ${describe(err)}`)
    }
    await this.polling
  }

  private log(msg: string): void { console.error(msg) }

  private launch(token: string): void {
    const bot = (this.d.botFactory ?? (t => new Bot(t)))(token)
    bot.api.config.use(this.watch(bot))
    this.bot = bot
    this.register(bot)
    this.current = this.d.chatId === null ? 'unbound' : 'running'
    this.polling = bot.start({ allowed_updates: ['message', 'callback_query'] }).then(undefined, err => {
      if (this.stopped) return
      this.current = 'error'
      this.log(`[telegram] bot stopped (${describe(err)}); will retry in ${RESTART_MS / 1000} s`)
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null
        if (!this.stopped) this.launch(token)
      }, RESTART_MS)
    })
  }

  /**
   * grammy retries network/5xx errors internally (start() only rejects on 401/409), so unreachability is tracked
   * here: a getMe/getUpdates network or 5xx error → `error`, the next successful call → `running`/`unbound`.
   * The error detail (the request URL can carry the token) is not logged.
   */
  private watch(bot: BotLike): Transformer {
    return async (prev, method, payload, signal) => {
      if (method !== 'getMe' && method !== 'getUpdates') return prev(method, payload, signal)
      try {
        const res = await prev(method, payload, signal)
        this.reachable(bot, res.ok || res.error_code < 500)
        return res
      } catch (err) {
        this.reachable(bot, false)
        throw err
      }
    }
  }

  private reachable(bot: BotLike, ok: boolean): void {
    if (this.stopped || this.bot !== bot || this.restartTimer !== null) return // old bot / stopped / waiting for the 60 s restart
    if (!ok && this.current !== 'error') {
      this.current = 'error'
      this.log('[telegram] Telegram unreachable; retrying the connection')
    } else if (ok && this.current === 'error') {
      this.current = this.d.chatId === null ? 'unbound' : 'running'
    }
  }

  private register(bot: BotLike): void {
    bot.catch(err => this.log(`[telegram] failed to process update: ${describe(err.error)}`))
    bot.command('start', ctx => this.onStart(ctx))
    bot.command('test', ctx => this.onTest(ctx))
    bot.command('mute', ctx => this.onMute(ctx.chat.id, ctx.match))
    bot.command('unmute', ctx => this.onUnmute(ctx.chat.id))
    bot.on('callback_query:data', ctx => this.onCallback(ctx))
  }

  private instFor(symbol: string): InstrumentInfo | null {
    return this.d.instruments.find(i => i.instId === symbol) ?? null
  }

  private ownChat(chatId: number | undefined): chatId is number {
    return this.d.chatId !== null && chatId === this.d.chatId
  }

  // --- outgoing messages ---

  private async send(job: SendJob): Promise<void> {
    const bot = this.bot
    if (bot === null) throw new Error('no bot')
    // Dropping is done by returning without throwing: a thrown error would count as a network error in the queue and be retried forever.
    const r = job.resolve ? job.resolve() : { text: job.text, silent: job.silent === true }
    if (r === null) return
    const replyTo = typeof job.replyTo === 'function' ? job.replyTo() : job.replyTo
    const keyboard = new InlineKeyboard()
    for (const b of job.buttons ?? []) keyboard.text(b.text, b.data)
    const msg = await bot.api.sendMessage(job.chatId, r.text, {
      parse_mode: 'HTML',
      disable_notification: r.silent,
      ...(job.buttons?.length ? { reply_markup: keyboard } : {}),
      ...(replyTo !== undefined ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    })
    // The send succeeded: a recording error must not cause a retry (and a duplicated message).
    try { job.onSent?.(msg.message_id) } catch (err) { this.log(`[telegram] failed to record the message ID: ${describe(err)}`) }
  }

  private onSignal(s: Signal): void {
    if (!s.sent || this.d.chatId === null) return // the bus emits every candidate
    const inst = this.instFor(s.symbol)
    if (inst === null) { this.log(`[telegram] no instrument info: ${s.symbol}`); return }
    const pos = loadPositionSettings(this.d.db)
    const { text, buttons } = signalMessage(s, { inst, pos })
    this.queue.push({
      priority: 0, chatId: this.d.chatId, text, buttons,
      resolve: () => this.resolveSignal(s, inst, pos, text),
      onSent: id => {
        this.signalSentAt.push(this.now())
        setTelegramMsgId(this.d.db, s.id, id)
      },
    })
  }

  /**
   * At send time (the queue can hold a job for minutes on a network error): a signal that resolved (or hit TP1) while queued
   * is not sent; if more than 5 min have passed since the candle close, a late line is added at the top; a mute period or the flood guard sends silently.
   */
  private resolveSignal(s: Signal, inst: InstrumentInfo, pos: PositionSettings, text: string): { text: string; silent: boolean } | null {
    const cur = getSignal(this.d.db, s.id)
    if (cur === null || cur.state !== 'open' || cur.tp1Hit) {
      const state = cur === null ? 'no record' : cur.state === 'open' ? 'tp1' : cur.state
      this.log(`[telegram] signal #${s.id} not sent: resolved while queued (${state})`)
      return null
    }
    const now = this.now()
    const late = now - s.ts
    const finalText = late > LATE_MS ? signalMessage(s, { inst, pos, lateMin: Math.floor(late / MIN) }).text : text
    return { text: finalText, silent: this.floodGuardSilent('signal', now) }
  }

  /**
   * Flood guard and /mute: whether a send is silent. Signals and alerts have separate counters (6 / 12 per 30 min).
   * A signal flood sets the shared silent period (silencing alerts too); an alert flood silences only alerts,
   * so a flood of alerts does not mute a trade signal. /mute silences both.
   */
  private floodGuardSilent(kind: 'signal' | 'alert', now: number): boolean {
    const alert = kind === 'alert'
    const sentAt = (alert ? this.alertSentAt : this.signalSentAt).filter(t => now - t < FLOOD_WINDOW_MS)
    if (alert) this.alertSentAt = sentAt
    else this.signalSentAt = sentAt
    const max = alert ? ALERT_FLOOD_MAX : FLOOD_MAX
    const silentUntil = alert ? Math.max(this.muteUntil(), this.alertFloodUntil()) : this.muteUntil()
    // Triggers only while not silent: a retry or later notifications do not produce a second warning; re-armed after /unmute.
    if (sentAt.length >= max && now >= silentUntil) {
      kvSet(this.d.db, alert ? ALERT_FLOOD_KEY : MUTE_KEY, now + FLOOD_WINDOW_MS)
      this.queue.push({ priority: 1, chatId: this.d.chatId!, text: floodNotice(kind, max) })
      this.log(`[telegram] ${alert ? 'alert' : 'signal'} flood: silent for the next 30 min`)
    }
    return now < (alert ? Math.max(this.muteUntil(), this.alertFloodUntil()) : this.muteUntil())
  }

  /**
   * Level touch alert. A stale alert is not sent (so backfill/wake-up catch-up does not flood Telegram; it stays recorded):
   * if more than LATE_MS has passed since the candle close, it is dropped both at event time and at send time (if it waited in the queue).
   */
  private onAlert(a: LevelAlert): void {
    if (this.d.chatId === null) return
    const inst = this.instFor(a.symbol)
    if (inst === null) { this.log(`[telegram] no instrument info: ${a.symbol}`); return }
    const stale = (): boolean => this.now() - (a.ts + MIN) > LATE_MS
    if (stale()) return
    const text = alertMessage(a, { inst })
    this.queue.push({
      priority: 1, chatId: this.d.chatId, text,
      resolve: () => {
        if (stale()) {
          this.log(`[telegram] alert #${a.id} not sent: went stale in the queue`)
          return null
        }
        // The "Now" price is read at send time; if the last ticker is older than 1 min (feed disconnected) it is not shown.
        const last = this.lastPrice.get(a.symbol)
        const price = last !== undefined && this.now() - last.at <= MIN ? last.price : null
        // A no-trade alert always goes silently; it does not enter the flood counter (a message that makes no sound must not consume the guard).
        if (a.plan?.skip) return { text: alertMessage(a, { inst, price }), silent: true }
        return { text: alertMessage(a, { inst, price }), silent: this.floodGuardSilent('alert', this.now()) }
      },
      onSent: id => {
        if (!a.plan?.skip) this.alertSentAt.push(this.now())
        markAlertSent(this.d.db, a.id)
        setAlertTelegramMsgId(this.d.db, a.id, id)
      },
    })
  }

  /** Plan resolved: a silent reply to the alert message; if the alert was never sent (no ID) no reply is sent either. */
  private onAlertResolved(a: LevelAlert): void {
    if (this.d.chatId === null) return
    const text = alertOutcomeMessage(a)
    if (text === null) return
    this.queue.push({
      priority: 2, chatId: this.d.chatId, text, silent: true,
      // At send time: if the alert message was waiting in the queue its ID will have been recorded by then; if it never went out, no reply is sent.
      resolve: () => getAlert(this.d.db, a.id)?.telegramMsgId == null ? null : { text, silent: true },
      replyTo: () => getAlert(this.d.db, a.id)?.telegramMsgId ?? undefined,
    })
  }

  private onUpdate(s: Signal, u: SignalUpdate): void {
    if (!s.sent || this.d.chatId === null) return
    const text = updateMessage(s, u)
    this.queue.push({
      priority: 2, chatId: this.d.chatId, text, silent: true,
      // At send time: if the signal message did not go out (resolved while queued and dropped), no follow-up is sent.
      resolve: () => getSignal(this.d.db, s.id)?.telegramMsgId == null ? null : { text, silent: true },
      // Resolved at send time: if the signal message was waiting in the queue its ID will have been recorded by then.
      replyTo: () => getSignal(this.d.db, s.id)?.telegramMsgId ?? undefined,
    })
  }

  private muteUntil(): number {
    return kvGet<number | null>(this.d.db, MUTE_KEY) ?? 0
  }

  private alertFloodUntil(): number {
    return kvGet<number | null>(this.d.db, ALERT_FLOOD_KEY) ?? 0
  }

  // --- incoming commands and buttons ---

  private onStart(ctx: Context): void {
    const chatId = ctx.chat?.id
    if (chatId === undefined) return
    if (this.d.chatId !== null && !this.ownChat(chatId)) return // while connected, other chats get no reply
    this.queue.push({ priority: 1, chatId, text: startReply(chatId, this.d.chatId !== null) })
  }

  /** /mute [min]: signals and alerts arrive without notification (disable_notification) for this long; they are not dropped. */
  private onMute(chatId: number, arg: string): void {
    if (!this.ownChat(chatId)) return
    const a = arg.trim()
    const min = a === '' ? MUTE_DEFAULT_MIN : /^\d+$/.test(a) ? Number(a) : NaN
    if (!(min >= 1 && min <= MUTE_MAX_MIN)) {
      this.queue.push({ priority: 1, chatId, text: MUTE_USAGE })
      return
    }
    const now = this.now()
    const until = now + min * MIN
    kvSet(this.d.db, MUTE_KEY, until)
    this.queue.push({ priority: 1, chatId, text: muteReply(until, now) })
  }

  private onUnmute(chatId: number): void {
    if (!this.ownChat(chatId)) return
    kvSet(this.d.db, MUTE_KEY, 0)
    kvSet(this.d.db, ALERT_FLOOD_KEY, 0)
    this.queue.push({ priority: 1, chatId, text: UNMUTE_REPLY })
  }

  private onTest(ctx: Context): void {
    const chatId = ctx.chat?.id
    if (!this.ownChat(chatId)) return
    const last = listSignals(this.d.db, { limit: 1 })[0]
    const lastInst = last ? this.instFor(last.symbol) : null
    const [signal, inst] = last && lastInst ? [last, lastInst] : [SAMPLE_SIGNAL, SAMPLE_INST]
    const { text } = signalMessage(signal, { inst, pos: loadPositionSettings(this.d.db), test: true })
    this.queue.push({ priority: 1, chatId, text })
  }

  private async onCallback(ctx: Context): Promise<void> {
    const q = ctx.callbackQuery
    const message = q?.message
    if (!q || !message || !this.ownChat(message.chat.id)) return
    const m = /^([tk]):(\d+)$/.exec(q.data ?? '')
    const action = m?.[1] === 't' ? 'taken' : 'skipped'
    const found = m !== null && setUserAction(this.d.db, Number(m[2]), action)
    // For late presses (pending at startup) answerCallbackQuery is rejected; the record is already saved, so log it and continue.
    try {
      await ctx.answerCallbackQuery(found ? { text: action === 'taken' ? 'Recorded as: Took it' : 'Recorded as: Skipped' } : {})
    } catch (err) {
      this.log(`[telegram] answerCallbackQuery failed: ${describe(err)}`)
    }
    if (!found) return
    try {
      const label = action === 'taken' ? '✅ Took it' : '❌ Skipped'
      await ctx.api.editMessageReplyMarkup(message.chat.id, message.message_id, {
        reply_markup: new InlineKeyboard().text(label, q.data!),
      })
    } catch (err) {
      this.log(`[telegram] failed to update the buttons: ${describe(err)}`)
    }
  }
}
