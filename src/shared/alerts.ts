import type { Level } from './types.ts'

// Seviye dokunma alarmı: fiyat bir bölgeye dokunduğunda üretilir. Her alarma sabit bir işlem planı (ya da işlem yok nedeni)
// yazılır; kurallar docs/alarm-ileri-test.md'de sabittir.
export type TouchSide = 'from_below' | 'from_above' // dokunmadan önceki fiyat bölgenin altında mı üstünde mi

export type PlanDir = 'long' | 'short'
/** İşlem yok nedeni: yön tarafında VWAP-dışı bölge yok / TP girişin yanlış tarafında / ücret R'si sınırı aştı. */
export type PlanSkip = 'no_key_level' | 'tp_behind_entry' | 'fee_over_cap'

/** Sabit işlem planı. `skip === null` → açık plan (tp/sl var); aksi hâlde işlem yok. feeR: ücret R'si (hesaplanamadıysa null). */
export type AlertPlan =
  | { dir: PlanDir; entry: number; tp: number; sl: number; feeR: number; skip: null }
  | { dir: PlanDir; entry: number; skip: PlanSkip; feeR: number | null }

/** Sonuçlanan plan: ts = sonucu veren 1m mumun açılışı; rNet = brüt R − ücret R. */
export interface AlertOutcome { result: 'tp' | 'sl'; ts: number; rNet: number }

export interface LevelAlert {
  id: number
  ts: number // dokunan 1m mumun açılışı, UTC ms
  symbol: string
  side: TouchSide
  price: number // dokunma anındaki fiyat (bölgeye en yakın uç: alttan high, üstten low)
  zoneLow: number
  zoneHigh: number
  members: Level[] // bölgedeki seviyeler (dokunma anındaki anlık görüntü)
  nextAbove: number | null // üstteki bir sonraki bölgenin orta fiyatı
  nextBelow: number | null // alttaki bir sonraki bölgenin orta fiyatı
  sent: boolean // Telegram'a gönderildi mi
  touchNo: number // aynı bölgeye son 24 saatteki dokunuş sırası (yön fark etmez; ilk dokunuş = 1)
  retest: boolean // önceki dokunuş zıt yöndeyse true: kırılımdan sonra geri test
  // Aşağıdakiler eski satırlarda null (plan yok); tür isteğe bağlıdır ama depo her zaman null ya da değer döndürür.
  plan?: AlertPlan | null
  outcome?: AlertOutcome | null // planın sonucu; açıkken ya da plan yokken null
  telegramMsgId?: number | null // alarm mesajının Telegram kimliği (gönderilmediyse null)
}
