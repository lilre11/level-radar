# Seviye Radar — Aşama 2 (Sinyaller) Uygulama Planı

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Kilit seviyelerde üç tetikle (seviye tepkisi, CRT süpürmesi, kırılım kabulü) giriş/SL/TP1/TP2'li sinyal üreten, her adayı saklayıp sonucunu 1m mumlarla otomatik çözen, gönderilen sinyalleri Telegram'a ileten ve Sinyaller sayfasında istatistikleriyle gösteren katman. Aşama 1'den kalan iki ön koşul da kapanır.

**Architecture:** Mevcut tek Node süreci. Yeni `signals/` modülü 1m mum kapanışlarında (yalnızca canlı) 15m/1h/4h kapanışlarını algılar; tetik mumunun **açılışındaki** seviye anlık görüntüsüyle (lookahead yok) saf tetik fonksiyonlarını çalıştırır; hedef, filtre, çakışma ve puanı uygular; her adayı SQLite'a yazar. `OutcomeTracker` açık adayları 1m mumlarla (belirsiz dakikada OKX 1s mumlarıyla) sonuçlandırır. `notify/` grammY ile Telegram'a öncelikli, hız sınırlı kuyrukla yazar. API + SSE yeni uçlar ve olaylar sunar; arayüze Sinyaller sekmesi eklenir.

**Tech Stack:** Aşama 1 ile aynı (Node 24, node:sqlite, Hono, React 19, Vite 8, Lightweight Charts 5, Vitest, TS 6) + **grammy** (spec §15'te onaylı, Aşama 1'de kurulmamıştı).

**Spec:** [docs/superpowers/specs/2026-12-03-seviye-radar-design.md](../specs/2026-12-03-seviye-radar-design.md) — bu plan §10 (tamamı), §12.1–12.3, §13.1 (sinyal işaretçileri), §13.2 ve §18.2'yi uygular. Aşama 1 kararları ve ertelenenler: [2026-12-03-seviye-radar-asama-1-notlar.md](2026-12-03-seviye-radar-asama-1-notlar.md).

## Global Constraints

- Aşama 1 planının Global Constraints bölümü aynen geçerlidir (Node 24 + tip silme kuralları, tsconfig, onaylı bağımlılıklar `--save-exact`, OKX host/WS adresleri, UTC hesap / Türkiye saati gösterim, coin cinsinden OI, 127.0.0.1 + HOST ikinci dinleyici, `.env` depoya girmez, Türkçe arayüz, Chart Beyond taklidi yok, ücretli servis yok, commit satırı `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, doğrulama `npm run typecheck`, `npm test`, `npm run build`).
- Bu aşamada yeni bağımlılık yalnızca `grammy` (sürüm `npm view grammy version`, `-E`).
- **Telegram gizlileri:** `TELEGRAM_BOT_TOKEN` ve `TELEGRAM_CHAT_ID` yalnızca `.env`/ortamdan okunur; kodda, veritabanında, günlükte, API yanıtında ya da testte gerçek değer olmaz. Token yoksa bildirim katmanı sessizce devre dışı kalır, uygulama çalışmaya devam eder. Uygulayıcılar ve kontrolcü token'ı hiçbir zaman görmez ya da yazmaz; kullanıcı kendisi `.env`'ye yazar.
- **Lookahead yasağı:** sinyal kararları yalnızca kapanmış mumlarla ve tetik mumunun **açılışındaki** sabit seviyelerle verilir (spec §10.1); VWAP kapanıştaki değeriyle.
- **Canlılık:** sinyal yalnızca `candle1m:stored` olayı `live: true` iken ve tetik zaman dilimi kapanışı mum bitişinden 60 sn içinde işleniyorsa üretilir. REST ile doldurulan dakikalar sinyal üretmez ama açık adayları sonuçlandırır.
- Sinyal sayıları spec §10'daki değerlerle: zaman dilimleri 15m/1h/4h; CRT yalnızca 1h/4h; ATR tamponu `0,25 × ATR14(tetik TF)`; `tol_tf = max(0,0015 × kapanış, 0,25 × ATR14(tetik TF))`; en az R 1,5 (TP1, brüt); SL en az `0,3 × ATR14`, en çok %3; tekrar penceresi 4 sa; gönderme eşiği 50; zaman aşımı 48 mum; varsayılan ücret taraf başına %0,05.

## Kontrolcü kararları (bu plan için; kullanıcı onayına sunulur)

- **P2-K1 Telegram sohbet bağlama:** arayüzde "bu sohbeti bağla" yerine, bota `/start` yazan herkese bot kendi sohbet kimliğini yanıtlar ve "bunu `.env` dosyasına `TELEGRAM_CHAT_ID` olarak yaz, uygulamayı yeniden başlat" der. Kimlik veritabanına yazılmaz (spec §12.1'in "saklanmaz" kuralı). Uygulama yalnızca `.env`'deki sohbete yazar ve yalnızca oradan gelen buton basışlarını işler.
- **P2-K2 Puan bileşenleri:** likidasyon bileşeni bu aşamada yalnızca zamanında gelmiş OKX likidasyonlarını kullanır (Bybit akışı Aşama 4'te eklenir); makro bileşeni (−15) makro takvim Aşama 3'te geldiği için "bilinmiyor" olarak saklanır ve puana katılmaz.
- **P2-K3 Butonlar:** sinyal mesajında yalnızca "✅ Girdim" ve "❌ Geçtim". "1 sa sustur" olay bildirimleriyle birlikte Aşama 3'te gelir (bu aşamada susturulacak olay bildirimi yok).
- **P2-K4 Kırılım kurulumları** bellekte tutulur; uygulama yeniden başlarsa yarım kalan kurulumlar kaybolur (en çok 14 mum sürerler).
- **P2-K5 Ayarlar:** sinyal ayarları bu aşamada varsayılanlarla çalışır (kv `signalSettings` okunur, yazan arayüz Aşama 3'teki Uyarılar sayfasında). Bakiye, risk % ve ücret için Sinyaller sayfasında küçük bir "Pozisyon ve ücret" formu olur.
- **P2-K6 Kabul için tekrar oynatma:** `scripts/replay-signals.ts` geçmiş 1m veriyi sırayla motordan geçirip (Telegram'a göndermeden, ayrı geçici veritabanında) üretilecek sinyalleri ve sonuçlarını listeler. Spec §18.2'deki "fikstür günü beklenen sinyalleri üretiyor" ölçütü bununla ve birim testleriyle karşılanır; ayrıca sinyal sıklığını sana önceden gösterir.
- **P2-K7 Kırılım kabulü olay bildirimi** (#33) olay altyapısıyla birlikte Aşama 3'te; bu aşamada kurulum takibi ve sinyal var.
- **P2-K8 `/test` komutu:** yalnızca yapılandırılmış sohbetten gelen `/test`, son kaydedilen sinyalin (yoksa sabit bir örneğin) mesaj biçimini "TEST" etiketiyle gönderir. Gerçek sinyal beklemeden Telegram kurulumunu ve mesaj görünümünü doğrulamak için.

## Review Focus

1. **Lookahead:** 00:00 UTC, pazartesi 00:00 ve ayın 1'i 00:00'da kapanan 15m/1h/4h mumlar kendilerini de içeren PDH/PWH/PMH'yi "süpürmüş" görünmemeli; tetik mumu içinde dokunulan bir nPOC, o mumun açılışındaki anlık görüntüde hâlâ dokunulmamış görünmeli. → Task 3 ve Task 7 testleri.
2. **Uyku/yeniden başlatma sonrası:** REST ile dolan saatler için hiçbir sinyal gönderilmemeli; ama o sürede açık olan sinyaller doğru sonuçlanmalı (sıra: önce SL mi TP mi) ve takip mesajı uyanınca gitmeli. → Task 7, Task 8, Task 17 testleri.
3. **Belirsiz dakika:** aynı 1m mumda hem TP hem SL; 1 sn verisi alınamazsa (3 aydan eski, ağ hatası) "belirsiz" kalmalı, kazanç sayılmamalı, uygulama çökmemeli. → Task 8 testleri.
4. **Telegram arızaları:** token yok, ağ yok, 429 `retry_after`, yabancı sohbetten buton basışı, bot engellendi (403): uygulama çalışmaya devam etmeli, sinyal kaydı etkilenmemeli, mesajlar sırayla ve sinyaller önce gitmeli. → Task 10, Task 11 testleri.
5. **Sayısal uç durumlar:** giriş = SL (sıfır risk), bakiye girilmemiş, lotSz'den küçük pozisyon, TP2 yok, ATR hesaplanamıyor, tetik mumunda 1m boşluk: bölme hatası/NaN yok, aday tanımlı bir sebeple düşer ya da alan boş gösterilir. → Task 5, Task 6, Task 7 testleri.

---

## Dosya yapısı (yeni ve değişen)

```
src/shared/signals.ts                 sinyal tipleri (sunucu + arayüz)
src/server/db/migrations/002_signals.sql
src/server/db/signals.ts              sinyal, durum geçişi ve parametre sürümü depoları
src/server/signals/settings.ts        varsayılan sinyal/pozisyon ayarları, parametre sürümü
src/server/signals/snapshot.ts        tetik mumunun açılışındaki seviye anlık görüntüsü
src/server/signals/triggers.ts        tepki ve CRT (saf)
src/server/signals/breakout.ts        kırılım kabulü kurulum durumu (saf)
src/server/signals/plan.ts            hedefler, filtreler, çakışma, R, pozisyon büyüklüğü (saf)
src/server/signals/score.ts           puan bileşenleri (DB okur)
src/server/signals/engine.ts          SignalEngine: TF kapanışı → adaylar → kayıt → olay
src/server/signals/outcome.ts         OutcomeTracker: 1m tarama, 1 sn ile belirsizlik çözümü, MFE/MAE
src/server/signals/stats.ts           istatistik hesabı (saf)
src/server/notify/format.ts           Telegram HTML metinleri (saf)
src/server/notify/queue.ts            öncelikli, hız sınırlı gönderim kuyruğu
src/server/notify/telegram.ts         grammY botu, notifier (olay yolu ↔ Telegram)
src/server/market/recorder.ts         (değişir) uyanıkken OKX kesintisi boşluk satırları
src/server/levels/npoc.ts, engine.ts  (değişir) kayıtlı mumda nPOC dokunuşu, anlık görüntü yardımcıları
src/server/api/app.ts, sse.ts         (değişir) sinyal ve ayar uçları, SSE olayları
src/server/startup.ts, bus.ts         (değişir) bağlama, yeni olaylar
src/web/route.ts, App.tsx             (değişir) Sinyaller sekmesi
src/web/pages/Signals.tsx, components/SignalTable.tsx, SignalStats.tsx, SignalDrawer.tsx, PositionForm.tsx
src/web/signalFormat.ts               arayüz biçim yardımcıları (saf)
src/web/components/Chart.tsx          (değişir) sinyal işaretçileri ve seçili sinyal çizgileri
scripts/replay-signals.ts · scripts/check-profile-1s.ts
docs/design/signals-draft.html        Sinyaller sayfası taslağı (onay kapısı)
```

---

### Task 1: Sinyal tipleri, şema göçü ve depolar

**Files:**
- Create: `src/shared/signals.ts`, `src/server/db/migrations/002_signals.sql`, `src/server/db/signals.ts`
- Test: `test/server/db/signals.test.ts`

**Interfaces:**
- Consumes: `openDb` (göçleri sırayla uygular), `Level`, `Zone`.
- Produces (`src/shared/signals.ts`):
  ```ts
  export type SignalTf = '15m' | '1h' | '4h'
  export type Trigger = 'reaction' | 'crt' | 'breakout'
  export type Direction = 'long' | 'short'
  export type Reason = 'no_target' | 'sl_too_wide' | 'conflict' | 'filtered' | 'dedup' | 'low_score' | 'data_gap'
  export type SignalState = 'open' | 'tp1' | 'tp2' | 'be' | 'sl' | 'timeout' | 'ambiguous'
  export type ScorePart = { key: string; points: number | null } // null = bilinmiyor (puana katılmaz)
  export interface Signal {
    id: number; ts: number /* tetik mumunun kapanışı */; symbol: string; tf: SignalTf; trigger: Trigger; direction: Direction
    entry: number; sl: number; tp1: number; tp2: number | null; score: number; scoreParts: ScorePart[]
    zoneMembers: string[] /* seviye kimlikleri */; families: LevelFamily[]; levelsSnapshot: Level[]
    notes: string[] /* gerekçe ekleri: "ayrıca 15m'de de", diğer uygun bölgeler (spec §10.2(a), §10.4) */
    paramVersion: number; sent: boolean; reasons: Reason[]; primaryState: Reason | null
    state: SignalState; tp1Hit: boolean; rGross: number | null; rNet: number | null; mfeR: number; maeR: number
    resolvedAt: number | null; lastCheckedTs: number; userAction: 'taken' | 'skipped' | null; telegramMsgId: number | null
  }
  export interface SignalUpdate { signalId: number; ts: number; state: SignalState; price: number; rGross: number | null; rNet: number | null }
  ```
- Produces (`db/signals.ts`): `insertSignal(db, s: Omit<Signal, 'id'>): number`; `getSignal(db, id): Signal | null`; `listSignals(db, q: { symbol?: string; tf?: SignalTf; trigger?: Trigger; sent?: boolean; taken?: boolean; paramVersion?: number; fromTs?: number; toTs?: number; limit: number; beforeId?: number }): Signal[]` (yeniden eskiye); `listOpenSignals(db): Signal[]` (`state = 'open' OR (state = 'tp1' AND resolved_at IS NULL)`); `updateSignalOutcome(db, id, patch: Partial<Pick<Signal, 'state' | 'tp1Hit' | 'rGross' | 'rNet' | 'mfeR' | 'maeR' | 'resolvedAt' | 'lastCheckedTs'>>): void`; `insertSignalUpdate(db, u: SignalUpdate): void`; `listSignalUpdates(db, signalId): SignalUpdate[]`; `setUserAction(db, id, a: 'taken' | 'skipped' | null): boolean`; `setTelegramMsgId(db, id, msgId): void`; `findSentByMember(db, symbol, direction, memberIds: string[], sinceTs): Signal[]` (tekrar kuralı için); `upsertParamVersion(db, settingsJson: string, now): number` (aynı JSON varsa mevcut sürüm, yoksa yeni artan sürüm); `getParamVersion(db, v): string | null`.
- Şema (`002_signals.sql`): spec §7.1 `signals`, `signal_updates`, `param_versions` tabloları; `signals` sütunları `Signal`'in her alanını kapsar (`notes`, `families`, `primary_state`, `tp1_hit`, `mfe_r`, `mae_r`, `resolved_at`, `last_checked_ts` dahil); JSON alanlar TEXT; `sent`, `tp1_hit` INTEGER 0/1; indeksler `(symbol, ts)`, `(state)`, `(param_version)`.

- [ ] **Step 1: Başarısız testleri yaz.** Ekle-oku gidiş dönüşü (JSON alanlar dahil); `listSignals` süzgeçleri ve `beforeId` sayfalaması; `listOpenSignals` yalnızca açıkları döner; `findSentByMember` yalnızca `sent=1`, aynı yön, ortak üye ve pencere içindekileri döner; `upsertParamVersion` aynı JSON'a aynı sürümü, farklıya `önceki+1` verir; `openDb` iki kez açılınca `schema_version` 2.
- [ ] **Step 2:** `npx vitest run test/server/db/signals.test.ts` → FAIL.
- [ ] **Step 3:** Uygula.
- [ ] **Step 4:** testler → PASS; `npm run typecheck` → PASS.
- [ ] **Step 5: Commit** — `feat(db): sinyal şeması ve depoları`

---

### Task 2: Uyanıkken OKX kesintisi boşluk satırları (Aşama 1 ön koşulu a)

**Files:**
- Modify: `src/server/market/recorder.ts`, `src/web/systemFormat.ts`
- Test: `test/server/market/recorder.test.ts`, `test/web/systemFormat.test.ts`

**Interfaces:**
- Consumes: `Bus` olayları `stream:status`, `system:wake`; `addGap`.
- Produces: `okx:public` bağlantısı en az 60 sn kopuk kalıp geri gelince, arada `system:wake` olmadıysa, 4 akış (`okx:liquidations`, `okx:funding-predicted`, `okx:oi-1m`, `okx:trades-taker`) için `{ fromTs: kopma anı, toTs: yeniden bağlanma anı, reason: 'outage' }` satırları yazılır. Uyanma olduysa yazılmaz (uyanma yolu `offline` satırlarını zaten yazar). Arayüzde `outage` → "OKX bağlantısı kesildi".

- [ ] **Step 1: Başarısız testleri yaz.** 90 sn kopma → 4 `outage` satırı, doğru aralık; 30 sn kopma → 0; kopma sırasında `system:wake` → 0; iki ardışık kopma → iki ayrı küme; `gapReasonLabel('outage')` → `'OKX bağlantısı kesildi'`.
- [ ] **Step 2:** testler → FAIL. **Step 3:** Uygula. **Step 4:** testler → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(recorder): uyanıkken OKX kesintisi boşluk satırları`

---

### Task 3: Seviye anlık görüntüsü ve kayıtlı mumda nPOC dokunuşu

**Files:**
- Create: `src/server/signals/snapshot.ts`
- Modify: `src/server/levels/npoc.ts`, `src/server/levels/engine.ts`
- Test: `test/server/signals/snapshot.test.ts`, `test/server/levels/npoc.test.ts`, `test/server/levels/engine.test.ts`

**Interfaces:**
- Consumes: `computeStaticLevels(symbol, now, q)`, `ohlcRange`, `vwapSince`, `listManualLevels`, `buildZones`, `zoneTolerance`, `atrWilder`, `queryTfCandles`, `isBucketComplete`, `NpocTracker`, `DEFAULT_LEVEL_SETTINGS`/kv `levelSettings`.
- Produces:
  - `NpocTracker.npocLevelsAt(price: number, ts: number, limits: NpocLimits): Level[]` — `ts` anında dokunulmamış olanlar: oturumu `ts`'den önce bitmiş ve `touchedAt === null || touchedAt >= ts`; yaş ve mesafe süzgeçleri `ts`'ye göre.
  - `NpocTracker.prevDayValueArea(now)` mevcut; `ts` ile çağrılabilir olduğu doğrulanır.
  - `NpocTracker.onStored(h: number, l: number, ts: number): ProfileRow[]` — kayıtlı 1m mumun H/L'siyle de dokunuş işaretler (Aşama 1 ertelenen maddesi: dokunuş yalnızca oluşan mumdan algılanıyordu). `LevelEngine` `candle1m:stored`'da çağırır.
  - `snapshotAt(d: { db; symbol; inst: InstrumentInfo; tracker: NpocTracker; settings: LevelSettings }, openTs: number, closeTs: number): { levels: Level[]; zones: Zone[]; staticZones: Zone[]; tol1h: number }` — sabit seviyeler `computeStaticLevels(symbol, openTs, q)`, nPOC `npocLevelsAt(açılış fiyatı, openTs)`, VA `prevDayValueArea(openTs)`, manuel seviyeler, VWAP_D/VWAP_W **`closeTs`'deki** değer (çapa `openTs`'ye göre: gün/hafta başı); `zones` = tümü, `staticZones` = VWAP hariç (kırılım için); `tol1h = zoneTolerance(açılış fiyatı, ATR14(1h, openTs'den önce tamamlanmış son 100 mum))`.
  - `LevelEngine.trackerFor(symbol): NpocTracker` ve `LevelEngine.settings()` (public yapılır).

- [ ] **Step 1: Başarısız testleri yaz.**
  ```ts
  // gün sınırı lookahead: 2 Aralık 23:45'te açılıp 00:00'da kapanan 15m mum (yükseği günün en yükseği)
  // snapshotAt(openTs=Date.UTC(2026,11,2,23,45), closeTs=Date.UTC(2026,11,3,0,0)).levels
  //   içindeki PDH = 1 Aralık'ın yükseği (2 Aralık'ınki DEĞİL)
  // aynı şekilde pazartesi 00:00 ve ayın 1'i 00:00 sınırları (PWH, PMH)
  // nPOC: tetik mumunun içinde (açılıştan sonra) dokunulan nPOC → npocLevelsAt(..., openTs) içinde VAR
  // VWAP_D değeri = vwapSince(gün başı, closeTs)
  // staticZones içinde VWAP ailesinden üye yok
  // onStored: oluşan güncellemelerde değmeyen ama kayıtlı mumun H/L'si değen nPOC işaretlenir (touchedAt = mum ts)
  ```
- [ ] **Step 2:** testler → FAIL. **Step 3:** Uygula. **Step 4:** testler → PASS (Aşama 1 testleri dahil); typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(levels): tetik anı seviye anlık görüntüsü ve kayıtlı mumda nPOC dokunuşu`

---

### Task 4: Tetikler — seviye tepkisi, CRT ve kırılım kabulü (saf)

**Files:**
- Create: `src/server/signals/triggers.ts`, `src/server/signals/breakout.ts`
- Test: `test/server/signals/triggers.test.ts`, `test/server/signals/breakout.test.ts`

**Interfaces:**
- Consumes: `Candle`, `Zone`, `Direction`.
- Produces:
  ```ts
  export interface TriggerHit { trigger: Trigger; direction: Direction; zone: Zone; entry: number; slBase: number /* tampon öncesi uç */; targetsOverride?: { tp1: number; tp2: number | null } ; note?: string }
  // (a) spec §10.2(a): direnç Z (bar.o < Z.low): h ≥ Z.low && h ≤ Z.high + tolTf && c < Z.low → short (slBase = h).
  //     destek Z (bar.o > Z.high): l ≤ Z.high && l ≥ Z.low − tolTf && c > Z.high → long (slBase = l).
  //     birden çok bölge uygunsa fitil ucuna en yakın olan; diğerleri note'a.
  export function detectReaction(bar: Candle, zones: Zone[], tolTf: number): TriggerHit[]
  // (b) spec §10.2(b): anne mum durumu; süpürme ÖNCE önceki anneye göre, güncelleme SONRA.
  export interface CrtState { mother: Candle | null }
  export function crtStep(state: CrtState, bar: Candle): { state: CrtState; sweep: { direction: Direction; mother: Candle; bothEnds: boolean } | null }
  //     short süpürme: bar.h ≥ m.h && m.l ≤ bar.c ≤ m.h; long: bar.l ≤ m.l && m.l ≤ bar.c ≤ m.h; ikisi birden → bothEnds (sinyal yok).
  //     güncelleme: bar.h ≥ m.h || bar.l ≤ m.l → mother = bar.
  export function crtHit(sweep: NonNullable<ReturnType<typeof crtStep>['sweep']>, bar: Candle, zones: Zone[], tolTf: number): TriggerHit | null
  //     süpürülen uç (short: m.h, long: m.l) bir bölgeye tolTf mesafesinde (içinde ya da kenarına ≤ tolTf) olmalı;
  //     targetsOverride: tp1 = (m.h+m.l)/2, tp2 = karşı uç; giriş zaten %50'yi geçtiyse { tp1: karşı uç, tp2: null }.
  // (c) spec §10.2(c), breakout.ts:
  export interface BreakoutSetup { key: string /* bölge üye kimlikleri */; direction: Direction; low: number; high: number /* kırılım mumunda dondurulmuş */; breakIdx: number; members: string[] }
  export interface BreakoutBook { setups: BreakoutSetup[]; barIdx: number }
  export function breakoutStep(book: BreakoutBook, bar: Candle, staticZones: Zone[], tolTf: number): { book: BreakoutBook; hits: TriggerHit[] }
  //     kırılım: c ≥ Z.high × 1,001 → long kurulum (c ≤ Z.low × 0,999 → short); aynı key için açık kurulum varken yenisi açılmaz.
  //     kabul: kırılımdan sonraki 2 mum Z.high'ın (short: Z.low'un) öbür tarafında kapanmaz; sonrasında herhangi bir geri kapanış iptal.
  //     geri test: kırılımdan sonraki 3.–14. mumlar: l ≤ Z.high + tolTf && c > Z.high → sinyal (slBase = min(Z.low, bar.l)); short ayna.
  //     kurulum başına tek sinyal; 14. mumdan sonra düşer.
  ```

- [ ] **Step 1: Başarısız testleri yaz.** Her kural için en az bir "tetiklenir" ve bir "tetiklenmez" örneği; tepki: aşağıdan açılmamış mum, `tolTf`'yi aşan fitil, iki uygun bölgeden yakın olanın seçimi; CRT: süpürme-önce-güncelleme sırası (süpürme mumu yeni anne olsa da sinyal önceki anneye göre), iki uç birden → `bothEnds`, iç mumlar anneyi değiştirmez, %50 geçilmişse tek hedef, bölgeden uzak süpürme → `crtHit` null; kırılım: 0,1 % altı kapanış kırılım sayılmaz, 2 mum kabul, 3. mumda geri test → sinyal, 2. mumda geri dönüş → iptal, 15. mum → düşer, aynı kurulumdan ikinci sinyal yok, short ayna.
- [ ] **Step 2:** testler → FAIL. **Step 3:** Uygula. **Step 4:** testler → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(signals): tepki, CRT ve kırılım kabulü tetikleri`

---

### Task 5: Hedefler, filtreler, çakışma, R ve pozisyon büyüklüğü (saf)

**Files:**
- Create: `src/server/signals/plan.ts`
- Test: `test/server/signals/plan.test.ts`

**Interfaces:**
- Consumes: `TriggerHit`, `Zone`, `Reason`, `InstrumentInfo`.
- Produces:
  - `selectTargets(hit: TriggerHit, zones: Zone[], tolTf: number): { tp1: number; tp2: number | null } | null` — spec §10.3: yöndeki bölgeler, tetik bölgesi ve yakın kenarı girişe `tolTf`'den yakın olanlar hariç; fiyat = yakın kenar; `targetsOverride` varsa o; hedef yoksa `null` (→ `no_target`).
  - `applyStops(hit, atr: number, bufferMult = 0.25, minAtr = 0.3, maxPct = 0.03): { sl: number } | { reason: 'sl_too_wide' }` — SL = slBase ± tampon; `|giriş−SL| < minAtr·atr` ise genişletilir; `> maxPct·giriş` ise düşer.
  - `rMultiple(direction, entry, sl, price): number`; `netR(rGross: number, entry: number, sl: number, feePct: number): number` = `rGross − 2·feePct/100·entry/|entry−sl|`.
  - `resolveConflicts(cands: Array<{ tf: SignalTf; trigger: Trigger; direction: Direction }>): { keep: number[]; conflict: number[]; superseded: number[] }` — sembol × kapanış başına; aynı yönde en yüksek TF, sonra CRT > tepki = kırılım; zıt yönler → hepsi `conflict`. `superseded` = aynı yönde kaybedenler; ayrı aday olarak kaydedilmez, motor kazananın `notes` alanına "ayrıca <tf>'de de" ekler.
  - `primaryState(reasons: Reason[]): Reason | null` — öncelik `data_gap` > `no_target` > `sl_too_wide` > `conflict` > `filtered` > `dedup` > `low_score`.
  - `positionSize(entry, sl, inst: InstrumentInfo, pos: { balance: number | null; riskPct: number }): { contracts: number; coin: number; notional: number; minLeverage: number } | null` — spec §10.6; bakiye yoksa ya da sonuç < lotSz ise `null`; `entry === sl` → `null`.

- [ ] **Step 1: Başarısız testleri yaz.** Hedef: tetik bölgesi atlanır, çok yakın bölge atlanır, TP2 yoksa `tp2: null`, hiç hedef yok → `null`; SL genişletme ve %3 düşürme; `rMultiple` long/short; `netR` örnek (`giriş 100000, SL 99500, ücret 0,05 → maliyet 0,4R`); çakışma örnekleri (15m long + 4h long → 4h kalır; aynı TF CRT + tepki → CRT; long + short → ikisi de conflict); `primaryState` önceliği; `positionSize` örneği (`bakiye 10000, %1, giriş 94310, SL 93880, ctVal 0,01, lotSz 0,01` → kontrat ve kaldıraç değerleri) ve `null` durumları.
- [ ] **Step 2:** testler → FAIL. **Step 3:** Uygula. **Step 4:** testler → PASS.
- [ ] **Step 5: Commit** — `feat(signals): hedef, filtre, çakışma ve pozisyon hesabı`

---

### Task 6: Güven puanı bileşenleri

**Files:**
- Create: `src/server/signals/score.ts`
- Test: `test/server/signals/score.test.ts`

**Interfaces:**
- Consumes: `getOi`, `getFunding`, liquidations tablosu (zamanında olanlar: `late = 0`), `queryTfCandles`/`getCandles`, `sma`.
- Produces: `scoreParts(d: { db; symbol; tf: SignalTf; trigger: Trigger; direction: Direction; zone: Zone; bar: Candle; prevBars: Candle[] /* tetikten önceki ≥20 TF mumu */; closeTs: number }): ScorePart[]` ve `totalScore(parts: ScorePart[]): number` (yalnızca `points !== null` toplanır). Bileşen anahtarları ve puanlar (spec §10.5):
  - `trigger`: CRT 30, tepki 25, kırılım 25.
  - `families`: bölgedeki ek her aile +8 (en çok 3 ek → +24).
  - `htf`: bölgede `weekly` ya da `monthly` aile varsa +10.
  - `tf4h`: TF 4h ise +5.
  - `liq`: son 60 dk (closeTs'ye kadar) zamanında gelmiş OKX likidasyonları; tepki/CRT'de LONG → `liqSide='long'`, SHORT → `'short'`; kırılımda tersi; toplam notional ≥ 1.000.000 → +10, değilse 0; o 60 dk'yı kesen bir `gaps` satırı (`okx:liquidations`) varsa `null`.
  - `oi`: 30 dk'lık coin OI değişimi (1m kayıtlardan); tepki/CRT'de ≤ −%0,5, kırılımda ≥ +%0,5 → +10; yeterli örnek yoksa `null`.
  - `funding`: son tahmini oran 8 saate normalize; LONG ve `r8 ≤ −0,0002` ya da SHORT ve `r8 ≥ 0,0005` → +10; son 10 dk'da örnek yoksa `null`.
  - `volume`: tetik mumu hacmi ≥ 2 × önceki 20 mumun ortalaması → +5; 20 mum yoksa `null`.
  - `taker`: yalnızca kırılım; tetik mumunun tüm 1m'lerinde `takerCoverage = 1` ise alıcı payı (LONG ≥ 0,55; SHORT ≤ 0,45) → +5, değilse 0; kapsam eksikse `null`; tepki/CRT'de bileşen yok.
  - `macro`: bu aşamada her zaman `null` (P2-K2).

- [ ] **Step 1: Başarısız testleri yaz.** Her bileşen için puanlı / puansız / `null` örneği (geçici DB'ye elle yazılmış OI, funding, likidasyon, mum verisiyle); `totalScore` `null`ları atlar; örnek toplam: CRT + 2 aile + haftalık + 4h + likidasyon = 30+8+10+5+10 = 63.
- [ ] **Step 2:** testler → FAIL. **Step 3:** Uygula. **Step 4:** testler → PASS.
- [ ] **Step 5: Commit** — `feat(signals): güven puanı bileşenleri`

---

### Task 7: Sinyal ayarları, parametre sürümü ve SignalEngine

**Files:**
- Create: `src/server/signals/settings.ts`, `src/server/signals/engine.ts`
- Modify: `src/server/bus.ts`
- Test: `test/server/signals/settings.test.ts`, `test/server/signals/engine.test.ts`

**Interfaces:**
- Consumes: Task 1–6 çıktıları, `LevelEngine.trackerFor/settings`, `Bus`, `findMissingMinutes`, `atrWilder`, `queryTfCandles`, `tfStart`, `kvGet`.
- Produces:
  - `settings.ts`: `interface SignalSettings { timeframes: SignalTf[]; crtTimeframes: SignalTf[]; bufferAtr: number; minSlAtr: number; maxSlPct: number; minR: number; minScore: number; dedupHours: number; timeoutBars: number; breakoutAcceptBars: number; breakoutRetestTo: number; breakoutBufferPct: number }` ve `DEFAULT_SIGNAL_SETTINGS` = `{ ['15m','1h','4h'], ['1h','4h'], 0.25, 0.3, 0.03, 1.5, 50, 4, 48, 2, 14, 0.001 }`; `interface PositionSettings { balance: number | null; riskPct: number; feePct: number }`, `DEFAULT_POSITION_SETTINGS = { balance: null, riskPct: 1, feePct: 0.05 }`; `loadSignalSettings(db)`, `loadPositionSettings(db)`, `savePositionSettings(db, p)` (doğrulama: bakiye null ya da > 0; risk 0,05–10; ücret 0–0,5), `currentParamVersion(db, levelSettings, signalSettings, now): number` (sinyal ayarları + seviye ayarlarının sürümü etkileyen alanları — spec §10.5 — tek JSON olarak `upsertParamVersion`).
  - `bus.ts`: yeni olaylar `'signal:new': Signal` (her aday, gönderilsin gönderilmesin) ve `'signal:update': { signal: Signal; update: SignalUpdate }`.
  - `class SignalEngine { constructor(d: { db; bus; instruments; levels: LevelEngine; now?: () => number }); start(): void; stop(): void; warmUp(): void }`
    - `warmUp()`: her sembol × CRT TF için son 200 kapanmış mumla `crtStep` durumunu kurar (sinyal üretmeden); kırılım defterleri boş başlar (P2-K4). `start()` öncesi çağrılır.
    - `candle1m:stored` `live: true` ve `now − (candle.ts + MIN) ≤ 60_000` iken: `end = candle.ts + MIN`; her ayarlı TF için `tfStart(end, tf) === end` ise TF mumu kapanmıştır → `findMissingMinutes` tetik mumunun aralığında boşluk bulursa aday `data_gap` ile kaydedilir ve devam edilmez; değilse: ATR14(TF) (tetik dahil son 100 mum), `tolTf`, `snapshotAt(openTs, end)`, tepki + (CRT TF ise) CRT + kırılım adımı → `TriggerHit`'ler → hedef, durak, R(TP1) ≥ minR, puan → aynı kapanıştaki tüm TF'lerin adayları toplanınca `resolveConflicts`, sonra tekrar kuralı (`findSentByMember`, 4 sa) → `primaryState` → `sent = (reasons boş)` → `insertSignal` + `'signal:new'`.
    - `live: false` mumlar CRT/kırılım durumunu ilerletir ama sinyal üretmez (yeniden bağlanma sonrası tutarlılık için).
    - Hiçbir aday için `levelsSnapshot` = tetik bölgesinin üyeleri ve hedef bölgelerin üyeleri (tam liste değil).

- [ ] **Step 1: Başarısız testleri yaz.**
  - ayarlar: varsayılanlar; `savePositionSettings` geçersiz değerleri reddeder; `currentParamVersion` aynı ayarla aynı, değişik `minR` ile yeni sürüm.
  - motor (geçici DB + sentetik 1m dizileri + gerçek `LevelEngine`): (1) PDL'ye fitil atıp üstünde kapanan 1h mum → `sent: true` LONG tepki sinyali, giriş = kapanış, SL = fitil − 0,25·ATR, TP1 = yukarıdaki en yakın bölge kenarı; (2) aynı senaryo `live: false` → aday yok; (3) 61 sn gecikmeli işlenen kapanış → aday yok; (4) tetik mumunda 1m boşluğu → `data_gap`; (5) R(TP1) < 1,5 → `sent: false`, `reasons: ['filtered']`; (6) 4 sa içinde aynı üyeyle ikinci sinyal → `dedup`; (7) aynı kapanışta 15m long + 1h long → yalnızca 1h kaydedilir ve `notes` içinde "ayrıca 15m'de de" yazar (spec §10.4: diğerleri gerekçeye eklenir; ayrı aday kaydı yok); (8) **lookahead:** 00:00 UTC'de kapanan 1h mum kendi yükseğiyle PDH süpürmesi sayılmaz; (9) `warmUp` sonrası CRT süpürmesi doğru anneyle sinyal üretir.
- [ ] **Step 2:** testler → FAIL. **Step 3:** Uygula. **Step 4:** testler → PASS (tüm paket); typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(signals): sinyal motoru, ayarlar ve parametre sürümü`

---

### Task 8: Sonuç takibi (OutcomeTracker)

**Files:**
- Create: `src/server/signals/outcome.ts`
- Test: `test/server/signals/outcome.test.ts`, `test/helpers/fakeOkx.ts` (1 sn mumlar için genişlet)

**Interfaces:**
- Consumes: `listOpenSignals`, `updateSignalOutcome`, `insertSignalUpdate`, `getCandles`, `OkxRest` (`/api/v5/market/history-candles`, `bar=1s`), `rMultiple`, `netR`, `loadPositionSettings` (ücret), `Bus`.
- Produces: `class OutcomeTracker { constructor(d: { db; bus; rest: OkxRest; now?: () => number }); start(): void; stop(): void; resolveAll(): Promise<void> }` — `candle1m:stored` (canlı ya da değil) ve `catchup:done` olaylarında, aynı anda tek çalışma olacak şekilde (`resolveAll` sıraya girer) her açık sinyal için `lastCheckedTs`'den son kayıtlı muma kadar tarar. Kurallar (spec §10.7):
  - Tarama tetik kapanışından sonraki ilk 1m mumdan başlar.
  - TP1 öncesi: SL'ye değme → `sl` (−1R); TP1'e değme → `tp1` (`tp1Hit = true`), sonra SL girişe çekilmiş sayılır ve BE kontrolü **sonraki** mumda başlar; tek hedefli sinyalde TP1 → çözüldü, R = R1.
  - TP1 sonrası: TP2 → `tp2` (`0,5·R1 + 0,5·R2`); girişe dönüş → `be` (`0,5·R1`); aynı mumda TP2 ve giriş → `be`.
  - TP1 öncesi aynı 1m mumda hem TP1 hem SL → o dakikanın 1 sn mumları istenir (tek istek) ve ilk dokunana göre karar; 1 sn verisi yoksa/hata → `ambiguous` (kazanç sayılmaz, `rGross = −1` saklanır, istatistik bunu karar dışı sayar).
  - `timeoutBars` (48) × TF süresi dolunca: TP1 öncesi `timeout` (R = kapanıştaki R), sonrası `0,5·R1 + 0,5·R(kapanış)`.
  - MFE/MAE (R cinsinden) her mumda güncellenir; her durum değişiminde `insertSignalUpdate` + `'signal:update'`; `rNet` = `netR(rGross, …, feePct)`.
  - Gönderilmemiş adaylar da aynı şekilde sonuçlanır.

- [ ] **Step 1: Başarısız testleri yaz.** LONG: SL → −1; TP1 sonra TP2 → `0,5·R1+0,5·R2`; TP1 sonra BE; TP1 mumunda girişe de değmesi BE sayılmaz (sonraki mumdan başlar); tek hedef → R1; belirsiz dakika + sahte 1 sn verisi (önce SL) → `sl`; 1 sn verisi yok → `ambiguous`; zaman aşımı TP1 öncesi/sonrası; SHORT aynaları; REST ile sonradan dolan mumlar (`catchup:done`) çözümü tetikler; aynı anda iki `resolveAll` çağrısı tek tarama yapar; `netR` değerleri.
- [ ] **Step 2:** testler → FAIL. **Step 3:** Uygula. **Step 4:** testler → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(signals): sonuç takibi, belirsiz dakika çözümü, MFE/MAE`

---

### Task 9: Tekrar oynatma betiği (kabul aracı)

**Files:**
- Create: `scripts/replay-signals.ts`
- Modify: `package.json` (`replay:signals` betiği)
- Test: `test/scripts/replay.test.ts` (küçük sentetik veriyle uçtan uca)

**Interfaces:**
- Consumes: `openDb`, `getCandles`, `upsertCandles`, `LevelEngine`, `SignalEngine`, `OutcomeTracker`, `Bus`.
- Produces: `replaySignals(o: { sourceDb: DatabaseSync; symbols: InstrumentInfo[]; fromTs: number; toTs: number; warmDays: number; rest?: OkxRest }): Promise<{ signals: Signal[] }>` — `warmDays` öncesi geçmişi geçici bellek DB'sine kopyalar, sonra `[fromTs, toTs)` 1m mumlarını sırayla geçici DB'ye yazıp `candle1m:stored` (`live: true`) yayar; motorun "60 sn içinde işlendi" kontrolü için `now` mum bitişine ayarlanır. Telegram yok. Betik: `npm run replay:signals -- --days 14` → `DB_PATH` kaynağını **salt okunur** açar, tabloyu ve özetini (gönderilen/gönderilmeyen sayıları, durum dağılımı, ortalama R) yazdırır.

- [ ] **Step 1: Başarısız test yaz.** Sentetik veride bilinen bir tepki senaryosu: `replaySignals` tam bir sinyal döndürür ve sonucu çözülmüştür; kaynak DB değişmez.
- [ ] **Step 2:** FAIL. **Step 3:** Uygula. **Step 4:** PASS.
- [ ] **Step 5: Canlı çalıştır:** uygulayıcı `data/radar.db`'nin geçici bir **kopyasıyla** `DB_PATH=<kopya> npm run replay:signals -- --days 14` → çıktıyı rapora koy (sinyal sayısı, örnekler, sonuçlar); kopyayı sil. `data/radar.db`'ye yazılmaz.
- [ ] **Step 6: Commit** — `feat(scripts): sinyal tekrar oynatma`

---

### Task 10: Telegram biçimlendirme ve gönderim kuyruğu (saf)

**Files:**
- Create: `src/server/notify/format.ts`, `src/server/notify/queue.ts`
- Test: `test/server/notify/format.test.ts`, `test/server/notify/queue.test.ts`

**Interfaces:**
- Consumes: `Signal`, `SignalUpdate`, `formatPrice`, `formatPct`, `formatTR`, `positionSize`.
- Produces:
  - `escapeHtml(s)`; `signalMessage(s: Signal, o: { inst: InstrumentInfo; pos: PositionSettings; test?: boolean }): { text: string; buttons: Array<{ text: string; data: string }> }` (`test: true` → başa "🧪 TEST" satırı, buton yok; P2-K8) — spec §12.3 düzeni (yön emojisi, sembol kısa adı BTC/ETH, TF, güven; tetik + bölge üyeleri; giriş/SL/%; TP1/TP2 ve R; bilinen puan bileşenlerinden "Destek" satırı; pozisyon satırı yalnızca `positionSize` doluysa); butonlar `✅ Girdim` → `t:<id>`, `❌ Geçtim` → `k:<id>`; metin ≤ 4096 karakter.
  - `updateMessage(s: Signal, u: SignalUpdate): string` — `🎯 TP1 geldi · BTC LONG #128 · +1,8R — stopu girişe çekmeyi düşün` ve TP2/SL/BE/zaman aşımı/belirsiz karşılıkları.
  - `startReply(chatId: number, configured: boolean): string` — P2-K1 metni.
  - `class SendQueue { constructor(o: { send: (job: SendJob) => Promise<void>; now?: () => number; sleep?: (ms: number) => Promise<void>; minGapMs?: number /* 1000 */ }); push(job: SendJob): void; drain(): Promise<void>; stop(): void }` — `SendJob = { priority: 0 | 1 | 2 /* 0 = sinyal */; ... }`; öncelik sırası, sohbet başına ≥ 1 sn aralık; gönderim hatası `retry_after` (sn) taşıyorsa o kadar bekleyip aynı işi yeniden dener; 403 (bot engellendi) ve 400 hataları günlüğe yazılıp iş bırakılır; ağ hatasında 5 sn → 60 sn yeniden deneme.

- [ ] **Step 1: Başarısız testleri yaz.** HTML kaçışı (`<`, `>`, `&` içeren etiket); örnek sinyal metninin satırları (Türkçe sayılar); pozisyon satırı bakiye yokken yok; 4096 sınırı; kuyruk: sinyal işi sessiz işlerin önüne geçer; 1 sn aralık (sahte saat); 429 + `retry_after: 3` → 3 sn bekleyip yeniden gönderir; 403 → bırakır ve sonraki işe geçer.
- [ ] **Step 2:** FAIL. **Step 3:** Uygula. **Step 4:** PASS.
- [ ] **Step 5: Commit** — `feat(notify): Telegram mesaj biçimleri ve öncelikli kuyruk`

---

### Task 11: Telegram botu ve bildirim bağlantısı

**Files:**
- Create: `src/server/notify/telegram.ts`
- Modify: `package.json` (grammy), `src/server/config.ts`
- Test: `test/server/notify/telegram.test.ts`

**Interfaces:**
- Consumes: `grammy` (`Bot`, `InlineKeyboard`; testlerde bot API'si sahte `transformer` ya da enjekte edilen `api` arayüzüyle), `SendQueue`, `signalMessage`, `updateMessage`, `startReply`, `setUserAction`, `setTelegramMsgId`, `getSignal`, `Bus` (`signal:new`, `signal:update`), `loadPositionSettings`.
- Produces:
  - `loadConfig` yeni alanlar: `telegramToken: string | null`, `telegramChatId: number | null` (sayı değilse `null` + uyarı).
  - `class TelegramNotifier { constructor(d: { db; bus; instruments; token: string | null; chatId: number | null; botFactory?: (token) => BotLike; now? }); start(): Promise<void>; stop(): Promise<void>; readonly status: 'disabled' | 'unbound' | 'running' | 'error' }`
    - token yoksa `disabled` (hiçbir ağ çağrısı yok).
    - token var, sohbet yok → `unbound`: yalnızca `/start` yanıtı (P2-K1), sinyal gönderilmez.
    - `running`: long polling (`bot.start()`); `signal:new` ve `sent: true` → öncelik 0, sesli; mesaj kimliği `setTelegramMsgId`; `signal:update` → yalnızca `sent: true` sinyaller için, öncelik 2, sessiz, `reply_to_message_id` = sinyal mesajı.
    - Callback: yalnızca yapılandırılmış sohbetten; `t:<id>`/`k:<id>` → `setUserAction`; her basışta `answerCallbackQuery`; mesaj düğmeleri seçimi gösterecek şekilde güncellenir (`✅ Girdin` / `❌ Geçtin`); geç işlenen (açılışta kuyrukta bekleyen) basışlarda `answerCallbackQuery` hatası yutulmaz ama işlem devam eder (günlüğe yazılır).
    - Ağ/token hatası uygulamayı durdurmaz; `status = 'error'` ve 60 sn sonra yeniden başlatılır.
    - `/test` (P2-K8): yalnızca yapılandırılmış sohbetten; son kayıtlı sinyalin (yoksa sabit örnek sinyalin) `signalMessage(..., { test: true })` metni gönderilir.
  - `Health` bağımlılıklarına `telegramStatus?: () => string` eklenir; `snapshot()` `telegram` alanını döner (Sistem sayfası için).

- [ ] **Step 1: Başarısız testleri yaz** (sahte bot ile, gerçek ağ yok). Token yok → `disabled`, çağrı yok; sohbet yok → `/start` yanıtı kimliği içerir, sinyal gitmez; `running`: gönderilen sinyal → 1 mesaj + 2 buton, `telegram_msg_id` kaydı; `sent: false` aday → mesaj yok; güncelleme → yanıt olarak sessiz mesaj; yabancı sohbetten callback ve `/test` → yok sayılır; `t:` basışı → `user_action = 'taken'`, `answerCallbackQuery` çağrıldı; `/test` → "TEST" etiketli, butonsuz mesaj; bot API 401 → `error`, süreç ayakta.
- [ ] **Step 2:** FAIL. **Step 3:** `npm view grammy version` → `npm i -E grammy@<sürüm>`; uygula. **Step 4:** PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(notify): Telegram botu ve sinyal bildirimleri`

---

### Task 12: API uçları, istatistik ve SSE olayları

**Files:**
- Create: `src/server/signals/stats.ts`
- Modify: `src/server/api/app.ts`, `src/server/api/sse.ts`
- Test: `test/server/signals/stats.test.ts`, `test/server/api/app.test.ts`

**Interfaces:**
- Consumes: Task 1, 7 depoları ve ayarları, `Bus`.
- Produces:
  - `computeStats(rows: Signal[]): { totals: { n: number; decided: number; tp1Pct: number | null; tp2Pct: number | null; slPct: number | null; avgRGross: number | null; avgRNet: number | null; ambiguous: number; timeout: number; open: number }; breakdown: Array<{ trigger: Trigger; tf: SignalTf; family: LevelFamily; n: number; decided: number; hitRate: number | null; avgRGross: number | null; avgRNet: number | null; lowSample: boolean; familyCountAvg: number }> }` — karar verilmiş = `sl | tp1 (çözülmüş) | tp2 | be`; `hitRate` = TP1'e ulaşanlar ÷ karar verilmiş; `ambiguous` ortalama R'ye −1 olarak girer ama karar sayısına girmez; çok aileli sinyal her ailesinin satırında sayılır; `lowSample = decided < 100`.
  - Uçlar (hepsi mevcut güvenlik ara katmanının arkasında):
    - `GET /api/signals?symbol&tf&trigger&sent=all|sent|unsent&taken=all|taken&version&from&to&limit&beforeId` → `Signal[]` (varsayılan `sent`, limit 50, en çok 200).
    - `GET /api/signals/:id` → `{ signal: Signal; updates: SignalUpdate[] }` ya da 404.
    - `GET /api/signals/stats?symbol&version&sent&taken` → `computeStats` çıktısı.
    - `POST /api/signals/:id/action` `{ action: 'taken' | 'skipped' | null }` → 200 / 400 / 404.
    - `GET /api/settings/position` → `PositionSettings`; `PUT /api/settings/position` (JSON) → doğrulama hatasında 400.
    - `GET /api/settings/signal` → `{ settings: SignalSettings; paramVersion: number }` (salt okunur, P2-K5).
  - SSE: `signal:new` → olay `signal`; `signal:update` → olay `signalUpdate`.

- [ ] **Step 1: Başarısız testleri yaz.** `computeStats` örnek veriyle (yüzdeler, belirsiz/zaman aşımı hariç tutma, çok aile sayımı, `lowSample`); uçlar: süzgeçler ve sayfalama, 404'ler, geçersiz eylem 400, ayar doğrulaması, SSE `signal` olayı okunur.
- [ ] **Step 2:** FAIL. **Step 3:** Uygula. **Step 4:** PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(api): sinyal, istatistik ve ayar uçları; SSE sinyal olayları`

---

### Task 13: Sinyaller sayfası görsel taslağı — **kullanıcı onayı kapısı**

**Files:**
- Create: `docs/design/signals-draft.html`, `docs/design/signals-draft.png`

- [ ] **Step 1:** `impeccable` becerisiyle, onaylı `docs/design/ui-direction.md` belirteçlerini ve Aşama 1 ekranlarının düzenini kullanarak spec §13.2'deki Sinyaller sayfasının statik taslağını hazırla: üst kartlar (toplam, TP1 %, TP2 %, SL %, ortalama brüt/net R, belirsiz/zaman aşımı), "Hepsi / Girdiklerim" geçişi, parametre sürümü seçici, "gönderilmeyenleri göster" geçişi, dağılım tablosu ("örnek az" soluk satırlar, n sütunu), liste ve süzgeçler, detay çekmecesi (sinyal anı grafiği, puan bileşenleri, gönderilmeme sebepleri, durum zaman çizelgesi, MFE/MAE, girdim/geçtim düzeltme), "Pozisyon ve ücret" formu. Veriler: Task 9 tekrar oynatma çıktısından gerçek sinyaller (yoksa gerçekçi örnekler, "örnek" etiketiyle).
- [ ] **Step 2:** Kullanıcıya göster ve onay/değişiklik iste. **Onay gelmeden Task 14'e geçme.**
- [ ] **Step 3:** Onaylanan kararları `docs/design/ui-direction.md`'ye "Sinyaller sayfası" bölümü olarak ekle.
- [ ] **Step 4: Commit** — `docs(design): onaylanan Sinyaller sayfası taslağı`

---

### Task 14: Sinyaller sayfası — liste, istatistik ve pozisyon formu

**Files:**
- Create: `src/web/pages/Signals.tsx`, `src/web/components/SignalStats.tsx`, `src/web/components/SignalTable.tsx`, `src/web/components/PositionForm.tsx`, `src/web/signalFormat.ts`
- Modify: `src/web/route.ts` (`TabId` + `'sinyaller'`), `src/web/App.tsx`, `src/web/api.ts`, `src/web/useStream.ts` (`signal`, `signalUpdate` olayları), `src/web/styles.css`
- Test: `test/web/signalFormat.test.ts`, `test/web/route.test.ts`

**Interfaces:**
- Consumes: Task 12 uçları ve SSE olayları, onaylı taslak.
- Produces: Sinyaller sekmesi (`?t=sinyaller`); istatistik kartları ve dağılım tablosu (`lowSample` soluk + "örnek az"); süzgeçli, sayfalanan liste (yeni sinyaller SSE ile başa eklenir, durum güncellemeleri yerinde değişir); "Pozisyon ve ücret" formu (PUT, hata satır içinde); `signalFormat.ts` saf yardımcıları: durum etiketleri (`open` → "Açık", `tp1` → "TP1", `tp2` → "TP2", `be` → "Başa baş", `sl` → "Stop", `timeout` → "Zaman aşımı", `ambiguous` → "Belirsiz"), tetik etiketleri ("Seviye tepkisi", "CRT süpürmesi", "Kırılım kabulü"), gerekçe etiketleri, R biçimi (`+1,8R`, `−1,0R`).

- [ ] **Step 1: Başarısız testleri yaz.** `signalFormat` etiketleri ve R biçimi; `parseRoute('?t=sinyaller')`.
- [ ] **Step 2:** FAIL. **Step 3:** Uygula. **Step 4:** PASS; typecheck ve build → PASS.
- [ ] **Step 5: Çalışırken doğrula** (geçici DB kopyası + tekrar oynatma ile dolmuş sinyaller ya da gerçek): liste, süzgeçler, kartlar, tablo, form; 390 px tek sütun; ekran görüntüsü taslakla karşılaştırılır.
- [ ] **Step 6: Commit** — `feat(web): Sinyaller sayfası`

---

### Task 15: Sinyal detay çekmecesi ve Panel işaretçileri

**Files:**
- Create: `src/web/components/SignalDrawer.tsx`
- Modify: `src/web/components/Chart.tsx`, `src/web/pages/Panel.tsx`, `src/web/pages/Signals.tsx`, `src/web/chart/levelsToLines.ts` (gerekirse)
- Test: `test/web/signalMarkers.test.ts`

**Interfaces:**
- Consumes: `GET /api/signals/:id`, `POST /api/signals/:id/action`, Lightweight Charts `createSeriesMarkers`, `createPriceLine`.
- Produces:
  - Çekmece: sinyal anının grafiği (tetik kapanışı etrafında TF mumları, `levelsSnapshot` çizgileri, giriş/SL/TP çizgileri), puan bileşenleri ("bilinmiyor" olanlar ayrı gösterilir), gönderilmediyse sebepler, durum zaman çizelgesi (Türkiye saati), MFE/MAE, girdim/geçtim düzeltme.
  - Panel: görünür aralıktaki gönderilmiş sinyaller ok işaretçisi (LONG ↑ altta, SHORT ↓ üstte); işaretçiye ya da Sinyaller listesinde bir satıra tıklayınca seçili sinyalin giriş/SL/TP1/TP2 çizgileri Panel grafiğinde gösterilir (`?sig=<id>`), "Seçimi kaldır" ile silinir.
  - Saf `signalMarkers(signals: Signal[], tf: Tf, shiftMs: number): SeriesMarker[]` ve `signalLines(s: Signal): Array<{ price; title; color; style }>`.

- [ ] **Step 1: Başarısız test yaz.** `signalMarkers`: işaretçi zamanı = tetik mumunun açılışı + TR kaydırması, yön/şekil/konum; `signalLines`: TP2 yoksa 3 çizgi.
- [ ] **Step 2:** FAIL. **Step 3:** Uygula. **Step 4:** PASS; typecheck ve build → PASS.
- [ ] **Step 5: Çalışırken doğrula:** çekmece açılır, girdim/geçtim değişir ve kalıcıdır, Panel'de işaretçi ve çizgiler doğru fiyatlarda.
- [ ] **Step 6: Commit** — `feat(web): sinyal detayı ve grafik işaretçileri`

---

### Task 16: Hacim profili 1 sn karşılaştırması (Aşama 1 ön koşulu b)

**Files:**
- Create: `scripts/check-profile-1s.ts`
- Modify: `package.json` (`check:profile` betiği)

**Interfaces:**
- Consumes: `OkxRest` (`history-candles`, `bar=1s`, 300/istek), `buildProfile`, `rowSizeFor`, `getCandles`, `openDb` (salt okunur).
- Produces: Son N günün (varsayılan 3) her günü ve her sembol için: 1m mumlardan profil (mevcut yöntem) ile 1 sn mumlardan profil (her saniyenin hacmi `volCcyQuote/volCcy` fiyatına) karşılaştırması; POC/VAH/VAL fark satır sayısı tablosu; herhangi bir günde POC farkı > 2 satırsa çıkış kodu 1 ve "yöntem gözden geçirilmeli" mesajı.

- [ ] **Step 1:** Uygula (saf karşılaştırma fonksiyonu için küçük bir birim testi: aynı profiller → 0 satır fark).
- [ ] **Step 2: Canlı çalıştır:** `npm run check:profile -- --days 3` (gün başına ~288 istek, sembol başına birkaç dakika) → tabloyu rapora koy. POC farkı > 2 satır çıkarsa **dur ve kontrolcüye bildir** (karar kullanıcıya gider).
- [ ] **Step 3: Commit** — `feat(scripts): hacim profili 1 sn karşılaştırması`

---

### Task 17: Bağlama, README ve Aşama 2 kabulü

**Files:**
- Modify: `src/server/startup.ts`, `src/server/main.ts` (gerekirse), `README.md`, `.env.example`, `src/web/pages/System.tsx` (Telegram durumu)
- Test: `test/server/startup.test.ts`

**Interfaces:**
- Consumes: tüm görevler.
- Produces:
  - `startApp`: `SignalEngine` (`warmUp` ilk başarılı yakalamadan ve `engine.init()`'ten sonra, sonra `start`), `OutcomeTracker` (`start` + her `catchup:done` sonrası `resolveAll`), `TelegramNotifier` (`start`; hata uygulamayı durdurmaz), `stop()` hepsini kapatır.
  - Sistem sayfası Telegram durumunu gösterir ("Kapalı — token yok", "Sohbet bağlı değil", "Çalışıyor", "Hata").
  - README: Telegram kurulumu (BotFather → token → `.env` `TELEGRAM_BOT_TOKEN` → bota `/start` → gelen kimliği `.env` `TELEGRAM_CHAT_ID` → yeniden başlat), Sinyaller sayfası, `replay:signals` ve `check:profile` betikleri; `.env.example`'a iki yorumlu satır.
- [ ] **Step 1: Başarısız test yaz.** Sahte fetch/WS/bot ile: canlı kapanışta sinyal kaydı ve `signal` SSE olayı; uyanma sonrası REST ile dolan saatlerde sinyal yok ama açık sinyal sonuçlanır; token yokken uygulama normal çalışır; `stop()` zamanlayıcı bırakmaz.
- [ ] **Step 2:** FAIL. **Step 3:** Uygula. **Step 4:** `npm run typecheck && npm test && npm run build` → PASS.
- [ ] **Step 5: Kabul** (kontrolcü):
  1. `npm run replay:signals -- --days 30` çıktısı kullanıcıya gösterilir (sıklık, örnekler, sonuçlar).
  2. Uygulama gerçek veritabanıyla çalışır; Sinyaller sayfası ve Panel işaretçileri gerçek/tekrar oynatılmış verilerle kontrol edilir.
  3. Kullanıcı BotFather'dan botu oluşturup token'ı ve sohbet kimliğini `.env`'ye **kendisi** yazar; uygulama yeniden başlatılır; Sistem sayfası "Çalışıyor" gösterir; kullanıcı bota `/test` yazar ve "TEST" etiketli örnek sinyal mesajını görür (P2-K8); ilk gerçek sinyal geldiğinde "Girdim" butonu Sinyaller sayfasına yansır.
  4. Uyku testi: açık bir sinyal varken dizüstü uyutulur; uyanınca sonuç doğru ve takip mesajı tek kez gider.
- [ ] **Step 6: Commit** — `feat: Aşama 2 bağlantısı, README ve kabul`

---

## Spec kapsamı (Aşama 2)

| Spec | Görev |
|---|---|
| §10.1 temel kurallar, anlık görüntü, `tol_tf`, ATR tamponu | 3, 7 |
| §10.2 tetikler (a)(b)(c) | 4 |
| §10.3 hedefler | 5 |
| §10.4 filtreler, çakışma, tekrar, öncelik, tüm adayların saklanması | 5, 7 |
| §10.5 puan ve parametre sürümü | 6, 7 |
| §10.6 pozisyon büyüklüğü | 5, 10, 12, 14 |
| §10.7 sonuç takibi | 8 |
| §12.1–12.3 Telegram kurulum, kuyruk, mesajlar, butonlar, takip yanıtları | 10, 11, 17 |
| §13.1 sinyal işaretçileri ve seçili sinyal çizgileri | 15 |
| §13.2 Sinyaller sayfası | 12–15 |
| §18.2 "bitti" ölçütü | 9, 17 |
| Aşama 1 ön koşulları: uyanıkken kesinti satırları, 1 sn profil kontrolü, kayıtlı mumda nPOC dokunuşu | 2, 16, 3 |

Aşama 2'de **yok** (sonraki planlar): 33 olay dedektörü ve Uyarılar sayfası, kanallar/bekleme/sessiz saatler, "1 sa sustur", başlangıç özeti, makro takvim (puandaki makro bileşeni), Bybit ve Hyperliquid akışları, otomatik başlatma betiği.
