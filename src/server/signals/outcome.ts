import type { DatabaseSync } from 'node:sqlite'
import type { Candle } from '../../shared/types.ts'
import type { Reason, Signal, SignalState, SignalTf, SignalUpdate } from '../../shared/signals.ts'
import { HOUR, MIN } from '../../shared/time.ts'
import type { Bus } from '../bus.ts'
import { getCandles, lastCandleTs } from '../db/candles.ts'
import { getSignal, insertSignalUpdate, listOpenSignals, updateSignalOutcome } from '../db/signals.ts'
import { parseCandleRow } from '../feeds/okx/normalize.ts'
import type { OkxRest } from '../feeds/okx/rest.ts'
import { gte, lte } from './num.ts'
import { netR, rMultiple } from './plan.ts'
import { loadPositionSettings, loadSignalSettings } from './settings.ts'

const TF_MS: Record<SignalTf, number> = { '1m': MIN, '5m': 5 * MIN, '15m': 15 * MIN, '1h': HOUR, '4h': 4 * HOUR }
/** Anlamlı hedefi olmayan adaylar (no_target'ta tp1 = giriş yer tutucu): işlem gibi sonuçlandırılmaz. */
const UNRESOLVABLE: Reason[] = ['data_gap', 'no_target']
/** Bu kadar eski (en yeni kayıtlı muma göre) 1m deliği kalıcı sayılır; daha genç delik yakalamayı bekler. */
const STALE_HOLE_MS = 2 * HOUR

type Bar = Pick<Candle, 'h' | 'l'>
/** after: 1 sn ile TP1 bulunduysa o dakikanın TP1 saniyesinden sonraki 1 sn mumları. */
type First = { touch: 'sl' | 'tp1' | 'ambiguous' | null; ts: number; after?: Candle[] }
/** Lehte fiyata değdi mi (LONG: yüksek ≥ fiyat). */
const reaches = (long: boolean, c: Bar, price: number): boolean => (long ? gte(c.h, price) : lte(c.l, price))
/** Aleyhte fiyata değdi mi (LONG: düşük ≤ fiyat). */
const falls = (long: boolean, c: Bar, price: number): boolean => (long ? lte(c.l, price) : gte(c.h, price))

interface Deps {
  db: DatabaseSync
  bus: Bus
  rest: OkxRest
  /** Kullanılmıyor: tüm zamanlar mumlardan türetilir (tekrar oynatmada da doğru kalsın). */
  now?: () => number
}

/**
 * Spec §10.7: açık sinyalleri (gönderilmemiş adaylar dahil) lastCheckedTs'den sonraki bitişik 1m mumlarla
 * sonuçlandırır. Her durum değişiminde signal_updates satırı ve 'signal:update'. Çalışmalar sıraya girer.
 */
export class OutcomeTracker {
  private readonly db: DatabaseSync
  private readonly bus: Bus
  private readonly rest: OkxRest
  private running: Promise<void> | null = null
  private queued: Promise<void> | null = null
  private unsubs: Array<() => void> = []

  constructor(d: Deps) {
    this.db = d.db
    this.bus = d.bus
    this.rest = d.rest
  }

  start(): void {
    this.stop()
    const kick = () => {
      this.resolveAll().catch(err => console.error('[sonuç] çözümleme başarısız:', err))
    }
    this.unsubs = [this.bus.on('candle1m:stored', kick), this.bus.on('catchup:done', kick)]
  }

  stop(): void {
    for (const u of this.unsubs) u()
    this.unsubs = []
  }

  /**
   * Aynı anda tek çalışma. Çalışma sürerken gelen çağrılar, bitince başlayacak tek bir sonraki çalışmayı
   * paylaşır (o sırada yazılmış mumlar kaçmaz; aynı mumlar iki kez taranmaz).
   */
  resolveAll(): Promise<void> {
    if (this.queued) return this.queued
    if (!this.running) return this.launch()
    const next = this.running.catch(() => {}).then(() => {
      this.queued = null
      return this.launch()
    })
    this.queued = next
    return next
  }

  private launch(): Promise<void> {
    const p = this.run()
    this.running = p
    const clear = () => { if (this.running === p) this.running = null }
    p.then(clear, clear)
    return p
  }

  private async run(): Promise<void> {
    const { timeoutBars } = loadSignalSettings(this.db)
    const { feePct } = loadPositionSettings(this.db)
    for (const s of listOpenSignals(this.db)) await this.resolveOne(s, timeoutBars, feePct)
  }

  private async resolveOne(s: Signal, timeoutBars: number, feePct: number): Promise<void> {
    if (s.reasons.some(r => UNRESOLVABLE.includes(r))) {
      updateSignalOutcome(this.db, s.id, { resolvedAt: s.ts }) // state 'open', R null kalır; bir daha listelenmez
      return
    }
    const long = s.direction === 'long'
    const r = (price: number) => rMultiple(s.direction, s.entry, s.sl, price)
    const r1 = r(s.tp1)
    const deadline = s.ts + timeoutBars * TF_MS[s.tf]
    let { tp1Hit, mfeR, maeR, lastCheckedTs } = s

    const record = (ts: number, state: SignalState, price: number, rGross: number | null): void => {
      const rNet = rGross === null ? null : netR(rGross, s.entry, s.sl, feePct)
      const resolvedAt = rGross === null ? null : ts // yalnızca ara TP1'in R'si yok
      const update: SignalUpdate = { signalId: s.id, ts, state, price, rGross, rNet }
      this.db.exec('BEGIN')
      try {
        updateSignalOutcome(this.db, s.id, { state, tp1Hit, rGross, rNet, mfeR, maeR, lastCheckedTs, resolvedAt })
        insertSignalUpdate(this.db, update)
        this.db.exec('COMMIT')
      } catch (e) {
        this.db.exec('ROLLBACK')
        throw e
      }
      this.bus.emit('signal:update', { signal: getSignal(this.db, s.id)!, update })
    }

    for (const c of getCandles(this.db, s.symbol, lastCheckedTs + MIN, deadline)) {
      if (c.ts !== lastCheckedTs + MIN) break // boşluk: sonradan dolan dakika atlanmasın
      lastCheckedTs = c.ts
      mfeR = Math.max(mfeR, r(long ? c.h : c.l))
      maeR = Math.min(maeR, r(long ? c.l : c.h))

      if (!tp1Hit) {
        const sl = falls(long, c, s.sl)
        const tp = reaches(long, c, s.tp1)
        const first: First = sl && tp ? await this.firstTouch(s, c) : { touch: sl ? 'sl' : tp ? 'tp1' : null, ts: c.ts }
        if (first.touch === 'sl') return record(first.ts, 'sl', s.sl, -1)
        if (first.touch === 'ambiguous') return record(first.ts, 'ambiguous', s.sl, -1) // kazanç sayılmaz
        if (first.touch === 'tp1') {
          tp1Hit = true
          if (s.tp2 === null) return record(first.ts, 'tp1', s.tp1, r1)
          record(first.ts, 'tp1', s.tp1, null) // SL girişe çekilmiş sayılır
          // 1 sn verisi varsa dakikanın kalanı da taranır (önce giriş); yoksa BE ve TP2 sonraki 1m mumdan başlar.
          for (const k of first.after ?? []) {
            if (falls(long, k, s.entry)) return record(k.ts, 'be', s.entry, 0.5 * r1)
            if (reaches(long, k, s.tp2)) return record(k.ts, 'tp2', s.tp2, 0.5 * r1 + 0.5 * r(s.tp2))
          }
        }
      } else {
        if (falls(long, c, s.entry)) return record(c.ts, 'be', s.entry, 0.5 * r1) // aynı mumda TP2 de olsa BE
        if (reaches(long, c, s.tp2!)) return record(c.ts, 'tp2', s.tp2!, 0.5 * r1 + 0.5 * r(s.tp2!))
      }

      if (c.ts + MIN >= deadline) {
        return record(deadline, 'timeout', c.c, tp1Hit ? 0.5 * r1 + 0.5 * r(c.c) : r(c.c))
      }
    }
    // Kalıcı delik: sıradaki dakika yok, ondan 2 sa'ten daha yeni mumlar var → belirsiz (takılı kalmasın).
    const hole = lastCheckedTs + MIN
    const newest = lastCandleTs(this.db, s.symbol)
    if (hole < deadline && newest !== null && newest - hole > STALE_HOLE_MS) return record(hole, 'ambiguous', s.sl, -1)
    updateSignalOutcome(this.db, s.id, { lastCheckedTs, mfeR, maeR })
  }

  /** TP1 öncesi aynı 1m mumda SL ve TP1: o dakikanın 1 sn mumları (tek istek); veri yok/hata/aynı saniye → belirsiz. */
  private async firstTouch(s: Signal, c: Candle): Promise<First> {
    const long = s.direction === 'long'
    let rows: string[][]
    try {
      rows = await this.rest.get<string[]>('/api/v5/market/history-candles', {
        instId: s.symbol, bar: '1s', limit: 60, after: c.ts + MIN,
      })
    } catch (err) {
      console.warn(`[sonuç] #${s.id} 1 sn mumları alınamadı, belirsiz sayılıyor:`, err)
      return { touch: 'ambiguous', ts: c.ts }
    }
    const secs = rows.map(row => parseCandleRow(row).candle)
      .filter(k => k.ts >= c.ts && k.ts < c.ts + MIN)
      .sort((a, b) => a.ts - b.ts)
    for (const [i, k] of secs.entries()) {
      const sl = falls(long, k, s.sl)
      const tp = reaches(long, k, s.tp1)
      if (sl && tp) break
      if (sl) return { touch: 'sl', ts: k.ts }
      if (tp) return { touch: 'tp1', ts: k.ts, after: secs.slice(i + 1) }
    }
    return { touch: 'ambiguous', ts: c.ts }
  }
}
