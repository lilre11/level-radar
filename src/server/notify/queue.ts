/** Spec §12.2: öncelikli kuyruk (önce sinyaller, sonra sesli, sonra sessiz); sohbet başına en az 1 sn aralık. */
export interface SendJob {
  priority: 0 | 1 | 2 // 0 = sinyal, 1 = sesli, 2 = sessiz
  chatId: number
  text: string
  silent?: boolean // disable_notification
  buttons?: Array<{ text: string; data: string }>
  replyTo?: number // yanıtlanan mesajın kimliği (sinyal takibi)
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
  private pending: Array<{ job: SendJob; seq: number }> = []
  private seq = 0
  private lastAt = new Map<number, number>()
  private running: Promise<void> | null = null
  private stopped = false

  constructor(o: SendQueueOptions) {
    this.sendFn = o.send
    this.now = o.now ?? Date.now
    this.sleep = o.sleep ?? (ms => new Promise(r => setTimeout(r, ms)))
    this.minGapMs = o.minGapMs ?? 1000
    this.log = o.log ?? (m => console.error(m))
  }

  push(job: SendJob): void {
    if (this.stopped) return
    this.pending.push({ job, seq: this.seq++ })
    this.running ??= this.run()
  }

  /** Bekleyen tüm işler gönderilene (veya bırakılana) kadar. */
  drain(): Promise<void> {
    return this.running ?? Promise.resolve()
  }

  stop(): void {
    this.stopped = true
    this.pending = []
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
          const readyAt = (this.lastAt.get(p.job.chatId) ?? -Infinity) + this.minGapMs
          if (readyAt > t) { wait = Math.min(wait, readyAt - t); continue }
          const b = best < 0 ? null : this.pending[best]!
          if (b === null || p.job.priority < b.job.priority || (p.job.priority === b.job.priority && p.seq < b.seq)) best = i
        }
        if (best < 0) { await this.sleep(wait); continue }
        const [item] = this.pending.splice(best, 1)
        await this.deliver(item!.job)
      }
    } finally {
      this.running = null
    }
  }

  /** 429: retry_after kadar bekleyip aynı işi yeniden dener; diğer 4xx (400/403 dahil): günlüğe yazıp bırakır; ağ/5xx: 5 sn, sonra 60 sn aralıkla. */
  private async deliver(job: SendJob): Promise<void> {
    let networkDelay = NETWORK_FIRST_RETRY_MS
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
        await this.sleep(networkDelay)
        networkDelay = NETWORK_NEXT_RETRY_MS
      }
    }
  }
}
