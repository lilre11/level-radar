/** Ardışık zamanlayıcı vuruşları arasında `jumpMs`'ten büyük sıçrama = bilgisayar uykudan döndü. */
export class WakeDetector {
  private readonly checkMs: number
  private readonly jumpMs: number
  private readonly now: () => number
  private readonly setIntervalFn: typeof setInterval
  private handle: ReturnType<typeof setInterval> | null = null
  private onWake: ((from: number, to: number) => void) | null = null

  constructor(o: { checkMs?: number; jumpMs?: number; now?: () => number; setIntervalFn?: typeof setInterval } = {}) {
    this.checkMs = o.checkMs ?? 5000
    this.jumpMs = o.jumpMs ?? 30_000
    this.now = o.now ?? Date.now
    this.setIntervalFn = o.setIntervalFn ?? setInterval
  }

  start(onWake: (from: number, to: number) => void): void {
    this.stop()
    this.onWake = onWake
    let prev = this.now()
    this.handle = this.setIntervalFn(() => {
      const t = this.now()
      const from = prev
      prev = t
      if (t - from > this.jumpMs) this.onWake?.(from, t)
    }, this.checkMs)
  }

  stop(): void {
    if (this.handle !== null) clearInterval(this.handle)
    this.handle = null
    this.onWake = null
  }
}
