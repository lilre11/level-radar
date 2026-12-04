// Fiyat karşılaştırmalarında kayan nokta payı: 1e-9 × fiyat (sınırlar dahil).
const eps = (a: number, b: number): number => 1e-9 * Math.max(Math.abs(a), Math.abs(b))

export const gte = (a: number, b: number): boolean => a >= b - eps(a, b)
export const lte = (a: number, b: number): boolean => a <= b + eps(a, b)
