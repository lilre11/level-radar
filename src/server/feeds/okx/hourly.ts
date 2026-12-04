import type { DatabaseSync } from 'node:sqlite'
import type { Candle } from '../../../shared/types.ts'
import { DAY, HOUR, tfStart } from '../../../shared/time.ts'
import { fillHourlyGaps, newestCandle1hTs, oldestCandle1hTs, upsertCandles1h } from '../../db/candles1h.ts'
import { kvGet, kvSet } from '../../db/kv.ts'
import { DEEP_START, deepReadyKey } from '../../levels/deep.ts'
import { pageHistoryCandles } from './backfill.ts'
import type { PageResult } from './backfill.ts'
import type { OkxRest } from './rest.ts'

/** Boş sayfayla biten geri adım, en eski mum DEEP_START + bu süreden eskiyse hazır sayılır (gerçek listeleme saati ~21 sa). */
const EMPTY_PAGE_TOLERANCE = 7 * DAY

const iso = (ts: number) => new Date(ts).toISOString()
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * Sembolün 1H deposunu eşitler: önce yeni kapanan saatler (ileri), hazır bayrağı yoksa DEEP_START'a geri doldurma,
 * sonra boşluk doldurma. Bayrak yalnızca geri adım gerçekten DEEP_START'a (ya da OKX'in geçmişinin başına: boş sayfa ve en eski mum DEEP_START'tan en çok 7 gün sonra)
 * ulaştıysa ve boşluklar doldurulduktan sonra konur; kısmi veri bayrak koymaz. İleri adımın hatası loglanır ve geri adım
 * aynı turda sürer; geri adım hata fırlatırsa yazılanlar kalır.
 */
export async function syncHourly(
  rest: OkxRest, db: DatabaseSync, instId: string, now: number, shouldStop?: () => boolean,
): Promise<{ added: number; complete: boolean }> {
  const readyKey = deepReadyKey(instId)
  const hourStart = tfStart(now, '1h') // oluşan saat dışarıda: yalnızca kapanmış saatler
  let added = 0

  // 1. İleri: yeni kapanan saatler. Bellekte toplanır, yalnızca aralığa tam ulaşılınca yazılır (ara boşluk oluşmaz).
  const newest = newestCandle1hTs(db, instId)
  if (newest !== null && newest + HOUR < hourStart) {
    const pages: Candle[] = []
    let end: PageResult | null = null
    try {
      end = await pageHistoryCandles(rest, instId, '1H', 300, newest + HOUR, hourStart, c => { pages.push(...c) }, { shouldStop })
    } catch (err) {
      if (shouldStop?.()) return { added, complete: false }
      console.warn(`[derin] ${instId} 1H ileri eşitleme başarısız, sonraki turda yeniden denenecek: ${errText(err)}`)
    }
    if (end === 'stopped') return { added, complete: false } // DB kapanmış olabilir: dokunulmaz
    if (end === 'reachedFrom' && pages.length > 0) {
      upsertCandles1h(db, instId, pages)
      added += pages.length
    }
    if (end === 'emptyPage' || end === 'stalled') {
      console.warn(`[derin] ${instId} 1H ileri eşitleme ${end} ile bitti (${iso(newest + HOUR)} → ${iso(hourStart)}); sonraki turda yeniden denenecek`)
    }
  }

  // 2. Geri: hazır bayrağı yoksa en eski kayıttan DEEP_START'a, sayfa sayfa yazılır.
  const wasReady = kvGet<boolean>(db, readyKey) === true
  let reachedStart = wasReady
  if (!reachedStart) {
    const oldest = oldestCandle1hTs(db, instId)
    console.log(`[derin] ${instId} 1H geçmişi indiriliyor: ${iso(oldest ?? hourStart).slice(0, 10)} → ${iso(DEEP_START).slice(0, 10)}`)
    const end = await pageHistoryCandles(rest, instId, '1H', 300, DEEP_START, oldest ?? hourStart, c => {
      if (c.length === 0) return
      upsertCandles1h(db, instId, c)
      added += c.length
    }, { shouldStop })
    if (end === 'stopped') return { added, complete: false }
    // Boş sayfa yalnızca geçmişin gerçekten başıysa (en eski mum DEEP_START'ın ilk günlerinde) hazır sayılır;
    // geçici boş yanıt kısmi depoyu sonsuza dek dondurmasın: sonraki tur geri adımı yeniden dener.
    const oldestNow = oldestCandle1hTs(db, instId)
    const listedEarly = oldestNow !== null && oldestNow < DEEP_START + EMPTY_PAGE_TOLERANCE
    reachedStart = end === 'reachedFrom' || (end === 'emptyPage' && listedEarly)
    if (end === 'emptyPage' && !listedEarly) {
      const from = oldestNow === null ? 'depo boş' : `en eski mum ${iso(oldestNow)}`
      console.warn(`[derin] ${instId} 1H geçmişi boş sayfayla bitti ama ${from}; hazır işaretlenmedi, sonraki turda yeniden denenecek`)
    }
    if (end === 'stalled') console.warn(`[derin] ${instId} 1H geri doldurma takıldı (imleç ilerlemedi); sonraki turda yeniden denenecek`)
  }

  // 3. Boşluklar (deponun tamamı), 4. bayrak ancak bundan sonra.
  fillHourlyGaps(db, instId)
  if (reachedStart) kvSet(db, readyKey, true)
  if (reachedStart && !wasReady) {
    const n = (db.prepare('SELECT COUNT(*) AS n FROM candles_1h WHERE symbol = ?').get(instId) as { n: number }).n
    console.log(`[derin] ${instId} 1H geçmişi tamamlandı (${n} mum); derin seviyeler hazır`)
  }
  return { added, complete: reachedStart }
}
