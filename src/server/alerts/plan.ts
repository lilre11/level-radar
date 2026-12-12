import type { AlertPlan, PlanDir, TouchSide } from '../../shared/alerts.ts'
import type { Zone } from '../../shared/types.ts'

/** SL uzaklığı = bu kat × |TP − giriş| (kazanç:risk = 1 : SL_MULT). docs/alarm-ileri-test.md */
export const PLAN_SL_MULT = 2
/** Ücret R'si bu sınırı aşarsa işlem yok. */
export const PLAN_FEE_CAP = 0.1
/** Brüt R: TP → +1/SL_MULT, SL → −1. */
export const PLAN_R_TP = 1 / PLAN_SL_MULT
export const PLAN_R_SL = -1

/** Yön ipucu: normal dokunuşta aşağıdan → long, yukarıdan → short; retest yönü çevirir. */
export function planDir(side: TouchSide, retest: boolean): PlanDir {
  return (side === 'from_above') !== retest ? 'short' : 'long'
}

interface PlanInput {
  side: TouchSide
  retest: boolean
  /** Dokunan 1m mumun kapanışı. */
  entry: number
  zoneLow: number
  zoneHigh: number
  /** VWAP ailesi hariç bölgeler (snapshot.staticZones). */
  staticZones: Zone[]
  /** Ücret yüzdesi (kayıtlı pozisyon ayarı; 0,05 = %0,05). */
  feePct: number
}

/**
 * Alarm işlem planı. TP: yön tarafındaki, dokunulan bölgenin kesin üstündeki (long) / altındaki (short) en yakın
 * VWAP-dışı bölgenin orta fiyatı; SL = giriş ∓ SL_MULT × |TP − giriş|. İşlem yok: bölge yok, TP yanlış tarafta,
 * ya da ücret R'si > PLAN_FEE_CAP.
 */
export function alertPlan(i: PlanInput): AlertPlan {
  const dir = planDir(i.side, i.retest)
  const long = dir === 'long'
  let next: Zone | null = null
  for (const z of i.staticZones) {
    if (long ? z.low > i.zoneHigh && (next === null || z.low < next.low) : z.high < i.zoneLow && (next === null || z.high > next.high)) next = z
  }
  if (next === null) return { dir, entry: i.entry, skip: 'no_key_level', feeR: null }
  const tp = next.mid
  const dist = long ? tp - i.entry : i.entry - tp
  if (dist <= 0) return { dir, entry: i.entry, skip: 'tp_behind_entry', feeR: null }
  const risk = PLAN_SL_MULT * dist
  const feeR = 2 * (i.feePct / 100) * i.entry / risk
  if (feeR > PLAN_FEE_CAP) return { dir, entry: i.entry, skip: 'fee_over_cap', feeR }
  return { dir, entry: i.entry, tp, sl: long ? i.entry - risk : i.entry + risk, feeR, skip: null }
}
