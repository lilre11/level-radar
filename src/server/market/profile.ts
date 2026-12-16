import type { Candle } from '../../shared/types.ts'

export interface Profile { rowSize: number; poc: number; vah: number; val: number; totalVol: number }

function decimals(x: number): number {
  const s = String(x)
  const e = s.match(/e-(\d+)$/)
  if (e) return Number(e[1])
  const i = s.indexOf('.')
  return i < 0 ? 0 : s.length - i - 1
}

/** max(tickSz, round(sessionOpen·pct / tickSz)·tickSz), rounded to tickSz decimals. */
export function rowSizeFor(sessionOpen: number, tickSz: number, pct = 0.0002): number {
  const raw = Math.round((sessionOpen * pct) / tickSz) * tickSz
  const clean = Number(raw.toFixed(decimals(tickSz)))
  return Math.max(tickSz, clean)
}

const rowOf = (price: number, rowSize: number): number => Math.floor(price / rowSize + 1e-9)
const round10 = (x: number): number => Number(x.toFixed(10))

export function buildProfile(candles: Candle[], rowSize: number): Profile | null {
  const vols = new Map<number, number>()
  let total = 0
  let maxH = -Infinity
  let minL = Infinity
  for (const k of candles) {
    if (k.volCoin === 0) continue
    const a = rowOf(k.l, rowSize)
    const b = rowOf(k.h, rowSize)
    const share = k.volCoin / (b - a + 1)
    for (let r = a; r <= b; r++) vols.set(r, (vols.get(r) ?? 0) + share)
    total += k.volCoin
    if (k.h > maxH) maxH = k.h
    if (k.l < minL) minL = k.l
  }
  if (total === 0) return null

  const mid = (maxH + minL) / 2
  let pocRow = 0
  let best = -Infinity
  let bestDist = Infinity
  let minRow = Infinity
  let maxRow = -Infinity
  for (const [r, v] of vols) {
    if (r < minRow) minRow = r
    if (r > maxRow) maxRow = r
    const dist = Math.abs((r + 0.5) * rowSize - mid)
    if (v > best || (v === best && dist < bestDist)) { pocRow = r; best = v; bestDist = dist }
  }

  const at = (r: number): number => vols.get(r) ?? 0
  const target = 0.7 * total
  let lo = pocRow
  let hi = pocRow
  let sum = best
  while (sum < target) {
    const up = [hi + 1, hi + 2].filter(r => r <= maxRow)
    const down = [lo - 1, lo - 2].filter(r => r >= minRow)
    if (up.length === 0 && down.length === 0) break
    const upVol = up.reduce((s, r) => s + at(r), 0)
    const downVol = down.reduce((s, r) => s + at(r), 0)
    if (down.length === 0 || (up.length > 0 && upVol >= downVol)) {
      sum += upVol
      hi = up[up.length - 1]!
    } else {
      sum += downVol
      lo = down[down.length - 1]!
    }
  }

  return {
    rowSize,
    poc: round10((pocRow + 0.5) * rowSize),
    vah: round10((hi + 1) * rowSize),
    val: round10(lo * rowSize),
    totalVol: total,
  }
}

/** Profile from 1 s candles: each second's volume goes at a single price (VWAP = volQuote/volCoin). */
export function profileFromSeconds(seconds: Candle[], rowSize: number): Profile | null {
  const pts = seconds.filter(k => k.volCoin > 0).map(k => {
    const p = k.volQuote / k.volCoin
    return { ...k, o: p, h: p, l: p, c: p }
  })
  return buildProfile(pts, rowSize)
}
