import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { upsertExtreme, listExtremes, markExtremeTouched } from '../../../src/server/db/deep.ts'
import { upsertProfile, listProfiles } from '../../../src/server/db/levels.ts'
import type { DeepExtreme } from '../../../src/server/db/deep.ts'

const SYM = 'BTC-USDT-SWAP'
const t0 = Date.UTC(2026, 0, 1)

const ext = (over: Partial<DeepExtreme> = {}): DeepExtreme => ({
  symbol: SYM, period: 'M', periodStart: t0, side: 'H', price: 110, atTs: t0 + 1000, touchedAt: null, ...over,
})

describe('deep_extremes', () => {
  it('yazar ve okur; aynı anahtar günceller', () => {
    const db = openDb(':memory:')
    upsertExtreme(db, ext())
    upsertExtreme(db, ext({ side: 'L', price: 90 }))
    upsertExtreme(db, ext({ price: 111 }))
    expect(listExtremes(db, SYM)).toEqual([ext({ price: 111 }), ext({ side: 'L', price: 90 })])
    expect(listExtremes(db, 'YOK')).toEqual([])
  })

  it('markExtremeTouched yalnızca küçültür', () => {
    const db = openDb(':memory:')
    upsertExtreme(db, ext())
    markExtremeTouched(db, SYM, 'M', t0, 'H', 200)
    expect(listExtremes(db, SYM)[0].touchedAt).toBe(200)
    markExtremeTouched(db, SYM, 'M', t0, 'H', 300)
    expect(listExtremes(db, SYM)[0].touchedAt).toBe(200)
    markExtremeTouched(db, SYM, 'M', t0, 'H', 100)
    expect(listExtremes(db, SYM)[0].touchedAt).toBe(100)
  })
})

describe('profiles 1h kaynağı', () => {
  it("upsertProfile(..., '1h') source yazar; 'Y' oturumu listelenir", () => {
    const db = openDb(':memory:')
    const row = { symbol: SYM, session: 'Y' as const, sessionStart: t0, rowSize: 10, poc: 100, vah: 110, val: 90, touchedAt: null }
    upsertProfile(db, row, '1h')
    upsertProfile(db, { ...row, session: 'D' })
    const src = (s: string) => (db.prepare('SELECT source FROM profiles WHERE session = ?').get(s) as { source: string }).source
    expect(src('Y')).toBe('1h')
    expect(src('D')).toBe('1m')
    expect(listProfiles(db, SYM, 'Y', 0)).toEqual([row])
  })
})
