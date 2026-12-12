import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Hono } from 'hono'
import { createApi } from './api/app.ts'
import { AlertEngine } from './alerts/engine.ts'
import { AlertOutcomeTracker } from './alerts/outcome.ts'
import { Bus } from './bus.ts'
import type { Config } from './config.ts'
import { openDb } from './db/db.ts'
import { kvGet, kvSet } from './db/kv.ts'
import { OkxFeed } from './feeds/okx/feed.ts'
import { OkxRest, fetchInstrument } from './feeds/okx/rest.ts'
import { ReconnectingSocket } from './feeds/socket.ts'
import { LevelEngine } from './levels/engine.ts'
import { HourlySync } from './levels/hourlySync.ts'
import { ProfileRebuilder } from './levels/profileRebuild.ts'
import { CandleIngest } from './market/ingest.ts'
import { Recorder } from './market/recorder.ts'
import { TelegramNotifier } from './notify/telegram.ts'
import type { BotLike } from './notify/telegram.ts'
import { SignalEngine } from './signals/engine.ts'
import { OutcomeTracker } from './signals/outcome.ts'
import { catchUp, startHeartbeat } from './system/catchup.ts'
import { Health } from './system/health.ts'
import { WakeDetector } from './system/wake.ts'
import type { InstrumentInfo } from '../shared/types.ts'

const ROOT = join(import.meta.dirname, '..', '..')
export const WEB_DIR = join(ROOT, 'dist', 'web')
const NOTICE_PATH = join(ROOT, 'licenses', 'lightweight-charts-NOTICE.txt')
const CONNECT_WAIT_MS = 10_000
const RETRY_START_MS = 5_000
const RETRY_MAX_MS = 60_000
/** Bu süre içinde başlamış (ya da süren/sıradaki) bir yakalama varken WS yeniden bağlanması yakalama başlatmaz. */
const BLIP_QUIET_MS = 60_000
/** grammy'nin bot.stop()'u son getUpdates'i zaman aşımsız bekler (çevrimdışıyken takılabilir): kapanış en çok bu kadar bekler. */
const TELEGRAM_STOP_MS = 5_000

const nextRetryMs = (ms: number) => Math.min(ms * 2, RETRY_MAX_MS)
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))

export interface StartDeps {
  fetchFn?: typeof fetch
  WebSocketImpl?: typeof WebSocket
  now?: () => number
  initialDays?: number
  setIntervalFn?: typeof setInterval
  /** Yalnızca REST hız sınırı / yeniden deneme beklemeleri. */
  sleep?: (ms: number) => Promise<void>
  /** Testlerde sahte Telegram botu (ağ yok). */
  botFactory?: (token: string) => BotLike
}

export interface RunningApp {
  api: Hono
  /** İlk başarılı yakalama ve seviye hesabından sonra çözülür. */
  ready: Promise<void>
  stop: () => Promise<void>
}

function readLicenceNotice(): string {
  try {
    return readFileSync(NOTICE_PATH, 'utf8')
  } catch (err) {
    console.warn('[başlangıç] Lisans bildirimi okunamadı:', err)
    return ''
  }
}

/** kv'deki son enstrüman bilgileri; her sembol için kayıt yoksa null. */
function cachedInstruments(db: DatabaseSync, symbols: string[]): InstrumentInfo[] | null {
  const cached = kvGet<InstrumentInfo[]>(db, 'instruments') ?? []
  const list = symbols.map(s => cached.find(i => i.instId === s))
  return list.every((i): i is InstrumentInfo => i !== undefined) ? list : null
}

/** İki OKX soketi de bağlanana ya da `ms` dolana kadar bekler. */
function waitForConnections(bus: Bus, feed: OkxFeed, ms: number): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer)
      off()
      resolve()
    }
    const off = bus.on('stream:status', () => { if (feed.statuses().every(s => s.connected)) done() })
    const timer = setTimeout(done, ms)
  })
}

/**
 * Tüm modülleri bağlar (spec §8). Geri doldurma arka planda sürer; dönüşte API hemen sunulabilir
 * (ilk açılışta Sistem sayfası ilerlemeyi gösterir). Başarısız yakalama 5 sn → 60 sn beklemeyle yeniden denenir.
 */
export async function startApp(cfg: Config, deps: StartDeps = {}): Promise<RunningApp> {
  const now = deps.now ?? Date.now
  if (cfg.dbPath !== ':memory:') mkdirSync(dirname(cfg.dbPath), { recursive: true })
  const db = openDb(cfg.dbPath)

  let stopped = false

  // REST saati gerçek saat: hız sınırı kovası gerçek zamanla dolar.
  const rest = new OkxRest({ fetchFn: deps.fetchFn, sleep: deps.sleep })

  /** Canlı enstrüman bilgisi; başarılıysa kv 'instruments' önbelleğine yazılır. */
  const fetchInstruments = async (): Promise<InstrumentInfo[]> => {
    const list: InstrumentInfo[] = []
    for (const symbol of cfg.symbols) list.push(await fetchInstrument(rest, symbol))
    kvSet(db, 'instruments', list)
    return list
  }
  const unreachable = (err: unknown, ms: number) =>
    console.error(`[başlangıç] OKX'e ulaşılamadı, ${ms / 1000} sn sonra yeniden denenecek: ${errText(err)}`)

  let instrumentsTimer: ReturnType<typeof setTimeout> | null = null
  /** `ms` bekleyip yeniden dener; her hatada bekleme 2 katına çıkar (en çok 60 sn). stop() bekleyen zamanlayıcıyı siler. */
  const retryInstruments = async (ms: number): Promise<InstrumentInfo[]> => {
    for (;;) {
      await new Promise<void>(r => { instrumentsTimer = setTimeout(r, ms) })
      instrumentsTimer = null
      try {
        return await fetchInstruments()
      } catch (err) {
        if (stopped) throw err
        ms = nextRetryMs(ms)
        unreachable(err, ms)
      }
    }
  }

  let instruments: InstrumentInfo[]
  try {
    instruments = await fetchInstruments()
  } catch (err) {
    unreachable(err, RETRY_START_MS)
    const cached = cachedInstruments(db, cfg.symbols)
    if (cached) {
      // Çevrimdışı açılış: kayıtlı bilgilerle hemen başla; canlı bilgi arka planda yalnızca önbelleği tazeler.
      console.warn('[başlangıç] Kayıtlı enstrüman bilgileriyle başlanıyor')
      instruments = cached
      retryInstruments(RETRY_START_MS).catch(() => {})
    } else {
      instruments = await retryInstruments(RETRY_START_MS)
    }
  }

  const bus = new Bus()
  const recorder = new Recorder({ bus, db, now })
  recorder.start()
  const ingest = new CandleIngest({ bus, db, recorder, now })
  ingest.start()
  ingest.hold() // yakalama bitene kadar canlı kapanışlar ara bellekte
  const feed = new OkxFeed({
    bus, instruments, now,
    socketFactory: o => new ReconnectingSocket({ ...o, WebSocketImpl: deps.WebSocketImpl }),
  })
  const engine = new LevelEngine({ db, bus, instruments, now })
  // Kapanmış günlerin profili 1 sn mumlardan, arka planda; aynı `rest`: history-candles kovası yakalama ile paylaşılır.
  const profiles = new ProfileRebuilder({ db, bus, rest, engine, instruments, now })
  // 1H mumlar (2020'den) ve derin seviyeler: arka planda; aynı `rest` örneği.
  const hourly = new HourlySync({ db, bus, rest, engine, instruments, now })
  const signals = new SignalEngine({ db, bus, instruments, levels: engine, now })
  const alerts = new AlertEngine({ db, bus, instruments, levels: engine })
  const alertOutcomes = new AlertOutcomeTracker({ db, bus })
  const outcomes = new OutcomeTracker({ db, bus, rest, now })
  const telegram = new TelegramNotifier({
    db, bus, instruments, token: cfg.telegramToken, chatId: cfg.telegramChatId, botFactory: deps.botFactory, now,
  })
  const health = new Health({
    bus, db, dbPath: cfg.dbPath, feedStatuses: () => feed.statuses(), symbols: cfg.symbols,
    licenceNotice: readLicenceNotice(), telegramStatus: () => telegram.status, profileStatus: () => profiles.status(), now,
  })
  // Token yoksa sessizce kapalı; bot hatası (ör. 401) uygulamayı durdurmaz, Sistem sayfasında "Hata" görünür.
  telegram.start().catch(err => console.error(`[telegram] başlatılamadı: ${err instanceof Error ? err.name : 'bilinmeyen hata'}`))

  let engineStarted = false
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryMs = RETRY_START_MS
  let pendingCatchUps = 0 // süren ya da sırada bekleyen
  let lastCatchUpAt: number | null = null
  let markReady!: () => void
  const ready = new Promise<void>(r => { markReady = r })

  /** Eşzamanlı fırlatmayı reddedilmiş söze çevirir; gap satırları çağrı anında yazılır. */
  const callCatchUp = (reason: string, offlineFrom?: number, candlesOnly = false): Promise<void> => {
    console.log(`[başlangıç] Yakalama başlıyor (${reason})`)
    lastCatchUpAt = now()
    pendingCatchUps++
    let p: Promise<void>
    try {
      p = catchUp({ rest, db, bus, ingest, instruments, now, initialDays: deps.initialDays, offlineFrom, candlesOnly })
    } catch (err) {
      p = Promise.reject(err)
    }
    const settled = () => { pendingCatchUps-- }
    p.then(settled, settled)
    return p
  }

  const scheduleRetry = () => {
    if (retryTimer !== null) return
    console.error(`[başlangıç] ${retryMs / 1000} sn sonra yeniden denenecek`)
    retryTimer = setTimeout(() => {
      retryTimer = null
      sync('yeniden deneme', now()) // sıfır uzunluk: gap yalnızca açılış ve uyanmada yazılır
    }, retryMs)
    retryMs = nextRetryMs(retryMs)
  }

  const follow = (p: Promise<void>, reason: string, candlesOnly: boolean) => {
    p.then(() => {
      if (stopped) return
      engine.init() // profiller (gün sınırı geçtiyse yenileri) + her sembol için yeniden hesap
      if (!engineStarted) {
        engine.start()
        // Sinyaller ilk başarılı yakalama ve seviye hesabından sonra: CRT anneleri kayıtlı mumlardan kurulur.
        signals.warmUp()
        signals.start()
        alerts.start() // seviye dokunma alarmı: yakalama ve seviye hesabından sonra
        alertOutcomes.start() // alarm planlarının sonucu; açılışta kapalıyken oluşan mumları da tarar
        // Takipçi catchup:done'a kendisi abone (resolveAll); aşağıdaki ilk olaydan önce başlar ki önceki
        // çalışmadan kalan açık sinyaller açılışta sonuçlansın.
        outcomes.start()
        // catchup:done ve gün kapanışı (canlı 00:05 mumu) tur başlatır; aşağıdaki ilk olay ilk turu açar. Hiçbir şeyi beklemez.
        profiles.start()
        hourly.start() // catchup:done ve her saat başı +2 dk'da 1H eşitleme; aşağıdaki ilk olay ilk turu açar
        engineStarted = true
      }
      bus.emit('catchup:done', { reason, candlesOnly, at: now() }) // REST ile dolan dakikalar: grafik mumları yeniden yükler
      retryMs = RETRY_START_MS
      markReady()
      flushMissedBlip()
    }).catch(err => {
      if (stopped) return
      console.error('[başlangıç] Yakalama başarısız:', err)
      scheduleRetry()
    })
  }

  /** Sonraki yakalamalar (yeniden deneme, uyanma, WS kopması): çağrıdan hemen sonra lastAlive tazelenir. */
  const sync = (reason: string, offlineFrom?: number, candlesOnly = false) => {
    if (stopped) return
    const p = callCatchUp(reason, offlineFrom, candlesOnly)
    kvSet(db, 'lastAlive', now())
    follow(p, reason, candlesOnly)
  }

  // okx:business bağlıyken koptu ve geri geldi → kaçan dakikaları yakala. Süren/bekleyen ya da son 60 sn içinde
  // başlamış bir yakalama varsa (ör. uyanmadaki feed.reconnect) tam yakalama başlatılmaz; kaçan dakikalar o yakalama
  // başarıyla bitince ya da 60 sn dolunca bir kez yalnızca mumlarla tamamlanır.
  const busy = () => pendingCatchUps > 0 || retryTimer !== null
  let blipArmed = false // açılış yakalaması çağrılana kadar kapalı: beklemedeki kopmaları o yakalama kapsar
  let blipMissed = false
  let blipTimer: ReturnType<typeof setTimeout> | null = null

  function flushMissedBlip(): void {
    if (!blipMissed || stopped || busy()) return // meşgulse bitiş (başarı) yeniden çağırır
    blipMissed = false
    if (blipTimer !== null) clearTimeout(blipTimer)
    blipTimer = null
    sync('bağlantı, yalnızca mumlar', now(), true)
  }

  const onBusinessReconnect = () => {
    const quietLeft = lastCatchUpAt === null ? 0 : lastCatchUpAt + BLIP_QUIET_MS - now()
    if (!busy() && quietLeft <= 0) {
      sync('bağlantı', now())
      return
    }
    blipMissed = true
    if (!busy() && blipTimer === null) {
      blipTimer = setTimeout(() => {
        blipTimer = null
        flushMissedBlip()
      }, quietLeft)
    }
  }

  let bizSeen = false
  let bizUp = false
  const offStatus = bus.on('stream:status', s => {
    if (s.name !== 'okx:business') return
    if (s.connected && !bizUp && bizSeen && blipArmed) onBusinessReconnect()
    if (s.connected) bizSeen = true
    bizUp = s.connected
  })

  feed.start()
  await waitForConnections(bus, feed, CONNECT_WAIT_MS)

  health.start() // geri doldurma ilerlemesi ilk yakalamadan itibaren görünsün
  const first = callCatchUp('açılış')
  const stopHeartbeat = startHeartbeat(db, now, deps.setIntervalFn) // hemen: sonraki açılış güncel lastAlive görür
  blipArmed = true
  follow(first, 'açılış', false)

  const wake = new WakeDetector({ now, setIntervalFn: deps.setIntervalFn })
  wake.start((from, to) => {
    console.log(`[başlangıç] Uyanma algılandı: ${Math.round((to - from) / 1000)} sn`)
    bus.emit('system:wake', { from, to })
    feed.reconnect()
    sync('uyanma', from)
  })

  const api = createApi({
    db, bus, engine, health, instruments, allowedHosts: cfg.allowedHosts,
    staticDir: existsSync(WEB_DIR) ? WEB_DIR : undefined,
  })

  /** Bot durdurulur; takılırsa TELEGRAM_STOP_MS sonra vazgeçilir (main.ts ardından süreçten açıkça çıkar). */
  const stopTelegram = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<void>(r => { timer = setTimeout(r, TELEGRAM_STOP_MS) })
    const done = telegram.stop().catch(err => {
      console.error(`[telegram] durdurulamadı: ${err instanceof Error ? err.name : 'bilinmeyen hata'}`)
    })
    try {
      await Promise.race([done, timeout])
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  return {
    api,
    ready,
    stop: async () => {
      if (stopped) return
      stopped = true
      wake.stop()
      stopHeartbeat()
      if (retryTimer !== null) clearTimeout(retryTimer)
      retryTimer = null
      if (instrumentsTimer !== null) clearTimeout(instrumentsTimer)
      instrumentsTimer = null
      if (blipTimer !== null) clearTimeout(blipTimer)
      blipTimer = null
      offStatus()
      signals.stop()
      alerts.stop()
      alertOutcomes.stop()
      outcomes.stop()
      feed.stop()
      engine.stop()
      profiles.stop() // süren alma bir sonraki sayfada kesilir; DB'ye dokunmaz
      hourly.stop() // süren sayfalama bir sonraki sayfada kesilir; bayrak konmaz
      await stopTelegram()
      db.close()
    },
  }
}
