/**
 * '61.250', '61250', '61.250,5', '1600,5', '1600.5' -> sayı; geçersizse NaN.
 * Virgül varsa Türkçe okunur: tek virgül ondalıktır, noktalar yalnızca doğru gruplanmış binlik olabilir.
 * Virgülden sonra nokta ('92,345.6') ya da birden çok virgül gibi belirsiz karışımlar reddedilir.
 */
export function parsePrice(raw: string): number {
  const s = raw.trim().replace(/\s/g, '')
  const tr = /^(\d+|\d{1,3}(?:\.\d{3})+),(\d+)$/.exec(s)
  if (tr) return Number(`${tr[1]!.replace(/\./g, '')}.${tr[2]}`)
  if (/^\d{1,3}(\.\d{3})+$/.test(s)) return Number(s.replace(/\./g, ''))
  return /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN
}
