// S10 testleri için tohumlu sentetik Binance 1m mumları ve 5 dk OI (rastgele yürüyüş).
import { MINUTE_MS } from '../../scripts/research/data.ts'
import type { OiPoint, TakerBar } from '../../scripts/research/data.ts'
import { makeRng } from '../../scripts/research/stats.ts'

export function synthFlow(start: number, days: number, seed: number, vol = 0.0006): { bars: TakerBar[]; oi: OiPoint[] } {
  const rng = makeRng(seed)
  const bars: TakerBar[] = []
  let p = 30000
  for (let i = 0; i < days * 1440; i++) {
    const o = p
    p *= 1 + (rng() - 0.5) * 2 * vol
    const h = Math.max(o, p) * (1 + rng() * vol * 0.8)
    const l = Math.min(o, p) * (1 - rng() * vol * 0.8)
    const v = 1 + rng() * 9
    bars.push({ ts: start + i * MINUTE_MS, o, h, l, c: p, vol: v, takerBuyVol: v * (0.2 + 0.6 * rng()) })
  }
  const oi: OiPoint[] = []
  let q = 1e5
  for (let k = 0; k < days * 288; k++) {
    q *= 1 + (rng() - 0.5) * 0.004
    oi.push({ ts: start + k * 5 * MINUTE_MS, sumOi: q, sumOiValue: NaN, countTopLongShort: NaN, sumTopLongShort: NaN, countLongShort: NaN, sumTakerLongShortVol: NaN })
  }
  return { bars, oi }
}
