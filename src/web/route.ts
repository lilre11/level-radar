export const SYMBOLS = ['BTC', 'ETH'] as const
export type Sym = (typeof SYMBOLS)[number]
export type TabId = 'panel' | 'sinyaller' | 'sistem'
const TABS: readonly TabId[] = ['panel', 'sinyaller', 'sistem']
export interface Route { sym: Sym; tab: TabId }

export const instId = (s: Sym) => `${s}-USDT-SWAP`

/** `?s=ETH&t=sistem` -> rota; geçersiz/eksik değerler BTC / panel olur. */
export function parseRoute(search: string): Route {
  const q = new URLSearchParams(search)
  const s = q.get('s')
  return { sym: SYMBOLS.find(x => x === s) ?? 'BTC', tab: TABS.find(x => x === q.get('t')) ?? 'panel' }
}
