import type { Level, LevelFamily, LevelKind, Ohlc } from '../../shared/types.ts'
import { DAY, MIN, tfStart } from '../../shared/time.ts'

type Q = (from: number, to: number) => Ohlc | null
/** Open of the first 1m candle in [from, to); null if there is no data (same value as q(from, to)?.o). */
type QOpen = (from: number, to: number) => number | null

/** Previous day/week/month highs and lows, period opens, the Monday range and the year open. */
export function computeStaticLevels(symbol: string, now: number, q: Q, qOpen: QOpen = (f, t) => q(f, t)?.o ?? null): Level[] {
  const out: Level[] = []
  const add = (kind: LevelKind, family: LevelFamily, label: string, start: number, price: number | null | undefined): void => {
    if (price == null) return
    out.push({ id: `${kind}:${start}`, symbol, kind, family, price, label })
  }

  const dayStart = tfStart(now, '1d')
  const weekStart = tfStart(now, '1w')
  const monthStart = tfStart(now, '1M')
  const yearStart = Date.UTC(new Date(now).getUTCFullYear(), 0, 1)
  const prevWeekStart = weekStart - 7 * DAY
  const prevMonthStart = tfStart(monthStart - 1, '1M')

  const pd = q(dayStart - DAY, dayStart)
  add('PDH', 'daily', 'PDH', dayStart - DAY, pd?.h)
  add('PDL', 'daily', 'PDL', dayStart - DAY, pd?.l)
  add('DO', 'daily', 'DO', dayStart, qOpen(dayStart, now + MIN))

  const pw = q(prevWeekStart, weekStart)
  add('PWH', 'weekly', 'PWH', prevWeekStart, pw?.h)
  add('PWL', 'weekly', 'PWL', prevWeekStart, pw?.l)
  add('WO', 'weekly', 'WO', weekStart, qOpen(weekStart, now + MIN))
  if (now >= weekStart + DAY) {
    const mon = q(weekStart, weekStart + DAY)
    add('MONH', 'weekly', 'Mon H', weekStart, mon?.h)
    add('MONL', 'weekly', 'Mon L', weekStart, mon?.l)
  }

  const pm = q(prevMonthStart, monthStart)
  add('PMH', 'monthly', 'PMH', prevMonthStart, pm?.h)
  add('PML', 'monthly', 'PML', prevMonthStart, pm?.l)
  add('MO', 'monthly', 'MO', monthStart, qOpen(monthStart, now + MIN))
  add('YO', 'monthly', 'YO', yearStart, qOpen(yearStart, now + MIN))

  return out
}
