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
  it('for jobs arriving in the same tick a signal (0) goes ahead of audible/silent jobs; order is kept at equal priority', async () => {
    const { queue, sent } = setup()
    queue.push(job(2, 'silent1'))
    queue.push(job(1, 'audible'))
    queue.push(job(2, 'silent2'))
    queue.push(job(0, 'signal'))
    await queue.drain()
    expect(sent.map(s => s.text)).toEqual(['signal', 'audible', 'silent1', 'silent2'])
  })

  it('at least 1 s gap per chat; different chats do not wait for each other', async () => {
    const { queue, sent } = setup()
    queue.push(job(1, 'a1', 1))
    queue.push(job(1, 'a2', 1))
    queue.push(job(1, 'b1', 2))
    await queue.drain()
    expect(sent).toEqual([{ text: 'a1', at: 0 }, { text: 'b1', at: 0 }, { text: 'a2', at: 1000 }])
  })

  it('a signal arriving during the wait goes ahead of the waiting silent job', async () => {
    let t = 0
    const sent: string[] = []
    let late = false
    const queue: SendQueue = new SendQueue({
      send: async j => { sent.push(j.text) },
      now: () => t,
      sleep: async ms => {
        t += ms
        if (!late) { late = true; queue.push(job(0, 'signal')) } // a signal arrives while sleeping
      },
    })
    queue.push(job(2, 's1'))
    queue.push(job(2, 's2'))
    await queue.drain()
    expect(sent).toEqual(['s1', 'signal', 's2'])
  })

  it('429 + retry_after 3: waits 3 s, resends the same job', async () => {
    const { queue, sent, sleeps } = setup([{ error_code: 429, parameters: { retry_after: 3 } }])
    queue.push(job(0, 'x'))
    await queue.drain()
    expect(sleeps).toEqual([3000])
    expect(sent).toEqual([{ text: 'x', at: 3000 }])
  })

  it('403 and 400: logged, the job is dropped, moves on to the next job', async () => {
    const { queue, sent, sleeps, logs } = setup([{ error_code: 403, description: 'Forbidden: bot was blocked by the user' }, { error_code: 400, description: 'Bad Request' }])
    queue.push(job(0, 'blocked'))
    queue.push(job(0, 'broken'))
    queue.push(job(0, 'next'))
    await queue.drain()
    expect(sent.map(s => s.text)).toEqual(['next'])
    expect(logs).toHaveLength(2)
    expect(logs[0]).toContain('403')
    expect(logs[1]).toContain('400')
    expect(sleeps).toEqual([1000, 1000]) // only the chat gap; no retry
  })

  it('network error: retries after 5 s, and if it fails again at 60 s intervals', async () => {
    const { queue, sent, sleeps } = setup([new Error('fetch failed'), new Error('fetch failed'), new Error('fetch failed')])
    queue.push(job(1, 'x'))
    await queue.drain()
    expect(sleeps).toEqual([5000, 60_000, 60_000])
    expect(sent).toEqual([{ text: 'x', at: 125_000 }])
  })

  it('a low-priority job waiting after a network error does not hold back a signal arriving later (spec 12.2)', async () => {
    let t = 0
    const timers: Array<{ at: number; resolve: () => void }> = []
    const sent: Array<{ text: string; at: number }> = []
    let failNext = true
    const queue = new SendQueue({
      send: async j => {
        if (j.text === 'silent' && failNext) { failNext = false; throw new Error('fetch failed') }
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

    queue.push(job(2, 'silent'))
    await flush() // the send fails with a network error; the job is backing off for 5 s
    expect(sent).toEqual([])
    queue.push(job(0, 'signal')) // arrives while backing off
    await flush()
    await advanceTo(1000) // the chat gap elapses; the signal goes before the 5 s are up
    expect(sent).toEqual([{ text: 'signal', at: 1000 }])
    await advanceTo(5000)
    expect(sent).toEqual([{ text: 'signal', at: 1000 }, { text: 'silent', at: 5000 }])
    await queue.drain()
  })

  it('stop(): pending jobs are discarded', async () => {
    const { queue, sent } = setup()
    queue.push(job(0, 'x'))
    queue.stop()
    await queue.drain()
    queue.push(job(0, 'y'))
    await queue.drain()
    expect(sent).toEqual([])
  })

  it('drain finishes immediately when empty', async () => {
    const { queue } = setup()
    await expect(queue.drain()).resolves.toBeUndefined()
  })

  // With the real grammy error classes: so the duck-typing assumption (error_code / description / parameters.retry_after) does not break with a version change.
  describe('real grammy errors', () => {
    const apiError = (error_code: number, description: string, parameters?: { retry_after: number }) =>
      new GrammyError(`Call to 'sendMessage' failed!`, { ok: false, error_code, description, parameters }, 'sendMessage', {})

    it('GrammyError 429: retry_after is read and waited', async () => {
      const { queue, sent, sleeps } = setup([apiError(429, 'Too Many Requests: retry after 7', { retry_after: 7 })])
      queue.push(job(0, 'a'))
      await queue.drain()
      expect(sleeps).toContain(7000)
      expect(sent.map(x => x.text)).toEqual(['a'])
    })

    it('GrammyError 403 is dropped; only the code and description in the log', async () => {
      const { queue, sent, logs } = setup([apiError(403, 'Forbidden: bot was blocked by the user')])
      queue.push(job(0, 'a'))
      await queue.drain()
      expect(sent).toEqual([])
      expect(logs).toEqual(['[telegram] send failed (403), job dropped: Forbidden: bot was blocked by the user'])
    })

    it('HttpError (network) carries no error_code → backs off and is retried', async () => {
      const { queue, sent, sleeps } = setup([new HttpError('Network request failed', new Error('fetch failed'))])
      queue.push(job(0, 'a'))
      await queue.drain()
      expect(sent.map(x => x.text)).toEqual(['a'])
      expect(sleeps.some(ms => ms >= 4000)).toBe(true)
    })
  })
})
