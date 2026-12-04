import { describe, it, expect } from 'vitest'
import { GrammyError, HttpError } from 'grammy'
import { SendQueue } from '../../../src/server/notify/queue.ts'
import type { SendJob } from '../../../src/server/notify/queue.ts'

const job = (priority: SendJob['priority'], text: string, chatId = 1): SendJob => ({ priority, chatId, text })

function setup(failures: unknown[] = []) {
  let t = 0
  const sent: Array<{ text: string; at: number }> = []
  const sleeps: number[] = []
  const logs: string[] = []
  const fails = [...failures]
  const queue = new SendQueue({
    send: async j => {
      const f = fails.shift()
      if (f !== undefined) throw f
      sent.push({ text: j.text, at: t })
    },
    now: () => t,
    sleep: async ms => { sleeps.push(ms); t += ms },
    log: m => { logs.push(m) },
  })
  return { queue, sent, sleeps, logs }
}

describe('SendQueue', () => {
  it('aynı turda gelen işlerde sinyal (0) sesli/sessiz işlerin önüne geçer; eşit öncelikte sıra korunur', async () => {
    const { queue, sent } = setup()
    queue.push(job(2, 'sessiz1'))
    queue.push(job(1, 'sesli'))
    queue.push(job(2, 'sessiz2'))
    queue.push(job(0, 'sinyal'))
    await queue.drain()
    expect(sent.map(s => s.text)).toEqual(['sinyal', 'sesli', 'sessiz1', 'sessiz2'])
  })

  it('sohbet başına en az 1 sn aralık; farklı sohbetler birbirini beklemez', async () => {
    const { queue, sent } = setup()
    queue.push(job(1, 'a1', 1))
    queue.push(job(1, 'a2', 1))
    queue.push(job(1, 'b1', 2))
    await queue.drain()
    expect(sent).toEqual([{ text: 'a1', at: 0 }, { text: 'b1', at: 0 }, { text: 'a2', at: 1000 }])
  })

  it('bekleme sırasında gelen sinyal bekleyen sessiz işin önüne geçer', async () => {
    let t = 0
    const sent: string[] = []
    let late = false
    const queue: SendQueue = new SendQueue({
      send: async j => { sent.push(j.text) },
      now: () => t,
      sleep: async ms => {
        t += ms
        if (!late) { late = true; queue.push(job(0, 'sinyal')) } // uyurken sinyal gelir
      },
    })
    queue.push(job(2, 's1'))
    queue.push(job(2, 's2'))
    await queue.drain()
    expect(sent).toEqual(['s1', 'sinyal', 's2'])
  })

  it('429 + retry_after 3: 3 sn bekler, aynı işi yeniden gönderir', async () => {
    const { queue, sent, sleeps } = setup([{ error_code: 429, parameters: { retry_after: 3 } }])
    queue.push(job(0, 'x'))
    await queue.drain()
    expect(sleeps).toEqual([3000])
    expect(sent).toEqual([{ text: 'x', at: 3000 }])
  })

  it('403 ve 400: günlüğe yazılır, iş bırakılır, sonraki işe geçilir', async () => {
    const { queue, sent, sleeps, logs } = setup([{ error_code: 403, description: 'Forbidden: bot was blocked by the user' }, { error_code: 400, description: 'Bad Request' }])
    queue.push(job(0, 'engelli'))
    queue.push(job(0, 'bozuk'))
    queue.push(job(0, 'sonraki'))
    await queue.drain()
    expect(sent.map(s => s.text)).toEqual(['sonraki'])
    expect(logs).toHaveLength(2)
    expect(logs[0]).toContain('403')
    expect(logs[1]).toContain('400')
    expect(sleeps).toEqual([1000, 1000]) // yalnızca sohbet aralığı; yeniden deneme yok
  })

  it('ağ hatası: 5 sn sonra, yine hata olursa 60 sn aralıkla yeniden dener', async () => {
    const { queue, sent, sleeps } = setup([new Error('fetch failed'), new Error('fetch failed'), new Error('fetch failed')])
    queue.push(job(1, 'x'))
    await queue.drain()
    expect(sleeps).toEqual([5000, 60_000, 60_000])
    expect(sent).toEqual([{ text: 'x', at: 125_000 }])
  })

  it('ağ hatası bekleyen düşük öncelikli iş, sonradan gelen sinyali tutmaz (spec 12.2)', async () => {
    let t = 0
    const timers: Array<{ at: number; resolve: () => void }> = []
    const sent: Array<{ text: string; at: number }> = []
    let failNext = true
    const queue = new SendQueue({
      send: async j => {
        if (j.text === 'sessiz' && failNext) { failNext = false; throw new Error('fetch failed') }
        sent.push({ text: j.text, at: t })
      },
      now: () => t,
      sleep: ms => new Promise<void>(resolve => { timers.push({ at: t + ms, resolve }) }),
    })
    const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
    const advanceTo = async (to: number) => {
      for (;;) {
        const due = timers.filter(x => x.at <= to).sort((a, b) => a.at - b.at)[0]
        if (!due) break
        timers.splice(timers.indexOf(due), 1)
        t = Math.max(t, due.at)
        due.resolve()
        await flush()
      }
      t = to
      await flush()
    }

    queue.push(job(2, 'sessiz'))
    await flush() // gönderim ağ hatasıyla düşer; iş 5 sn geri çekilmede
    expect(sent).toEqual([])
    queue.push(job(0, 'sinyal')) // geri çekilme sürerken gelir
    await flush()
    await advanceTo(1000) // sohbet aralığı dolar; 5 sn dolmadan sinyal gider
    expect(sent).toEqual([{ text: 'sinyal', at: 1000 }])
    await advanceTo(5000)
    expect(sent).toEqual([{ text: 'sinyal', at: 1000 }, { text: 'sessiz', at: 5000 }])
    await queue.drain()
  })

  it('stop(): bekleyen işler atılır', async () => {
    const { queue, sent } = setup()
    queue.push(job(0, 'x'))
    queue.stop()
    await queue.drain()
    queue.push(job(0, 'y'))
    await queue.drain()
    expect(sent).toEqual([])
  })

  it('boşken drain hemen biter', async () => {
    const { queue } = setup()
    await expect(queue.drain()).resolves.toBeUndefined()
  })

  // Gerçek grammy hata sınıflarıyla: duck-typing varsayımı (error_code / description / parameters.retry_after) sürümle bozulmasın.
  describe('gerçek grammy hataları', () => {
    const apiError = (error_code: number, description: string, parameters?: { retry_after: number }) =>
      new GrammyError(`Call to 'sendMessage' failed!`, { ok: false, error_code, description, parameters }, 'sendMessage', {})

    it('GrammyError 429 retry_after okunur ve beklenir', async () => {
      const { queue, sent, sleeps } = setup([apiError(429, 'Too Many Requests: retry after 7', { retry_after: 7 })])
      queue.push(job(0, 'a'))
      await queue.drain()
      expect(sleeps).toContain(7000)
      expect(sent.map(x => x.text)).toEqual(['a'])
    })

    it('GrammyError 403 bırakılır; günlükte yalnızca kod ve açıklama', async () => {
      const { queue, sent, logs } = setup([apiError(403, 'Forbidden: bot was blocked by the user')])
      queue.push(job(0, 'a'))
      await queue.drain()
      expect(sent).toEqual([])
      expect(logs).toEqual(['[telegram] gönderilemedi (403), iş bırakıldı: Forbidden: bot was blocked by the user'])
    })

    it('HttpError (ağ) error_code taşımaz → geri çekilip yeniden denenir', async () => {
      const { queue, sent, sleeps } = setup([new HttpError('Network request failed', new Error('fetch failed'))])
      queue.push(job(0, 'a'))
      await queue.drain()
      expect(sent.map(x => x.text)).toEqual(['a'])
      expect(sleeps.some(ms => ms >= 4000)).toBe(true)
    })
  })
})
