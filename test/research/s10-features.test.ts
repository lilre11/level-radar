import { describe, expect, it } from 'vitest'
import { DAY_MS, MINUTE_MS } from '../../scripts/research/data.ts'
import type { Bar, OiPoint, TakerBar } from '../../scripts/research/data.ts'
import {
  FIVE_MIN_MS, PrefixStats, absMeasure, buildOiGrid, deltaOiAt, flipCheck, flowOk, oiAt, oiMeasure, oiPass,
} from '../../scripts/research/flow.ts'
import { binLow, binMid, binOf, buildProfile, buildSessions, firstTouch, profileLevels, sumProfiles, weekStart } from '../../scripts/research/profile.ts'
import { makeRng } from '../../scripts/research/stats.ts'
import { newVwapAcc, vwapAdd, vwapOf, vwapValue } from '../../scripts/research/vwap.ts'
import { buildZones, isSweep, pickSweep, resolveSweep } from '../../scripts/research/zones.ts'
import type { Level } from '../../scripts/research/zones.ts'

const D0 = Date.UTC(2022, 0, 3) // pazartesi
const M = (k: number): number => D0 + k * MINUTE_MS
const K0 = binOf(30000)

/** Tek fiyatlı (h = l = c) mum: hacmin tamamı p'nin kutusuna. */
function pt(k: number, p: number, vol: number): Bar {
  return { ts: M(k), o: p, h: p, l: p, c: p, vol }
}

describe('hacim profili (§2)', () => {
  it('log ızgara: binOf/binLow tutarlı, orta nokta geometrik ortalama', () => {
    for (const p of [0.5, 1, 99.99, 30000, 64000.123]) {
      const k = binOf(p)
      expect(binLow(k)).toBeLessThanOrEqual(p)
      expect(binLow(k + 1)).toBeGreaterThan(p)
    }
    expect(binMid(K0)).toBeCloseTo(Math.sqrt(binLow(K0) * binLow(K0 + 1)), 6)
    expect(binLow(K0 + 1) / binLow(K0)).toBeCloseTo(1.0005, 12)
  })

  it('hacim [low, high] aralığına doğrusal fiyatta düzgün dağıtılır; high = low ise kapanışın kutusuna', () => {
    // Mum tam iki kutuyu kaplar: [binLow(K0), binLow(K0+2)].
    const lo = binLow(K0), mid = binLow(K0 + 1), hi = binLow(K0 + 2)
    const p = buildProfile([{ ts: M(0), o: lo, h: hi, l: lo, c: hi, vol: 10 }], 0, 1)
    expect(p).not.toBeNull()
    const v = p?.vol as Float64Array
    const at = (k: number): number => v[k - (p?.k0 as number)] ?? 0
    expect(at(K0)).toBeCloseTo((10 * (mid - lo)) / (hi - lo), 9)
    expect(at(K0 + 1)).toBeCloseTo((10 * (hi - mid)) / (hi - lo), 9)
    expect(at(K0) + at(K0 + 1)).toBeCloseTo(10, 9)
    const q = buildProfile([pt(0, binMid(K0 + 3), 4)], 0, 1)
    expect(q?.k0).toBe(K0 + 3)
    expect(Array.from(q?.vol ?? [])).toEqual([4])
    expect(buildProfile([pt(0, 100, 0)], 0, 1)).toBeNull()
  })

  it('elle kurulmuş örnek: POC, %70 değer alanı (büyük taraf eklenir)', () => {
    // Kutular K0..K0+6 hacimleri [1, 2, 5, 10, 4, 3, 1], toplam 26, %70 = 18.2.
    // POC K0+3 (10). Adım 1: üst 4, alt 5 -> alt (15). Adım 2: üst 4, alt 2 -> üst (19) >= 18.2: dur.
    const vols = [1, 2, 5, 10, 4, 3, 1]
    const bars = vols.map((v, i) => pt(i, binMid(K0 + i), v))
    const prof = buildProfile(bars, 0, bars.length)
    const lv = profileLevels(prof as NonNullable<typeof prof>, bars[bars.length - 1].c)
    expect(lv?.pocBin).toBe(K0 + 3)
    expect(lv?.poc).toBeCloseTo(binMid(K0 + 3), 8)
    expect(lv?.val).toBeCloseTo(binLow(K0 + 2), 8)
    expect(lv?.vah).toBeCloseTo(binLow(K0 + 5), 8)
  })

  it('eşitlikler: değer alanında eşitse iki kutu birden; POC eşitliğinde kapanışa en yakın, o da eşitse düşük kutu', () => {
    // [3, 10, 3]: toplam 16, %70 = 11.2; POC 10, sonra 3 = 3 -> ikisi birden (16).
    const a = [3, 10, 3].map((v, i) => pt(i, binMid(K0 + i), v))
    const la = profileLevels(buildProfile(a, 0, 3) as NonNullable<ReturnType<typeof buildProfile>>, a[2].c)
    expect(la?.val).toBeCloseTo(binLow(K0), 8)
    expect(la?.vah).toBeCloseTo(binLow(K0 + 3), 8)
    // POC eşitliği: K0+1 ve K0+4 eşit (5); kapanış K0+3 -> K0+4 (uzaklık 1 < 2).
    const b = [1, 5, 1, 1, 5].map((v, i) => pt(i, binMid(K0 + i), v))
    const pb = buildProfile(b, 0, 5) as NonNullable<ReturnType<typeof buildProfile>>
    expect(profileLevels(pb, binMid(K0 + 3))?.pocBin).toBe(K0 + 4)
    // Kapanış K0+2.5 civarında değil, tam ortada: K0+1 ve K0+3 eşit (5), kapanış K0+2 -> eşit uzaklık -> düşük (K0+1).
    const c = [1, 5, 1, 5, 1].map((v, i) => pt(i, binMid(K0 + i), v))
    const pc = buildProfile(c, 0, 5) as NonNullable<ReturnType<typeof buildProfile>>
    expect(profileLevels(pc, binMid(K0 + 2))?.pocBin).toBe(K0 + 1)
    // Bir taraf bitince yalnızca öbürü: [10, 1, 1, 1] -> POC K0, yalnızca üst taraf genişler.
    const d = [10, 1, 1, 1].map((v, i) => pt(i, binMid(K0 + i), v))
    const ld = profileLevels(buildProfile(d, 0, 4) as NonNullable<ReturnType<typeof buildProfile>>, d[3].c)
    expect(ld?.val).toBeCloseTo(binLow(K0), 8)
    expect(ld?.vah).toBeCloseTo(binLow(K0 + 1), 8) // 10/13 = %76.9 >= %70: yalnızca POC
  })

  it('haftalık profil günlük profillerin toplamıdır', () => {
    const p1 = buildProfile([pt(0, binMid(K0), 2), pt(1, binMid(K0 + 2), 1)], 0, 2)
    const p2 = buildProfile([pt(2, binMid(K0 + 5), 3)], 0, 1)
    const s = sumProfiles([p1, null, p2])
    expect(s?.k0).toBe(K0)
    expect(Array.from(s?.vol ?? [])).toEqual([2, 0, 1, 0, 0, 3])
  })

  it('oturum geçerliliği: günde 1368/1440 mum gerekir; PDO yalnızca 00:00 mumu varsa', () => {
    const day = (start: number, n: number, skipFirst: boolean): Bar[] =>
      Array.from({ length: n }, (_, i) => ({ ts: start + (i + (skipFirst ? 1 : 0)) * MINUTE_MS, o: 100 + i * 1e-3, h: 100.1, l: 99.9, c: 100, vol: 1 }))
    const bars = [...day(D0, 1368, false), ...day(D0 + DAY_MS, 1367, false), ...day(D0 + 2 * DAY_MS, 1400, true)]
    const s = buildSessions(bars)
    expect(s.days.get(D0 / DAY_MS)?.valid).toBe(true)
    expect(s.days.get(D0 / DAY_MS)?.o).toBe(100)
    expect(s.days.get(D0 / DAY_MS + 1)?.valid).toBe(false)
    expect(s.days.get(D0 / DAY_MS + 2)?.valid).toBe(true)
    expect(Number.isNaN(s.days.get(D0 / DAY_MS + 2)?.o)).toBe(true)
    expect(s.days.get(D0 / DAY_MS + 2)?.h).toBeCloseTo(100.1, 12)
    // Hafta 9576 mum ister: 3 günlük veri geçersiz.
    expect(s.weeks.get(weekStart(D0))?.valid).toBe(false)
  })

  it('weekStart: pazartesi 00:00 UTC', () => {
    expect(weekStart(Date.UTC(2022, 0, 9, 23, 59))).toBe(Date.UTC(2022, 0, 3))
    expect(weekStart(Date.UTC(2022, 0, 10))).toBe(Date.UTC(2022, 0, 10))
  })
})

describe('nPOC dokunma (§2 A3)', () => {
  it('oturum bitiminden sonra low <= P <= high olan ilk mum; ufuktan sonra Infinity', () => {
    const bars = [
      { ts: M(0), o: 100, h: 101, l: 99, c: 100, vol: 1 }, // oturum içinde (sayılmaz: başlangıç indisi 1)
      { ts: M(1), o: 102, h: 103, l: 101, c: 102, vol: 1 },
      { ts: M(2), o: 101, h: 101.5, l: 100.2, c: 100.5, vol: 1 },
      { ts: M(3), o: 100.5, h: 100.6, l: 99.8, c: 100, vol: 1 },
    ]
    expect(firstTouch(bars, 1, 100, M(10))).toBe(M(3))
    expect(firstTouch(bars, 1, 100, M(3))).toBe(Infinity)
    expect(firstTouch(bars, 1, 100.2, M(10))).toBe(M(2)) // sınır: low = P dokunmadır
  })
})

describe('VWAP ve σ bantları (§2 A6/A7)', () => {
  it('birikim doğrudan hesapla aynı; 60 mum eşiği; hacim 0 ise yok', () => {
    const rng = makeRng(7)
    const bars: Bar[] = []
    let p = 40000
    for (let i = 0; i < 200; i++) {
      p *= 1 + (rng() - 0.5) * 0.002
      const h = p * (1 + rng() * 0.001), l = p * (1 - rng() * 0.001)
      bars.push({ ts: M(i), o: p, h, l, c: l + (h - l) * rng(), vol: rng() * 5 })
    }
    let sv = 0, stp = 0
    for (const b of bars) { const tp = (b.h + b.l + b.c) / 3; sv += b.vol; stp += b.vol * tp }
    const vw = stp / sv
    let s2 = 0
    for (const b of bars) { const tp = (b.h + b.l + b.c) / 3; s2 += b.vol * (tp - vw) ** 2 }
    const v = vwapOf(bars, 0, bars.length)
    expect(v?.vwap).toBeCloseTo(vw, 6)
    expect(v?.sigma).toBeCloseTo(Math.sqrt(s2 / sv), 6)
    expect(vwapOf(bars, 0, 59)).toBeNull()
    expect(vwapOf(bars, 0, 60)).not.toBeNull()
    const a = newVwapAcc(0)
    for (let i = 0; i < 70; i++) vwapAdd(a, { ...bars[i], vol: 0 })
    expect(vwapValue(a)).toBeNull()
  })
})

describe('birleşim bölgeleri (§3)', () => {
  const L = (price: number, family: number, id = Math.round(price * 1000)): Level => ({ price, family, id })
  it('pencerede en az M farklı aile; aynı aileden seviyeler sayılmaz', () => {
    const two = [L(100, 1), L(100.05, 1), L(100.1, 4)]
    expect(buildZones(two, 3, 0.002).zones).toHaveLength(0)
    const three = [L(100, 1), L(100.05, 3), L(100.1, 4)]
    const z = buildZones(three, 3, 0.002).zones
    expect(z).toHaveLength(1)
    expect([z[0].lo, z[0].hi, z[0].families, z[0].ids.length]).toEqual([100, 100.1, 3, 3])
  })

  it('pencere genişliği w: p_i × (1 + w) dışındaki seviye pencereye girmez', () => {
    expect(buildZones([L(100, 1), L(100.1, 2), L(100.21, 3)], 3, 0.002).zones).toHaveLength(0)
    expect(buildZones([L(100, 1), L(100.1, 2), L(100.2, 3)], 3, 0.002).zones).toHaveLength(1)
  })

  it('örtüşen uygun pencereler birleşir; genişliği 2w\'yi aşan bölge atılır ve sayılır', () => {
    // Pencere 100: {100, 100.1, 100.15} (3 aile); pencere 100.15: {100.15, 100.3, 100.34} (3 aile) -> birleşim
    // [100, 100.34], genişlik %0.34 <= %0.4.
    const ok = [L(100, 1), L(100.1, 2), L(100.15, 3), L(100.3, 4), L(100.34, 5)]
    const z = buildZones(ok, 3, 0.002)
    expect(z.zones).toHaveLength(1)
    expect([z.zones[0].lo, z.zones[0].hi, z.zones[0].families]).toEqual([100, 100.34, 5])
    // Zincir %0.4'ü aşarsa atılır.
    const wide = [L(100, 1), L(100.1, 2), L(100.2, 3), L(100.3, 4), L(100.38, 5), L(100.45, 6)]
    const w = buildZones(wide, 3, 0.002)
    expect(w.zones).toHaveLength(0)
    expect(w.discarded).toBe(1)
    // Ayrık iki bölge.
    const two = [L(100, 1), L(100.05, 2), L(100.1, 3), L(101, 4), L(101.1, 5), L(101.15, 6)]
    expect(buildZones(two, 3, 0.002).zones.map((x) => x.lo)).toEqual([100, 101])
  })
})

describe('süpürme (§3)', () => {
  const z1 = { lo: 100, hi: 100.2, families: 3, ids: [1] }
  const z2 = { lo: 99.5, hi: 99.6, families: 3, ids: [2] }
  const z3 = { lo: 99.8, hi: 99.9, families: 4, ids: [3] }
  it('long: C_{t−1} >= alt, L_t <= alt × (1 − ε), C_t >= alt; short simetrik', () => {
    expect(isSweep(z1, 1, { cPrev: 100.1, h: 100.3, l: 99.95, c: 100 }, 0.0005)).toBe(true)
    expect(isSweep(z1, 1, { cPrev: 100.1, h: 100.3, l: 99.951, c: 100 }, 0.0005)).toBe(false) // ε kadar altına inmedi
    expect(isSweep(z1, 1, { cPrev: 100.1, h: 100.3, l: 99.9, c: 99.99 }, 0.0005)).toBe(false) // geri kapanmadı
    expect(isSweep(z1, 1, { cPrev: 99.99, h: 100.3, l: 99.9, c: 100.1 }, 0.0005)).toBe(false) // üstten gelmedi
    expect(isSweep(z1, -1, { cPrev: 100.1, h: 100.2501, l: 100, c: 100.2 }, 0.0005)).toBe(true)
    expect(isSweep(z1, -1, { cPrev: 100.1, h: 100.25, l: 100, c: 100.21 }, 0.0005)).toBe(false)
  })
  it('birden çok bölge: en çok aileli; eşitlikte long\'da en düşük alt; hepsi tüketim için döner', () => {
    const b = { cPrev: 100.5, h: 100.6, l: 99.4, c: 100.3 }
    const r = pickSweep([z1, z2, z3], 1, b, 0.0005)
    expect(r.hit.map((z) => z.ids[0])).toEqual([1, 2, 3])
    expect(r.chosen?.ids[0]).toBe(3)
    const r2 = pickSweep([z1, z2], 1, b, 0.0005)
    expect(r2.chosen?.ids[0]).toBe(2)
  })
  it('iki yönlü süpürme: sinyal yok, iki yöndeki tüm bölgeler tüketilir; tek yönde seçilen bölge ve tüm isabetler tüketilir', () => {
    const lz = { lo: 100, hi: 100.1, families: 3, ids: [10, 11, 12] }
    const sz = { lo: 100.45, hi: 100.5, families: 3, ids: [20, 21, 22] }
    const both = { cPrev: 100.2, h: 100.6, l: 99.9, c: 100.2 }
    expect(isSweep(lz, 1, both, 0.0005) && isSweep(sz, -1, both, 0.0005)).toBe(true)
    expect(resolveSweep([lz], [sz], both, 0.0005)).toEqual({ side: null, chosen: null, hits: 0, consumeLong: [10, 11, 12], consumeShort: [20, 21, 22] })
    // Yalnız long: kısa bölge isabet etmez (H yetmez) ve tüketilmez.
    const onlyLong = { ...both, h: 100.5 }
    const r = resolveSweep([lz, { ...z2, ids: [30] }, { ...z3, ids: [40] }], [sz], { ...onlyLong, l: 99.4, cPrev: 100.5, c: 100.3 }, 0.0005)
    expect(r.side).toBe(1)
    expect(r.chosen?.ids).toEqual([40]) // en çok aile (4)
    expect(r.hits).toBe(3)
    expect(r.consumeLong).toEqual([10, 11, 12, 30, 40])
    expect(r.consumeShort).toEqual([])
    // Hiçbiri: tüketim yok.
    expect(resolveSweep([lz], [sz], { cPrev: 100.2, h: 100.3, l: 100.1, c: 100.2 }, 0.0005)).toEqual({ side: null, chosen: null, hits: 0, consumeLong: [], consumeShort: [] })
  })
})

describe('akış ölçüleri (§3)', () => {
  it('flowOk: hacim 0 ve taker > hacim geçersiz', () => {
    expect(flowOk(1, 0.5)).toBe(true)
    expect(flowOk(0, 0)).toBe(false)
    expect(flowOk(1, 1.0001)).toBe(false)
  })

  it('ABS: önceki 1440 dakikanın TF mumlarıyla z (t hariç), örneklem sd; %80 kapsam şartı', () => {
    const tfMs = 5 * MINUTE_MS
    const n = 289
    const ts = Array.from({ length: n }, (_, i) => D0 + i * tfMs)
    const r: number[] = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? 0.1 : -0.1))
    r[n - 1] = -0.5
    const st = new PrefixStats(r)
    const m = absMeasure(ts, r, st, n - 1, tfMs)
    const win = r.slice(n - 1 - 288, n - 1)
    const mu = win.reduce((a, b) => a + b, 0) / win.length
    const sd = Math.sqrt(win.reduce((a, b) => a + (b - mu) ** 2, 0) / (win.length - 1))
    expect(m.n).toBe(288)
    expect(m.z).toBeCloseTo((-0.5 - mu) / sd, 10)
    // Penceredeki geçerli mumlar %80'in (230.4) altına düşerse z yok: 230 yetmez, 231 yeter.
    const r2 = r.slice()
    for (let i = n - 1 - 288; i < n - 1 - 288 + 58; i++) r2[i] = NaN // 288 − 58 = 230
    expect(Number.isNaN(absMeasure(ts, r2, new PrefixStats(r2), n - 1, tfMs).z)).toBe(true)
    const r3 = r.slice()
    for (let i = n - 1 - 288; i < n - 1 - 288 + 57; i++) r3[i] = NaN // 231
    expect(Number.isFinite(absMeasure(ts, r3, new PrefixStats(r3), n - 1, tfMs).z)).toBe(true)
    // r_t tanımsızsa (hacmi 0 bileşen) ABS yanlış.
    const r4 = r.slice()
    r4[n - 1] = NaN
    expect(Number.isNaN(absMeasure(ts, r4, new PrefixStats(r4), n - 1, tfMs).z)).toBe(true)
  })

  it('OI tutucu hizalama: damga s, ancak s + 5 dk <= x ise kullanılır; eksik dilim ileri taşınmaz', () => {
    const T = Date.UTC(2022, 0, 1)
    const pts: OiPoint[] = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((k) => ({ ts: T + k * FIVE_MIN_MS, sumOi: 100 + k, sumOiValue: NaN, countTopLongShort: NaN, sumTopLongShort: NaN, countLongShort: NaN, sumTakerLongShortVol: NaN }))
    pts.splice(5, 1) // damga T+25dk eksik
    const g = buildOiGrid(pts)
    expect(oiAt(g, T + 5 * MINUTE_MS)).toBe(100) // s = T, s + 5 = x
    expect(oiAt(g, T + 9 * MINUTE_MS)).toBe(100) // T+5dk kaydı henüz kullanılamaz
    expect(oiAt(g, T + 10 * MINUTE_MS)).toBe(101)
    expect(Number.isNaN(oiAt(g, T + 30 * MINUTE_MS))).toBe(true) // en son dilim (T+25) eksik: T+20 taşınmaz
    expect(oiAt(g, T + 35 * MINUTE_MS)).toBe(106)
    // ΔOI(x) = OI_k(x) / OI_k(x − 30 dk) − 1: x = T+42dk -> OI_k = dilim T+35 (107), x − 30 = T+12 -> dilim T+5 (101).
    expect(deltaOiAt(g, T + 42 * MINUTE_MS)).toBeCloseTo(107 / 101 - 1, 12)
    expect(Number.isNaN(deltaOiAt(g, T + 30 * MINUTE_MS))).toBe(true)
  })

  it('OI z: önceki 7 günün 2016 ızgara noktasına göre; %80 kapsam; koşul ΔOI < 0 ve z <= −1.5', () => {
    const T = Date.UTC(2022, 0, 1)
    const rng = makeRng(3)
    const pts: OiPoint[] = []
    let v = 1000
    const n = 2016 + 200
    for (let k = 0; k < n; k++) {
      v *= 1 + (rng() - 0.5) * 0.002
      pts.push({ ts: T + k * FIVE_MIN_MS, sumOi: v, sumOiValue: NaN, countTopLongShort: NaN, sumTopLongShort: NaN, countLongShort: NaN, sumTakerLongShortVol: NaN })
    }
    const g = buildOiGrid(pts)
    const tau = T + (n - 1) * FIVE_MIN_MS // ızgarada
    const m = oiMeasure(g, tau)
    const ref: number[] = []
    for (let x = tau - 7 * DAY_MS; x < tau; x += FIVE_MIN_MS) ref.push(deltaOiAt(g, x))
    expect(ref).toHaveLength(2016)
    const ok = ref.filter((x) => Number.isFinite(x))
    const mu = ok.reduce((a, b) => a + b, 0) / ok.length
    const sd = Math.sqrt(ok.reduce((a, b) => a + (b - mu) ** 2, 0) / (ok.length - 1))
    expect(m.n).toBe(ok.length)
    expect(m.d).toBeCloseTo(deltaOiAt(g, tau), 15)
    expect(m.z).toBeCloseTo((m.d - mu) / sd, 9)
    expect(oiPass({ d: -0.01, z: -1.5 }, -1.5)).toBe(true)
    expect(oiPass({ d: 0.01, z: -2 }, -1.5)).toBe(false)
    expect(oiPass({ d: -0.01, z: -1.49 }, -1.5)).toBe(false)
    // OI geçmişi 7 günden kısa (kapsam < %80): z yok.
    expect(Number.isNaN(oiMeasure(g, T + 3 * DAY_MS).z)).toBe(true)
  })

  it('FLIP: üç 1m mumu mevcut; Δ toplamı yönde, yeni dip yok, üçüncü kapanış bölgede; zamanlama kontrolü delta\'sız', () => {
    const tau = M(10)
    const mk = (k: number, l: number, c: number, vol: number, tb: number): TakerBar => ({ ts: M(k), o: c, h: c + 0.1, l, c, vol, takerBuyVol: tb })
    const base = [mk(10, 99.5, 100.1, 10, 6), mk(11, 99.6, 100.2, 10, 6), mk(12, 99.7, 100.3, 10, 4)]
    // Δ = 2 + 2 − 2 = 2 > 0; min low 99.5 >= W 99.4; close 100.3 >= 100.
    expect(flipCheck(base, 0, tau, 1, 99.4, 100)).toMatchObject({ data: true, timing: true, flip: true, close3: 100.3, delta: 2 })
    // Yeni dip: low < W.
    expect(flipCheck(base, 0, tau, 1, 99.55, 100)).toMatchObject({ timing: false, flip: false })
    // Delta negatif: zamanlama geçer, FLIP geçmez.
    const neg = base.map((b) => ({ ...b, takerBuyVol: 3 }))
    expect(flipCheck(neg, 0, tau, 1, 99.4, 100)).toMatchObject({ timing: true, flip: false })
    // Hacmi 0 mum: FLIP yanlış, zamanlama etkilenmez.
    const z = [base[0], { ...base[1], vol: 0, takerBuyVol: 0 }, base[2]]
    expect(flipCheck(z, 0, tau, 1, 99.4, 100)).toMatchObject({ timing: true, flip: false })
    // Eksik mum: veri yok.
    expect(flipCheck([base[0], base[2]], 0, tau, 1, 99.4, 100).data).toBe(false)
    // Short simetrik: Δ < 0, en yüksek high <= W, üçüncü kapanış <= Z.üst.
    const sh = [mk(10, 99, 99.9, 10, 3), mk(11, 99, 99.8, 10, 4), mk(12, 99, 99.7, 10, 5)]
    expect(flipCheck(sh, 0, tau, -1, 100.1, 99.95)).toMatchObject({ timing: true, flip: true })
  })
})
