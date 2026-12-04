import type { DatabaseSync } from 'node:sqlite'
import type { Candle } from '../../shared/types.ts'
import { HOUR } from '../../shared/time.ts'

interface Candle1hRow { ts: number; o: number; h: number; l: number; c: number; vol_coin: number }

/** Gerçek mum, aynı saatteki sentetik satırı ezer (synthetic = 0 olur). */
export function upsertCandles1h(db: DatabaseSync, symbol: string, candles: Candle[]): void {
  const stmt = db.prepare(`
    INSERT INTO candles_1h (symbol, ts, o, h, l, c, vol_coin, synthetic)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT (symbol, ts) DO UPDATE SET
      o = excluded.o, h = excluded.h, l = excluded.l, c = excluded.c,
      vol_coin = excluded.vol_coin, synthetic = 0`)
  db.exec('BEGIN')
  try {
    for (const k of candles) stmt.run(symbol, k.ts, k.o, k.h, k.l, k.c, k.volCoin)
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

/** [fromTs, toTs) aralığı, ts sıralı. Sentetik satırların volCoin'i 0'dır. */
export function getCandles1h(db: DatabaseSync, symbol: string, fromTs: number, toTs: number): Candle[] {
  const rows = db.prepare(
    `SELECT ts, o, h, l, c, vol_coin FROM candles_1h WHERE symbol = ? AND ts >= ? AND ts < ? ORDER BY ts`,
  ).all(symbol, fromTs, toTs) as unknown as Candle1hRow[]
  return rows.map(r => ({
    ts: r.ts, o: r.o, h: r.h, l: r.l, c: r.c,
    volCoin: r.vol_coin, volQuote: 0, takerBuyCoin: null, takerCoverage: null,
  }))
}

export function oldestCandle1hTs(db: DatabaseSync, symbol: string): number | null {
  const row = db.prepare('SELECT MIN(ts) AS ts FROM candles_1h WHERE symbol = ?').get(symbol) as { ts: number | null }
  return row.ts
}

export function newestCandle1hTs(db: DatabaseSync, symbol: string): number | null {
  const row = db.prepare('SELECT MAX(ts) AS ts FROM candles_1h WHERE symbol = ?').get(symbol) as { ts: number | null }
  return row.ts
}

/**
 * Deponun tamamında, komşu iki mum arasındaki her eksik saate sentetik satır yazar:
 * o = c = önceki.c, h/l = önceki.c ile sonraki.o'nun üst/alt değeri; o saatte 1m mumları varsa h/l onların
 * en yüksek/en düşüğünü de kapsayacak kadar genişler (firstTouch 1m'yi yalnızca 1H isabetinin saatinde arar).
 * Yazılan satır sayısını döner.
 */
export function fillHourlyGaps(db: DatabaseSync, symbol: string): number {
  const rows = db.prepare('SELECT ts, o, c FROM candles_1h WHERE symbol = ? ORDER BY ts')
    .all(symbol) as unknown as Array<{ ts: number; o: number; c: number }>
  const stmt = db.prepare(`
    INSERT INTO candles_1h (symbol, ts, o, h, l, c, vol_coin, synthetic)
    VALUES (?, ?, ?, ?, ?, ?, 0, 1)
    ON CONFLICT (symbol, ts) DO NOTHING`)
  const minuteRange = db.prepare(`
    SELECT ts - ts % ? AS hr, MAX(h) AS h, MIN(l) AS l FROM candles_1m
    WHERE symbol = ? AND ts >= ? AND ts < ? GROUP BY hr`)
  let written = 0
  db.exec('BEGIN')
  try {
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1], next = rows[i]
      if (next.ts - prev.ts <= HOUR) continue
      const minutes = new Map((minuteRange.all(HOUR, symbol, prev.ts + HOUR, next.ts) as unknown as Array<{ hr: number; h: number; l: number }>)
        .map(r => [r.hr, r]))
      for (let ts = prev.ts + HOUR; ts < next.ts; ts += HOUR) {
        const m = minutes.get(ts)
        const h = Math.max(prev.c, next.o, m?.h ?? -Infinity)
        const l = Math.min(prev.c, next.o, m?.l ?? Infinity)
        stmt.run(symbol, ts, prev.c, h, l, prev.c)
        written++
      }
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  return written
}

function touchCondition(kind: 'H' | 'L' | 'POC'): string {
  if (kind === 'H') return 'h >= ?'
  if (kind === 'L') return 'l <= ?'
  return 'l <= ? AND h >= ?'
}

/**
 * fromTs'ten (dahil) sonra fiyatın ilk dokunulduğu an: 1H mumu için kapanış (ts + HOUR), 1m mumu için ts;
 * ikisinin en küçüğü. Sentetik 1H mumları dahildir. 1m tablosu yalnızca gereken dar aralıkta taranır.
 */
export function firstTouch(
  db: DatabaseSync, symbol: string, fromTs: number, test: { kind: 'H' | 'L' | 'POC'; price: number },
): number | null {
  const cond = touchCondition(test.kind)
  const args = test.kind === 'POC' ? [test.price, test.price] : [test.price]
  const min1m = (fromInclusive: number, toExclusive: number | null): number | null => {
    const row = db.prepare(
      `SELECT MIN(ts) AS ts FROM candles_1m WHERE symbol = ? AND ts >= ? ${toExclusive === null ? '' : 'AND ts < ?'} AND ${cond}`,
    ).get(symbol, fromInclusive, ...(toExclusive === null ? [] : [toExclusive]), ...args) as { ts: number | null }
    return row.ts
  }

  const hit = db.prepare(`SELECT MIN(ts) AS ts FROM candles_1h WHERE symbol = ? AND ts >= ? AND ${cond}`)
    .get(symbol, fromTs, ...args) as { ts: number | null }
  if (hit.ts !== null) {
    // 1m dokunuşu, onu içeren 1H mumunun da dokunduğu anlamına gelir: yalnızca o saatte ara.
    return min1m(Math.max(fromTs, hit.ts), hit.ts + HOUR) ?? hit.ts + HOUR
  }
  const newest = newestCandle1hTs(db, symbol)
  return min1m(newest === null ? fromTs : Math.max(fromTs, newest + HOUR), null)
}
