import { describe, expect, it } from 'vitest'
import { DAY_MS, HOUR_MS } from '../../scripts/research/data.ts'
import type { Bar } from '../../scripts/research/data.ts'
import { nextPeriodStart, periodStart, previousPeriodLevels } from '../../scripts/research/levels.ts'

const U = Date.UTC

/** [start, end) saatlik mumlar; high/low saat indisinden türetilir, böylece dönem uçları ayırt edilir. */
function hourly(start: number, end: number, skip: (ts: number) => boolean = () => false): Bar[] {
  const out: Bar[] = []
  for (let ts = start; ts < end; ts += HOUR_MS) {
    if (skip(ts)) continue
    const k = (ts - start) / HOUR_MS
    out.push({ ts, o: 100 + k, h: 101 + k, l: 99 + k, c: 100 + k, vol: 1 })
  }
  return out
}

describe('dönem sınırları (UTC)', () => {
  it('gün, ISO haftası (pazartesi), ay, çeyrek', () => {
    expect(periodStart(U(2021, 0, 6, 23, 59), 'D')).toBe(U(2021, 0, 6))
    expect(periodStart(U(2021, 0, 7), 'D')).toBe(U(2021, 0, 7))
    // 2021-01-10 pazar -> hafta 2021-01-04 pazartesi; 2021-01-11 pazartesi 00:00 yeni hafta.
    expect(periodStart(U(2021, 0, 10, 23), 'W')).toBe(U(2021, 0, 4))
    expect(periodStart(U(2021, 0, 11), 'W')).toBe(U(2021, 0, 11))
    expect(periodStart(U(2021, 0, 1), 'W')).toBe(U(2020, 11, 28))
    expect(periodStart(U(2021, 1, 28, 23), 'M')).toBe(U(2021, 1, 1))
    expect(periodStart(U(2021, 2, 1), 'M')).toBe(U(2021, 2, 1))
    expect(periodStart(U(2021, 2, 31, 23), 'Q')).toBe(U(2021, 0, 1))
    expect(periodStart(U(2021, 3, 1), 'Q')).toBe(U(2021, 3, 1))
    expect(periodStart(U(2021, 11, 31, 23), 'Q')).toBe(U(2021, 9, 1))
    expect(nextPeriodStart(U(2021, 9, 1), 'Q')).toBe(U(2022, 0, 1))
    expect(nextPeriodStart(U(2021, 0, 4), 'W')).toBe(U(2021, 0, 11))
    expect(nextPeriodStart(U(2020, 1, 1), 'M')).toBe(U(2020, 2, 1))
  })
})

describe('önceki dönem seviyeleri', () => {
  it('D: gün içinde sabit, UTC gece yarısı yenilenir, ilk gün yok (ısınma)', () => {
    const start = U(2021, 0, 4)
    const bars = hourly(start, start + 3 * DAY_MS)
    const lv = previousPeriodLevels(bars, 'D')
    expect(lv[0]).toBeNull()
    expect(lv[23]).toBeNull()
    // 2. gün: 1. günün 0..23 saatleri -> hi = 101 + 23, lo = 99.
    expect(lv[24]).toEqual({ period: start + DAY_MS, hi: 124, lo: 99 })
    expect(lv[47]).toEqual(lv[24])
    expect(lv[48]).toEqual({ period: start + 2 * DAY_MS, hi: 148, lo: 123 })
  })

  it('W: pazartesi 00:00 değişir; M ve Q: ay/çeyrek başında; seviye yalnız tamamlanmış dönemden', () => {
    const start = U(2021, 0, 4) // pazartesi
    const bars = hourly(start, U(2021, 3, 2))
    const at = (ts: number): number => bars.findIndex((b) => b.ts === ts)
    const w = previousPeriodLevels(bars, 'W')
    expect(w[at(U(2021, 0, 10, 23))]).toBeNull()
    expect(w[at(U(2021, 0, 11))]).toEqual({ period: U(2021, 0, 11), hi: 101 + 167, lo: 99 })
    const m = previousPeriodLevels(bars, 'M')
    // Ocak 4'ten başlayan veri: Ocak tam dönem değil (önceki dönem verinin ilk mumundan önce başlıyor).
    expect(m[at(U(2021, 1, 1))]).toBeNull()
    const febStart = (U(2021, 1, 1) - start) / HOUR_MS
    const marStart = (U(2021, 2, 1) - start) / HOUR_MS
    expect(m[at(U(2021, 2, 1))]).toEqual({ period: U(2021, 2, 1), hi: 101 + marStart - 1, lo: 99 + febStart })
    const q = previousPeriodLevels(bars, 'Q')
    expect(q[at(U(2021, 2, 31, 23))]).toBeNull()
    expect(q[at(U(2021, 3, 1))]).toBeNull() // Q1 verinin başından önce başladı
  })

  it('Q: çeyrek başında değişir; veri dönem başında başlarsa ilk dönem tam sayılır (M 2020-02, Q 2020-04)', () => {
    const start = U(2020, 0, 1)
    const bars = hourly(start, U(2020, 3, 2))
    const at = (ts: number): number => bars.findIndex((b) => b.ts === ts)
    const m = previousPeriodLevels(bars, 'M')
    const febStart = (U(2020, 1, 1) - start) / HOUR_MS
    expect(m[at(U(2020, 1, 1))]).toEqual({ period: U(2020, 1, 1), hi: 101 + febStart - 1, lo: 99 })
    const q = previousPeriodLevels(bars, 'Q')
    expect(q[at(U(2020, 2, 31, 23))]).toBeNull()
    const aprStart = (U(2020, 3, 1) - start) / HOUR_MS
    expect(q[at(U(2020, 3, 1))]).toEqual({ period: U(2020, 3, 1), hi: 101 + aprStart - 1, lo: 99 })
  })

  it('kapsama: önceki dönemde %95\'ten az mum varsa seviye yok; kaydırma çarpanı', () => {
    const start = U(2021, 0, 4)
    // 1. gün 2 mum eksik (22/24 = %91.7) -> 2. günde D yok; 2. gün 1 mum eksik (23/24 = %95.8) -> 3. günde var.
    const miss = new Set([start + 3 * HOUR_MS, start + 4 * HOUR_MS, start + DAY_MS + 5 * HOUR_MS])
    const bars = hourly(start, start + 3 * DAY_MS, (ts) => miss.has(ts))
    const lv = previousPeriodLevels(bars, 'D')
    const at = (ts: number): number => bars.findIndex((b) => b.ts === ts)
    expect(lv[at(start + DAY_MS)]).toBeNull()
    expect(lv[at(start + 2 * DAY_MS)]).not.toBeNull()
    const sh = previousPeriodLevels(bars, 'D', -0.02)
    const a = lv[at(start + 2 * DAY_MS)] as { hi: number; lo: number }
    const b = sh[at(start + 2 * DAY_MS)] as { hi: number; lo: number }
    expect(b.hi).toBeCloseTo(a.hi * 0.98, 12)
    expect(b.lo).toBeCloseTo(a.lo * 0.98, 12)
  })

  it('kırpma değişmez: kesilen serideki seviyeler tam serinin öneki', () => {
    const bars = hourly(U(2021, 0, 4), U(2021, 5, 1))
    for (const kind of ['D', 'W', 'M', 'Q'] as const) {
      const full = previousPeriodLevels(bars, kind)
      for (const k of [100, 1000, 2500, bars.length - 1]) {
        expect(previousPeriodLevels(bars.slice(0, k + 1), kind)).toEqual(full.slice(0, k + 1))
      }
    }
  })
})
