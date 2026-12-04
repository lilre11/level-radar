import { formatTR } from '../shared/format.ts'

const STREAM_LABELS: Record<string, string> = {
  'okx:public': 'OKX · genel',
  'okx:business': 'OKX · mum',
  'okx:liquidations': 'OKX · likidasyon',
  'okx:funding-predicted': 'OKX · tahmini funding',
  'okx:oi-1m': 'OKX · OI (1 dk)',
  'okx:trades-taker': 'OKX · alıcı hacmi',
}

const REASON_LABELS: Record<string, string> = {
  offline: 'Bilgisayar kapalı / uykudaydı',
  outage: 'OKX bağlantısı kesildi',
}

export const streamLabel = (name: string): string => STREAM_LABELS[name] ?? name
export const gapReasonLabel = (reason: string): string => REASON_LABELS[reason] ?? reason

interface TelegramLabel { text: string; cls: 'ok' | 'warn' | 'bad' }
const TELEGRAM_LABELS: Record<string, TelegramLabel> = {
  disabled: { text: 'Kapalı — token yok', cls: 'warn' },
  unbound: { text: 'Sohbet bağlı değil', cls: 'warn' },
  running: { text: 'Çalışıyor', cls: 'ok' },
  error: { text: 'Hata', cls: 'bad' },
}

/** Sunucunun Telegram durumu ('disabled' | 'unbound' | 'running' | 'error') için Sistem sayfası etiketi. */
export const telegramStatusLabel = (status: string): TelegramLabel => TELEGRAM_LABELS[status] ?? { text: status, cls: 'warn' }

/** "1 sn profil" satırı: hata > sürüyor > tamam > bekliyor. `cls` dd'ye eklenecek sınıf. */
export function profiles1sLabel(p: { done: number; pending: number; running: boolean; lastError: string | null }): { text: string; cls: string } {
  if (p.lastError !== null) return { text: `hata: ${p.lastError}`, cls: 'warn-text' }
  if (p.running) return { text: `${p.done}/${p.done + p.pending} gün · sürüyor`, cls: '' }
  if (p.pending === 0) return { text: 'tamam', cls: 'ok-text' }
  return { text: `${p.pending} gün bekliyor`, cls: '' }
}

/** '18 sn' · '1 dk 25 sn' · '42 dk' · '1 sa 5 dk' · '2 sa'. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s >= 3600) {
    const m = Math.floor((s % 3600) / 60)
    return m ? `${Math.floor(s / 3600)} sa ${m} dk` : `${Math.floor(s / 3600)} sa`
  }
  if (s >= 60) return s % 60 ? `${Math.floor(s / 60)} dk ${s % 60} sn` : `${s / 60} dk`
  return `${s} sn`
}

/** Ondalık virgül; birimler 1000 tabanlı (taslaktaki '145,2 MB'). */
export function formatBytes(n: number): string {
  const units: Array<[number, string]> = [[1e9, 'GB'], [1e6, 'MB'], [1e3, 'KB']]
  for (const [size, unit] of units) {
    if (n >= size) return `${(n / size).toFixed(1).replace('.', ',')} ${unit}`
  }
  return `${n} B`
}

/** Binlik ayırıcı nokta. */
export const formatInt = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')

/** '3 sn önce'; zaman damgası yoksa '—'. */
export function agoLabel(nowMs: number, ts: number | null): string {
  if (ts === null) return '—'
  const s = Math.max(0, Math.floor((nowMs - ts) / 1000))
  if (s < 60) return `${s} sn önce`
  if (s < 3600) return `${Math.floor(s / 60)} dk önce`
  return `${Math.floor(s / 3600)} sa önce`
}

/** 'dd.MM HH:mm – HH:mm' (TSİ); bitiş başka güne düşerse 'dd.MM HH:mm' ile tam yazılır. */
export function formatGapRange(fromTs: number, toTs: number): string {
  const a = formatTR(fromTs)
  const b = formatTR(toTs)
  return `${a} – ${a.slice(0, 5) === b.slice(0, 5) ? b.slice(6) : b}`
}
