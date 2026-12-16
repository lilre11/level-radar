import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../../../src/server/db/db.ts'
import {
  insertSignal, getSignal, listSignals, listOpenSignals, updateSignalOutcome,
  insertSignalUpdate, listSignalUpdates, setUserAction, setTelegramMsgId,
  findSentByMember, upsertParamVersion, getParamVersion,
} from '../../../src/server/db/signals.ts'
import type { Signal } from '../../../src/shared/signals.ts'

function mk(over: Partial<Omit<Signal, 'id'>> = {}): Omit<Signal, 'id'> {
  return {
    ts: 1_000, symbol: 'BTC-USDT-SWAP', tf: '1h', trigger: 'reaction', direction: 'long',
    entry: 100, sl: 95, tp1: 110, tp2: 120, score: 70,
    scoreParts: [{ key: 'tf', points: 20 }, { key: 'macro', points: null }],
    zoneMembers: ['a', 'b'], families: ['daily', 'vwap'],
    levelsSnapshot: [{ id: 'a', symbol: 'BTC-USDT-SWAP', kind: 'PDL', family: 'daily', price: 99, label: 'PDL' }],
    notes: ["also on 15m"], paramVersion: 1, sent: true, reasons: [], primaryState: null,
    state: 'open', tp1Hit: false, rGross: null, rNet: null, mfeR: 0, maeR: 0,
    resolvedAt: null, lastCheckedTs: 1_000, userAction: null, telegramMsgId: null,
    ...over,
  }
}

describe('signals store', () => {
  it('insert-read round trip including JSON fields', () => {
    const db = openDb(':memory:')
    const s = mk({ tp2: null, reasons: ['dedup'], primaryState: 'dedup', sent: false })
    const id = insertSignal(db, s)
    expect(getSignal(db, id)).toEqual({ id, ...s })
    expect(getSignal(db, id + 99)).toBeNull()
  })

  it('listSignals filters and beforeId pagination', () => {
    const db = openDb(':memory:')
    const a = insertSignal(db, mk({ ts: 1000 }))
    const b = insertSignal(db, mk({ ts: 2000, symbol: 'ETH-USDT-SWAP', tf: '4h', trigger: 'crt', sent: false }))
    const c = insertSignal(db, mk({ ts: 3000, paramVersion: 2 }))
    setUserAction(db, c, 'taken')
    const ids = (q: Parameters<typeof listSignals>[1]) => listSignals(db, q).map(s => s.id)
    expect(ids({ limit: 10 })).toEqual([c, b, a])
    expect(ids({ limit: 2 })).toEqual([c, b])
    expect(ids({ limit: 10, beforeId: c })).toEqual([b, a])
    expect(ids({ limit: 10, symbol: 'ETH-USDT-SWAP' })).toEqual([b])
    expect(ids({ limit: 10, tf: '4h' })).toEqual([b])
    expect(ids({ limit: 10, trigger: 'crt' })).toEqual([b])
    expect(ids({ limit: 10, sent: false })).toEqual([b])
    expect(ids({ limit: 10, sent: true })).toEqual([c, a])
    expect(ids({ limit: 10, taken: true })).toEqual([c])
    expect(ids({ limit: 10, paramVersion: 2 })).toEqual([c])
    expect(ids({ limit: 10, fromTs: 2000, toTs: 3000 })).toEqual([b])
    expect(ids({ limit: 10, fromTs: 2000, toTs: 2000 })).toEqual([])
  })

  it('listOpenSignals returns only unresolved ones', () => {
    const db = openDb(':memory:')
    const open = insertSignal(db, mk())
    const tp1 = insertSignal(db, mk())
    const done = insertSignal(db, mk())
    const tp1Final = insertSignal(db, mk())
    updateSignalOutcome(db, tp1, { state: 'tp1', tp1Hit: true })
    updateSignalOutcome(db, done, { state: 'sl', rGross: -1, rNet: -1.1, resolvedAt: 5000 })
    updateSignalOutcome(db, tp1Final, { state: 'tp1', tp1Hit: true, resolvedAt: 5000 })
    // data_gap / no_target: outcome tracking skips them (resolvedAt set, state stays 'open')
    const skipped = insertSignal(db, mk({ reasons: ['data_gap'] }))
    updateSignalOutcome(db, skipped, { resolvedAt: 1_000 })
    expect(listOpenSignals(db).map(s => s.id)).toEqual([open, tp1])
  })

  it('updateSignalOutcome applies a partial patch', () => {
    const db = openDb(':memory:')
    const id = insertSignal(db, mk())
    updateSignalOutcome(db, id, { mfeR: 1.5, maeR: -0.4, lastCheckedTs: 9000 })
    expect(getSignal(db, id)).toMatchObject({ mfeR: 1.5, maeR: -0.4, lastCheckedTs: 9000, state: 'open', tp1Hit: false })
    updateSignalOutcome(db, id, { state: 'tp2', tp1Hit: true, rGross: 2, rNet: 1.9, resolvedAt: 9000 })
    expect(getSignal(db, id)).toMatchObject({ state: 'tp2', tp1Hit: true, rGross: 2, rNet: 1.9, resolvedAt: 9000, mfeR: 1.5 })
  })

  it('signal_updates, userAction and telegramMsgId', () => {
    const db = openDb(':memory:')
    const id = insertSignal(db, mk())
    insertSignalUpdate(db, { signalId: id, ts: 2000, state: 'tp1', price: 110, rGross: 2, rNet: 1.9 })
    insertSignalUpdate(db, { signalId: id, ts: 3000, state: 'be', price: 100, rGross: null, rNet: null })
    expect(listSignalUpdates(db, id).map(u => u.state)).toEqual(['tp1', 'be'])
    expect(listSignalUpdates(db, id)[0]).toEqual({ signalId: id, ts: 2000, state: 'tp1', price: 110, rGross: 2, rNet: 1.9 })
    expect(setUserAction(db, id, 'skipped')).toBe(true)
    expect(getSignal(db, id)!.userAction).toBe('skipped')
    expect(setUserAction(db, id, null)).toBe(true)
    expect(getSignal(db, id)!.userAction).toBeNull()
    expect(setUserAction(db, id + 99, 'taken')).toBe(false)
    setTelegramMsgId(db, id, 777)
    expect(getSignal(db, id)!.telegramMsgId).toBe(777)
  })

  it('findSentByMember: sent=1, same symbol/direction, shared member, within window', () => {
    const db = openDb(':memory:')
    const hit = insertSignal(db, mk({ ts: 5000, zoneMembers: ['x', 'b'] }))
    insertSignal(db, mk({ ts: 5000, sent: false, zoneMembers: ['b'] }))
    insertSignal(db, mk({ ts: 5000, direction: 'short', zoneMembers: ['b'] }))
    insertSignal(db, mk({ ts: 5000, symbol: 'ETH-USDT-SWAP', zoneMembers: ['b'] }))
    insertSignal(db, mk({ ts: 5000, zoneMembers: ['zzz'] }))
    insertSignal(db, mk({ ts: 4999, zoneMembers: ['b'] }))
    expect(findSentByMember(db, 'BTC-USDT-SWAP', 'long', ['b', 'q'], 5000).map(s => s.id)).toEqual([hit])
    expect(findSentByMember(db, 'BTC-USDT-SWAP', 'long', [], 0)).toEqual([])
  })

  it('upsertParamVersion: same JSON same version, different JSON previous+1', () => {
    const db = openDb(':memory:')
    expect(upsertParamVersion(db, '{"a":1}', 100)).toBe(1)
    expect(upsertParamVersion(db, '{"a":1}', 200)).toBe(1)
    expect(upsertParamVersion(db, '{"a":2}', 300)).toBe(2)
    expect(upsertParamVersion(db, '{"a":1}', 400)).toBe(1)
    expect(getParamVersion(db, 2)).toBe('{"a":2}')
    expect(getParamVersion(db, 9)).toBeNull()
  })

  it('openDb opened twice gives schema_version 1-7', () => {
    const dir = mkdtempSync(join(tmpdir(), 'radar-'))
    try {
      const path = join(dir, 'radar.db')
      openDb(path).close()
      const b = openDb(path)
      expect(b.prepare('SELECT version FROM schema_version ORDER BY version').all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }])
      b.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
