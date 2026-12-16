/**
 * '61,250', '61250', '61,250.5', '1600.5' -> number; NaN if invalid.
 * Read as English: the point is the decimal separator, commas may only be correctly grouped thousands.
 * Ambiguous mixes such as a comma decimal ('1600,5'), a comma after the point ('61.250,5') or a malformed group are rejected.
 */
export function parsePrice(raw: string): number {
  const s = raw.trim().replace(/\s/g, '')
  if (/^[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/.test(s)) return Number(s.replace(/,/g, ''))
  return /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN
}
