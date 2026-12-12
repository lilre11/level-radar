import { describe, it, expect } from 'vitest'
import { PLAN_FEE_CAP, PLAN_R_SL, PLAN_R_TP, PLAN_SL_MULT, alertPlan, planDir } from '../../../src/server/alerts/plan.ts'
import type { Zone } from '../../../src/shared/types.ts'

const zone = (low: number, high = low): Zone => ({ low, high, mid: (low + high) / 2, score: 1, members: [] })

/** Bölge [100, 100]; giriş 99: aşağıdan dokunuş. */
const base = { side: 'from_below' as const, retest: false, entry: 99, zoneLow: 100, zoneHigh: 100, staticZones: [zone(90), zone(100), zone(110)], feePct: 0.05 }

describe('sabitler', () => {
  it('kural belgesindeki değerler', () => {
    expect(PLAN_SL_MULT).toBe(2)
    expect(PLAN_FEE_CAP).toBe(0.1)
    expect(PLAN_R_TP).toBe(0.5)
    expect(PLAN_R_SL).toBe(-1)
  })
})

describe('planDir', () => {
  it('aşağıdan → long, yukarıdan → short; retest çevirir', () => {
    expect(planDir('from_below', false)).toBe('long')
    expect(planDir('from_above', false)).toBe('short')
    expect(planDir('from_below', true)).toBe('short')
    expect(planDir('from_above', true)).toBe('long')
  })
})

describe('alertPlan', () => {
  it('long: TP üstteki en yakın bölgenin orta fiyatı, SL = giriş − 2 × mesafe, ücret R', () => {
    const p = alertPlan(base)
    // D = 110 − 99 = 11; SL = 99 − 22 = 77; feeR = 2 × 0,0005 × 99 / 22
    expect(p).toEqual({ dir: 'long', entry: 99, tp: 110, sl: 77, feeR: 2 * 0.0005 * 99 / 22, skip: null })
  })

  it('short: TP alttaki en yakın bölgenin orta fiyatı, SL girişin üstünde', () => {
    const p = alertPlan({ ...base, side: 'from_above', entry: 101, staticZones: [zone(90, 92), zone(100), zone(110)] })
    // TP = 91 (90–92 orta); D = 10; SL = 101 + 20
    expect(p).toMatchObject({ dir: 'short', entry: 101, tp: 91, sl: 121, skip: null })
    expect((p as { feeR: number }).feeR).toBeCloseTo(2 * 0.0005 * 101 / 20, 12)
  })

  it('retest yönü çevirir: aşağıdan retest → short, yukarıdan retest → long', () => {
    expect(alertPlan({ ...base, retest: true, entry: 101, staticZones: [zone(90), zone(100), zone(110)] })).toMatchObject({ dir: 'short', tp: 90, sl: 123 })
    expect(alertPlan({ ...base, side: 'from_above', retest: true, entry: 101 })).toMatchObject({ dir: 'long', tp: 110, sl: 83 })
  })

  it('TP seçimi: kesin üstteki/altındaki en yakın bölge; dokunulan bölge ve örtüşenler sayılmaz, yalnız verilen listeye bakılır', () => {
    const zones = [zone(100), zone(100, 105), zone(105, 106), zone(120), zone(108)]
    // zoneHigh = 100: kesin üst low > 100 → [100,105] değil (low = 100), [105,106] en yakın low
    expect(alertPlan({ ...base, entry: 99, staticZones: zones })).toMatchObject({ tp: 105.5 })
    // dokunulan bölgenin üstünde bölge yoksa (VWAP-dışı listede yok) → işlem yok
    expect(alertPlan({ ...base, staticZones: [zone(100), zone(90)] })).toEqual({ dir: 'long', entry: 99, skip: 'no_key_level', feeR: null })
    expect(alertPlan({ ...base, side: 'from_above', staticZones: [zone(100), zone(110)] })).toEqual({ dir: 'short', entry: 99, skip: 'no_key_level', feeR: null })
    expect(alertPlan({ ...base, staticZones: [] })).toMatchObject({ skip: 'no_key_level' })
  })

  it('geniş bölge: üst/alt sınır bölgenin uçlarına göre', () => {
    const p = alertPlan({ ...base, zoneLow: 100, zoneHigh: 104, staticZones: [zone(100, 104), zone(104, 106), zone(104.5, 106)] })
    expect(p).toMatchObject({ tp: 105.25 }) // [104,106] kesin üst değil (low = high); [104,5-106] orta 105,25
  })

  it('TP girişin yanlış tarafında → tp_behind_entry (long: giriş TP üstünde; short: giriş TP altında)', () => {
    expect(alertPlan({ ...base, entry: 111 })).toEqual({ dir: 'long', entry: 111, skip: 'tp_behind_entry', feeR: null })
    expect(alertPlan({ ...base, entry: 110 })).toMatchObject({ skip: 'tp_behind_entry' }) // eşit: mesafe 0
    expect(alertPlan({ ...base, side: 'from_above', entry: 89, staticZones: [zone(90), zone(100)] })).toEqual({
      dir: 'short', entry: 89, skip: 'tp_behind_entry', feeR: null,
    })
  })

  it('ücret R sınırı: 0,1 işlem açılır, üstü fee_over_cap (ücret R yine döner)', () => {
    // feeR = 2 × (feePct/100) × entry / (2D); entry 100, D 10 → feePct 1 → 0,1 (sınırda: açık)
    const z = [zone(100), zone(110)]
    const open = alertPlan({ ...base, entry: 100, feePct: 1, staticZones: z })
    expect(open).toMatchObject({ skip: null })
    expect((open as { feeR: number }).feeR).toBeCloseTo(0.1, 12)
    const over = alertPlan({ ...base, entry: 100, feePct: 1.2, staticZones: z })
    expect(over).toMatchObject({ dir: 'long', entry: 100, skip: 'fee_over_cap' })
    expect(over.feeR).toBeCloseTo(0.12, 12)
    expect('tp' in over).toBe(false)
  })

  it('feePct 0 → ücret R 0', () => {
    expect(alertPlan({ ...base, feePct: 0 })).toMatchObject({ skip: null, feeR: 0 })
  })
})
