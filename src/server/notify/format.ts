import type { InstrumentInfo } from '../../shared/types.ts'
import type { Signal, SignalState, SignalUpdate, Trigger } from '../../shared/signals.ts'
import type { AlertPlan, LevelAlert, PlanSkip } from '../../shared/alerts.ts'
import { formatPct, formatPrice, formatTR } from '../../shared/format.ts'
import { positionSize, rMultiple } from '../signals/plan.ts'
import type { PositionSettings } from '../signals/settings.ts'

const MAX_LEN = 4096

const TRIGGER_TEXT: Record<Trigger, string> = { reaction: 'Seviye tepkisi', crt: 'CRT süpürme', breakout: 'Kırılım' }
// Destek satırı yalnızca kanıt bileşenlerini gösterir (tetik/aile/HTF/TF zaten mesajda); değerler saklanmaz, puan yazılır.
const SUPPORT_TEXT: Array<[key: string, text: string]> = [
  ['liq', 'Likidasyon'], ['oi', 'OI'], ['funding', 'Funding'], ['volume', 'Hacim'], ['taker', 'Taker'],
]

/** Telegram HTML: & önce kaçışlanır. */
export function escapeHtml(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** Yarım kalan varlık (&am) ve yarım vekil çifti bırakmadan 4096'ya kırpar. */
function fit(text: string): string {
  if (text.length <= MAX_LEN) return text
  return text.slice(0, MAX_LEN - 1).replace(/(&[a-z]*|[\uD800-\uDBFF])$/, '') + '…'
}

const shortSymbol = (symbol: string): string => symbol.split('-')[0] ?? symbol

/** Ondalık virgül, binlik nokta, sondaki sıfırlar atılır. */
function num(x: number, maxDecimals: number): string {
  const s = formatPrice(Number(x.toFixed(maxDecimals)), 10 ** -maxDecimals)
  return s.includes(',') ? s.replace(/,?0+$/, '') : s
}

const rText = (r: number): string => r.toFixed(1).replace('.', ',')
const signedR = (r: number): string => {
  const body = Math.abs(r).toFixed(1).replace('.', ',')
  return `${r < 0 && body !== '0,0' ? '−' : '+'}${body}R`
}

function triggerLine(s: Signal, tickSz: number): string {
  const head = `Tetik: ${TRIGGER_TEXT[s.trigger]}`
  const members = s.zoneMembers.flatMap(id => s.levelsSnapshot.find(l => l.id === id) ?? [])
  const [first, ...rest] = members
  if (!first) return head
  let line = `${head} — ${escapeHtml(first.label)} ${formatPrice(first.price, tickSz)}`
  if (rest.length > 0) {
    const extra = [rest.map(l => escapeHtml(l.label)).join(', ')]
    if (s.families.length > 1) extra.push(`${s.families.length} aile`)
    line += ` (+ ${extra.join(' · ')})`
  }
  return line
}

function supportLine(s: Signal): string | null {
  const items: string[] = []
  for (const [key, text] of SUPPORT_TEXT) {
    const points = s.scoreParts.find(p => p.key === key)?.points
    if (points !== null && points !== undefined && points > 0) items.push(`${text} +${points}`)
  }
  return items.length > 0 ? `Destek: ${items.join(' · ')}` : null
}

function sizeLine(s: Signal, inst: InstrumentInfo, pos: PositionSettings): string | null {
  const size = positionSize(s.entry, s.sl, inst, pos)
  if (size === null || pos.balance === null) return null
  const riskUsd = pos.balance * pos.riskPct / 100
  const lev = (Math.ceil(size.minLeverage * 10 - 1e-9) / 10).toFixed(1).replace('.', ',')
  return `Boyut: ${num(size.contracts, 4)} kontrat = ${num(size.coin, 4)} ${shortSymbol(s.symbol)} ≈ ${num(size.notional, 0)} $ · risk ${num(riskUsd, 0)} $ · ≥ ${lev}x`
}

/**
 * Spec §12.3 sinyal mesajı. `test: true` (P2-K8): başa "🧪 TEST" satırı, buton yok.
 * `lateMin`: mesaj mum kapanışından geç gidiyorsa başa "⚠️ N dk gecikmeli" satırı.
 */
export function signalMessage(
  s: Signal, o: { inst: InstrumentInfo; pos: PositionSettings; test?: boolean; lateMin?: number },
): { text: string; buttons: Array<{ text: string; data: string }> } {
  const tick = o.inst.tickSz
  const long = s.direction === 'long'
  const tp = (label: string, price: number): string => `${label} ${formatPrice(price, tick)} (${rText(rMultiple(s.direction, s.entry, s.sl, price))}R)`
  const lines = [
    ...(o.lateMin !== undefined ? [`⚠️ ${o.lateMin} dk gecikmeli`] : []),
    ...(o.test ? ['🧪 TEST'] : []),
    `${long ? '🟢 LONG' : '🔴 SHORT'} · ${shortSymbol(s.symbol)} · ${s.tf} · Güven ${s.score}`,
    triggerLine(s, tick),
    `Giriş ${formatPrice(s.entry, tick)} · SL ${formatPrice(s.sl, tick)} (${formatPct((s.sl - s.entry) / s.entry)})`,
    [tp('TP1', s.tp1), ...(s.tp2 === null ? [] : [tp('TP2', s.tp2)])].join(' · '),
  ]
  const support = supportLine(s)
  if (support !== null) lines.push(support)
  const size = sizeLine(s, o.inst, o.pos)
  if (size !== null) lines.push(size)
  const buttons = o.test ? [] : [{ text: '✅ Girdim', data: `t:${s.id}` }, { text: '❌ Geçtim', data: `k:${s.id}` }]
  return { text: fit(lines.join('\n')), buttons }
}

const MAX_ALERT_LABELS = 4

const SKIP_TEXT: Record<PlanSkip, string> = {
  no_key_level: 'yön tarafında VWAP-dışı bölge yok',
  tp_behind_entry: 'hedef girişin yanlış tarafında',
  fee_over_cap: 'ücret R\'si sınırı aşıyor',
}

const feeText = (feeR: number): string => feeR.toFixed(2).replace('.', ',')

/** Plan satırı: açık planda yön, giriş, TP/SL (girişe göre %) ve ücret R'si; işlem yoksa nedeni. */
function planLine(p: AlertPlan, tick: number): string {
  if (p.skip !== null) return `➡️ İşlem yok (${SKIP_TEXT[p.skip]}${p.skip === 'fee_over_cap' && p.feeR !== null ? `: ${feeText(p.feeR)}R` : ''})`
  const pct = (price: number): string => formatPct((price - p.entry) / p.entry)
  return `➡️ ${p.dir === 'long' ? 'Long' : 'Short'} · Giriş ${formatPrice(p.entry, tick)} · TP ${formatPrice(p.tp, tick)} (${pct(p.tp)}) · SL ${formatPrice(p.sl, tick)} (${pct(p.sl)}) · ücret ${feeText(p.feeR)}R`
}

/** Plan sonucu: alarm mesajına sessiz yanıt. Net R iki ondalık. */
export function alertOutcomeMessage(a: LevelAlert): string | null {
  const o = a.outcome
  if (!o) return null
  const body = Math.abs(o.rNet).toFixed(2).replace('.', ',')
  const r = `${o.rNet < 0 && body !== '0,00' ? '−' : '+'}${body}R net`
  return `${o.result === 'tp' ? '🎯 TP geldi' : '🛑 Stop oldu'} · ${r}`
}

/**
 * Seviye dokunma alarmı: hangi bölgeye hangi yönden dokunuldu (kaçıncı dokunuş, retest mi), üyeler, komşu bölgeler.
 * Güven satırı yok; işlem planı sabit kurallıdır ve kenarı kanıtlanmamıştır (docs/alarm-ileri-test.md).
 * `price`: gönderim anındaki son fiyat; verilirse ikinci satırda bölgeye uzaklığıyla gösterilir.
 * `test: true`: başa "🧪 TEST" satırı.
 * Planı olan alarmda başlıktan sonra plan satırı (açık plan ya da işlem yok nedeni); eski satırlarda (plan yok) mesaj aynıdır.
 */
export function alertMessage(a: LevelAlert, o: { inst: InstrumentInfo; test?: boolean; price?: number | null }): string {
  const tick = o.inst.tickSz
  const zone = a.zoneLow === a.zoneHigh
    ? formatPrice(a.zoneLow, tick)
    : `${formatPrice(a.zoneLow, tick)}–${formatPrice(a.zoneHigh, tick)}`
  const labels = a.members.map(m => escapeHtml(m.label))
  const shown = labels.length > MAX_ALERT_LABELS
    ? [...labels.slice(0, MAX_ALERT_LABELS), `+${labels.length - MAX_ALERT_LABELS}`]
    : labels
  const neighbours = [
    a.nextAbove === null ? null : `Üstte: ${formatPrice(a.nextAbove, tick)}`,
    a.nextBelow === null ? null : `Altta: ${formatPrice(a.nextBelow, tick)}`,
  ].filter(x => x !== null)
  const head = `🔔 ${shortSymbol(a.symbol)} ${zone} ${a.zoneLow === a.zoneHigh ? 'seviyesine' : 'bölgesine'} ${a.side === 'from_below' ? 'aşağıdan' : 'yukarıdan'} dokundu (${shown.join(', ')}) — ${a.touchNo}. dokunma${a.retest ? ', retest' : ''}`
  const lines = [...(o.test ? ['🧪 TEST'] : []), neighbours.length > 0 ? `${head}. ${neighbours.join(' · ')}` : head]
  if (a.plan) lines.push(planLine(a.plan, tick))
  if (o.price != null) lines.push(`💲 Şu an: ${formatPrice(o.price, tick)} · ${priceVsZone(o.price, a.zoneLow, a.zoneHigh, tick)}`)
  return fit(lines.join('\n'))
}

/** Fiyatın bölgeye göre konumu: 'bölgenin 108,0 altında (%0,23)', tek seviyede 'seviyenin …'; içindeyse 'bölgenin içinde' / 'tam seviyede'. */
function priceVsZone(price: number, low: number, high: number, tick: number): string {
  const noun = low === high ? 'seviyenin' : 'bölgenin'
  if (price >= low && price <= high) return low === high ? 'tam seviyede' : 'bölgenin içinde'
  const diff = price < low ? low - price : price - high
  const pct = (diff / price * 100).toFixed(2).replace('.', ',')
  return `${noun} ${formatPrice(diff, tick)} ${price < low ? 'altında' : 'üstünde'} (%${pct})`
}

const UPDATE_TEXT: Record<SignalState, { head: string; tail?: string }> = {
  open: { head: '🔔 Açık' },
  tp1: { head: '🎯 TP1 geldi', tail: ' — stopu girişe çekmeyi düşün' },
  tp2: { head: '🏁 TP2 geldi' },
  sl: { head: '🛑 Stop oldu' },
  be: { head: '⚖️ Başa baş (BE)', tail: ' · TP1 sonrası stop girişte kapandı' },
  timeout: { head: '⏱ Zaman aşımı' },
  ambiguous: { head: '❓ Belirsiz', tail: ' — aynı dakikada hem SL hem TP1 görüldü, sıra bilinmiyor (kazanç sayılmaz)' },
}

/**
 * Spec §12.3 sinyal takibi (sinyal mesajına yanıt, sessiz). BE ve belirsizde R yazılmaz: anlamı durumun metninde.
 * İki hedefli sinyalde izleyici ara TP1 güncellemesini rGross null ile yayar (outcome.ts); R plandan hesaplanır.
 * "Stopu çek" kuyruğu yalnızca TP2 varken anlamlıdır: tek hedefte TP1 nihai sonuçtur.
 */
export function updateMessage(s: Signal, u: SignalUpdate): string {
  const { head, tail: baseTail = '' } = UPDATE_TEXT[u.state]
  const tail = u.state === 'tp1' && s.tp2 === null ? '' : baseTail
  const r = u.state === 'tp1' && u.rGross === null ? rMultiple(s.direction, s.entry, s.sl, s.tp1) : u.rGross
  const showR = r !== null && u.state !== 'be' && u.state !== 'ambiguous'
  const who = `${shortSymbol(s.symbol)} ${s.direction === 'long' ? 'LONG' : 'SHORT'} #${s.id}`
  return `${head} · ${who}${showR ? ` · ${signedR(r)}` : ''}${tail}`
}

/**
 * P2-K1: /start yanıtı; kimlik veritabanına yazılmaz, kullanıcı .env'ye kendisi yazar.
 * Bağlıyken yalnızca bağlı sohbete yanıt verilir (başka sohbetler yanıt almaz).
 */
export function startReply(chatId: number, configured: boolean): string {
  const id = `Bu sohbetin kimliği: <code>${chatId}</code>`
  const how = 'Bunu <code>.env</code> dosyasına <code>TELEGRAM_CHAT_ID</code> olarak yaz ve uygulamayı yeniden başlat.'
  return configured
    ? `${id}\nUygulama zaten bu sohbete bağlı; sinyal ve alarmlar buraya gelir. Komutlar: /test, /sessiz [dk], /ac`
    : `${id}\n${how}`
}

export const MUTE_USAGE = 'Kullanım: /sessiz [dk] — 1-1440 arası tam sayı, verilmezse 60. Açmak için /ac'
export const UNMUTE_REPLY = 'Sesli bildirim açık'
export const floodNotice = (kind: 'signal' | 'alert', max: number): string =>
  `Son 30 dk'da ${max}'dan fazla ${kind === 'signal' ? 'sinyal' : 'alarm'}: sonraki 30 dk sessiz gelecek. Açmak için /ac`

/** /sessiz yanıtı; saat Türkiye saati (HH:MM). */
export function muteReply(until: number, now: number): string {
  // Bitiş başka bir TSİ gününe düşüyorsa (en çok 1440 dk) gün.ay da yazılır; yoksa yalnızca SS:DD.
  const end = formatTR(until)
  const when = end.slice(0, 5) === formatTR(now).slice(0, 5) ? end.slice(-5) : end
  return `Sinyaller ${when} TSİ'ye kadar sessiz gelecek. Açmak için /ac`
}
