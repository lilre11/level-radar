import { describe, expect, it } from 'vitest'
import { TokenBucket } from '../../../src/server/util/tokenBucket.ts'

describe('TokenBucket', () => {
  it('capacity 2 / 2000 ms: the 3rd take() waits 1000 ms on the fake clock', async () => {
    let t = 0
    const sleeps: number[] = []
    const b = new TokenBucket(2, 2000, {
      now: () => t,
      sleep: async ms => { sleeps.push(ms); t += ms },
    })
    await b.take()
    await b.take()
    expect(sleeps).toEqual([])
    await b.take()
    expect(sleeps).toEqual([1000])
  })
})
