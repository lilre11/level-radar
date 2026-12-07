import type { Level } from './types.ts'

// Seviye dokunma alarmı: fiyat bir bölgeye dokunduğunda üretilir. İşlem planı (giriş/stop/TP) yoktur.
export type TouchSide = 'from_below' | 'from_above' // dokunmadan önceki fiyat bölgenin altında mı üstünde mi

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
}
