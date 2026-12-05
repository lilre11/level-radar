import type { Reason, Signal, SignalState, SignalTf, SignalUpdate, Trigger } from '../shared/signals.ts'
import type { LevelFamily } from '../shared/types.ts'
import { HOUR } from '../shared/time.ts'
import type { StatsBreakdownRow, StatsTotals } from './api.ts'
import { FAMILIES } from './chart/colors.ts'

const MINUS = '−'

export const STATE_LABEL: Record<SignalState, string> = {
  open: 'Açık', tp1: 'TP1', tp2: 'TP2', be: 'Başa baş', sl: 'Stop', timeout: 'Zaman aşımı', ambiguous: 'Belirsiz',
}
export const TRIGGER_LABEL: Record<Trigger, string> = {
  reaction: 'Seviye tepkisi', crt: 'CRT süpürmesi', breakout: 'Kırılım kabulü',
}
/** Gönderilmeme gerekçeleri (kısa; liste satırında). */
export const REASON_LABEL: Record<Reason, string> = {
  filtered: 'TP1 < 1,5R', low_score: 'düşük puan', conflict: 'zıt yön çakışması', dedup: 'tekrar (4 sa)',
  sl_too_wide: 'SL > %3', no_target: 'hedef yok', data_gap: 'veri boşluğu',
}

/** Gönderilmeme gerekçeleri (çekmecede uzun biçim). */
export const REASON_LONG: Record<Reason, string> = {
  filtered: 'TP1 brüt R değeri 1,5’in altında',
  low_score: 'Güven puanı eşiğin (50) altında',
  conflict: 'Aynı kapanışta zıt yönde aday vardı; ikisi de gönderilmedi',
  dedup: 'Son 4 saatte ortak seviyeli, aynı yönde gönderilmiş sinyal vardı',
  sl_too_wide: 'Stop mesafesi %3’ten büyük',
  no_target: 'Sinyal yönünde hedef bölge yok',
  data_gap: 'Tetik anında veri boşluğu vardı',
}

/** Fiyatın giriş/SL'ye göre R çarpanı (SL = −1, giriş = 0). */
export function priceToR(s: Pick<Signal, 'direction' | 'entry' | 'sl'>, price: number): number {
  return s.direction === 'long' ? (price - s.entry) / (s.entry - s.sl) : (s.entry - price) / (s.sl - s.entry)
}

const SCORE_LABEL: Record<string, string> = {
  families: 'Bölgedeki ek aile',
  htf: 'Haftalık veya aylık/yıllık aile',
  tf4h: 'Tetik zaman dilimi 4h',
  liq: 'Süpürülen tarafta likidasyon ≥ 1 M$ (60 dk)',
  funding: 'Funding kalabalık aleyhine aşırı',
  volume: 'Tetik mumunda hacim ≥ 2 × ort.',
  taker: 'Alıcı payı yönle uyumlu (≥ %55)',
  macro: '±30 dk makro olay',
}

/** Puan bileşeni etiketi (spec §10.5); bilinmeyen anahtar olduğu gibi döner. */
export function scorePartLabel(key: string, trigger: Trigger): string {
  if (key === 'trigger') return `Tetik: ${TRIGGER_LABEL[trigger]}`
  if (key === 'oi') return trigger === 'breakout' ? 'OI artışı ≥ %0,5 (30 dk)' : 'OI düşüşü ≥ %0,5 (30 dk)'
  return SCORE_LABEL[key] ?? key
}

/** '+25' / '0' / '−15' */
export function formatPoints(n: number): string {
  return n > 0 ? `+${n}` : n < 0 ? `${MINUS}${-n}` : '0'
}

export const stateLabel = (s: SignalState): string => STATE_LABEL[s]
export const triggerLabel = (t: Trigger): string => TRIGGER_LABEL[t]
export const reasonLabel = (r: Reason): string => REASON_LABEL[r]
/** 'BTC-USDT-SWAP' → 'BTC' */
export const symbolShort = (instId: string): string => instId.split('-')[0] ?? instId

/** '+1,80R' / '−1,00R' / '0,00R' (sıfıra yuvarlanan işaretsiz); null → '—'. */
export function formatR(x: number | null, digits = 2): string {
  if (x === null) return '—'
  const body = Math.abs(x).toFixed(digits)
  if (Number(body) === 0) return `${body.replace('.', ',')}R`
  return `${x < 0 ? MINUS : '+'}${body.replace('.', ',')}R`
}

/** API yüzdeleri zaten 0–100: '%11,1'; null → '—'. */
export function formatPercent(x: number | null, digits = 1): string {
  return x === null ? '—' : `%${x.toFixed(digits).replace('.', ',')}`
}

/** R değerinin renk sınıfı (formatR'nin sıfıra yuvarladığı değerler nötr). */
export function rClass(x: number | null, digits = 2): 'pos' | 'neg' | 'zero' | '' {
  if (x === null) return ''
  if (Number(Math.abs(x).toFixed(digits)) === 0) return 'zero'
  return x > 0 ? 'pos' : 'neg'
}

/** Türkçe girdi: '0,05', '5.000', '1.234,5'. Boş ya da geçersizse null. */
export function parseDecimal(text: string): number | null {
  const t = text.replace(/\s/g, '')
  if (!t) return null
  let norm: string
  if (t.includes(',')) {
    if (t.split(',').length > 2) return null
    norm = t.replace(/\./g, '').replace(',', '.')
  } else if (/^[1-9]\d{0,2}(\.\d{3})+$/.test(t)) {
    norm = t.replace(/\./g, '')
  } else {
    norm = t
  }
  return /^\d+(\.\d+)?$/.test(norm) ? Number(norm) : null
}

/** Aile sayısı ortalaması: '3,1'. */
export const formatDecimalOne = (x: number): string => x.toFixed(1).replace('.', ',')

const decimalFmt = new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 8 })
export const formatDecimal = (x: number): string => decimalFmt.format(x)

/** Wilson %95 aralığı (yüzde olarak [alt, üst]); n = 0 ise null. */
export function wilson(k: number, n: number, z = 1.96): [number, number] | null {
  if (n === 0) return null
  const p = k / n
  const d = 1 + (z * z) / n
  const c = p + (z * z) / (2 * n)
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  return [(100 * (c - m)) / d, (100 * (c + m)) / d]
}

/** '%0–79' */
export function formatCi(k: number, n: number): string | null {
  const w = wilson(k, n)
  return w ? `%${Math.max(0, Math.round(w[0]))}–${Math.round(w[1])}` : null
}

/** API yalnızca oran verir; sayı = oran × payda (yuvarlanınca tam). */
export const hitCount = (pct: number | null, of: number): number => (pct === null ? 0 : Math.round((pct * of) / 100))

/** Bölge etiketleri: üye kimlikleri sinyal anı anlık görüntüsünden etiket + aileye çevrilir. */
export function zoneTags(s: Signal): Array<{ label: string; family: LevelFamily }> {
  const byId = new Map(s.levelsSnapshot.map(l => [l.id, l]))
  return s.zoneMembers.flatMap(id => {
    const l = byId.get(id)
    return l ? [{ label: l.label, family: l.family }] : []
  })
}

const TF_ORDER: readonly SignalTf[] = ['1m', '5m', '15m', '1h', '4h']
const FAMILY_ORDER: readonly LevelFamily[] = FAMILIES.map(f => f.id)

/** Dağılım tablosu: zaman dilimi, tetik (alfabetik), aile (taslak sırası). */
export function orderBreakdown<T extends Pick<StatsBreakdownRow, 'trigger' | 'tf' | 'family'>>(rows: T[]): T[] {
  return [...rows].sort((a, b) =>
    TF_ORDER.indexOf(a.tf) - TF_ORDER.indexOf(b.tf)
    || (a.trigger < b.trigger ? -1 : a.trigger > b.trigger ? 1 : 0)
    || FAMILY_ORDER.indexOf(a.family) - FAMILY_ORDER.indexOf(b.family))
}

export type DistKey = 'sl' | 'tp1be' | 'tp2' | 'timeout' | 'ambiguous' | 'open'

/**
 * Sonuç çubuğu segmentleri. API toplamları durum başına sayı vermez: SL ve TP2 yüzdelerinden sayılar türetilir,
 * karar verilmişlerden kalan TP1 / başa baş tek segmentte toplanır.
 */
export function distSegments(t: StatsTotals): Array<{ key: DistKey; count: number }> {
  const sl = hitCount(t.slPct, t.decided)
  const tp2 = hitCount(t.tp2Pct, t.decided)
  const segs: Array<{ key: DistKey; count: number }> = [
    { key: 'sl', count: sl },
    { key: 'tp1be', count: Math.max(0, t.decided - sl - tp2) },
    { key: 'tp2', count: tp2 },
    { key: 'timeout', count: t.timeout },
    { key: 'ambiguous', count: t.ambiguous },
    { key: 'open', count: t.open },
  ]
  return segs.filter(s => s.count > 0)
}

export interface SignalFilter {
  /** Girdiklerim = userAction 'taken'. */
  scope: 'all' | 'mine'
  showUnsent: boolean
  /** null = tüm sürümler. */
  version: number | null
  /** instId ('' = hepsi). */
  symbol: string
  trigger: '' | Trigger
  tf: '' | SignalTf
  /** Aile ve durum sunucuda süzülmez: yüklenen satırlarda istemci süzer. */
  family: '' | LevelFamily
  state: '' | SignalState
  /** [from, to) ms (UTC). */
  from: number | null
  to: number | null
}

export const DEFAULT_FILTER: SignalFilter = {
  scope: 'all', showUnsent: false, version: null, symbol: '', trigger: '', tf: '', family: '', state: '', from: null, to: null,
}

/**
 * /api/signals sorgusu. statsOnly: /api/signals/stats yalnızca scope, sürüm ve sent kabul eder;
 * istatistik hiçbir zaman gönderilmeyen adayları saymaz.
 */
export function signalQuery(f: SignalFilter, statsOnly = false): URLSearchParams {
  const q = new URLSearchParams()
  q.set('sent', statsOnly || !f.showUnsent ? 'sent' : 'all')
  if (f.scope === 'mine') q.set('taken', 'taken')
  if (f.version !== null) q.set('version', String(f.version))
  if (statsOnly) return q
  if (f.symbol) q.set('symbol', f.symbol)
  if (f.trigger) q.set('trigger', f.trigger)
  if (f.tf) q.set('tf', f.tf)
  if (f.from !== null) q.set('from', String(f.from))
  if (f.to !== null) q.set('to', String(f.to))
  return q
}

/** Sunucunun uyguladığı süzgeçlerin istemci karşılığı (SSE olaylarını listeye uygulamak için). */
export function matchesServerFilter(s: Signal, f: SignalFilter): boolean {
  return (f.showUnsent || s.sent)
    && (f.scope === 'all' || s.userAction === 'taken')
    && (f.version === null || s.paramVersion === f.version)
    && (!f.symbol || s.symbol === f.symbol)
    && (!f.trigger || s.trigger === f.trigger)
    && (!f.tf || s.tf === f.tf)
    && (f.from === null || s.ts >= f.from)
    && (f.to === null || s.ts < f.to)
}

export function matchesClientFilter(s: Signal, f: SignalFilter): boolean {
  return (!f.family || s.families.includes(f.family)) && (!f.state || s.state === f.state)
}

export type SignalEvent =
  | { kind: 'new'; signal: Signal }
  | { kind: 'update'; signal: Signal; update: SignalUpdate }

/**
 * SSE olayını id'ye göre azalan listeye uygular: uyan satır yerinde değişir ya da sıralı girer, uymayan çıkar.
 * Sayfalama sürüyorsa (hasMore) yüklü pencerenin altına düşecek yeni satır eklenmez: sonraki sayfa onu getirir.
 */
export function applySignalEvent(rows: Signal[], ev: SignalEvent, f: SignalFilter, hasMore: boolean): Signal[] {
  const s = ev.signal
  const without = rows.filter(r => r.id !== s.id)
  const had = without.length !== rows.length
  if (!matchesServerFilter(s, f)) return had ? without : rows
  const last = rows[rows.length - 1]
  if (!had && hasMore && last && s.id < last.id) return rows
  const at = without.findIndex(r => r.id < s.id)
  return at < 0 ? [...without, s] : [...without.slice(0, at), s, ...without.slice(at)]
}

/**
 * 'YYYY-MM-DD' (Türkiye günü) → UTC ms; endOfDay ise ertesi gün 00:00 TSİ (dışlayıcı üst sınır). Geçersizse null.
 * Yıl yazılırken tarayıcı '0002-12-04' gibi ara değerler yollar: 1970 öncesi geçersiz sayılır (sunucu negatif ts'i reddeder).
 */
export function dateToTs(value: string, endOfDay: boolean): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) return null
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const midnight = Date.UTC(y, mo - 1, d)
  const back = new Date(midnight)
  if (y < 1970 || back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null
  return midnight - 3 * HOUR + (endOfDay ? 24 * HOUR : 0)
}
