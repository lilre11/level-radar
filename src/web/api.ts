import type { LevelAlert } from '../shared/alerts.ts'
import type { Signal, SignalTf, SignalUpdate, Trigger } from '../shared/signals.ts'
import type { Candle, InstrumentInfo, LevelsPayload, GapRow, LevelFamily, StreamStatus, Tf } from '../shared/types.ts'

export interface SystemStatus {
  streams: StreamStatus[]
  gaps: GapRow[]
  backfill: Array<{ symbol: string; doneMs: number; totalMs: number }>
  missingMinutes7d: Record<string, number>
  dbSizeBytes: number
  licenceNotice: string
  /** 'disabled' | 'unbound' | 'running' | 'error' */
  telegram: string
  /** Kapanmış günlerin 1 sn profil yeniden kurulumu (src/server/levels/profileRebuild.ts ile aynı şekil). */
  profiles1s: { done: number; pending: number; running: boolean; lastError: string | null }
}

/** src/server/signals/stats.ts ile aynı şekil; yüzdeler 0-100. */
export interface StatsTotals {
  n: number
  decided: number
  tp1Pct: number | null
  tp2Pct: number | null
  slPct: number | null
  avgRGross: number | null
  avgRNet: number | null
  ambiguous: number
  timeout: number
  open: number
}
export interface StatsBreakdownRow {
  trigger: Trigger
  tf: SignalTf
  family: LevelFamily
  n: number
  decided: number
  hitRate: number | null
  avgRGross: number | null
  avgRNet: number | null
  lowSample: boolean
  familyCountAvg: number
}
export interface SignalStats { totals: StatsTotals; breakdown: StatsBreakdownRow[] }

/** src/server/signals/settings.ts PositionSettings: balance null = boş; riskPct ve feePct yüzde. */
export interface PositionSettings { balance: number | null; riskPct: number; feePct: number }

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init)
  if (!res.ok) {
    let message = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as { error?: unknown }
      if (typeof body.error === 'string' && body.error) message = body.error
    } catch { /* gövde JSON değil */ }
    throw new Error(message)
  }
  return (res.status === 204 ? undefined : await res.json()) as T
}

// Sunucu, değiştiren isteklerde (DELETE dahil) application/json içerik türü ister.
const JSON_HEADERS = { 'Content-Type': 'application/json' }

export const getInstruments = () => request<InstrumentInfo[]>('/api/instruments')

/** `end` (UTC ms) verilirse yalnızca o andan önceki mumlarla biten son `limit` çubuk; yoksa en son çubuklar. */
export const getCandles = (symbol: string, tf: Tf, limit: number, end?: number) => {
  const q = new URLSearchParams({ symbol, tf, limit: String(limit) })
  if (end !== undefined) q.set('end', String(end))
  return request<Candle[]>(`/api/candles?${q}`)
}

export const getLevels = (symbol: string) =>
  request<LevelsPayload>(`/api/levels?${new URLSearchParams({ symbol })}`)

export const addManualLevel = (symbol: string, price: number, label: string) =>
  request<{ id: number }>('/api/levels/manual', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ symbol, price, label }),
  })

export const deleteManualLevel = (id: number) =>
  request<void>(`/api/levels/manual/${id}`, { method: 'DELETE', headers: JSON_HEADERS })

export const getSystem = () => request<SystemStatus>('/api/system')

export const getSignals = (query: URLSearchParams, limit: number, beforeId?: number) => {
  const q = new URLSearchParams(query)
  q.set('limit', String(limit))
  if (beforeId !== undefined) q.set('beforeId', String(beforeId))
  return request<Signal[]>(`/api/signals?${q}`)
}

/** Seviye dokunma alarmları, en yeni başta; `query` alertQuery çıktısıdır. */
export const getAlerts = (query: URLSearchParams) => request<LevelAlert[]>(`/api/alerts?${query}`)

export const getSignal = (id: number) => request<{ signal: Signal; updates: SignalUpdate[] }>(`/api/signals/${id}`)

/** Girdim / Geçtim işareti; null = işareti kaldır. Güncellenmiş sinyali döner. */
export const setSignalAction = (id: number, action: 'taken' | 'skipped' | null) =>
  request<Signal>(`/api/signals/${id}/action`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ action }) })

export const getSignalStats = (query: URLSearchParams) => request<SignalStats>(`/api/signals/stats?${query}`)

export const getSignalSettings = () => request<{ paramVersion: number }>('/api/settings/signal')

export const getPositionSettings = () => request<PositionSettings>('/api/settings/position')

export const putPositionSettings = (p: PositionSettings) =>
  request<PositionSettings>('/api/settings/position', { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(p) })
