import { describe, it, expect } from 'vitest'
import { openDb } from '../../../src/server/db/db.ts'
import { kvSet } from '../../../src/server/db/kv.ts'
import { getParamVersion, upsertParamVersion } from '../../../src/server/db/signals.ts'
import { DEFAULT_LEVEL_SETTINGS } from '../../../src/server/levels/engine.ts'
import {
  DEFAULT_POSITION_SETTINGS, DEFAULT_SIGNAL_SETTINGS, currentParamVersion, loadPositionSettings, loadSignalSettings,
  savePositionSettings,
} from '../../../src/server/signals/settings.ts'

describe('signal settings', () => {
  it('defaults', () => {
    expect(DEFAULT_SIGNAL_SETTINGS).toEqual({
      triggers: [], timeframes: ['15m', '1h', '4h'], crtTimeframes: ['1h', '4h'], bufferAtr: 0.25, minSlAtr: 0.3, maxSlPct: 0.03,
      minR: 1.5, minScore: 50, dedupHours: 4, timeoutBars: 48, breakoutAcceptBars: 2, breakoutRetestTo: 14,
      breakoutBufferPct: 0.001,
    })
    expect(DEFAULT_POSITION_SETTINGS).toEqual({ balance: null, riskPct: 1, feePct: 0.05 })
    const db = openDb(':memory:')
    expect(loadSignalSettings(db)).toEqual(DEFAULT_SIGNAL_SETTINGS)
    expect(loadPositionSettings(db)).toEqual(DEFAULT_POSITION_SETTINGS)
  })

  it('kv signalSettings overrides the defaults', () => {
    const db = openDb(':memory:')
    kvSet(db, 'signalSettings', { minR: 2 })
    expect(loadSignalSettings(db)).toEqual({ ...DEFAULT_SIGNAL_SETTINGS, minR: 2 })
  })

  it('savePositionSettings stores a valid value', () => {
    const db = openDb(':memory:')
    savePositionSettings(db, { balance: 1000, riskPct: 0.05, feePct: 0 })
    expect(loadPositionSettings(db)).toEqual({ balance: 1000, riskPct: 0.05, feePct: 0 })
    savePositionSettings(db, { balance: null, riskPct: 10, feePct: 0.5 })
    expect(loadPositionSettings(db)).toEqual({ balance: null, riskPct: 10, feePct: 0.5 })
  })

  it.each([
    { balance: 0, riskPct: 1, feePct: 0.05 },
    { balance: -5, riskPct: 1, feePct: 0.05 },
    { balance: Number.NaN, riskPct: 1, feePct: 0.05 },
    { balance: 1000, riskPct: 0.04, feePct: 0.05 },
    { balance: 1000, riskPct: 10.01, feePct: 0.05 },
    { balance: 1000, riskPct: Number.POSITIVE_INFINITY, feePct: 0.05 },
    { balance: 1000, riskPct: 1, feePct: -0.01 },
    { balance: 1000, riskPct: 1, feePct: 0.51 },
  ])('savePositionSettings rejects an invalid value: %o', p => {
    const db = openDb(':memory:')
    expect(() => savePositionSettings(db, p)).toThrow()
    expect(loadPositionSettings(db)).toEqual(DEFAULT_POSITION_SETTINGS)
  })

  it('currentParamVersion: same settings give the same version, a different minR gives a new version', () => {
    const db = openDb(':memory:')
    const v1 = currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, DEFAULT_SIGNAL_SETTINGS, 1000)
    const v1b = currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, { ...DEFAULT_SIGNAL_SETTINGS }, 2000)
    const v2 = currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, { ...DEFAULT_SIGNAL_SETTINGS, minR: 2 }, 3000)
    expect(v1b).toBe(v1)
    expect(v2).toBe(v1 + 1)
    expect(JSON.parse(getParamVersion(db, v2)!).signal.minR).toBe(2)
  })

  it('currentParamVersion: the enabled triggers (triggers) enter the version', () => {
    const db = openDb(':memory:')
    const v1 = currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, DEFAULT_SIGNAL_SETTINGS, 1000)
    const v2 = currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, { ...DEFAULT_SIGNAL_SETTINGS, triggers: ['reaction', 'crt', 'breakout'] }, 2000)
    expect(v2).toBe(v1 + 1)
    expect(JSON.parse(getParamVersion(db, v1)!).signal.triggers).toEqual([])
  })

  it('currentParamVersion: the fee (feePct) and the net-R marker enter the version; an equal fee gives the same version', () => {
    const db = openDb(':memory:')
    const v1 = currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, DEFAULT_SIGNAL_SETTINGS, 1000)
    const parsed = JSON.parse(getParamVersion(db, v1)!)
    expect(parsed.gate).toBe('net')
    expect(parsed.feePct).toBe(0.05)
    savePositionSettings(db, { balance: null, riskPct: 1, feePct: 0.05 })
    expect(currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, DEFAULT_SIGNAL_SETTINGS, 2000)).toBe(v1)
    savePositionSettings(db, { balance: 5000, riskPct: 2, feePct: 0.05 }) // balance/risk do not enter the version
    expect(currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, DEFAULT_SIGNAL_SETTINGS, 3000)).toBe(v1)
    savePositionSettings(db, { balance: 5000, riskPct: 2, feePct: 0.1 })
    const v2 = currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, DEFAULT_SIGNAL_SETTINGS, 4000)
    expect(v2).toBe(v1 + 1)
    expect(JSON.parse(getParamVersion(db, v2)!).feePct).toBe(0.1)
  })

  it('currentParamVersion: key order does not produce a version; level sources do', () => {
    const db = openDb(':memory:')
    const v1 = currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, DEFAULT_SIGNAL_SETTINGS, 1000)
    const reordered = Object.fromEntries(Object.entries(DEFAULT_SIGNAL_SETTINGS).reverse()) as typeof DEFAULT_SIGNAL_SETTINGS
    const levelsReordered = { atrMult: 0.25, confluencePct: 0.0015, deep: DEFAULT_LEVEL_SETTINGS.deep, npoc: DEFAULT_LEVEL_SETTINGS.npoc, sources: DEFAULT_LEVEL_SETTINGS.sources }
    expect(currentParamVersion(db, levelsReordered, reordered, 2000)).toBe(v1)
    const off = { ...DEFAULT_LEVEL_SETTINGS, sources: { ...DEFAULT_LEVEL_SETTINGS.sources, vwap: false } }
    expect(currentParamVersion(db, off, DEFAULT_SIGNAL_SETTINGS, 3000)).toBe(v1 + 1)
  })

  it('currentParamVersion: the profile method (D-1s) enters the version; an old JSON without the field is a different version', () => {
    const db = openDb(':memory:')
    const v1 = currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, DEFAULT_SIGNAL_SETTINGS, 1000)
    expect(currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, DEFAULT_SIGNAL_SETTINGS, 2000)).toBe(v1)
    const json = getParamVersion(db, v1)!
    expect(JSON.parse(json).profile).toBe('D-1s')

    const old = openDb(':memory:')
    const oldVersion = upsertParamVersion(old, json.replace(',"profile":"D-1s"', ''), 1000)
    expect(JSON.parse(getParamVersion(old, oldVersion)!).profile).toBeUndefined()
    expect(currentParamVersion(old, DEFAULT_LEVEL_SETTINGS, DEFAULT_SIGNAL_SETTINGS, 2000)).toBe(oldVersion + 1)
  })

  it('currentParamVersion: the deep source marker and levels.deep enter the version', () => {
    const db = openDb(':memory:')
    const v1 = currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, DEFAULT_SIGNAL_SETTINGS, 1000)
    expect(currentParamVersion(db, DEFAULT_LEVEL_SETTINGS, DEFAULT_SIGNAL_SETTINGS, 2000)).toBe(v1)
    const json = getParamVersion(db, v1)!
    expect(json).toContain('"deep":"1h-v1"')
    expect(JSON.parse(json).levels.deep).toEqual({ maxDistancePct: 15 })
    const far = { ...DEFAULT_LEVEL_SETTINGS, deep: { maxDistancePct: 20 } }
    expect(currentParamVersion(db, far, DEFAULT_SIGNAL_SETTINGS, 3000)).toBe(v1 + 1)
  })
})
