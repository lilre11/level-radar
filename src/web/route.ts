export const SYMBOLS = ['BTC', 'ETH'] as const
export type Sym = (typeof SYMBOLS)[number]
export type TabId = 'panel' | 'alerts' | 'signals' | 'system'
const TABS: readonly TabId[] = ['panel', 'alerts', 'signals', 'system']
export interface Route {
  sym: Sym
  tab: TabId
  /** Selected signal id (`?sig=`): the Signals drawer and the Panel lines follow it. */
  sig: number | null
}

export const instId = (s: Sym) => `${s}-USDT-SWAP`

/** `?s=ETH&t=system&sig=12` -> route; invalid/missing values fall back to BTC / panel / no selection. */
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
