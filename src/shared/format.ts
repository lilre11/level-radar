import { HOUR } from './time.ts'

const TR_OFFSET = 3 * HOUR
const pad2 = (n: number) => String(n).padStart(2, '0')

/** 'dd.MM HH:mm' in Turkey time (UTC+3). */
export function formatTR(ts: number): string {
  const d = new Date(ts + TR_OFFSET)
  return `${pad2(d.getUTCDate())}.${pad2(d.getUTCMonth() + 1)} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
}

/** Ratio → '+0.84%' / '−1.20%' (2 decimals, U+2212 minus). */
export function formatPct(x: number): string {
  const body = Math.abs(x * 100).toFixed(2)
  const sign = x < 0 && body !== '0.00' ? '−' : '+'
  return `${sign}${body}%`
}

/** Uses tickSz's decimals, comma as thousands separator and point as decimal separator. */
export function formatPrice(p: number, tickSz: number): string {
  const decimals = Math.max(0, Math.round(-Math.log10(tickSz)))
  const [int = '', frac] = p.toFixed(decimals).split('.')
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return frac === undefined ? grouped : `${grouped}.${frac}`
}
