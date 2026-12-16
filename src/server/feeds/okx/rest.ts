import type { InstrumentInfo } from '../../../shared/types.ts'
import { TokenBucket } from '../../util/tokenBucket.ts'

export class OkxError extends Error {
  code: string
  constructor(code: string, msg: string) {
    super(`OKX ${code}: ${msg}`)
    this.name = 'OkxError'
    this.code = code
  }
}

const WINDOW_MS = 2000
/** Capacity in the 2 s window: 80% of the OKX limits. Order matters: the first match wins. */
const CAPACITY: Array<[suffix: string, capacity: number]> = [
  ['/market/history-candles', 16],
  ['/market/candles', 32],
  ['/public/funding-rate-history', 8],
  ['/rubik/stat/contracts/open-interest-history', 8],
  ['/public/instruments', 16],
]
const DEFAULT_CAPACITY = 8
const RETRY_WAITS = [1000, 2000, 4000, 8000, 16000]

type SleepFn = (ms: number) => Promise<void>

export class OkxRest {
  private readonly baseUrl: string
  private readonly fetchFn: typeof fetch
  private readonly sleep: SleepFn
  private readonly now: () => number
  private readonly buckets = new Map<string, TokenBucket>()

  constructor(opts: { baseUrl?: string; fetchFn?: typeof fetch; sleep?: SleepFn; now?: () => number } = {}) {
    this.baseUrl = opts.baseUrl ?? 'https://openapi.okx.com'
    this.fetchFn = opts.fetchFn ?? fetch
    this.sleep = opts.sleep ?? (ms => new Promise(r => setTimeout(r, ms)))
    this.now = opts.now ?? Date.now
  }

  private bucket(path: string): TokenBucket {
    let b = this.buckets.get(path)
    if (!b) {
      const capacity = CAPACITY.find(([suffix]) => path.endsWith(suffix))?.[1] ?? DEFAULT_CAPACITY
      b = new TokenBucket(capacity, WINDOW_MS, { now: this.now, sleep: this.sleep })
      this.buckets.set(path, b)
    }
    return b
  }

  async get<T>(path: string, params: Record<string, string | number>): Promise<T[]> {
    const url = new URL(path, this.baseUrl)
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v))
    const bucket = this.bucket(path)
    for (let attempt = 0; ; attempt++) {
      await bucket.take()
      let err: OkxError | Error
      try {
        const res = await this.fetchFn(url.toString())
        if (res.status === 429) {
          err = new OkxError('429', 'HTTP 429')
        } else {
          const body = (await res.json()) as { code: string; msg: string; data: T[] }
          if (body.code === '0') return body.data
          err = new OkxError(body.code, body.msg)
          if (body.code !== '50011') throw err
        }
      } catch (e) {
        // Only network errors are retried; OkxError (except 50011) throws immediately.
        if (e instanceof OkxError) throw e
        err = e as Error
      }
      if (attempt >= RETRY_WAITS.length) throw err
      await this.sleep(RETRY_WAITS[attempt])
    }
  }
}

export async function fetchInstrument(rest: OkxRest, instId: string): Promise<InstrumentInfo> {
  const [d] = await rest.get<{ instId: string; ctVal: string; tickSz: string; lotSz: string }>(
    '/api/v5/public/instruments', { instType: 'SWAP', instId },
  )
  if (!d) throw new OkxError('NO_DATA', `instrument not found: ${instId}`)
  return { instId: d.instId, ctVal: Number(d.ctVal), tickSz: Number(d.tickSz), lotSz: Number(d.lotSz) }
}
