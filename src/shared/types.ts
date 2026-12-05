export type Tf = '1m' | '5m' | '15m' | '1h' | '4h' | '6h' | '1d' | '1w' | '1M'
export interface Candle { ts: number; o: number; h: number; l: number; c: number; volCoin: number; volQuote: number; takerBuyCoin: number | null; takerCoverage: 0 | 1 | null } // ts = açılış, UTC ms
export interface Ohlc { o: number; h: number; l: number; c: number; volCoin: number }
export interface InstrumentInfo { instId: string; ctVal: number; tickSz: number; lotSz: number }
export interface OiSample { symbol: string; ts: number; period: '1m' | '5m' | '1h'; oiCoin: number }
export interface FundingSample { symbol: string; ts: number; kind: 'predicted' | 'settled'; rate: number; premium: number | null; intervalH: number; fundingTime: number }
export interface TradeTick { symbol: string; ts: number; side: 'buy' | 'sell'; qtyCoin: number; price: number }
export interface Ticker { symbol: string; last: number; open24h: number; ts: number }
export interface Liquidation { venue: 'okx' | 'bybit'; symbol: string; ts: number; receivedAt: number; liqSide: 'long' | 'short'; qtyCoin: number; price: number; notionalUsd: number; late: boolean }
export type LevelFamily = 'daily' | 'weekly' | 'monthly' | 'npoc' | 'vwap' | 'va' | 'manual'
export type LevelKind = 'PDH' | 'PDL' | 'DO' | 'PWH' | 'PWL' | 'WO' | 'MONH' | 'MONL' | 'PMH' | 'PML' | 'MO' | 'YO' | 'NPOC_D' | 'NPOC_W' | 'NPOC_M' | 'VWAP_D' | 'VWAP_W' | 'VAH' | 'VAL' | 'MANUAL'
  | 'NMH' | 'NML' | 'NYH' | 'NYL' | 'NPOC_Y' | 'VAH_Y' | 'VAL_Y'
export interface Level { id: string; symbol: string; kind: LevelKind; family: LevelFamily; price: number; label: string }
export interface Zone { low: number; high: number; mid: number; score: number; members: Level[] }
export interface LevelsPayload { symbol: string; levels: Level[]; zones: Zone[]; tol: number; price: number | null }
export interface StreamStatus { name: string; connected: boolean; connectedSince: number | null; lastMessageAt: number | null; reconnects: number }
export interface GapRow { stream: string; fromTs: number; toTs: number; reason: string }
