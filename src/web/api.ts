import type { Candle, InstrumentInfo, LevelsPayload, GapRow, StreamStatus, Tf } from '../shared/types.ts'

export interface SystemStatus {
  streams: StreamStatus[]
  gaps: GapRow[]
  backfill: Array<{ symbol: string; doneMs: number; totalMs: number }>
  missingMinutes7d: Record<string, number>
  dbSizeBytes: number
  licenceNotice: string
}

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

export const getCandles = (symbol: string, tf: Tf, limit: number) =>
  request<Candle[]>(`/api/candles?${new URLSearchParams({ symbol, tf, limit: String(limit) })}`)

export const getLevels = (symbol: string) =>
  request<LevelsPayload>(`/api/levels?${new URLSearchParams({ symbol })}`)

export const addManualLevel = (symbol: string, price: number, label: string) =>
  request<{ id: number }>('/api/levels/manual', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ symbol, price, label }),
  })

export const deleteManualLevel = (id: number) =>
  request<void>(`/api/levels/manual/${id}`, { method: 'DELETE', headers: JSON_HEADERS })

export const getSystem = () => request<SystemStatus>('/api/system')
