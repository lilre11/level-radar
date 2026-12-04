import type { DatabaseSync } from 'node:sqlite'
import type { InstrumentInfo, Level, LevelFamily, LevelKind } from '../../shared/types.ts'
import { DAY, HOUR, tfEnd, tfStart } from '../../shared/time.ts'
import { firstTouch, getCandles1h, newestCandle1hTs } from '../db/candles1h.ts'
import { listExtremes, markExtremeTouched, upsertExtreme } from '../db/deep.ts'
import type { DeepExtreme } from '../db/deep.ts'
import { kvGet, kvSet } from '../db/kv.ts'
import { listProfiles, markTouched, upsertProfile } from '../db/levels.ts'
import { buildProfile, rowSizeFor } from '../market/profile.ts'
import type { LevelSettings } from './engine.ts'
import type { NpocLimits } from './npoc.ts'

/** Derin seviyelerin kurulduğu geçmişin başı (swap 1H geçmişi). */
export const DEEP_START = Date.UTC(2020, 0, 1)
/** true ise sembolün 1H geri doldurması 2020'ye ulaşmıştır; yoksa derin seviye üretilmez. */
export const deepReadyKey = (symbol: string) => `deep1h:ready:${symbol}`
/** Dokunulmamış derin satırların hangi zamana (ms) kadar denetlendiği. */
export const deepCheckedKey = (symbol: string) => `deep1h:checked:${symbol}`

type Period = 'W' | 'M' | 'Y'
type TouchKind = 'H' | 'L' | 'POC'

/** Dönem sonu (dışlayıcı). */
function periodEnd(period: Period, start: number): number {
  if (period === 'W') return tfEnd(start, '1w')
  if (period === 'M') return tfEnd(start, '1M')
  return Date.UTC(new Date(start).getUTCFullYear() + 1, 0, 1)
}

/** Başı ≥ DEEP_START ve sonu ≤ until olan dönem başları. */
function periodStarts(period: Period, until: number): number[] {
  let start = period === 'W' ? tfStart(DEEP_START, '1w') : DEEP_START
  if (start < DEEP_START) start = periodEnd(period, start)
  const out: number[] = []
  for (; periodEnd(period, start) <= until; start = periodEnd(period, start)) out.push(start)
  return out
}

const iso = (ts: number) => new Date(ts).toISOString()
const yearOf = (ts: number) => iso(ts).slice(0, 4)
const monthOf = (ts: number) => iso(ts).slice(0, 7)
const dayOf = (ts: number) => iso(ts).slice(0, 10)

/** Canlı dokunma takibindeki dokunulmamış uç ya da yıllık POC. */
interface Watch { end: number; kind: TouchKind; price: number; mark: (ts: number) => void }

/**
 * 2020'den bu yana 1H mumlardan derin seviyeler: eski ay/yıl uçları, yaş sınırının gerisindeki H/A nPOC'ları,
 * yıllık nPOC ve geçen yılın değer alanı. Yalnızca ensure ve onCandle yazar; levelsAt salt okunur DB'de çalışır.
 */
export class DeepTracker {
  private readonly db: DatabaseSync
  private readonly inst: InstrumentInfo
  /** onCandle için dokunulmamış uç ve Y satırları; ilk onCandle'da yüklenir, ensure sonrası yeniden yüklenir. */
  private watch: Watch[] | null = null

  constructor(db: DatabaseSync, inst: InstrumentInfo) {
    this.db = db
    this.inst = inst
  }

  private ready(): boolean {
    return kvGet<boolean>(this.db, deepReadyKey(this.inst.instId)) === true
  }

  /** Eksik profilleri ve uçları kurar, var olan dokunulmamış satırları denetler. Yazan tek giriş noktası. */
  ensure(now: number, limits: NpocLimits): void {
    if (!this.ready()) return
    const newest = newestCandle1hTs(this.db, this.inst.instId)
    if (newest === null) return
    // Tek işlem: ilk turdaki yüzlerce yazım ayrı ayrı commit edilirse olay döngüsü saniyelerce durur.
    this.db.exec('BEGIN')
    try {
      this.build(now, limits, newest)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    this.watch = null
  }

  private build(now: number, limits: NpocLimits, newest: number): void {
    const db = this.db
    const symbol = this.inst.instId
    const cov = newest + HOUR
    const closed = Math.min(cov, now)
    const checked = kvGet<number>(db, deepCheckedKey(symbol)) ?? DEEP_START
    // Var olan satır dönem sonundan önce denetlenmez: kendi dönemindeki mum seviyeyi emekli etmez.
    const recheckFrom = (end: number) => Math.max(end, checked - HOUR)

    for (const session of ['W', 'M', 'Y'] as const) {
      const cutoff = session === 'Y' ? Infinity : now - limits.maxAgeDays[session] * DAY
      const existing = new Map(listProfiles(db, symbol, session, 0).map(p => [p.sessionStart, p]))
      for (const p of existing.values()) {
        if (p.touchedAt !== null || p.sessionStart >= cutoff) continue
        const hit = firstTouch(db, symbol, recheckFrom(periodEnd(session, p.sessionStart)), { kind: 'POC', price: p.poc })
        if (hit !== null) markTouched(db, symbol, session, p.sessionStart, hit)
      }
      for (const start of periodStarts(session, session === 'Y' ? closed : cov)) {
        if (start >= cutoff || existing.has(start)) continue
        const end = periodEnd(session, start)
        const candles = getCandles1h(db, symbol, start, end)
        if (candles.length === 0) continue
        const prof = buildProfile(candles, rowSizeFor(candles[0]!.o, this.inst.tickSz))
        if (!prof) continue
        const touchedAt = firstTouch(db, symbol, end, { kind: 'POC', price: prof.poc })
        upsertProfile(db, {
          symbol, session, sessionStart: start, rowSize: prof.rowSize, poc: prof.poc, vah: prof.vah, val: prof.val, touchedAt,
        }, '1h')
      }
    }

    const key = (period: 'M' | 'Y', start: number, side: 'H' | 'L') => `${period}:${start}:${side}`
    const existing = new Map(listExtremes(db, symbol).map(e => [key(e.period, e.periodStart, e.side), e]))
    for (const e of existing.values()) {
      if (e.touchedAt !== null) continue
      const hit = firstTouch(db, symbol, recheckFrom(periodEnd(e.period, e.periodStart)), { kind: e.side, price: e.price })
      if (hit !== null) markExtremeTouched(db, symbol, e.period, e.periodStart, e.side, hit)
    }
    // Uçlar yalnızca gerçek mumlardan; sentetik boşluk satırı uç üretmez. Eşit fiyatta ilk mum.
    const extremeStmt = {
      H: db.prepare(`SELECT ts, h AS price FROM candles_1h WHERE symbol = ? AND ts >= ? AND ts < ? AND synthetic = 0
                     ORDER BY h DESC, ts LIMIT 1`),
      L: db.prepare(`SELECT ts, l AS price FROM candles_1h WHERE symbol = ? AND ts >= ? AND ts < ? AND synthetic = 0
                     ORDER BY l ASC, ts LIMIT 1`),
    }
    for (const period of ['M', 'Y'] as const) {
      for (const start of periodStarts(period, closed)) {
        const end = periodEnd(period, start)
        for (const side of ['H', 'L'] as const) {
          if (existing.has(key(period, start, side))) continue
          const row = extremeStmt[side].get(symbol, start, end) as { ts: number; price: number } | undefined
          if (!row) continue
          upsertExtreme(db, {
            symbol, period, periodStart: start, side, price: row.price, atTs: row.ts,
            touchedAt: firstTouch(db, symbol, end, { kind: side, price: row.price }),
          })
        }
      }
    }

    // 1H kapsamının sonu: sonraki denetim son 1H mumundan ve oradan sonraki 1m kuyruğunun tamamından yapılır;
    // 1m'deki bir boşluğu sonradan kapatan 1H mumu da böylece okunur.
    kvSet(db, deepCheckedKey(symbol), cov)
  }

  /** Canlı 1m mumu: dönemi ts'ye kadar bitmiş dokunulmamış uç ve Y satırlarından [l, h] ile kesişenleri işaretler. */
  onCandle(h: number, l: number, ts: number): void {
    this.watch ??= this.loadWatch()
    this.watch = this.watch.filter(w => {
      if (w.end > ts) return true
      const hit = w.kind === 'H' ? h >= w.price : w.kind === 'L' ? l <= w.price : l <= w.price && w.price <= h
      if (hit) w.mark(ts)
      return !hit
    })
  }

  private loadWatch(): Watch[] {
    const db = this.db
    const symbol = this.inst.instId
    const out: Watch[] = []
    for (const e of listExtremes(db, symbol)) {
      if (e.touchedAt !== null) continue
      out.push({
        end: periodEnd(e.period, e.periodStart), kind: e.side, price: e.price,
        mark: ts => markExtremeTouched(db, symbol, e.period, e.periodStart, e.side, ts),
      })
    }
    for (const p of listProfiles(db, symbol, 'Y', 0)) {
      if (p.touchedAt !== null) continue
      out.push({
        end: periodEnd('Y', p.sessionStart), kind: 'POC', price: p.poc,
        mark: ts => markTouched(db, symbol, 'Y', p.sessionStart, ts),
      })
    }
    return out
  }

  /**
   * asOf anındaki derin seviyeler; her çağrıda DB'den okur, yazmaz. live: dokunulmuş her satır gizlenir (canlı yük);
   * değilse "o anda" kuralı: dönem asOf'a kadar bitmiş, dokunuş yok ya da asOf veya sonrası. VAH_Y/VAL_Y dokunulsa da kalır.
   */
  levelsAt(price: number, asOf: number, s: LevelSettings, live = false): Level[] {
    if (!this.ready()) return []
    const db = this.db
    const symbol = this.inst.instId
    const alive = (end: number, touchedAt: number | null) =>
      end <= asOf && (touchedAt === null || (!live && touchedAt >= asOf))
    const out: Level[] = []
    const add = (kind: LevelKind, family: LevelFamily, start: number, p: number, label: string) => {
      if (Math.abs(p - price) / price > s.deep.maxDistancePct / 100) return
      out.push({ id: `${kind}:${start}`, symbol, kind, family, price: p, label })
    }

    const prevMonthStart = tfStart(tfStart(asOf, '1M') - 1, '1M')
    const extremes = listExtremes(db, symbol)
    const years: DeepExtreme[] = extremes.filter(e => e.period === 'Y' && alive(periodEnd('Y', e.periodStart), e.touchedAt))
    for (const e of years) {
      // Ocak kuralı: önceki ayın aynı yöndeki ucuyla aynı fiyat zaten PMH/PML'dir.
      const prev = extremes.find(m => m.period === 'M' && m.periodStart === prevMonthStart && m.side === e.side)
      if (prev && prev.price === e.price) continue
      add(e.side === 'H' ? 'NYH' : 'NYL', 'monthly', e.periodStart, e.price, `Yıl ${e.side === 'H' ? 'Y' : 'D'} ${yearOf(e.periodStart)}`)
    }
    for (const e of extremes) {
      if (e.period !== 'M' || e.periodStart >= prevMonthStart) continue
      if (!alive(periodEnd('M', e.periodStart), e.touchedAt)) continue
      // Aynı yılın aynı yöndeki listelenebilir yıl ucuyla aynı fiyat: yalnızca yıl seviyesi kalır.
      const yearStart = Date.UTC(new Date(e.periodStart).getUTCFullYear(), 0, 1)
      if (years.some(y => y.periodStart === yearStart && y.side === e.side && y.price === e.price)) continue
      add(e.side === 'H' ? 'NMH' : 'NML', 'monthly', e.periodStart, e.price, `Ay ${e.side === 'H' ? 'Y' : 'D'} ${monthOf(e.periodStart)}`)
    }

    // Yaş sınırının gerisindeki H/A oturumları (sınır içindekiler mevcut nPOC izleyicisinde).
    for (const session of ['W', 'M'] as const) {
      const cutoff = asOf - s.npoc.maxAgeDays[session] * DAY
      for (const p of listProfiles(db, symbol, session, 0)) {
        if (p.sessionStart >= cutoff || !alive(periodEnd(session, p.sessionStart), p.touchedAt)) continue
        if (session === 'W') add('NPOC_W', 'npoc', p.sessionStart, p.poc, `nPOC-H ${dayOf(p.sessionStart)}`)
        else add('NPOC_M', 'npoc', p.sessionStart, p.poc, `nPOC-A ${monthOf(p.sessionStart)}`)
      }
    }

    const lastYear = Date.UTC(new Date(asOf).getUTCFullYear() - 1, 0, 1)
    for (const p of listProfiles(db, symbol, 'Y', 0)) {
      if (alive(periodEnd('Y', p.sessionStart), p.touchedAt)) {
        add('NPOC_Y', 'npoc', p.sessionStart, p.poc, `nPOC-Y ${yearOf(p.sessionStart)}`)
      }
      if (p.sessionStart === lastYear) {
        add('VAH_Y', 'va', p.sessionStart, p.vah, `VAH-Y ${yearOf(p.sessionStart)}`)
        add('VAL_Y', 'va', p.sessionStart, p.val, `VAL-Y ${yearOf(p.sessionStart)}`)
      }
    }
    return out
  }
}
