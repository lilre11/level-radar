import type { Level, LevelFamily, LevelKind, Ohlc } from '../../shared/types.ts'
import { DAY, MIN, tfStart } from '../../shared/time.ts'

type Q = (from: number, to: number) => Ohlc | null

/** Önceki gün/hafta/ay yüksek-düşükleri, dönem açılışları, Pazartesi aralığı ve yıl açılışı. */
export function computeStaticLevels(symbol: string, now: number, q: Q): Level[] {
  const out: Level[] = []
  const add = (kind: LevelKind, family: LevelFamily, label: string, start: number, price: number | undefined): void => {
    if (price === undefined) return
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
  add('DO', 'daily', 'DO', dayStart, q(dayStart, now + MIN)?.o)

  const pw = q(prevWeekStart, weekStart)
  add('PWH', 'weekly', 'PWH', prevWeekStart, pw?.h)
  add('PWL', 'weekly', 'PWL', prevWeekStart, pw?.l)
  add('WO', 'weekly', 'WO', weekStart, q(weekStart, now + MIN)?.o)
  if (now >= weekStart + DAY) {
    const mon = q(weekStart, weekStart + DAY)
    add('MONH', 'weekly', 'Pzt Y', weekStart, mon?.h)
    add('MONL', 'weekly', 'Pzt D', weekStart, mon?.l)
  }

  const pm = q(prevMonthStart, monthStart)
  add('PMH', 'monthly', 'PMH', prevMonthStart, pm?.h)
  add('PML', 'monthly', 'PML', prevMonthStart, pm?.l)
  add('MO', 'monthly', 'MO', monthStart, q(monthStart, now + MIN)?.o)
  add('YO', 'monthly', 'YO', yearStart, q(yearStart, now + MIN)?.o)

  return out
}
