import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bus } from '../../../src/server/bus.ts'
import { openDb } from '../../../src/server/db/db.ts'
import { kvSet } from '../../../src/server/db/kv.ts'
import { deepReadyKey } from '../../../src/server/levels/deep.ts'
import type { OkxRest } from '../../../src/server/feeds/okx/rest.ts'
import type { LevelEngine } from '../../../src/server/levels/engine.ts'
import { HourlySync } from '../../../src/server/levels/hourlySync.ts'
import { HOUR, MIN } from '../../../src/shared/time.ts'
import type { InstrumentInfo } from '../../../src/shared/types.ts'

const BTC = 'BTC-USDT-SWAP'
const ETH = 'ETH-USDT-SWAP'
const instruments: InstrumentInfo[] = [
  { instId: BTC, ctVal: 0.01, tickSz: 0.1, lotSz: 1 },
  { instId: ETH, ctVal: 0.1, tickSz: 0.1, lotSz: 1 },
]
const T0 = Date.UTC(2026, 11, 4, 10, 30) // saat başından 30 dk sonra

vi.mock('../../../src/server/feeds/okx/hourly.ts', () => ({ syncHourly: vi.fn() }))
const { syncHourly } = await import('../../../src/server/feeds/okx/hourly.ts')
const sync = vi.mocked(syncHourly)

function setup(o: { refreshDeep?: (s: string) => void } = {}) {
  const bus = new Bus()
  const refreshed: string[] = []
  const engine = { refreshDeep: (s: string) => { refreshed.push(s); o.refreshDeep?.(s) } } as unknown as LevelEngine
  const rest = {} as OkxRest
  const db = openDb(':memory:')
  const h = new HourlySync({ db, bus, rest, engine, instruments, now: () => Date.now() })
  h.start()
  const done = () => bus.emit('catchup:done', { reason: 'test', candlesOnly: false, at: Date.now() })
  return { h, bus, db, refreshed, done }
}
const messages = (spy: unknown) => (spy as { mock: { calls: unknown[][] } }).mock.calls.map(c => String(c[0]))

const symbols = () => sync.mock.calls.map(c => c[2])

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  sync.mockReset()
  sync.mockResolvedValue({ added: 0, complete: true })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('HourlySync', () => {
  it('catchup:done: her sembol için syncHourly ve refreshDeep bir kez', async () => {
    const s = setup()
    s.done()
    await vi.advanceTimersByTimeAsync(0)
    expect(symbols()).toEqual([BTC, ETH])
    expect(s.refreshed).toEqual([BTC, ETH])
    s.h.stop()
  })

  it('ikinci catchup:done yeni bir tur açar', async () => {
    const s = setup()
    s.done()
    await vi.advanceTimersByTimeAsync(0)
    s.done()
    await vi.advanceTimersByTimeAsync(0)
    expect(sync).toHaveBeenCalledTimes(4)
    expect(s.refreshed).toEqual([BTC, ETH, BTC, ETH])
    s.h.stop()
  })

  it('saat başı + 2 dk geçince tekrar çalışır', async () => {
    const s = setup() // 10:30
    await vi.advanceTimersByTimeAsync(31 * MIN) // 11:01
    expect(sync).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1 * MIN) // 11:02
    expect(symbols()).toEqual([BTC, ETH])
    await vi.advanceTimersByTimeAsync(59 * MIN) // 12:01
    expect(sync).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1 * MIN) // 12:02
    expect(symbols()).toEqual([BTC, ETH, BTC, ETH])
    s.h.stop()
  })

  it('süren tur varken gelen tetik ikinci eşzamanlı tur açmaz', async () => {
    const s = setup()
    let release!: () => void
    sync.mockImplementationOnce(() => new Promise(res => { release = () => res({ added: 0, complete: true }) }))
    s.done()
    await vi.advanceTimersByTimeAsync(0)
    s.done()
    s.done()
    await vi.advanceTimersByTimeAsync(0)
    expect(sync).toHaveBeenCalledTimes(1)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(sync).toHaveBeenCalledTimes(2) // aynı turun ETH adımı; ek tur yok
    expect(symbols()).toEqual([BTC, ETH])
    s.h.stop()
  })

  it('stop sonrası çağrı yok', async () => {
    const s = setup()
    s.h.stop()
    s.done()
    await vi.advanceTimersByTimeAsync(3 * HOUR)
    expect(sync).not.toHaveBeenCalled()
  })

  it('hazır olmayan sembolde hata: 5 dk sonra tek seferlik yeniden deneme turu', async () => {
    const s = setup()
    sync.mockRejectedValueOnce(new Error('OKX yok'))
    s.done()
    await vi.advanceTimersByTimeAsync(0)
    expect(sync).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5 * MIN - 1)
    expect(sync).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(symbols()).toEqual([BTC, ETH, BTC, ETH])
    await vi.advanceTimersByTimeAsync(20 * MIN) // 10:55: başarılı turdan sonra yeni deneme yok, saatlik tur 11:02'de
    expect(sync).toHaveBeenCalledTimes(4)
    s.h.stop()
  })

  it('tamamlanmayan geri doldurma da 5 dk sonra yeniden denenir; stop zamanlayıcıyı bırakır', async () => {
    const s = setup()
    sync.mockResolvedValueOnce({ added: 300, complete: false })
    s.done()
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(symbols()).toEqual([BTC, ETH, BTC, ETH])
    sync.mockResolvedValueOnce({ added: 300, complete: false })
    s.done()
    await vi.advanceTimersByTimeAsync(0)
    expect(sync).toHaveBeenCalledTimes(6)
    s.h.stop()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(10 * MIN)
    expect(sync).toHaveBeenCalledTimes(6)
  })

  it('hazır sembolde hata yeniden deneme kurmaz (saatlik tur yeter)', async () => {
    const s = setup()
    kvSet(s.db, deepReadyKey(BTC), true)
    sync.mockRejectedValueOnce(new Error('OKX yok'))
    s.done()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(30 * MIN) // 11:00
    expect(sync).toHaveBeenCalledTimes(2)
    s.h.stop()
  })

  it('hazır depoda rutin ekleme (≤ 24 mum) loglanmaz; büyük ekleme ve eksik geçmiş loglanır', async () => {
    const s = setup()
    sync.mockResolvedValueOnce({ added: 2, complete: true }).mockResolvedValueOnce({ added: 30, complete: true })
    s.done()
    await vi.advanceTimersByTimeAsync(0)
    sync.mockResolvedValueOnce({ added: 5, complete: false })
    s.done()
    await vi.advanceTimersByTimeAsync(0)
    expect(messages(console.log).filter(m => m.includes('mum eklendi'))).toEqual([
      `[derin] ${ETH} 1H: 30 mum eklendi`,
      `[derin] ${BTC} 1H: 5 mum eklendi (geçmiş henüz tamamlanmadı)`,
    ])
    s.h.stop()
  })

  it('refreshDeep hatası kendi mesajıyla loglanır', async () => {
    const s = setup({ refreshDeep: sym => { if (sym === BTC) throw new Error('disk dolu') } })
    s.done()
    await vi.advanceTimersByTimeAsync(0)
    expect(s.refreshed).toEqual([BTC, ETH])
    expect(messages(console.error)).toEqual([`[derin] ${BTC} derin seviyeler tazelenemedi: disk dolu`])
    s.h.stop()
  })

  it('rest hatası sonraki tura engel olmaz', async () => {
    const s = setup()
    sync.mockRejectedValueOnce(new Error('OKX yok'))
    s.done()
    await vi.advanceTimersByTimeAsync(0)
    expect(s.refreshed).toEqual([ETH]) // BTC hatalı: refreshDeep yok, ETH sürdü
    expect(console.error).toHaveBeenCalled()
    s.done()
    await vi.advanceTimersByTimeAsync(0)
    expect(s.refreshed).toEqual([ETH, BTC, ETH])
    s.h.stop()
  })
})
