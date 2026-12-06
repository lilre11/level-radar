// S10 oturum VWAP'ı ve ±1σ bantları (ön kayıt §2 A6/A7): tipik fiyat (h + l + c) / 3, 1m hacmiyle ağırlıklı, gün ya da
// hafta başında sıfırlanır. σ = √(Σ v · (tp − VWAP)² / Σ v). Yalnızca karar anından önce kapanmış 1m mumları kullanılır;
// oturumda en az 60 kapanmış 1m mumu ve sıfırdan büyük toplam hacim yoksa VWAP yoktur.
// Sayısal kararlılık için toplamlar oturumun ilk tipik fiyatına göre kaydırılmış değerlerle tutulur.
import type { Bar } from './data.ts'

/** VWAP için oturumda gereken asgari kapanmış 1m mumu. */
export const VWAP_MIN_BARS = 60

export interface VwapAcc {
  /** Oturum başlangıcı (sıfırlama anahtarı). */
  session: number
  ref: number
  n: number
  v: number
  x: number
  x2: number
}

export function newVwapAcc(session: number): VwapAcc {
  return { session, ref: NaN, n: 0, v: 0, x: 0, x2: 0 }
}

/** Kapanmış bir 1m mumunu ekler. */
export function vwapAdd(a: VwapAcc, b: Bar): void {
  const tp = (b.h + b.l + b.c) / 3
  if (a.n === 0) a.ref = tp
  const d = tp - a.ref
  a.n++
  a.v += b.vol
  a.x += b.vol * d
  a.x2 += b.vol * d * d
}

export interface VwapValue {
  vwap: number
  sigma: number
}

/** Birikimin VWAP ve σ'sı; geçersizse null. */
export function vwapValue(a: VwapAcc): VwapValue | null {
  if (a.n < VWAP_MIN_BARS || !(a.v > 0)) return null
  const m = a.x / a.v
  return { vwap: a.ref + m, sigma: Math.sqrt(Math.max(0, a.x2 / a.v - m * m)) }
}

/** Doğrudan hesap (testler ve kısa ileri sarma için): bars[i0..i1) birikimi. */
export function vwapOf(bars: Bar[], i0: number, i1: number): VwapValue | null {
  const a = newVwapAcc(0)
  for (let i = i0; i < i1; i++) vwapAdd(a, bars[i])
  return vwapValue(a)
}
