/** Continuously refilling bucket: `capacity` tokens within `windowMs`. */
export class TokenBucket {
  private tokens: number
  private last: number
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly capacity: number
  private readonly windowMs: number

  constructor(capacity: number, windowMs: number, deps: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) {
    this.capacity = capacity
    this.windowMs = windowMs
    this.now = deps.now ?? Date.now
    this.sleep = deps.sleep ?? (ms => new Promise(r => setTimeout(r, ms)))
    this.tokens = capacity
    this.last = this.now()
  }

  async take(): Promise<void> {
    for (;;) {
      const t = this.now()
      this.tokens = Math.min(this.capacity, this.tokens + ((t - this.last) * this.capacity) / this.windowMs)
      this.last = t
      if (this.tokens >= 1) {
        this.tokens -= 1
        return
      }
      await this.sleep(Math.ceil(((1 - this.tokens) * this.windowMs) / this.capacity))
    }
  }
}
