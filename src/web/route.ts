export const SYMBOLS = ['BTC', 'ETH'] as const
export type Sym = (typeof SYMBOLS)[number]
export type TabId = 'panel' | 'alarmlar' | 'sinyaller' | 'sistem'
const TABS: readonly TabId[] = ['panel', 'alarmlar', 'sinyaller', 'sistem']
export interface Route {
  sym: Sym
  tab: TabId
  /** Seçili sinyal kimliği (`?sig=`): Sinyaller çekmecesi ve Panel çizgileri bunu izler. */
  sig: number | null
}

export const instId = (s: Sym) => `${s}-USDT-SWAP`

/** `?s=ETH&t=sistem&sig=12` -> rota; geçersiz/eksik değerler BTC / panel / seçimsiz olur. */
export function parseRoute(search: string): Route {
  const q = new URLSearchParams(search)
  const s = q.get('s')
  const sig = q.get('sig')
  return {
    sym: SYMBOLS.find(x => x === s) ?? 'BTC',
    tab: TABS.find(x => x === q.get('t')) ?? 'panel',
    sig: sig !== null && /^[1-9]\d{0,14}$/.test(sig) ? Number(sig) : null,
  }
}
