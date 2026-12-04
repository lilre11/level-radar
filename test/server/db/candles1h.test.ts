import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertCandles } from '../../../src/server/db/candles.ts'
import {
  upsertCandles1h, getCandles1h, oldestCandle1hTs, newestCandle1hTs, fillHourlyGaps, firstTouch,
} from '../../../src/server/db/candles1h.ts'
import { makeCandles, makeHourlyCandles } from '../../helpers/candles.ts'
import { HOUR, MIN } from '../../../src/shared/time.ts'

const t0 = Date.UTC(2026, 11, 1)
const SYM = 'BTC-USDT-SWAP'

describe('candles1h', () => {
  it('yazar, okur; gerçek mum sentetiği ezer', () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, makeHourlyCandles(t0, 3, i => ({ c: 100 + i, volCoin: 5 })))
    const got = getCandles1h(db, SYM, t0, t0 + 3 * HOUR)
    expect(got.map(c => c.c)).toEqual([100, 101, 102])
    expect(got[0]).toMatchObject({ volQuote: 0, takerBuyCoin: null, takerCoverage: null, volCoin: 5 })
    expect(getCandles1h(db, SYM, t0, t0 + 2 * HOUR).length).toBe(2)
    expect(oldestCandle1hTs(db, SYM)).toBe(t0)
    expect(newestCandle1hTs(db, SYM)).toBe(t0 + 2 * HOUR)
    expect(oldestCandle1hTs(db, 'YOK')).toBeNull()
    expect(newestCandle1hTs(db, 'YOK')).toBeNull()

    // sentetik sonra gerçekle ezilir
    upsertCandles1h(db, SYM, makeHourlyCandles(t0, 1, () => ({ c: 100 })))
    upsertCandles1h(db, SYM, makeHourlyCandles(t0 + 3 * HOUR, 1))
    fillHourlyGaps(db, SYM)
    upsertCandles1h(db, SYM, makeHourlyCandles(t0 + HOUR, 1, () => ({ volCoin: 7 })))
    expect(getCandles1h(db, SYM, t0 + HOUR, t0 + 2 * HOUR)[0].volCoin).toBe(7)
    expect(fillHourlyGaps(db, SYM)).toBe(0)
  })

  it('fillHourlyGaps: boşluğa sentetik mum yazar, tekrar çağrı 0', () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, [
      ...makeHourlyCandles(t0, 1, () => ({ c: 100 })),
      ...makeHourlyCandles(t0 + 3 * HOUR, 1, () => ({ o: 90 })),
    ])
    expect(fillHourlyGaps(db, SYM)).toBe(2)
    const got = getCandles1h(db, SYM, t0 + HOUR, t0 + 3 * HOUR)
    expect(got.map(c => c.ts)).toEqual([t0 + HOUR, t0 + 2 * HOUR])
    for (const c of got) expect(c).toMatchObject({ o: 100, c: 100, h: 100, l: 90, volCoin: 0 })
    expect(fillHourlyGaps(db, SYM)).toBe(0)
  })

  it('fillHourlyGaps deponun tamamında: önceki yazımın sınırındaki boşluğu da doldurur', () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, makeHourlyCandles(t0, 2))
    expect(fillHourlyGaps(db, SYM)).toBe(0)
    // sonradan yazılan parça, öncekiyle arasında 2 saatlik boşluk bırakır
    upsertCandles1h(db, SYM, makeHourlyCandles(t0 + 4 * HOUR, 2))
    expect(fillHourlyGaps(db, SYM)).toBe(2)
    expect(getCandles1h(db, SYM, t0, t0 + 6 * HOUR).length).toBe(6)
  })

  it("fillHourlyGaps: boşluk saatindeki 1m fitili sentetik satırın h/l'sine girer; firstTouch onu 1m anında bulur", () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, [
      ...makeHourlyCandles(t0, 1, () => ({ c: 100 })),
      ...makeHourlyCandles(t0 + 3 * HOUR, 1, () => ({ o: 100 })),
    ])
    // OKX'te eksik 02:00 saatinin 1m mumları depoda var; 17. dakikada 90'a fitil, 40. dakikada 104'e.
    upsertCandles(db, SYM, makeCandles(t0 + 2 * HOUR, 60, i => (i === 17 ? { l: 90 } : i === 40 ? { h: 104 } : {})))
    expect(fillHourlyGaps(db, SYM)).toBe(2)
    const [g1, g2] = getCandles1h(db, SYM, t0 + HOUR, t0 + 3 * HOUR)
    expect(g1).toMatchObject({ o: 100, h: 100, l: 100, c: 100, volCoin: 0 }) // 1m'si olmayan saat
    expect(g2).toMatchObject({ o: 100, h: 104, l: 90, c: 100, volCoin: 0 })
    expect(db.prepare('SELECT synthetic FROM candles_1h WHERE symbol = ? AND ts = ?').get(SYM, t0 + 2 * HOUR)).toEqual({ synthetic: 1 })
    expect(firstTouch(db, SYM, t0, { kind: 'L', price: 95 })).toBe(t0 + 2 * HOUR + 17 * MIN)
  })

  it('firstTouch 1H kapanış zamanını döner', () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, makeHourlyCandles(t0, 8, i => (i === 5 ? { l: 95 } : {})))
    expect(firstTouch(db, SYM, t0, { kind: 'L', price: 95 })).toBe(t0 + 6 * HOUR)
    expect(firstTouch(db, SYM, t0 + 6 * HOUR, { kind: 'L', price: 95 })).toBeNull()
    expect(firstTouch(db, SYM, t0, { kind: 'H', price: 101 })).toBeNull()
    expect(firstTouch(db, SYM, t0, { kind: 'H', price: 100 })).toBe(t0 + HOUR)
  })

  it('firstTouch birleşim: 1m dokunuşu 1H kapanışından önceyse o döner', () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, makeHourlyCandles(t0, 8, i => (i === 5 ? { l: 95 } : {})))
    upsertCandles(db, SYM, makeCandles(t0 + 5 * HOUR, 60, i => (i === 10 ? { l: 94 } : {})))
    expect(firstTouch(db, SYM, t0, { kind: 'L', price: 95 })).toBe(t0 + 5 * HOUR + 10 * MIN)
  })

  it("firstTouch 1H'den sonraki 1m mumlarını da arar", () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, makeHourlyCandles(t0, 11)) // son: t0+10h
    upsertCandles(db, SYM, makeCandles(t0 + 12 * HOUR, 10, i => (i === 3 ? { l: 90 } : {})))
    expect(firstTouch(db, SYM, t0, { kind: 'L', price: 95 })).toBe(t0 + 12 * HOUR + 3 * MIN)
    // 1H deposu boşsa fromTs'ten 1m aranır
    expect(firstTouch(db, 'BOS', t0, { kind: 'L', price: 95 })).toBeNull()
  })

  it('firstTouch POC yalnızca sentetik mumla yakalanır', () => {
    const db = openDb(':memory:')
    upsertCandles1h(db, SYM, [
      ...makeHourlyCandles(t0, 1, () => ({ c: 100, l: 97 })),
      ...makeHourlyCandles(t0 + 3 * HOUR, 1, () => ({ o: 90, h: 93 })),
    ])
    const test = { kind: 'POC', price: 95 } as const
    expect(firstTouch(db, SYM, t0, test)).toBeNull()
    fillHourlyGaps(db, SYM)
    expect(firstTouch(db, SYM, t0, test)).toBe(t0 + 2 * HOUR)
  })
})
