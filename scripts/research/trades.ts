// İşlem listesi motoru: niyet edilen işlemler (sinyal fonksiyonu, yalnızca t'ye kadarki mumlarla) -> dolum, çıkış,
// maliyet, fonlama, sabit-oranlı boyutlandırma, sembol başına tek pozisyon, kol bazlı günlük piyasa değerlemesi.
// Kurallar S8 ön kaydı (docs/research/2026-12-06-s8-on-kayit.md) §3–§8 ve §13'tür. S9 (docs/research/2026-12-06-s9-on-kayit.md)
// aynı motoru 1m mumlarla koşar: EngineRules (mum süresi, piyasa dolumu bekleme sınırı, başarısız dolum, planlanan risk,
// verisiz gün pasif) ve niyetteki limit tetiği / maker bayrağı. Varsayılanlar S8 davranışının birebir aynısıdır.
//
// Mum içi sıra (her mum için): 1) bekleyen emir (dolum / iptal / süre dolumu), 2) açık pozisyon (stop / hedef,
// sonra azami tutma ya da pencere sonu, sonra fonlama), 3) piyasa değerlemesi, 4) t kapanışındaki sinyal.
// Böylece t mumunda kapanan pozisyon, t kapanışındaki sinyale yer açar.
import { DAY_MS, HOUR_MS } from './data.ts'
import type { Bar, FundingEvent, OiPoint } from './data.ts'
import { DEFAULT_COSTS, costPerSide, makerCostPerSide } from './pnl.ts'
import type { CostConfig } from './pnl.ts'
import type { Params, Variant } from './strategy.ts'

const SLOT_MS = 8 * HOUR_MS
const MIN_MS = 60_000

export type Side = 1 | -1

export interface TradeIntent {
  side: Side
  /**
   * Karar mumunun (motor çözünürlüğünde) açılış zamanı; karar bu mumun kapanışında verilir.
   * S8: 1H sinyal mumu t. S9: TF mumunun son 1m bileşeni (kapanışı τ); TF mumunun açılışı info.tfTs'de.
   */
  signalTs: number
  /** market: t+1 açılışı (gecikmeyle t+2). limit: limitPrice'ta, t+1..t+N mumlarında (gecikmeyle t+2..t+N+1). */
  entry: 'market' | 'limit'
  /** Limit fiyatı; market'te NaN. */
  limitPrice: number
  /** Limit emrinin geçerli olduğu mum sayısı N (motor mumu: S8'de saat, S9'da dakika). */
  limitBars: number
  /** Limit dolumu için geçilmesi gereken fiyat (long: low <= tetik, short: high >= tetik); yoksa limitPrice (dokunmak yeter). */
  limitTrigger?: number
  /** Limit dolumu maker sayılır; dolum mumu L'de ya da ötesinde açıldıysa (long: o <= L) taker. Yoksa taker. */
  maker?: boolean
  stop: number
  target: number
  /** Azami tutma (saat): dolumdan sonraki tam mumlar sayılır. */
  maxHoldHours: number
  /** Boyutlandırma için giriş vekili E (S8: E1'de C_t, E2'de L*). */
  planEntry: number
  /**
   * Kademeli çıkış (S10 KADEME): `target` TP1'dir. TP1'de pozisyonun `fraction` kadarı kapanır; kalan (koşucu) için stop
   * maliyet dahil başabaşa taşınır (long E_dolum × (1 + 2c), short E_dolum × (1 − 2c)); koşucu hedefi `target2`
   * (NaN = yok, azami tutmada çıkar). TP1 mumunda koşucunun stop/hedefi değerlendirilmez. Yoksa tek hedef (varsayılan).
   */
  runner?: { fraction: number; target2: number }
  /**
   * İzole marjlı kaldıraçlı işlem (S12 §5, §7): stop yoktur (stop = NaN verilir); marj M = riskFraction × kol özsermayesi
   * (karar anında), notional = L × M, R paydası M. Likidasyon fiyatı gerçek dolumdan sabitlenir:
   * long E·(1 − 1/L)/(1 − k), short E·(1 + 1/L)/(1 + k), k = mmr + fLiq. Tetik 1m low/high (aynı mumda hedefle likidasyon önce);
   * zarar tam olarak −M, ayrı çıkış ücreti yok. Gerçekleşmemiş zarar −M ile sınırlıdır. Bekleyen giriş varken gelen niyet
   * 'pending', açık pozisyon varken 'busy' sayılır. Yoksa eski (stoplu) davranış.
   */
  leverage?: { L: number; mmr: number; fLiq: number }
  info?: Record<string, number | string>
}

/** İzole marj likidasyon fiyatı (S12 §5): k = mmr + fLiq; bakım marjı ve likidasyon ücreti likidasyon fiyatındaki notional üzerinden. */
export function liquidationPrice(side: Side, entry: number, L: number, mmr: number, fLiq: number): number {
  const k = mmr + fLiq
  return side > 0 ? (entry * (1 - 1 / L)) / (1 - k) : (entry * (1 + 1 / L)) / (1 + k)
}

export interface SkipRecord {
  signalTs: number
  side: Side
  reason: string
}

export interface SignalOutput {
  intents: TradeIntent[]
  /** Sinyal anında verilen atlama kararları (pozisyon dolu hariç; o motorda sayılır). */
  skips: SkipRecord[]
  /** Kolun aktif olduğu ilk an (UTC gün başı); Infinity = hiç aktif değil. */
  activeFrom: number
  /** Tanı sayaçları (ör. geçersiz TF mumu sayısı). */
  diag?: Record<string, number>
  /** Aday kayıtları (S10: her süpürme adayı, akış bayrakları ve geçit sonuçlarıyla); `ts` karar anı (bölüm ataması). */
  records?: Record<string, number | string>[]
}

export interface SignalContext {
  symbol: string
  /** Taraf başı maliyet c (taker + kayma). */
  costPerSide: number
  /** Tüm seviye fiyatları (1 + levelShift) ile çarpılır (kontroller). */
  levelShift: number
  /** Maker taraf başı maliyet (ücret, kayma 0). */
  makerCostPerSide?: number
  /** 1m stratejilerinde seviyelerin hesaplandığı 1H mumlar (yalnızca karar anında kapanmış olanlar). */
  hourly?: Bar[]
  /** Binance akış stratejileri (S10): 5 dakikalık OI kayıtları (yalnızca son mumun kapanışında kullanılabilir olanlar). */
  oi?: OiPoint[]
}

/** Motor kuralları (S9); verilmeyenler S8 varsayılanlarıdır. */
export type EngineRules = Pick<EngineOptions, 'barMs' | 'marketWaitMs' | 'failedFill' | 'riskBasis' | 'passiveNoData'>

/**
 * İşlem listesi stratejisi: sembol başına saf sinyal fonksiyonu. resolution '1h' (varsayılan): bars 1H mumlardır.
 * '1m': bars 1m mumlardır, 1H mumlar ctx.hourly'de; motor engine kurallarıyla 1m mumlarda koşar.
 */
export interface TradeStrategy {
  kind: 'trades'
  name: string
  symbols: string[]
  resolution?: '1h' | '1m'
  /**
   * Veri kaynağı: 'okx' (varsayılan; 1H ve 1m araştırma DB'leri) ya da 'binance-flow' (S10: yalnızca flow.db Binance 1m +
   * taker hacmi ve 5 dk OI; bars TakerBar[], OI ctx.oi'de; al-ve-tut Binance 1m'den kurulan 1H kapanışlarla).
   */
  source?: 'okx' | 'binance-flow'
  /** Simülasyon/eğitim başlangıcı (S10: 2021-12-01); öncesi yalnızca ısınma. Yoksa pencere başı (2020-01-01). */
  simFrom?: number
  /** Fonlama DB'sindeki sembol adı (S10: BTCUSDT -> BTC-USDT-SWAP). Yoksa sembolün kendisi. */
  fundingSymbol?: Record<string, string>
  engine?: EngineRules
  variants(): Variant[]
  signals(bars: Bar[], params: Params, ctx: SignalContext): SignalOutput
  /**
   * İsteğe bağlı ek rapor (yalnızca Binance akış koşusunda, dilimin işlemleri ve sembol başına 1m mumlar): sonuç dosyasında
   * `extra`'ya eklenir (S14 rejim kırılımı). Tanımlı değilse hiçbir şey eklenmez.
   */
  reportExtra?(trades: Trade[], bars: Record<string, Bar[]>): Record<string, unknown>
}

/** fail: başarısız piyasa dolumu (dolum stopta/hedefte ya da ötesinde), aynı fiyattan hemen kapanır. */
export type ExitReason = 'stop' | 'target' | 'time' | 'end' | 'fail'

export interface Trade {
  symbol: string
  side: Side
  signalTs: number
  entry: 'market' | 'limit'
  /** Dolum mumunun açılış zamanı (bölüm ataması bununla yapılır). */
  entryTs: number
  entryPrice: number
  /** Çıkış mumunun açılış zamanı. */
  exitTs: number
  exitPrice: number
  reason: ExitReason
  stop: number
  target: number
  notional: number
  /** Karar anındaki kol özsermayesi (notional ve zarar oranları için). */
  entryEquity: number
  /** Giriş likiditesi: maker yalnızca maker bayraklı limit dolumlarında. */
  liquidity: 'maker' | 'taker'
  /** riskBasis 'fill' (S8): notional × |E_dolum − S| / E_dolum. 'plan' (S9): notional × |E_plan − S| / E_plan. */
  plannedRisk: number
  /** 2× notional tavanı bağladı mı. */
  capped: boolean
  grossPnl: number
  fees: number
  funding: number
  netPnl: number
  rGross: number
  rNet: number
  /** 1H kuralının belirsiz kaldığı mum sayısı (stop+hedef aynı mumda, E2 dolum mumu). */
  ambiguousBars: number
  /** Çözücü verildiği halde çözülemeyen belirsiz mum sayısı. */
  unresolvedBars: number
  /** Açık pozisyonda aynı mumda hem stop hem hedef (stop önce sayıldı). */
  stopTargetBars: number
  /**
   * Yalnızca kademeli (runner) niyetlerde: TP1'e ulaşıldıysa TP1 mumu ve fiyatı; reason o zaman koşucunun çıkışıdır
   * (stop = başabaş, target = T2, time/end = süre/pencere sonu). TP1'e ulaşılmadıysa tp1Ts NaN.
   * grossPnl/fees/rNet iki parçanın toplamıdır (tek işlem).
   */
  partial?: { tp1Ts: number; tp1Price: number; fraction: number; stopBE: number; target2: number }
  info?: Record<string, number | string>
}

export type OrderOutcome = 'filled' | 'cancel' | 'expire' | 'end'

export interface OrderRecord {
  symbol: string
  side: Side
  signalTs: number
  entry: 'market' | 'limit'
  outcome: OrderOutcome
}

/** Belirsiz bir mumun daha ince veriyle (ör. 1m) çözümü; null = çözülemedi, 1H kötümser kuralı geçerli. */
export interface IntrabarResolver {
  /** Açık pozisyonda aynı mumda hem stop hem hedef: hangisi önce. */
  position(symbol: string, barTs: number, side: Side, stop: number, target: number): 'stop' | 'target' | null
  /** Bekleyen limit emrinde hedef ve L* aynı mumda, ya da dolum mumunda stop: olay sırası. */
  pending(symbol: string, barTs: number, side: Side, limit: number, stop: number, target: number):
    | { kind: 'cancel' | 'none' }
    | { kind: 'fill'; exit: 'none' | 'stop' | 'target' }
    | null
}

export interface EngineOptions {
  symbol: string
  /** Simülasyon penceresi [from, to), UTC gün hizalı: ts >= from && ts + barMs <= to olan mumlar. */
  from: number
  to: number
  /**
   * Ek gecikme (motor mumu sayısı): 1 -> piyasa dolumu t+2 açılışı, limit t+2..t+N+1 (geçitler yine t'de). S8–S11: 0 | 1.
   * S12 (1m motor): d0 = 2 (dolum ts + 3 dk), G0 = 0, G5 = 5.
   */
  delay: number
  /** Motor mumu süresi (varsayılan 1 saat; S9: 1 dakika). */
  barMs?: number
  /** Piyasa dolumu hedef açılıştan en çok bu kadar sonraki ilk mevcut mumda; yoksa atlanır ('noData'). Varsayılan sınırsız. */
  marketWaitMs?: number
  /** Piyasa dolumu stopta/hedefte ya da ötesindeyse aynı fiyattan hemen kapanır ('fail'). Varsayılan kapalı (S8). */
  failedFill?: boolean
  /** R paydası: 'fill' (S8, gerçek dolumdaki risk) ya da 'plan' (S9, planlanan giriş E_plan ile). */
  riskBasis?: 'fill' | 'plan'
  /** Hiç mumu olmayan günlerde kol pasif (portföy ortalamasına girmez). */
  passiveNoData?: boolean
  costs?: CostConfig
  funding?: FundingEvent[]
  /** İşlem başına hedef risk (kol özsermayesinin oranı). */
  riskFraction?: number
  /** Notional tavanı (kol özsermayesinin katı). */
  notionalCap?: number
  /** Aktif olunan mumlar (maruziyet paydası). */
  activeFrom?: number
  resolver?: IntrabarResolver
}

export interface SleeveResult {
  symbol: string
  trades: Trade[]
  orders: OrderRecord[]
  /** Motorda atlanan sinyaller: pozisyon ya da bekleyen emir varken gelenler ('busy'), dolum mumu yok ('noData'). */
  busySkips: SkipRecord[]
  /** [from, to) UTC günleri; gün sonu (23:00 kapanışı) piyasa değerlemesiyle. */
  dayTs: number[]
  equity: number[]
  net: number[]
  /** Aynı notional'larla maliyetsiz (ücret, kayma, fonlama hariç) getiri. */
  gross: number[]
  long: number[]
  short: number[]
  /** Gün başına aktif mum sayısı ve bunlardan pozisyon tutulanlar (maruziyet). */
  activeBars: number[]
  heldBars: number[]
  /** passiveNoData ise: gün içinde en az bir mum var mı. */
  dayHasData?: boolean[]
  costPaid: number
  fundingPaid: number
}

/** Fonlama defteri: (a, b] aralığındaki gerçek oran toplamı ve gerçek oranı olmayan 8 saatlik yuva sayısı. */
function makeFunding(events: FundingEvent[]): (a: number, b: number) => { real: number; slots: number } {
  // Borsa zaman damgaları yuva anından birkaç ms sapabiliyor: en yakın dakikaya yuvarla (pnl.ts ile aynı).
  const ev = events.map((e) => ({ ts: Math.round(e.ts / MIN_MS) * MIN_MS, rate: e.rate })).sort((x, y) => x.ts - y.ts)
  const ts = ev.map((e) => e.ts)
  const prefix = [0]
  for (const e of ev) prefix.push(prefix[prefix.length - 1] + e.rate)
  const covered = new Set(ev.map((e) => Math.ceil(e.ts / SLOT_MS) * SLOT_MS))
  const upper = (x: number): number => {
    let lo = 0, hi = ts.length
    while (lo < hi) {
      const m = (lo + hi) >> 1
      if (ts[m] <= x) lo = m + 1
      else hi = m
    }
    return lo
  }
  return (a, b) => {
    if (b <= a) return { real: 0, slots: 0 }
    let slots = 0
    for (let f = Math.floor(a / SLOT_MS) * SLOT_MS + SLOT_MS; f <= b; f += SLOT_MS) if (!covered.has(f)) slots++
    return { real: prefix[upper(b)] - prefix[upper(a)], slots }
  }
}

interface OpenPos {
  intent: TradeIntent
  entryTs: number
  entryPrice: number
  qty: number
  notional: number
  entryEquity: number
  liquidity: 'maker' | 'taker'
  plannedRisk: number
  capped: boolean
  /** Azami tutma sayacının başladığı an: piyasa dolumunda dolum mumu açılışı, limitte dolum mumunun kapanışı. */
  holdStart: number
  /** Fonlama bu ana kadar (dahil) alındı. */
  fundedTo: number
  fees: number
  funding: number
  ambiguousBars: number
  unresolvedBars: number
  stopTargetBars: number
  /** Açık miktar ve notional (kademeli çıkışta TP1'den sonra azalır; aksi halde qty / notional). */
  qtyOpen: number
  notionalOpen: number
  /** TP1 parçasının brüt sonucu (kademeli çıkış). */
  realized: number
  /** Kademeli çıkışta TP1 dolduysa: TP1 mumu, başabaş stopu. */
  tp1Ts: number
  stopBE: number
}

interface Pending {
  intent: TradeIntent
  firstTs: number
  lastTs: number
  notional: number
  equity: number
  capped: boolean
}

/** Tek kolun (sembol) simülasyonu. Kol özsermayesi 1 ile başlar. */
export function runSleeve(bars: Bar[], intents: TradeIntent[], o: EngineOptions): SleeveResult {
  const cfg = o.costs ?? DEFAULT_COSTS
  const c = costPerSide(o.symbol, cfg)
  const cMaker = makerCostPerSide(cfg)
  const barMs = o.barMs ?? HOUR_MS
  const marketWait = o.marketWaitMs ?? Infinity
  const riskAtPlan = o.riskBasis === 'plan'
  const riskFrac = o.riskFraction ?? 0.005
  const cap = o.notionalCap ?? 2
  const activeFrom = o.activeFrom ?? -Infinity
  const fund = makeFunding(o.funding ?? [])
  const byTs = new Map<number, TradeIntent>()
  for (const it of intents) {
    if (byTs.has(it.signalTs)) throw new Error(`${o.symbol}: aynı mumda iki niyet (${new Date(it.signalTs).toISOString()})`)
    byTs.set(it.signalTs, it)
  }
  const d0 = Math.floor(o.from / DAY_MS)
  const nDays = Math.max(0, Math.ceil(o.to / DAY_MS) - d0)
  const eqEnd = new Array<number>(nDays).fill(NaN)
  const costDay = new Array<number>(nDays).fill(0)
  const longDay = new Array<number>(nDays).fill(0)
  const shortDay = new Array<number>(nDays).fill(0)
  const res: SleeveResult = {
    symbol: o.symbol, trades: [], orders: [], busySkips: [], dayTs: [], equity: [], net: [], gross: [], long: [], short: [],
    activeBars: new Array<number>(nDays).fill(0), heldBars: new Array<number>(nDays).fill(0), costPaid: 0, fundingPaid: 0,
  }
  if (o.passiveNoData) res.dayHasData = new Array<boolean>(nDays).fill(false)

  let lo = 0
  while (lo < bars.length && bars[lo].ts < o.from) lo++
  let hi = lo - 1
  while (hi + 1 < bars.length && bars[hi + 1].ts + barMs <= o.to) hi++

  let cash = 1
  let prevEq = 1
  let pos: OpenPos | null = null
  let pending: Pending | null = null
  let barCost = 0

  const chargeFunding = (p: OpenPos, upTo: number): void => {
    const { real, slots } = fund(p.fundedTo, upTo)
    const f = p.intent.side * p.notionalOpen * real + (p.intent.side > 0 ? p.notionalOpen * cfg.fallbackFunding8h * slots : 0)
    p.funding += f
    p.fundedTo = Math.max(p.fundedTo, upTo)
    cash -= f
    barCost += f
    res.fundingPaid += f
  }
  const open = (pd: Pending, price: number, b: Bar, holdStart: number, liquidity: 'maker' | 'taker'): OpenPos => {
    const s = pd.intent.side
    const fee = (liquidity === 'maker' ? cMaker : c) * pd.notional
    cash -= fee
    barCost += fee
    res.costPaid += fee
    res.orders.push({ symbol: o.symbol, side: s, signalTs: pd.intent.signalTs, entry: pd.intent.entry, outcome: 'filled' })
    const e = riskAtPlan ? pd.intent.planEntry : price
    const qty = pd.notional / price
    const lev = pd.intent.leverage
    // Kaldıraçlı niyette stop, gerçek dolumdan hesaplanan likidasyon fiyatıdır; R paydası marj M = notional / L.
    const intent = lev ? { ...pd.intent, stop: liquidationPrice(pd.intent.side, price, lev.L, lev.mmr, lev.fLiq) } : pd.intent
    return {
      intent, entryTs: b.ts, entryPrice: price, qty, notional: pd.notional,
      entryEquity: pd.equity, liquidity, plannedRisk: lev ? pd.notional / lev.L : (pd.notional * Math.abs(e - pd.intent.stop)) / e, capped: pd.capped,
      holdStart, fundedTo: b.ts, fees: fee, funding: 0, ambiguousBars: 0, unresolvedBars: 0, stopTargetBars: 0,
      qtyOpen: qty, notionalOpen: pd.notional, realized: 0, tp1Ts: NaN, stopBE: NaN,
    }
  }
  const close = (p: OpenPos, price: number, b: Bar, reason: ExitReason, intrabar: boolean, liquidated = false): void => {
    chargeFunding(p, intrabar ? b.ts : b.ts + barMs)
    const s = p.intent.side
    // Likidasyon (kaldıraçlı niyet): brüt tam olarak −M (= plannedRisk), ayrı çıkış ücreti yok (likidasyon ücreti marjın içinde).
    const legGross = liquidated ? -p.plannedRisk : s * p.qtyOpen * (price - p.entryPrice)
    const fee = liquidated ? 0 : c * p.qtyOpen * price
    cash += legGross - fee
    barCost += fee
    res.costPaid += fee
    p.fees += fee
    // Kademeli çıkışta işlem sonucu iki parçanın toplamıdır; tek hedefte yalnızca bu parça (S8/S9 ile aynı işlemler).
    const gross = p.intent.runner ? p.realized + legGross : legGross
    const net = gross - p.fees - p.funding
    const t: Trade = {
      symbol: o.symbol, side: s, signalTs: p.intent.signalTs, entry: p.intent.entry, entryTs: p.entryTs,
      entryPrice: p.entryPrice, exitTs: b.ts, exitPrice: price, reason, stop: p.intent.stop, target: p.intent.target,
      notional: p.notional, entryEquity: p.entryEquity, liquidity: p.liquidity, plannedRisk: p.plannedRisk, capped: p.capped,
      grossPnl: gross, fees: p.fees, funding: p.funding, netPnl: net, rGross: gross / p.plannedRisk, rNet: net / p.plannedRisk,
      ambiguousBars: p.ambiguousBars, unresolvedBars: p.unresolvedBars, stopTargetBars: p.stopTargetBars, info: p.intent.info,
    }
    if (p.intent.runner) {
      t.partial = { tp1Ts: p.tp1Ts, tp1Price: p.intent.target, fraction: p.intent.runner.fraction, stopBE: p.stopBE, target2: p.intent.runner.target2 }
    }
    res.trades.push(t)
  }
  // Stop dolumu S; mum stopun ötesinde açıldıysa (boşluk) açılış.
  const stopPrice = (p: OpenPos, b: Bar): number =>
    p.intent.side > 0 ? Math.min(b.o, p.intent.stop) : Math.max(b.o, p.intent.stop)
  /**
   * Kademeli çıkışın bir mumu (motor çözünürlüğünde; S10'da 1m). true = pozisyon tamamen kapandı.
   * TP1 öncesi: stop önce (aynı mumda stop + TP1 -> tamamı stoptan). TP1 mumunda koşucu değerlendirilmez.
   * TP1 sonrası: başabaş stop önce (aynı mumda başabaş + T2 -> başabaş). Hedef dolumu hedef fiyatı (boşlukta daha iyi
   * fiyat yok); stop dolumu stop, mum stopun ötesinde açıldıysa açılış. Çözücü (IntrabarResolver) kullanılmaz.
   */
  const runnerStep = (p: OpenPos, b: Bar): boolean => {
    const it = p.intent
    const s = it.side
    const rn = it.runner as { fraction: number; target2: number }
    if (!Number.isFinite(p.tp1Ts)) {
      const hitS = s > 0 ? b.l <= it.stop : b.h >= it.stop
      const hitT = s > 0 ? b.h >= it.target : b.l <= it.target
      if (hitS) {
        if (hitT) { p.ambiguousBars++; p.stopTargetBars++ }
        close(p, stopPrice(p, b), b, 'stop', true)
        return true
      }
      if (hitT) {
        // TP1 parçası: fonlama dolum anına kadar tüm notional üzerinden, sonra kalan notional üzerinden.
        chargeFunding(p, b.ts)
        const q = p.qty * rn.fraction
        const legGross = s * q * (it.target - p.entryPrice)
        const fee = c * q * it.target
        cash += legGross - fee
        barCost += fee
        res.costPaid += fee
        p.fees += fee
        p.realized += legGross
        p.qtyOpen = p.qty - q
        p.notionalOpen = p.notional * (1 - rn.fraction)
        p.tp1Ts = b.ts
        p.stopBE = p.entryPrice * (1 + s * 2 * c)
      }
      return false
    }
    const hitS = s > 0 ? b.l <= p.stopBE : b.h >= p.stopBE
    const hitT = Number.isFinite(rn.target2) && (s > 0 ? b.h >= rn.target2 : b.l <= rn.target2)
    if (hitS) {
      if (hitT) { p.ambiguousBars++; p.stopTargetBars++ }
      close(p, s > 0 ? Math.min(b.o, p.stopBE) : Math.max(b.o, p.stopBE), b, 'stop', true)
      return true
    }
    if (hitT) {
      close(p, rn.target2, b, 'target', true)
      return true
    }
    return false
  }

  for (let i = lo; i <= hi; i++) {
    const b = bars[i]
    const isLast = i === hi
    const day = Math.floor(b.ts / DAY_MS) - d0
    barCost = 0
    let barSide = pos ? pos.intent.side : 0
    let justFilledLimit = false
    let exited = false
    if (res.dayHasData && day >= 0 && day < nDays) res.dayHasData[day] = true

    // 1) Bekleyen emir.
    if (pending && b.ts >= pending.firstTs) {
      const pd: Pending = pending
      const it = pd.intent
      const s = it.side
      if (it.entry === 'market') {
        // Hedef dolum mumu eksikse ilk mevcut mumun açılışı (en çok marketWait sonra; yoksa atlanır).
        if (b.ts > pd.firstTs + marketWait) {
          res.busySkips.push({ signalTs: it.signalTs, side: s, reason: 'noData' })
          pending = null
        } else {
          const p = open(pd, b.o, b, b.ts, 'taker')
          pos = p
          pending = null
          barSide = s
          // Başarısız dolum: açılış stopta/hedefte ya da ötesinde -> aynı fiyattan hemen kapanır (gidiş-dönüş maliyeti).
          if (o.failedFill && (s > 0 ? b.o <= it.stop || b.o >= it.target : b.o >= it.stop || b.o <= it.target)) {
            close(p, b.o, b, 'fail', true)
            pos = null
            exited = true
          }
        }
      } else if (b.ts > pd.lastTs) {
        res.orders.push({ symbol: o.symbol, side: s, signalTs: it.signalTs, entry: it.entry, outcome: 'expire' })
        pending = null
      } else {
        const L = it.limitPrice
        const trig = it.limitTrigger ?? L
        const hitT = s > 0 ? b.h >= it.target : b.l <= it.target
        const hitL = s > 0 ? b.l <= trig : b.h >= trig
        const hitS = s > 0 ? b.l <= it.stop : b.h >= it.stop
        const amb = (hitT && hitL) || (hitL && hitS)
        let r = amb && o.resolver ? o.resolver.pending(o.symbol, b.ts, s, L, it.stop, it.target) : null
        const unresolved = amb && o.resolver !== undefined && r === null
        // 1H kötümser kuralı: hedef dokunuşu iptaldir ve L* dokunuşundan önce sayılır; dolum mumunda yalnız stop.
        if (r === null) r = hitT ? { kind: 'cancel' } : hitL ? { kind: 'fill', exit: hitS ? 'stop' : 'none' } : { kind: 'none' }
        if (r.kind === 'cancel') {
          res.orders.push({ symbol: o.symbol, side: s, signalTs: it.signalTs, entry: it.entry, outcome: 'cancel' })
          pending = null
        } else if (r.kind === 'fill') {
          // Mum L'de ya da ötesinde açıldıysa post-only emir piyasayla kesişirdi: taker (fiyat yine L, kötümser).
          const maker = it.maker === true && !(s > 0 ? b.o <= L : b.o >= L)
          const p = open(pd, L, b, b.ts + barMs, maker ? 'maker' : 'taker')
          p.ambiguousBars += amb ? 1 : 0
          p.unresolvedBars += unresolved ? 1 : 0
          pos = p
          pending = null
          barSide = s
          justFilledLimit = true
          if (r.exit === 'stop') { close(p, stopPrice(p, b), b, 'stop', true); pos = null; exited = true }
          else if (r.exit === 'target') { close(p, it.target, b, 'target', true); pos = null; exited = true }
        } else if (b.ts >= pd.lastTs) {
          res.orders.push({ symbol: o.symbol, side: s, signalTs: it.signalTs, entry: it.entry, outcome: 'expire' })
          pending = null
        }
      }
    }

    // 2) Açık pozisyon.
    if (pos && !exited) {
      const p: OpenPos = pos
      const it = p.intent
      const s = it.side
      if (it.runner && !justFilledLimit) {
        if (runnerStep(p, b)) { pos = null; exited = true }
      } else if (!justFilledLimit) {
        const hitS = s > 0 ? b.l <= it.stop : b.h >= it.stop
        const hitT = s > 0 ? b.h >= it.target : b.l <= it.target
        let reason: 'stop' | 'target' | null = hitS ? 'stop' : hitT ? 'target' : null
        if (hitS && hitT) {
          p.ambiguousBars++
          p.stopTargetBars++
          const r = o.resolver ? o.resolver.position(o.symbol, b.ts, s, it.stop, it.target) : null
          if (o.resolver && r === null) p.unresolvedBars++
          reason = r ?? 'stop'
        }
        if (reason !== null && it.leverage) {
          close(p, reason === 'stop' ? it.stop : it.target, b, reason, true, reason === 'stop')
          pos = null
          exited = true
        } else if (reason !== null) {
          close(p, reason === 'stop' ? stopPrice(p, b) : it.target, b, reason, true)
          pos = null
          exited = true
        }
      }
      if (!exited) {
        if (b.ts + barMs >= p.holdStart + it.maxHoldHours * HOUR_MS) { close(p, b.c, b, 'time', false); pos = null }
        else if (isLast) { close(p, b.c, b, 'end', false); pos = null }
        else chargeFunding(p, b.ts + barMs)
      }
    }
    if (isLast && pending) {
      res.orders.push({ symbol: o.symbol, side: pending.intent.side, signalTs: pending.intent.signalTs, entry: pending.intent.entry, outcome: 'end' })
      pending = null
    }

    // 3) Piyasa değerlemesi ve günlük atıf.
    const unreal = pos ? pos.intent.side * pos.qtyOpen * (b.c - pos.entryPrice) : 0
    const eq = cash + (pos && pos.intent.leverage ? Math.max(unreal, -pos.plannedRisk) : unreal)
    if (day >= 0 && day < nDays) {
      const delta = eq - prevEq
      if (barSide > 0) longDay[day] += delta
      else if (barSide < 0) shortDay[day] += delta
      costDay[day] += barCost
      eqEnd[day] = eq
    }
    prevEq = eq
    if (b.ts >= activeFrom && day >= 0 && day < nDays) {
      res.activeBars[day]++
      if (barSide !== 0) res.heldBars[day]++
    }

    // 4) t kapanışındaki sinyal.
    const it = byTs.get(b.ts)
    if (it && !isLast) {
      if (pos || pending) res.busySkips.push({ signalTs: it.signalTs, side: it.side, reason: !pos && it.leverage ? 'pending' : 'busy' })
      else {
        const dPlan = Math.abs(it.planEntry - it.stop) / it.planEntry
        // Kaldıraçlı niyet: notional = L × M, M = riskFraction × özsermaye (tavan uygulanmaz; L = 50'de %25).
        const want = it.leverage ? it.leverage.L * riskFrac * cash : (riskFrac * cash) / dPlan
        const notional = it.leverage ? want : Math.min(want, cap * cash)
        const first = b.ts + (1 + o.delay) * barMs
        pending = {
          intent: it, firstTs: first,
          lastTs: it.entry === 'limit' ? b.ts + (it.limitBars + o.delay) * barMs : Infinity,
          notional, equity: cash, capped: !it.leverage && want > cap * cash,
        }
      }
    } else if (it && isLast) {
      res.orders.push({ symbol: o.symbol, side: it.side, signalTs: it.signalTs, entry: it.entry, outcome: 'end' })
    }
  }

  let eqStart = 1
  for (let d = 0; d < nDays; d++) {
    const e = Number.isFinite(eqEnd[d]) ? eqEnd[d] : eqStart
    res.dayTs.push((d0 + d) * DAY_MS)
    res.equity.push(e)
    res.net.push(e / eqStart - 1)
    res.gross.push((e - eqStart + costDay[d]) / eqStart)
    res.long.push(longDay[d] / eqStart)
    res.short.push(shortDay[d] / eqStart)
    eqStart = e
  }
  return res
}

export interface PortfolioDaily {
  dates: string[]
  net: number[]
  gross: number[]
  long: number[]
  short: number[]
}

/**
 * Portföy günlük getirisi: o gün aktif olan kolların eşit ağırlıklı ortalaması (aktif kol yoksa 0).
 * Kollar aynı gün ızgarasında olmalı; [from, to) gün aralığı döndürülür.
 */
export function portfolioDaily(sleeves: { res: SleeveResult; activeFrom: number }[], from: number, to: number): PortfolioDaily {
  const out: PortfolioDaily = { dates: [], net: [], gross: [], long: [], short: [] }
  if (sleeves.length === 0) return out
  const grid = sleeves[0].res.dayTs
  for (const s of sleeves) if (s.res.dayTs.length !== grid.length || s.res.dayTs[0] !== grid[0]) throw new Error('kollar aynı gün ızgarasında değil')
  // passiveNoData koşularında mumu olmayan günler kol için pasiftir (S9 §7).
  for (let d = 0; d < grid.length; d++) {
    const ts = grid[d]
    if (ts < from || ts >= to) continue
    let n = 0, net = 0, gross = 0, long = 0, short = 0
    for (const s of sleeves) {
      if (ts < s.activeFrom || (s.res.dayHasData !== undefined && !s.res.dayHasData[d])) continue
      n++
      net += s.res.net[d]; gross += s.res.gross[d]; long += s.res.long[d]; short += s.res.short[d]
    }
    out.dates.push(new Date(ts).toISOString().slice(0, 10))
    out.net.push(n > 0 ? net / n : 0)
    out.gross.push(n > 0 ? gross / n : 0)
    out.long.push(n > 0 ? long / n : 0)
    out.short.push(n > 0 ? short / n : 0)
  }
  return out
}

export interface RStats {
  n: number
  expectancyNet: number
  expectancyGross: number
  hitRate: number
  avgWinR: number
  avgLossR: number
}

export function rStats(trades: Trade[]): RStats {
  const n = trades.length
  const wins = trades.filter((t) => t.rNet > 0)
  const losses = trades.filter((t) => t.rNet <= 0)
  const avg = (xs: number[]): number => (xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN)
  return {
    n,
    expectancyNet: avg(trades.map((t) => t.rNet)),
    expectancyGross: avg(trades.map((t) => t.rGross)),
    hitRate: n > 0 ? wins.length / n : NaN,
    avgWinR: avg(wins.map((t) => t.rNet)),
    avgLossR: avg(losses.map((t) => t.rNet)),
  }
}

export interface TradeStats extends RStats {
  long: RStats
  short: RStats
  exits: Record<ExitReason, number>
  /** Başarısız dolumların ortalama net sonucu, kol özsermayesine oran (negatif = zarar). */
  failedAvgPct: number
  /** Giriş likiditesi sayıları. */
  liquidity: { maker: number; taker: number }
  /** Açık pozisyonda aynı mumda stop + hedef sayısı. */
  stopTargetBars: number
  capped: number
  /** Limit emirleri: kabul edilen, dolan, iptal (hedef önce), süresi dolan, pencere sonu. */
  limitOrders: { placed: number; filled: number; cancel: number; expire: number; end: number }
  skips: Record<string, number>
  ambiguousBars: number
}

/** İşlemler (giriş dolum zamanına göre) ve emir/atlama kayıtları (sinyal zamanına göre) zaten süzülmüş olmalı. */
export function tradeStats(trades: Trade[], orders: OrderRecord[], skips: SkipRecord[]): TradeStats {
  const exits: Record<ExitReason, number> = { stop: 0, target: 0, time: 0, end: 0, fail: 0 }
  for (const t of trades) exits[t.reason]++
  const failed = trades.filter((t) => t.reason === 'fail')
  const lim = orders.filter((x) => x.entry === 'limit')
  const count = (k: OrderOutcome): number => lim.filter((x) => x.outcome === k).length
  const sk: Record<string, number> = {}
  for (const s of skips) sk[s.reason] = (sk[s.reason] ?? 0) + 1
  return {
    ...rStats(trades),
    long: rStats(trades.filter((t) => t.side > 0)),
    short: rStats(trades.filter((t) => t.side < 0)),
    exits,
    failedAvgPct: failed.length > 0 ? failed.reduce((a, t) => a + t.netPnl / t.entryEquity, 0) / failed.length : NaN,
    liquidity: { maker: trades.filter((t) => t.liquidity === 'maker').length, taker: trades.filter((t) => t.liquidity === 'taker').length },
    stopTargetBars: trades.reduce((a, t) => a + t.stopTargetBars, 0),
    capped: trades.filter((t) => t.capped).length,
    limitOrders: { placed: lim.length, filled: count('filled'), cancel: count('cancel'), expire: count('expire'), end: count('end') },
    skips: sk,
    ambiguousBars: trades.reduce((a, t) => a + t.ambiguousBars, 0),
  }
}

/**
 * S10 çıkış türü dağılımı (§10): TP1 öncesi stop, TP1 + başabaş, TP1 + T2, TP1 + süre (pencere sonu dahil),
 * TP1 öncesi süre (pencere sonu dahil), tek hedefte hedef, başarısız dolum.
 */
export function exitBreakdown(trades: Trade[]): Record<string, number> {
  const out: Record<string, number> = { stop: 0, tp1BE: 0, tp1T2: 0, tp1Time: 0, time: 0, target: 0, fail: 0 }
  for (const t of trades) {
    const afterTp1 = t.partial !== undefined && Number.isFinite(t.partial.tp1Ts)
    if (t.reason === 'fail') out.fail++
    else if (afterTp1) out[t.reason === 'stop' ? 'tp1BE' : t.reason === 'target' ? 'tp1T2' : 'tp1Time']++
    else if (t.reason === 'stop') out.stop++
    else if (t.reason === 'target') out.target++
    else out.time++
  }
  return out
}

/**
 * Bağımsız simülasyon (S10 §10 birincil soru 2–3): her niyet pozisyon doluluğu yok sayılarak tek başına, kendi
 * mum diliminde (sinyal mumundan dolum beklemesi + azami tutma + 1 gün sonrasına kadar) simüle edilir. Kol özsermayesi
 * her niyette 1'dir; R değerleri boyutlandırmadan bağımsızdır. Dolum yoksa (veri yok) işlem dönmez.
 */
export function simulateIndependent(bars: Bar[], intents: TradeIntent[], o: EngineOptions): Trade[] {
  const barMs = o.barMs ?? HOUR_MS
  const lowerIdx = (ts: number): number => {
    let lo = 0, hi = bars.length
    while (lo < hi) {
      const m = (lo + hi) >> 1
      if (bars[m].ts < ts) lo = m + 1
      else hi = m
    }
    return lo
  }
  const out: Trade[] = []
  for (const it of intents) {
    const i0 = lowerIdx(it.signalTs)
    if (i0 >= bars.length || bars[i0].ts !== it.signalTs) continue
    const wait = Number.isFinite(o.marketWaitMs ?? Infinity) ? (o.marketWaitMs as number) : 0
    const end = it.signalTs + (2 + o.delay) * barMs + wait + it.maxHoldHours * HOUR_MS + DAY_MS
    const i1 = lowerIdx(end)
    const slice = bars.slice(i0, i1)
    const from = Math.floor(it.signalTs / DAY_MS) * DAY_MS
    const to = Math.min(o.to, Math.ceil((slice[slice.length - 1].ts + barMs) / DAY_MS) * DAY_MS)
    const r = runSleeve(slice, [it], { ...o, from, to, activeFrom: -Infinity })
    out.push(...r.trades)
  }
  return out
}

/**
 * Kırpma değişmezliği: mumlar k. indiste kesildiğinde signalTs <= bars[k].ts olan niyetler ve atlama kararları
 * (yön, L*, stop, hedef, giriş vekili, neden) aynı kalmalı. İhlalleri döndürür (boş = temiz).
 * Sinyaller seyrek olduğundan her kesim, tam koşuda karar (niyet ya da atlama) verilen ilk muma (>= k) kaydırılır:
 * bir mum ileriye bakan sinyal yalnızca kesim mumunun kendi kararında farklılaşır.
 */
export function checkTradeLookahead(signals: (bars: Bar[]) => SignalOutput, bars: Bar[], cuts: number[]): string[] {
  const full = signals(bars)
  const decided = new Set<number>([...full.intents, ...full.skips].map((x) => x.signalTs))
  const decIdx: number[] = []
  bars.forEach((b, i) => { if (decided.has(b.ts)) decIdx.push(i) })
  const snapped = [...new Set(cuts.map((k) => decIdx.find((i) => i >= k) ?? k))]
  const bad: string[] = []
  for (const k of snapped) {
    if (k < 0 || k >= bars.length) continue
    const cutTs = bars[k].ts
    const part = signals(bars.slice(0, k + 1))
    const a = JSON.stringify(full.intents.filter((x) => x.signalTs <= cutTs))
    const b = JSON.stringify(part.intents.filter((x) => x.signalTs <= cutTs))
    if (a !== b) bad.push(`kesim=${k} (${new Date(cutTs).toISOString()}): niyetler farklı`)
    const sa = JSON.stringify(full.skips.filter((x) => x.signalTs <= cutTs))
    const sb = JSON.stringify(part.skips.filter((x) => x.signalTs <= cutTs))
    if (sa !== sb) bad.push(`kesim=${k} (${new Date(cutTs).toISOString()}): atlama kararları farklı`)
    if (full.activeFrom <= cutTs && part.activeFrom !== full.activeFrom) bad.push(`kesim=${k}: activeFrom farklı`)
  }
  return bad
}
