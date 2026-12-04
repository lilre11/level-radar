import { describe, it, expect } from 'vitest'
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
})
