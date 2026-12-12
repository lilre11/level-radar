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

/** Kullanılan Bot yüzeyi; testlerde gerçek Bot sahte bir transformer ile verilir (ağ yok). */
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
const LATE_MS = 5 * MIN // mum kapanışından bu kadar sonra giden sinyal "gecikmeli" işaretlenir; alarm ise hiç gönderilmez (eski)
const MUTE_KEY = 'telegramMuteUntil' // ms epoch; yeniden başlatmada korunur
const MUTE_DEFAULT_MIN = 60
const MUTE_MAX_MIN = 1440
const FLOOD_WINDOW_MS = 30 * MIN
const FLOOD_MAX = 6 // pencerede bundan fazla sinyal → sonraki 30 dk sessiz
const ALERT_FLOOD_MAX = 12 // alarmların kendi sayacı: pencerede bundan fazla alarm → sonraki 30 dk yalnızca alarmlar sessiz
const ALERT_FLOOD_KEY = 'telegramAlertFloodUntil' // ms epoch; yalnızca alarmları sessizleştirir, /ac temizler
const SAMPLE_INST: InstrumentInfo = { instId: 'BTC-USDT-SWAP', ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
/** P2-K8: kayıtlı sinyal yokken /test'in gösterdiği sabit örnek (spec §12.3'teki örnek). */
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

/** Günlüğe yalnızca error_code/description yazılır; ağ hatalarının iletisi istek adresini (token) taşıyabilir. */
function describe(err: unknown): string {
  if (err instanceof GrammyError) return `${err.error_code}: ${err.description}`
  return err instanceof Error ? `ağ/bilinmeyen hata (${err.name})` : 'bilinmeyen hata'
}

/** Spec §12: Telegram bildirimleri. Gizli bilgiler yalnızca kurucuya verilir; saklanmaz, günlüğe yazılmaz. */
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
  private signalSentAt: number[] = [] // taşma sigortası: başarılı sinyal gönderim zamanları (bellekte)
  private alertSentAt: number[] = [] // alarmların ayrı sayacı
  private lastPrice = new Map<string, { price: number; at: number }>() // alarm mesajındaki "Şu an" fiyatı (son ticker)

  constructor(d: Deps) {
    this.d = d
    this.now = d.now ?? Date.now
    this.current = 'disabled'
    this.queue = new SendQueue({ send: job => this.send(job), now: d.now, log: m => this.log(m) })
  }

  get status(): TelegramStatus { return this.current }

  /** Beklemez: long polling arka planda sürer; durum ilk olarak iyimser ayarlanır, 401 gibi hatalarda `error` olur. */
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
      this.log(`[telegram] durdurulurken hata: ${describe(err)}`)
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
      this.log(`[telegram] bot durdu (${describe(err)}); ${RESTART_MS / 1000} sn sonra yeniden denenecek`)
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null
        if (!this.stopped) this.launch(token)
      }, RESTART_MS)
    })
  }

  /**
   * grammy ağ/5xx hatalarını kendi içinde yeniden dener (start() yalnızca 401/409'da reddeder), bu yüzden erişilememe
   * buradan izlenir: getMe/getUpdates ağ ya da 5xx hatası → `error`, sonraki başarılı çağrı → `running`/`unbound`.
   * Hata ayrıntısı (istek adresi token taşıyabilir) yazılmaz.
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
    if (this.stopped || this.bot !== bot || this.restartTimer !== null) return // eski bot / durdurulmuş / 60 sn yeniden başlatma bekliyor
    if (!ok && this.current !== 'error') {
      this.current = 'error'
      this.log('[telegram] Telegram erişilemiyor; bağlantı yeniden deneniyor')
    } else if (ok && this.current === 'error') {
      this.current = this.d.chatId === null ? 'unbound' : 'running'
    }
  }

  private register(bot: BotLike): void {
    bot.catch(err => this.log(`[telegram] güncelleme işlenemedi: ${describe(err.error)}`))
    bot.command('start', ctx => this.onStart(ctx))
    bot.command('test', ctx => this.onTest(ctx))
    bot.command('sessiz', ctx => this.onMute(ctx.chat.id, ctx.match))
    bot.command('ac', ctx => this.onUnmute(ctx.chat.id))
    bot.on('callback_query:data', ctx => this.onCallback(ctx))
  }

  private instFor(symbol: string): InstrumentInfo | null {
    return this.d.instruments.find(i => i.instId === symbol) ?? null
  }

  private ownChat(chatId: number | undefined): chatId is number {
    return this.d.chatId !== null && chatId === this.d.chatId
  }

  // --- giden mesajlar ---

  private async send(job: SendJob): Promise<void> {
    const bot = this.bot
    if (bot === null) throw new Error('bot yok')
    // Bırakma hata atmadan dönüşle olur: atılan hata kuyrukta ağ hatası sayılıp sonsuza dek yeniden denenirdi.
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
    // Gönderim başarılı: kayıt hatası yeniden denemeye (ve mesajın ikilenmesine) yol açmasın.
    try { job.onSent?.(msg.message_id) } catch (err) { this.log(`[telegram] mesaj kimliği kaydedilemedi: ${describe(err)}`) }
  }

  private onSignal(s: Signal): void {
    if (!s.sent || this.d.chatId === null) return // bus her adayı yayımlar
    const inst = this.instFor(s.symbol)
    if (inst === null) { this.log(`[telegram] enstrüman bilgisi yok: ${s.symbol}`); return }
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
   * Gönderim anında (kuyruk ağ hatasında işi dakikalarca tutabilir): kuyruktayken sonuçlanan (ya da TP1'i gelen) sinyal
   * gönderilmez; mum kapanışından 5 dk'dan geçse başa gecikme satırı eklenir; sessiz süre ya da taşma sigortası sessiz gönderir.
   */
  private resolveSignal(s: Signal, inst: InstrumentInfo, pos: PositionSettings, text: string): { text: string; silent: boolean } | null {
    const cur = getSignal(this.d.db, s.id)
    if (cur === null || cur.state !== 'open' || cur.tp1Hit) {
      const state = cur === null ? 'kayıt yok' : cur.state === 'open' ? 'tp1' : cur.state
      this.log(`[telegram] sinyal #${s.id} gönderilmedi: kuyruktayken sonuçlandı (${state})`)
      return null
    }
    const now = this.now()
    const late = now - s.ts
    const finalText = late > LATE_MS ? signalMessage(s, { inst, pos, lateMin: Math.floor(late / MIN) }).text : text
    return { text: finalText, silent: this.floodGuardSilent('signal', now) }
  }

  /**
   * Taşma sigortası ve /sessiz: gönderimin sessiz olup olmayacağı. Sinyal ve alarm ayrı sayaçlıdır (6 / 12 per 30 dk).
   * Sinyal taşması ortak sessiz süreyi kurar (alarmları da susturur); alarm taşması yalnızca alarmları susturur,
   * böylece alarm seli işlem sinyalinin sesini kısmaz. /sessiz ikisini de susturur.
   */
  private floodGuardSilent(kind: 'signal' | 'alert', now: number): boolean {
    const alert = kind === 'alert'
    const sentAt = (alert ? this.alertSentAt : this.signalSentAt).filter(t => now - t < FLOOD_WINDOW_MS)
    if (alert) this.alertSentAt = sentAt
    else this.signalSentAt = sentAt
    const max = alert ? ALERT_FLOOD_MAX : FLOOD_MAX
    const silentUntil = alert ? Math.max(this.muteUntil(), this.alertFloodUntil()) : this.muteUntil()
    // Yalnızca sessiz değilken tetiklenir: yeniden deneme ya da sonraki bildirimler ikinci uyarı üretmez; /ac sonrası yeniden kurulur.
    if (sentAt.length >= max && now >= silentUntil) {
      kvSet(this.d.db, alert ? ALERT_FLOOD_KEY : MUTE_KEY, now + FLOOD_WINDOW_MS)
      this.queue.push({ priority: 1, chatId: this.d.chatId!, text: floodNotice(kind, max) })
      this.log(`[telegram] ${alert ? 'alarm' : 'sinyal'} taşması: sonraki 30 dk sessiz`)
    }
    return now < (alert ? Math.max(this.muteUntil(), this.alertFloodUntil()) : this.muteUntil())
  }

  /**
   * Seviye dokunma alarmı. Eski alarm gönderilmez (geri doldurma/uyanma yakalaması Telegram'ı doldurmasın; kayıtlı kalır):
   * mum kapanışından LATE_MS'den fazla geçmişse hem olay anında hem gönderim anında (kuyrukta beklediyse) bırakılır.
   */
  private onAlert(a: LevelAlert): void {
    if (this.d.chatId === null) return
    const inst = this.instFor(a.symbol)
    if (inst === null) { this.log(`[telegram] enstrüman bilgisi yok: ${a.symbol}`); return }
    const stale = (): boolean => this.now() - (a.ts + MIN) > LATE_MS
    if (stale()) return
    const text = alertMessage(a, { inst })
    this.queue.push({
      priority: 1, chatId: this.d.chatId, text,
      resolve: () => {
        if (stale()) {
          this.log(`[telegram] alarm #${a.id} gönderilmedi: kuyrukta bayatladı`)
          return null
        }
        // "Şu an" fiyatı gönderim anında okunur; son ticker 1 dk'dan eskiyse (akış kopuk) gösterilmez.
        const last = this.lastPrice.get(a.symbol)
        const price = last !== undefined && this.now() - last.at <= MIN ? last.price : null
        // İşlem yok alarmı her zaman sessiz gider; taşma sayacına girmez (ses çıkarmayan mesaj sigortayı tüketmesin).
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

  /** Plan sonuçlandı: alarm mesajına sessiz yanıt; alarm hiç gönderilmediyse (kimlik yok) yanıt da gitmez. */
  private onAlertResolved(a: LevelAlert): void {
    if (this.d.chatId === null) return
    const text = alertOutcomeMessage(a)
    if (text === null) return
    this.queue.push({
      priority: 2, chatId: this.d.chatId, text, silent: true,
      // Gönderim anında: alarm mesajı kuyrukta bekliyorsa kimliği o zamana kadar kaydedilmiş olur; hiç gitmediyse yanıt da gitmez.
      resolve: () => getAlert(this.d.db, a.id)?.telegramMsgId == null ? null : { text, silent: true },
      replyTo: () => getAlert(this.d.db, a.id)?.telegramMsgId ?? undefined,
    })
  }

  private onUpdate(s: Signal, u: SignalUpdate): void {
    if (!s.sent || this.d.chatId === null) return
    const text = updateMessage(s, u)
    this.queue.push({
      priority: 2, chatId: this.d.chatId, text, silent: true,
      // Gönderim anında: sinyal mesajı gitmediyse (kuyruktayken sonuçlanıp bırakıldıysa) takip mesajı da gitmez.
      resolve: () => getSignal(this.d.db, s.id)?.telegramMsgId == null ? null : { text, silent: true },
      // Gönderim anında çözülür: sinyal mesajı kuyrukta bekliyorsa kimliği o zamana kadar kaydedilmiş olur.
      replyTo: () => getSignal(this.d.db, s.id)?.telegramMsgId ?? undefined,
    })
  }

  private muteUntil(): number {
    return kvGet<number | null>(this.d.db, MUTE_KEY) ?? 0
  }

  private alertFloodUntil(): number {
    return kvGet<number | null>(this.d.db, ALERT_FLOOD_KEY) ?? 0
  }

  // --- gelen komutlar ve düğmeler ---

  private onStart(ctx: Context): void {
    const chatId = ctx.chat?.id
    if (chatId === undefined) return
    if (this.d.chatId !== null && !this.ownChat(chatId)) return // bağlıyken başka sohbetler yanıt almaz
    this.queue.push({ priority: 1, chatId, text: startReply(chatId, this.d.chatId !== null) })
  }

  /** /sessiz [dk]: sinyal ve alarmlar bu süre bildirimsiz (disable_notification) gelir; bırakılmaz. */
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
    // Geç (açılışta bekleyen) basışlarda answerCallbackQuery reddedilir; kayıt zaten yapıldı, günlüğe yazıp sürdür.
    try {
      await ctx.answerCallbackQuery(found ? { text: action === 'taken' ? 'Girdin olarak kaydedildi' : 'Geçtin olarak kaydedildi' } : {})
    } catch (err) {
      this.log(`[telegram] answerCallbackQuery başarısız: ${describe(err)}`)
    }
    if (!found) return
    try {
      const label = action === 'taken' ? '✅ Girdin' : '❌ Geçtin'
      await ctx.api.editMessageReplyMarkup(message.chat.id, message.message_id, {
        reply_markup: new InlineKeyboard().text(label, q.data!),
      })
    } catch (err) {
      this.log(`[telegram] düğmeler güncellenemedi: ${describe(err)}`)
    }
  }
}
