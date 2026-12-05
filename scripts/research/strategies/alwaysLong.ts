// Örnek: her zaman tam uzun (boru hattını uçtan uca kanıtlamak için). Varyant = sembol.
import type { Panel } from '../data.ts'
import type { Params, Strategy } from '../strategy.ts'

const SYMBOLS = ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']

export const alwaysLong: Strategy = {
  name: 'always-long',
  tf: '1h',
  symbols: SYMBOLS,
  warmupDays: 0,
  variants: () => SYMBOLS.map((s) => ({ id: `sym=${s.split('-')[0]}`, params: { symbol: s } })),
  positions(panel: Panel, params: Params): Record<string, number[]> {
    const out: Record<string, number[]> = {}
    for (const s of panel.symbols) out[s] = panel.c[s].map((c) => (s === params.symbol && Number.isFinite(c) ? 1 : 0))
    return out
  },
}
