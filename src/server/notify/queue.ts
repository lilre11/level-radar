/** Spec §12.2: öncelikli kuyruk (önce sinyaller, sonra sesli, sonra sessiz); sohbet başına en az 1 sn aralık. */
export interface SendJob {
  priority: 0 | 1 | 2 // 0 = sinyal, 1 = sesli, 2 = sessiz
  chatId: number
  text: string
  silent?: boolean // disable_notification
  buttons?: Array<{ text: string; data: string }>
  replyTo?: number | (() => number | undefined) // yanıtlanan mesajın kimliği (sinyal takibi); işlev gönderim anında çözülür
  onSent?: (messageId: number) => void // başarılı gönderimden sonra (mesaj kimliğini kaydetmek için)
  /** Gönderim anında (her denemede yeniden) çözülür: null → iş gönderilmeden bırakılır; yoksa metin ve sessizlik bunlarla değişir. */
  resolve?: () => { text: string; silent: boolean } | null
}

export interface SendQueueOptions {
  send: (job: SendJob) => Promise<void>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  minGapMs?: number
  log?: (msg: string) => void
}

const NETWORK_FIRST_RETRY_MS = 5_000
const NETWORK_NEXT_RETRY_MS = 60_000

interface Item { job: SendJob; seq: number; notBefore: number; retryDelay: number }

interface Failure { code: number | null; retryAfterSec: number | null; text: string }

/** grammy GrammyError: error_code, description, parameters.retry_after; ağ hatalarında error_code yoktur. İletiye URL (token) sızmasın diye yalnızca bu alanlar okunur. */
function describeFailure(err: unknown): Failure {
  const e = (typeof err === 'object' && err !== null ? err : {}) as { error_code?: unknown; description?: unknown; parameters?: { retry_after?: unknown } }
  const code = typeof e.error_code === 'number' ? e.error_code : null
  const ra = e.parameters?.retry_after
  const retryAfterSec = typeof ra === 'number' && Number.isFinite(ra) && ra >= 0 ? ra : null
  return { code, retryAfterSec, text: typeof e.description === 'string' ? e.description : 'ağ hatası' }
}

export class SendQueue {
  private readonly sendFn: (job: SendJob) => Promise<void>
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly minGapMs: number
  private readonly log: (msg: string) => void
  private pending: Item[] = []
  private seq = 0
  private lastAt = new Map<number, number>()
  private running: Promise<void> | null = null
  private stopped = false
  private wake: (() => void) | null = null // uyuyan döngüyü yeni iş/stop için uyandırır

  constructor(o: SendQueueOptions) {
    this.sendFn = o.send
    this.now = o.now ?? Date.now
    this.sleep = o.sleep ?? (ms => new Promise(r => setTimeout(r, ms)))
    this.minGapMs = o.minGapMs ?? 1000
    this.log = o.log ?? (m => console.error(m))
  }

  push(job: SendJob): void {
    if (this.stopped) return
    this.pending.push({ job, seq: this.seq++, notBefore: -Infinity, retryDelay: NETWORK_FIRST_RETRY_MS })
    this.running ??= this.run()
    this.wake?.()
  }

  /** Bekleyen tüm işler gönderilene (veya bırakılana) kadar. */
  drain(): Promise<void> {
    return this.running ?? Promise.resolve()
  }

  stop(): void {
    this.stopped = true
    this.pending = []
    this.wake?.()
  }

  private async run(): Promise<void> {
    try {
      await Promise.resolve() // aynı turda gelen işler öncelik sırasına girsin
      while (!this.stopped && this.pending.length > 0) {
        const t = this.now()
        let best = -1
        let wait = Infinity
        for (let i = 0; i < this.pending.length; i++) {
          const p = this.pending[i]!
          const readyAt = Math.max((this.lastAt.get(p.job.chatId) ?? -Infinity) + this.minGapMs, p.notBefore)
          if (readyAt > t) { wait = Math.min(wait, readyAt - t); continue }
          const b = best < 0 ? null : this.pending[best]!
          if (b === null || p.job.priority < b.job.priority || (p.job.priority === b.job.priority && p.seq < b.seq)) best = i
        }
        if (best < 0) {
          // Yeni iş (özellikle sinyal) gelirse uyku bölünür; yeniden deneme bekleyen işler kuyruğu tutmaz.
          const woken = new Promise<void>(r => { this.wake = r })
          await Promise.race([this.sleep(wait), woken])
          this.wake = null
          continue
        }
        const [item] = this.pending.splice(best, 1)
        await this.deliver(item!)
      }
    } finally {
      this.running = null
    }
  }

  /** 429: retry_after kadar (tüm kuyruk adına) bekleyip aynı işi yeniden dener; diğer 4xx (400/403 dahil): günlüğe yazıp bırakır; ağ/5xx: iş 5 sn, sonra 60 sn aralıkla yeniden denenmek üzere kuyruğa döner (araya giren işler geçebilir). */
  private async deliver(item: Item): Promise<void> {
    const { job } = item
    while (!this.stopped) {
      let f: Failure
      try {
        await this.sendFn(job)
        return
      } catch (err) {
        f = describeFailure(err)
      } finally {
        this.lastAt.set(job.chatId, this.now())
      }
      if (f.code === 429) {
        await this.sleep((f.retryAfterSec ?? NETWORK_FIRST_RETRY_MS / 1000) * 1000)
      } else if (f.code !== null && f.code < 500) {
        this.log(`[telegram] gönderilemedi (${f.code}), iş bırakıldı: ${f.text}`)
        return
      } else {
        item.notBefore = this.now() + item.retryDelay
        item.retryDelay = NETWORK_NEXT_RETRY_MS
        this.pending.push(item)
        return
      }
    }
  }
}
