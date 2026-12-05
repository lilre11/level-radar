// Strateji arayüzü: saf fonksiyon (panel, parametreler) -> sembol başına her mum için hedef pozisyon [-1, 1].
// pos[s][i] YALNIZCA i. mumun kapanışına kadar (dahil) olan veriden hesaplanmalı; ileriye bakma testi bunu zorlar.
import type { Panel, ResearchTf } from './data.ts'

export type Params = Record<string, number | string | boolean>

export interface Variant {
  /** Dosya adına uygun benzersiz kimlik (ör. "sym=BTC"). */
  id: string
  params: Params
}

export interface Strategy {
  name: string
  tf: ResearchTf
  /** Panelde yüklenecek semboller. */
  symbols: string[]
  /** Göstergeler için pencere başlangıcından önce yüklenecek ısınma (gün). */
  warmupDays: number
  variants(): Variant[]
  /** Çapraz kesit için ağırlıklar: sembollerin |pos| toplamı 1'i aşmamalı. NaN = pozisyon yok. */
  positions(panel: Panel, params: Params): Record<string, number[]>
}
