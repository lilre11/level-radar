import type { Candle } from '../../../shared/types.ts'
import { parseCandleRow } from './normalize.ts'
import type { OkxRest } from './rest.ts'

/**
 * [fromTs, toTs) aralığının onaylı 1 sn mumları (eskiden yeniye); `after` sayfalaması, tek istekte en çok 300.
 * `onPage` her sayfadan sonra çağrılır; fırlatırsa alma orada kesilir.
 */
export async function fetchSeconds(
  rest: OkxRest, instId: string, fromTs: number, toTs: number, onPage?: (cursor: number) => void,
): Promise<Candle[]> {
  const out: Candle[] = []
  let cursor = toTs
  while (cursor > fromTs) {
    const rows = await rest.get<string[]>('/api/v5/market/history-candles', { instId, bar: '1s', limit: 300, after: cursor })
    if (rows.length === 0) break
    const parsed = rows.map(parseCandleRow)
    const oldest = Math.min(...parsed.map(p => p.candle.ts))
    if (oldest >= cursor) break // imleç ilerlemedi
    for (const p of parsed) if (p.confirm && p.candle.ts >= fromTs && p.candle.ts < toTs) out.push(p.candle)
    cursor = oldest
    onPage?.(cursor)
  }
  return out.sort((a, b) => a.ts - b.ts)
}
