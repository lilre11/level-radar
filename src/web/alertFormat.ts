import type { AlertPlan, LevelAlert, PlanSkip, TouchSide } from '../shared/alerts.ts'
import { formatPrice } from '../shared/format.ts'
import type { LevelFamily } from '../shared/types.ts'

/** Liste satırında fiyat biçimi için tickSz bilinmiyorsa kullanılır. */
export const FALLBACK_TICK = 0.01

export const SIDE_LABEL: Record<TouchSide, string> = { from_below: '▲ Aşağıdan', from_above: '▼ Yukarıdan' }

/** '95.000,0 – 95.120,5'; alt ve üst aynı fiyatsa tek fiyat. */
export function formatZoneRange(low: number, high: number, tickSz: number): string {
  const a = formatPrice(low, tickSz)
  const b = formatPrice(high, tickSz)
  return a === b ? a : `${a} – ${b}`
}

/** Üstteki / alttaki bir sonraki bölge: fiyat ya da '—'. */
export const formatNextZone = (p: number | null, tickSz: number): string => (p === null ? '—' : formatPrice(p, tickSz))

/** Bölge üyeleri: etiket + aile (rozet rengi için). */
export function memberTags(a: Pick<LevelAlert, 'members'>): Array<{ label: string; family: LevelFamily }> {
  return a.members.map(m => ({ label: m.label, family: m.family }))
}

/** /api/alerts sorgusu; symbol instId ('' = hepsi). */
export function alertQuery(symbol: string, limit: number): URLSearchParams {
  const q = new URLSearchParams()
  if (symbol) q.set('symbol', symbol)
  q.set('limit', String(limit))
  return q
}

/** İşlem yok nedenleri (Telegram mesajıyla aynı metin). */
export const PLAN_SKIP_LABEL: Record<PlanSkip, string> = {
  no_key_level: 'yön tarafında VWAP-dışı bölge yok',
  tp_behind_entry: 'hedef girişin yanlış tarafında',
  fee_over_cap: "ücret R'si sınırı aşıyor",
}

/** Ücret R'si: '0,04'; null → '—'. */
export const formatFeeR = (x: number | null): string => (x === null ? '—' : x.toFixed(2).replace('.', ','))

/** Satırın planı açık plan mı (TP/SL var)? Plan yoksa ya da işlem yoksa false. */
export const isTradePlan = (p: AlertPlan | null | undefined): p is Extract<AlertPlan, { skip: null }> => !!p && p.skip === null

/** Plan durumu: 'none' = eski satır (plan yok), 'skip' = işlem yok, 'open' = sonuç bekliyor, 'tp' | 'sl' = sonuçlandı. */
export type PlanStatus = 'none' | 'skip' | 'open' | 'tp' | 'sl'
export function planStatus(a: Pick<LevelAlert, 'plan' | 'outcome'>): PlanStatus {
  if (!a.plan) return 'none'
  if (a.plan.skip !== null) return 'skip'
  return a.outcome ? a.outcome.result : 'open'
}

export interface AlertSummary {
  planned: number // açık plan sayısı (işlem yok olanlar hariç)
  closed: number
  open: number
  wins: number
  winPct: number | null // kapananlar içinde TP; kapanan yoksa null
  totalR: number // kapananların net R toplamı
  avgR: number | null // kapanan başına ortalama net R; kapanan yoksa null
  skipped: number // işlem yok
}

/** Yüklü alarmlardan özet: yalnızca planı olan satırlar sayılır (eski satırlar yok sayılır). */
export function summarizeAlerts(rows: Array<Pick<LevelAlert, 'plan' | 'outcome'>>): AlertSummary {
  let planned = 0, closed = 0, wins = 0, totalR = 0, skipped = 0
  for (const a of rows) {
    const st = planStatus(a)
    if (st === 'skip') skipped++
    else if (st === 'open') planned++
    else if (st === 'tp' || st === 'sl') {
      planned++
      closed++
      if (st === 'tp') wins++
      totalR += a.outcome!.rNet
    }
  }
  return {
    planned, closed, open: planned - closed, wins,
    winPct: closed > 0 ? (100 * wins) / closed : null,
    totalR, avgR: closed > 0 ? totalR / closed : null, skipped,
  }
}
