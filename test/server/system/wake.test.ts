import { describe, expect, it } from 'vitest'
import { WakeDetector } from '../../../src/server/system/wake.ts'

function setup(opts: { checkMs?: number; jumpMs?: number } = {}) {
  let t = 1_000_000
  let tick: () => void = () => {}
  const detector = new WakeDetector({
    ...opts,
    now: () => t,
    setIntervalFn: ((fn: () => void) => { tick = fn; return 1 }) as unknown as typeof setInterval,
  })
  const calls: Array<[number, number]> = []
  detector.start((from, to) => calls.push([from, to]))
  return { detector, calls, advance: (ms: number) => { t += ms; tick() }, now: () => t }
}

describe('WakeDetector', () => {
  it('40 sn atlayan saat -> onWake(from, to) bir kez', () => {
    const { calls, advance, now } = setup()
    const start = now()
    advance(40_000)
    expect(calls).toEqual([[start, start + 40_000]])
    advance(5_000)
    expect(calls.length).toBe(1)
  })

  it('4 sn ilerlemelerde hiç tetiklenmez', () => {
    const { calls, advance } = setup()
    for (let i = 0; i < 100; i++) advance(4_000)
    expect(calls).toEqual([])
  })

  it('jumpMs sınırı: tam 30 sn tetiklemez, 30 sn + 1 ms tetikler', () => {
    const { calls, advance } = setup()
    advance(30_000)
    expect(calls.length).toBe(0)
    advance(30_001)
    expect(calls.length).toBe(1)
  })

  it('stop sonrası tetiklemez', () => {
    const { detector, calls, advance } = setup()
    detector.stop()
    advance(60_000)
    expect(calls).toEqual([])
  })
})
