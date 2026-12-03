/** '61.250', '61250', '61.250,5', '1600,5', '1600.5' -> sayı; geçersizse NaN. */
export function parsePrice(raw: string): number {
  const s = raw.trim().replace(/\s/g, '')
  if (!s) return NaN
  let norm: string
  if (s.includes(',')) norm = s.replace(/\./g, '').replace(',', '.')
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) norm = s.replace(/\./g, '')
  else norm = s
  return /^\d+(\.\d+)?$/.test(norm) ? Number(norm) : NaN
}
