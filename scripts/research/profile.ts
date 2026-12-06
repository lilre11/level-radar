// S10 hacim profili ve oturum seviyeleri (ön kayıt: docs/research/2026-12-06-s10-on-kayit.md §2).
// Fiyat kutuları sabit göreli boyda log ızgaradır: kutu k = [(1+β)^k, (1+β)^(k+1)), oturumdan bağımsız.
// Her 1m mumun hacmi [low, high] aralığına (doğrusal fiyatta) düzgün dağıtılır; high = low ise tamamı kapanışın kutusuna.
// Oturumlar UTC: gün 00:00–24:00, hafta pazartesi 00:00. Seviyeler yalnızca tamamlanmış oturumdan, oturumun beklenen
// 1m mumlarının en az %95'i varsa üretilir.
import { DAY_MS, MINUTE_MS } from './data.ts'
import type { Bar } from './data.ts'

/** Kutu boyu β (%0.05). */
export const PROFILE_BETA = 0.0005
/** Değer alanı payı. */
export const VALUE_AREA = 0.7
/** Oturum geçerliliği: beklenen 1m mumlarının en az bu oranı. */
export const SESSION_MIN_COVERAGE = 0.95
export const WEEK_MS = 7 * DAY_MS

const LN_B = Math.log1p(PROFILE_BETA)

/** Kutu k'nın alt sınırı (1+β)^k. */
export function binLow(k: number): number {
  return Math.exp(k * LN_B)
}

/** p'yi içeren kutu: binLow(k) <= p < binLow(k+1) (kayan nokta sınır düzeltmesiyle). */
export function binOf(p: number): number {
  let k = Math.floor(Math.log(p) / LN_B)
  if (binLow(k) > p) k--
  else if (binLow(k + 1) <= p) k++
  return k
}

/** Kutu k'nın orta noktası: sınırların geometrik ortalaması. */
export function binMid(k: number): number {
  return Math.exp((k + 0.5) * LN_B)
}

/** Yoğun profil: vol[i], kutu k0 + i'nin hacmi. */
export interface Profile {
  k0: number
  vol: Float64Array
}

/** Bir mum diliminin profili (boş ya da toplam hacmi 0 ise null). */
export function buildProfile(bars: Bar[], i0: number, i1: number): Profile | null {
  if (i1 <= i0) return null
  let lo = Infinity, hi = -Infinity
  for (let i = i0; i < i1; i++) {
    if (bars[i].l < lo) lo = bars[i].l
    if (bars[i].h > hi) hi = bars[i].h
  }
  const k0 = binOf(lo)
  const vol = new Float64Array(binOf(hi) - k0 + 1)
  let total = 0
  for (let i = i0; i < i1; i++) total += addBar(vol, k0, bars[i])
  return total > 0 ? { k0, vol } : null
}

/** Mumun hacmini kutulara dağıtır; dağıtılan hacmi döndürür. */
function addBar(vol: Float64Array, k0: number, b: Bar): number {
  if (!(b.vol > 0)) return 0
  if (b.h === b.l) {
    vol[binOf(b.c) - k0] += b.vol
    return b.vol
  }
  const kl = binOf(b.l), kh = binOf(b.h)
  const span = b.h - b.l
  let lower = binLow(kl)
  for (let k = kl; k <= kh; k++) {
    const upper = binLow(k + 1)
    const ov = Math.min(b.h, upper) - Math.max(b.l, lower)
    if (ov > 0) vol[k - k0] += (b.vol * ov) / span
    lower = upper
  }
  return b.vol
}

/** Profillerin toplamı (haftalık profil = günlük profillerin toplamı; ızgara oturumdan bağımsız). */
export function sumProfiles(ps: (Profile | null)[]): Profile | null {
  const xs = ps.filter((p): p is Profile => p !== null)
  if (xs.length === 0) return null
  const k0 = Math.min(...xs.map((p) => p.k0))
  const k1 = Math.max(...xs.map((p) => p.k0 + p.vol.length - 1))
  const vol = new Float64Array(k1 - k0 + 1)
  for (const p of xs) for (let i = 0; i < p.vol.length; i++) vol[p.k0 - k0 + i] += p.vol[i]
  return { k0, vol }
}

export interface ProfileLevels {
  poc: number
  vah: number
  val: number
  pocBin: number
}

/**
 * POC, VAH, VAL. POC: en çok hacimli kutunun orta noktası; eşitlikte kutu indisi olarak oturum kapanışının kutusuna en
 * yakın kutu, o da eşitse düşük fiyatlı kutu. Değer alanı: POC'tan başlanır; her adımda hemen üstteki ve hemen alttaki
 * tek kutu (hacmi 0 olanlar dahil) karşılaştırılır, büyüğü eklenir, eşitse ikisi; bir taraf bitince yalnızca öbürü.
 * Toplam oturum hacminin %70'ine ulaşınca durulur. VAH en üst kutunun üst sınırı, VAL en alt kutunun alt sınırı.
 */
export function profileLevels(p: Profile, close: number): ProfileLevels | null {
  const v = p.vol
  let sum = 0
  for (let i = 0; i < v.length; i++) sum += v[i]
  if (!(sum > 0)) return null
  const kc = binOf(close) - p.k0
  let best = 0
  for (let i = 1; i < v.length; i++) {
    if (v[i] > v[best] || (v[i] === v[best] && Math.abs(i - kc) < Math.abs(best - kc))) best = i
  }
  const target = VALUE_AREA * sum
  let lo = best, hi = best
  let total = v[best]
  while (total < target) {
    const up = hi + 1 < v.length ? v[hi + 1] : -1
    const dn = lo - 1 >= 0 ? v[lo - 1] : -1
    if (up < 0 && dn < 0) break
    if (up > dn) { hi++; total += up }
    else if (dn > up) { lo--; total += dn }
    else { hi++; lo--; total += up + dn }
  }
  return { poc: binMid(p.k0 + best), vah: binLow(p.k0 + hi + 1), val: binLow(p.k0 + lo), pocBin: p.k0 + best }
}

/** Haftanın başlangıcı (pazartesi 00:00 UTC). 1970-01-01 perşembe. */
export function weekStart(ts: number): number {
  const day = Math.floor(ts / DAY_MS)
  return (day - ((day + 3) % 7)) * DAY_MS
}

/** Tamamlanmış bir oturumun seviyeleri (geçersiz oturumda valid = false, değerler NaN). */
export interface SessionLevels {
  /** Oturum başlangıcı (UTC ms): seviye örneğinin kimliği. */
  start: number
  valid: boolean
  /** Ham (kaydırılmamış) değerler. o: oturumun ilk 1m mumu (00:00 / pazartesi 00:00) yoksa NaN. */
  o: number
  h: number
  l: number
  poc: number
  vah: number
  val: number
}

/** Mum dizisinde [start, end) oturumunun [i0, i1) indis aralığı (ts sıralı). */
function sessionRanges(bars: Bar[], startOf: (ts: number) => number): { start: number; i0: number; i1: number }[] {
  const out: { start: number; i0: number; i1: number }[] = []
  let i = 0
  while (i < bars.length) {
    const start = startOf(bars[i].ts)
    let j = i
    while (j < bars.length && startOf(bars[j].ts) === start) j++
    out.push({ start, i0: i, i1: j })
    i = j
  }
  return out
}

function sessionLevels(bars: Bar[], start: number, i0: number, i1: number, expected: number, prof: Profile | null): SessionLevels {
  const valid = i1 - i0 >= Math.ceil(SESSION_MIN_COVERAGE * expected - 1e-9)
  const nan: SessionLevels = { start, valid: false, o: NaN, h: NaN, l: NaN, poc: NaN, vah: NaN, val: NaN }
  if (!valid || prof === null) return nan
  const pl = profileLevels(prof, bars[i1 - 1].c)
  if (pl === null) return nan
  let h = -Infinity, l = Infinity
  for (let i = i0; i < i1; i++) {
    if (bars[i].h > h) h = bars[i].h
    if (bars[i].l < l) l = bars[i].l
  }
  return { start, valid: true, o: bars[i0].ts === start ? bars[i0].o : NaN, h, l, poc: pl.poc, vah: pl.vah, val: pl.val }
}

export interface Sessions {
  /** Günlük oturumlar, gün sayısına (ts / DAY_MS) göre. */
  days: Map<number, SessionLevels>
  /** Haftalık oturumlar, hafta başlangıcına (ms) göre. */
  weeks: Map<number, SessionLevels>
}

/**
 * Tüm günlük ve haftalık oturum seviyeleri. Gün 1440 (geçerlilik 1368), hafta 10080 (geçerlilik 9576) beklenen mum.
 * Seviyeler oturum bittikten sonra kullanılabilir; bu fonksiyon bunu denetlemez (çağıran yalnızca biten oturumları okur).
 * Dizinin sonundaki yarım oturum da hesaplanır ama mum sayısı yetmediği için geçersizdir (ya da hiç okunmaz).
 */
export function buildSessions(bars: Bar[]): Sessions {
  const days = new Map<number, SessionLevels>()
  const dayProf = new Map<number, Profile | null>()
  for (const r of sessionRanges(bars, (ts) => Math.floor(ts / DAY_MS) * DAY_MS)) {
    const prof = buildProfile(bars, r.i0, r.i1)
    dayProf.set(r.start, prof)
    days.set(r.start / DAY_MS, sessionLevels(bars, r.start, r.i0, r.i1, DAY_MS / MINUTE_MS, prof))
  }
  const weeks = new Map<number, SessionLevels>()
  for (const r of sessionRanges(bars, weekStart)) {
    const ps: (Profile | null)[] = []
    for (let d = r.start; d < r.start + WEEK_MS; d += DAY_MS) ps.push(dayProf.get(d) ?? null)
    weeks.set(r.start, sessionLevels(bars, r.start, r.i0, r.i1, WEEK_MS / MINUTE_MS, sumProfiles(ps)))
  }
  return { days, weeks }
}

/**
 * nPOC dokunma zamanı: oturum sonundan (sessionEnd) itibaren low <= P <= high olan ilk 1m mumunun açılışı; horizon'a
 * kadar dokunulmadıysa Infinity. P kaydırılmış değerdir (kontroller dokunmayı kaydırılmış değerle denetler).
 * Bir POC x anında dokunulmuş sayılır ancak dokunan mum x'ten önce kapanmışsa: touchTs + 1 dk <= x.
 */
export function firstTouch(bars: Bar[], startIdx: number, p: number, horizon: number): number {
  for (let i = startIdx; i < bars.length && bars[i].ts < horizon; i++) {
    if (bars[i].l <= p && p <= bars[i].h) return bars[i].ts
  }
  return Infinity
}
