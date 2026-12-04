// Kullanım: npm run check:deep
// Her sembol için şu anki fiyatta derin seviyeleri (DeepTracker) listeler ve aynı listeyi ham 1H/1m mumlardan,
// DeepTracker'a hiç başvurmadan yeniden hesaplayıp karşılaştırır. Her seviye için dokunulmamışlık kanıtı olarak
// dönem sonundan bugüne seviyeye en çok yaklaşan mumun zamanı ve fiyat farkı yazılır.
// POC yalnızca source = '1h' satırları için 1H'den yeniden kurulur; 1m'den kurulmuş korunan satırların POC'u
// olduğu gibi alınır (dokunulmamışlık yine ham mumlardan denetlenir). Uyumsuzlukta çıkış kodu 1.
// DB_PATH kaynağını SALT OKUNUR açar (hiçbir şey yazılmaz); ağ kullanmaz.
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { getCandles, lastCandleTs } from '../src/server/db/candles.ts'
import { getCandles1h, newestCandle1hTs } from '../src/server/db/candles1h.ts'
import { kvGet } from '../src/server/db/kv.ts'
import { DEEP_START, DeepTracker, deepReadyKey } from '../src/server/levels/deep.ts'
import { DEFAULT_LEVEL_SETTINGS } from '../src/server/levels/engine.ts'
import type { LevelSettings } from '../src/server/levels/engine.ts'
import { buildProfile, rowSizeFor } from '../src/server/market/profile.ts'
import { DAY, HOUR } from '../src/shared/time.ts'
import type { Candle, InstrumentInfo } from '../src/shared/types.ts'

export interface IndependentLevel {
  id: string
  price: number
  /** Dönem sonundan asOf'a seviyeye en çok yaklaşan mumun zamanı (1H için kapanış, 1m için açılış); mum yoksa null. */
  nearestTs: number | null
  /** O mumun seviyeye fiyat farkı (dokunmuşsa 0); mum yoksa null. */
  nearestGap: number | null
}

export interface DeepDiff { missing: string[]; extra: string[]; priceDiff: string[] }

type Kind = 'H' | 'L' | 'POC'

/** Sıralı mum dizisinde ts ≥ from olan ilk indeks. */
function lowerBound(arr: Candle[], from: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid]!.ts < from) lo = mid + 1
    else hi = mid
  }
  return lo
}

const between = (arr: Candle[], from: number, to: number) => arr.slice(lowerBound(arr, from), lowerBound(arr, to))

const touches = (kind: Kind, p: number, c: Candle) =>
  kind === 'H' ? c.h >= p : kind === 'L' ? c.l <= p : c.l <= p && p <= c.h

/** from'dan sonra seviyeye ilk dokunuş: 1H mumu için kapanış (ts + HOUR), 1m mumu için ts; ikisinin en erkeni. */
function firstTouchAt(h1: Candle[], m1: Candle[], kind: Kind, p: number, from: number): number | null {
  let best: number | null = null
  for (let i = lowerBound(h1, from); i < h1.length; i++) {
    if (touches(kind, p, h1[i]!)) { best = h1[i]!.ts + HOUR; break }
  }
  for (let i = lowerBound(m1, from); i < m1.length; i++) {
    if (best !== null && m1[i]!.ts >= best) break
    if (touches(kind, p, m1[i]!)) { best = m1[i]!.ts; break }
  }
  return best
}

/** from ile asOf arasında seviyeye en çok yaklaşan mum (eşitlikte erken olan); fark = [l, h] aralığının seviyeye uzaklığı. */
function nearest(h1: Candle[], m1: Candle[], p: number, from: number, asOf: number): { nearestTs: number | null; nearestGap: number | null } {
  let ts: number | null = null
  let gap = Infinity
  const consider = (time: number, c: Candle) => {
    if (time > asOf) return
    const g = Math.max(c.l - p, p - c.h, 0)
    if (g < gap || (g === gap && ts !== null && time < ts)) { gap = g; ts = time }
  }
  for (let i = lowerBound(h1, from); i < h1.length; i++) consider(h1[i]!.ts + HOUR, h1[i]!)
  for (let i = lowerBound(m1, from); i < m1.length; i++) consider(m1[i]!.ts, m1[i]!)
  return ts === null ? { nearestTs: null, nearestGap: null } : { nearestTs: ts, nearestGap: gap }
}

interface Period { start: number; end: number }

/** DEEP_START'tan başlayan, sonu until'i (dahil) geçmeyen takvim dönemleri (UTC; hafta pazartesi başlar). */
function periodsOf(unit: 'W' | 'M' | 'Y', until: number): Period[] {
  const out: Period[] = []
  if (unit === 'W') {
    let start = DEEP_START
    while (new Date(start).getUTCDay() !== 1) start += DAY
    for (; start + 7 * DAY <= until; start += 7 * DAY) out.push({ start, end: start + 7 * DAY })
    return out
  }
  const from = new Date(DEEP_START)
  for (let i = 0; ; i++) {
    const start = unit === 'M' ? Date.UTC(from.getUTCFullYear(), i, 1) : Date.UTC(from.getUTCFullYear() + i, 0, 1)
    const end = unit === 'M' ? Date.UTC(from.getUTCFullYear(), i + 1, 1) : Date.UTC(from.getUTCFullYear() + i + 1, 0, 1)
    if (end > until) return out
    out.push({ start, end })
  }
}

const iso = (ts: number) => new Date(ts).toISOString()

/**
 * Ham 1H ve 1m mumlardan, DeepTracker kullanmadan, asOf anında fiyatın ±deep.maxDistancePct'i içindeki derin seviyeler:
 * ay/yıl uçları, yaş sınırının gerisindeki H/A nPOC'ları, yıllık nPOC ve geçen yılın VAH/VAL'i. Hazır değilse boş.
 */
export function independentDeepLevels(
  db: DatabaseSync, inst: InstrumentInfo, price: number, asOf: number, s: LevelSettings,
): IndependentLevel[] {
  const symbol = inst.instId
  if (kvGet<boolean>(db, deepReadyKey(symbol)) !== true) return []
  const newest = newestCandle1hTs(db, symbol)
  if (newest === null) return []
  // Dönem yalnızca 1H deposu sonuna kadar kapsıyorsa ve asOf'a kadar bitmişse geçerli.
  const until = Math.min(asOf, newest + HOUR)

  const h1 = getCandles1h(db, symbol, DEEP_START, asOf)
  const m1 = getCandles(db, symbol, DEEP_START, asOf)
  // Sentetik boşluk satırları dokunuş sayılır ama uç olmaz.
  const synthetic = new Set((db.prepare('SELECT ts FROM candles_1h WHERE symbol = ? AND synthetic = 1').all(symbol) as unknown as Array<{ ts: number }>).map(r => r.ts))
  const real = h1.filter(c => !synthetic.has(c.ts))

  interface StoredProfile { poc: number; vah: number; val: number; source: string }
  const stored = new Map<string, StoredProfile>()
  const rows = db.prepare(`SELECT session, session_start, poc, vah, val, source FROM profiles
                           WHERE symbol = ? AND session IN ('W', 'M', 'Y')`).all(symbol) as unknown as Array<StoredProfile & { session: string; session_start: number }>
  for (const r of rows) stored.set(`${r.session}:${r.session_start}`, r)
  /** source = '1h' ya da satır yoksa 1H'den yeniden kurulur; 1m'den kurulmuş satır olduğu gibi kalır. */
  const profileOf = (session: 'W' | 'M' | 'Y', per: Period): { poc: number; vah: number; val: number } | null => {
    const row = stored.get(`${session}:${per.start}`)
    if (row && row.source !== '1h') return row
    const cs = between(h1, per.start, per.end)
    if (cs.length === 0) return null
    return buildProfile(cs, rowSizeFor(cs[0]!.o, inst.tickSz))
  }

  const within = (p: number) => Math.abs(p - price) / price <= s.deep.maxDistancePct / 100
  const alive = (kind: Kind, p: number, end: number) => {
    const t = firstTouchAt(h1, m1, kind, p, end)
    return t === null || t >= asOf
  }
  const out: IndependentLevel[] = []
  const push = (id: string, p: number, end: number) => out.push({ id, price: p, ...nearest(h1, m1, p, end, asOf) })

  interface Ext { start: number; end: number; side: 'H' | 'L'; price: number }
  const extremesOf = (unit: 'M' | 'Y'): Ext[] => {
    const res: Ext[] = []
    for (const per of periodsOf(unit, until)) {
      const cs = between(real, per.start, per.end)
      if (cs.length === 0) continue
      let hi = cs[0]!.h
      let lo = cs[0]!.l
      for (const c of cs) { if (c.h > hi) hi = c.h; if (c.l < lo) lo = c.l }
      res.push({ ...per, side: 'H', price: hi }, { ...per, side: 'L', price: lo })
    }
    return res
  }
  const months = extremesOf('M')
  const prevMonthStart = Date.UTC(new Date(asOf).getUTCFullYear(), new Date(asOf).getUTCMonth() - 1, 1)

  // Yıl uçları: önceki aya ait aynı fiyatlı uç PMH/PML'dir, derin kümeye girmez (ocak kuralı). Yıl ucu ocakta
  // gösterilmese de aynı fiyatlı eski ay ucunu bastırır: o fiyat zaten PMH/PML olarak gösterilir.
  const aliveYears: Ext[] = []
  for (const e of extremesOf('Y')) {
    if (!alive(e.side, e.price, e.end)) continue
    aliveYears.push(e)
    if (months.some(m => m.start === prevMonthStart && m.side === e.side && m.price === e.price)) continue
    if (within(e.price)) push(`${e.side === 'H' ? 'NYH' : 'NYL'}:${e.start}`, e.price, e.end)
  }
  // Eski aylar (önceki ay hariç); aynı yılın aynı yöndeki yaşayan yıl ucuyla aynı fiyatsa yalnızca yıl kalır.
  for (const e of months) {
    if (e.start >= prevMonthStart || !within(e.price)) continue
    const yearStart = Date.UTC(new Date(e.start).getUTCFullYear(), 0, 1)
    if (aliveYears.some(y => y.start === yearStart && y.side === e.side && y.price === e.price)) continue
    if (!alive(e.side, e.price, e.end)) continue
    push(`${e.side === 'H' ? 'NMH' : 'NML'}:${e.start}`, e.price, e.end)
  }

  // Yaş sınırının gerisindeki H/A oturumları (sınır içindekiler nPOC izleyicisinde).
  for (const session of ['W', 'M'] as const) {
    const cutoff = asOf - s.npoc.maxAgeDays[session] * DAY
    for (const per of periodsOf(session, until)) {
      if (per.start >= cutoff) continue
      const prof = profileOf(session, per)
      if (!prof || !within(prof.poc) || !alive('POC', prof.poc, per.end)) continue
      push(`${session === 'W' ? 'NPOC_W' : 'NPOC_M'}:${per.start}`, prof.poc, per.end)
    }
  }

  const lastYear = Date.UTC(new Date(asOf).getUTCFullYear() - 1, 0, 1)
  for (const per of periodsOf('Y', until)) {
    const prof = profileOf('Y', per)
    if (!prof) continue
    if (within(prof.poc) && alive('POC', prof.poc, per.end)) push(`NPOC_Y:${per.start}`, prof.poc, per.end)
    if (per.start === lastYear) {
      // Dokunulsa da kalır (önceki gün VA'sı gibi).
      if (within(prof.vah)) push(`VAH_Y:${per.start}`, prof.vah, per.end)
      if (within(prof.val)) push(`VAL_Y:${per.start}`, prof.val, per.end)
    }
  }
  return out
}

/** a: bağımsız hesap, b: DeepTracker. missing: yalnızca a'da; extra: yalnızca b'de; priceDiff: ikisinde de ama fiyatı farklı. */
export function compareDeep(a: Array<{ id: string; price: number }>, b: Array<{ id: string; price: number }>): DeepDiff {
  const am = new Map(a.map(l => [l.id, l]))
  const bm = new Map(b.map(l => [l.id, l]))
  const priceDiff: string[] = []
  for (const [id, x] of am) {
    const y = bm.get(id)
    if (y && Math.abs(x.price - y.price) > 1e-9 * Math.max(1, Math.abs(x.price))) priceDiff.push(`${id}: ${x.price} ≠ ${y.price}`)
  }
  return {
    missing: [...am.keys()].filter(id => !bm.has(id)),
    extra: [...bm.keys()].filter(id => !am.has(id)),
    priceDiff,
  }
}

export const HEADER = 'etiket              fiyat          uzaklık %  yön     en yakın geçiş (UTC)  fark'

export function formatRow(label: string, p: number, price: number, near: IndependentLevel | undefined): string {
  const pct = ((p - price) / price) * 100
  const when = near?.nearestTs != null ? iso(near.nearestTs).slice(0, 16).replace('T', ' ') : '-'
  const gap = near?.nearestGap != null ? String(Number(near.nearestGap.toFixed(4))) : '-'
  return [
    label.padEnd(18), String(p).padStart(12), `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}`.padStart(10),
    (p < price ? 'altta' : 'üstte').padEnd(7), when.padEnd(20), gap.padStart(10),
  ].join('  ')
}

function main(): void {
  const dbPath = process.env.DB_PATH ?? 'data/radar.db'
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const instruments = kvGet<InstrumentInfo[]>(db, 'instruments') ?? []
    const saved = kvGet<Partial<LevelSettings>>(db, 'levelSettings')
    const s: LevelSettings = saved
      ? { ...DEFAULT_LEVEL_SETTINGS, ...saved, deep: { ...DEFAULT_LEVEL_SETTINGS.deep, ...saved.deep } }
      : DEFAULT_LEVEL_SETTINGS
    const now = Date.now()
    console.log(`kaynak: ${dbPath} (salt okunur)  derin seviye mesafesi ±%${s.deep.maxDistancePct}`)
    let bad = 0
    for (const symbol of ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']) {
      const inst = instruments.find(i => i.instId === symbol)
      if (!inst) { console.log(`\n${symbol}: enstrüman bilgisi yok, atlandı`); continue }
      if (kvGet<boolean>(db, deepReadyKey(symbol)) !== true) { console.log(`\n${symbol}: hazır değil (1H geri doldurma 2020'ye ulaşmadı)`); continue }
      const ts = lastCandleTs(db, symbol)
      const price = ts === null ? undefined : getCandles(db, symbol, ts, ts + 1)[0]?.c
      if (price === undefined) { console.log(`\n${symbol}: yerel 1m mum yok, atlandı`); continue }

      const actual = new DeepTracker(db, inst).levelsAt(price, now, s)
      const indep = independentDeepLevels(db, inst, price, now, s)
      const diff = compareDeep(indep, actual)
      const nearById = new Map(indep.map(l => [l.id, l]))
      console.log(`\n${symbol}  fiyat ${price}  derin seviye: ${actual.length}`)
      console.log(HEADER)
      for (const l of [...actual].sort((x, y) => y.price - x.price)) console.log(formatRow(l.label, l.price, price, nearById.get(l.id)))
      const below = actual.filter(l => l.price < price).length
      console.log(`fiyatın altında ${below}, üstünde ${actual.length - below}`)
      if (diff.missing.length + diff.extra.length + diff.priceDiff.length === 0) {
        console.log('bağımsız hesapla uyumlu')
        continue
      }
      bad++
      if (diff.missing.length) console.log(`UYUMSUZ — DeepTracker'da eksik: ${diff.missing.join(', ')}`)
      if (diff.extra.length) console.log(`UYUMSUZ — DeepTracker'da fazla: ${diff.extra.join(', ')}`)
      if (diff.priceDiff.length) console.log(`UYUMSUZ — fiyat farkı: ${diff.priceDiff.join('; ')}`)
    }
    if (bad > 0) process.exitCode = 1
  } finally {
    db.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
