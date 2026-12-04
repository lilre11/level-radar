# Derin Seviyeler Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fiyatın altında ve üstündeki eski kilit seviyeleri, 2020'den beri 1H mumlardan üretip mevcut ailelere (aylık, nPOC, değer alanı) eklemek. Böylece bölgelere, sinyal puanına ve dokunma olaylarına aynı kurallarla girerler.

**Architecture:**
- **Depo:** yeni `candles_1h` tablosu. OKX `history-candles` ile 2020-01-01'e kadar geri doldurulur, saatlik olarak güncel tutulur.
- **Hesap:** `DeepTracker` (sembol başına) eski ay/yıl uçlarını `deep_extremes` tablosuna, eski H/A ve yıllık profilleri mevcut `profiles` tablosuna (`source = '1h'`) yazar. Dokunma zamanını 1H ve 1m depolarının birleşiminden hesaplar. "O andaki" derin seviyeleri döndürür.
- **Bağlantı:** `LevelEngine` ve `snapshotAt` derin seviyeleri nPOC listesinin yanına koyar. `HourlySync` servisi depoyu güncel tutup motoru tazeler.

**Tech Stack:** Node 24 (type stripping: enum ve parameter property yok, import'larda `.ts` uzantısı, `import type`), `node:sqlite` DatabaseSync, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-04-derin-seviyeler-design.md` (ana tasarım: `docs/superpowers/specs/2026-12-03-seviye-radar-design.md` §9, §10.5)

**Dal:** `feat/asama-2-sinyaller` HEAD'inden yeni dal `feat/derin-seviyeler`.

## Global Constraints

- **Yalnızca OKX ücretsiz REST:**
  - uç `/api/v5/market/history-candles`, `bar: '1H'`, `limit: 300`;
  - yalnızca onaylı mumlar (`confirm`);
  - startApp'teki tek `OkxRest` örneği paylaşılır, yeni örnek yok.
- **Başlangıç:** `DEEP_START = Date.UTC(2020, 0, 1)`. Bundan eski mum yazılmaz, bundan önce başlayan dönem kurulmaz.
- **Mesafe:** `LevelSettings.deep.maxDistancePct` varsayılanı `15`; derin seviyeler `|fiyat − seviye| / fiyat ≤ 15/100` ise listelenir. Mevcut nPOC ayarları (`maxDistancePct 8`, `maxAgeDays { D: 30, W: 182, M: 365 }`) değişmez.
- **Türler, aileler, etiketler (UTC tarih):**

  | Tür | Aile | Etiket |
  |---|---|---|
  | `NMH` | `monthly` | `Ay Y YYYY-MM` |
  | `NML` | `monthly` | `Ay D YYYY-MM` |
  | `NYH` | `monthly` | `Yıl Y YYYY` |
  | `NYL` | `monthly` | `Yıl D YYYY` |
  | `NPOC_W` | `npoc` | `nPOC-H YYYY-MM-DD` |
  | `NPOC_M` | `npoc` | `nPOC-A YYYY-MM` |
  | `NPOC_Y` | `npoc` | `nPOC-Y YYYY` |
  | `VAH_Y` | `va` | `VAH-Y YYYY` |
  | `VAL_Y` | `va` | `VAL-Y YYYY` |

- **Kimlik:** `${kind}:${dönem başı ms}`.
- **Hazır bayrağı:** kv anahtarı `deep1h:ready:${symbol}` = `true`. Yoksa o sembol için derin seviye yok.
- **Dokunma zamanı:**
  - 1H mumu için `ts + HOUR` (mum kapanışı; ileri bakış yok);
  - 1m mumu için `ts`;
  - ikisinin en küçüğü.
- **Dokunma koşulları:** yüksek uç için `h ≥ fiyat`, düşük uç için `l ≤ fiyat`, POC için `l ≤ POC ≤ h`. Sentetik (boşluk) 1H mumları dahildir.
- **"O anda" kuralı** (anlık görüntü, replay, kontrol; canlı yükte dokunulmuş her derin seviye gizlenir):
  - dönem sonu ≤ asOf;
  - `touched_at` null ya da `touched_at ≥ asOf` (mevcut `npocLevelsAt` ile aynı).
  - İstisna: VAH_Y/VAL_Y dokunulsa da gösterilir.
- **Parametre sürümü:** `currentParamVersion` JSON'una `deep: '1h-v1'` alanı ve `levels.deep` eklenir.
- **Güvenlik:**
  - Testler ve alt ajanlar `data/radar.db`'ye yazmaz; `scripts/check-deep.ts` onu salt okur.
  - 8787 portu kullanılmaz.
  - `.env` ve `hdr.txt` commit edilmez.
- **Commit:** her commit mesajı şu satırla biter: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Push/merge yok.
- **Kod ve dil:** yorum ve log metinleri Türkçe (mevcut dosyalar gibi). Yeni bağımlılık yok.

## Review Focus

1. **OKX 1H geçmişinde eksik saat:** arada sentetik mum olmalı; bilinmeyen aralık seviyeyi dokunulmamış bırakmamalı. Testleri Task 1 ve Task 2'de.
2. **Geri doldurma yarıda kesilen yeniden başlatma:** kaldığı yerden devam etmeli; tamamlanana kadar hazır bayrağı yok, derin seviye de yok. Testi Task 4'te.
3. **Saat ortasındaki sinyal anı:** 1H mumuyla gelen dokunuş, mum kapanmadan seviyeyi emekli etmemeli. Testi Task 2'de.
4. **Ocak:** aralıkta oluşmuş yıl ucu ocakta görünmemeli, şubatta yıl seviyesi olmalı; aralık ayının ucu hiçbir adla tekrar etmemeli. Testi Task 2'de.
5. **1m ile kurulmuş H/A oturumu yaş sınırını geçince:** yeniden kurulmamalı (POC zıplamaz) ve dokunuşu canlıda işlenmeye devam etmeli. Testi Task 2 ve Task 3'te.

---

### Task 1: 1H deposu ve şema

**Files:**
- Create: `src/server/db/migrations/004_deep_levels.sql`
- Create: `src/server/db/candles1h.ts`
- Create: `src/server/db/deep.ts`
- Modify: `src/server/db/levels.ts` (oturum türü, `upsertProfile` kaynak parametresi)
- Modify: `test/helpers/candles.ts` (`makeHourlyCandles`)
- Test: `test/server/db/candles1h.test.ts`, `test/server/db/deep.test.ts`

**Interfaces:**
- Produces:
  - **Şema:**
    - `candles_1h(symbol TEXT, ts INTEGER, o REAL, h REAL, l REAL, c REAL, vol_coin REAL, synthetic INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(symbol, ts)) WITHOUT ROWID`
    - `deep_extremes(symbol TEXT, period TEXT /* 'M'|'Y' */, period_start INTEGER, side TEXT /* 'H'|'L' */, price REAL, at_ts INTEGER, touched_at INTEGER, PRIMARY KEY(symbol, period, period_start, side)) WITHOUT ROWID`
  - **`candles1h.ts`:**
    - `upsertCandles1h(db, symbol, candles: Candle[]): void`. Gerçek mum sentetiği ezer, `synthetic = 0` olur.
    - `getCandles1h(db, symbol, fromTs, toTs): Candle[]`, `[from, to)` ts sıralı. `volQuote: 0`, `takerBuyCoin: null`, `takerCoverage: null`; sentetiklerde `volCoin: 0`.
    - `oldestCandle1hTs(db, symbol): number | null`
    - `newestCandle1hTs(db, symbol): number | null`
    - `fillHourlyGaps(db, symbol): number` — **deponun tamamında** (en eski ile en yeni gerçek mum arası), iki gerçek mum arasındaki her eksik saate sentetik satır yazar: `o = c = önceki.c`, `h = max(önceki.c, sonraki.o)`, `l = min(önceki.c, sonraki.o)`, `vol_coin = 0`, `synthetic = 1`. Yazılan satır sayısını döner; tekrar çağrı 0.
    - `firstTouch(db, symbol, fromTs, test: { kind: 'H' | 'L' | 'POC'; price: number }): number | null` — Global Constraints'teki dokunma zamanı kuralı; yalnızca `ts ≥ fromTs` mumlar. **Önce 1H sorgusu** (`MIN(ts)` + `HOUR`). 1H isabeti `X`'teyse 1m yalnızca `[max(fromTs, X), X + HOUR)` içinde aranır (1m dokunuşu, onu içeren 1H mumunun da dokunduğu anlamına gelir). 1H isabeti yoksa 1m yalnızca `ts ≥ max(fromTs, newest1h + HOUR)` içinde aranır (1H yoksa `fromTs`'ten). Böylece 1m tablosunun (~580 bin satır/sembol) tamamı hiç taranmaz.
  - **`deep.ts`:**
    - `interface DeepExtreme { symbol: string; period: 'M' | 'Y'; periodStart: number; side: 'H' | 'L'; price: number; atTs: number; touchedAt: number | null }`
    - `upsertExtreme(db, e: DeepExtreme): void`
    - `listExtremes(db, symbol): DeepExtreme[]`
    - `markExtremeTouched(db, symbol, period, periodStart, side, ts): void` — `markTouched` gibi yalnızca küçültür.
  - **`levels.ts`:**
    - `export type ProfileSession = 'D' | 'W' | 'M' | 'Y'`
    - `ProfileRow.session: ProfileSession`
    - `listProfiles` ve `markTouched` `ProfileSession` kabul eder.
    - `upsertProfile(db, r, source: '1m' | '1h' = '1m')` — `source` sütununa yazar.
  - **Test yardımcısı:** `makeHourlyCandles(startTs, n, f?)` — `makeCandles` gibi, aralık `HOUR`.

- [ ] **Step 1: Yeni dalı aç.** `git switch -c feat/derin-seviyeler`. Beklenen: dal `feat/asama-2-sinyaller` HEAD'inde.
- [ ] **Step 2: Başarısız testleri yaz.** `test/server/db/candles1h.test.ts`:
  - `upsertCandles1h + getCandles1h`: 3 mum yazılıp okunur. Sentetik sonra gerçekle ezilince `volCoin` gerçek değer olur.
  - `fillHourlyGaps`: mumlar `t0` (c=100), `t0+3h` (o=90). Sonuç: 2 satır yazılır; `t0+1h` ve `t0+2h` için `h=100, l=90, volCoin=0`. Tekrar çağrı 0 döner.
  - `fillHourlyGaps deponun tamamında`: boşluk, sonradan yazılan bir parçanın sınırında (gerçek komşusu önceki yazımda). Tek çağrı onu da doldurur.
  - `firstTouch 1H kapanış zamanı`: `t0+5h` mumu `l=95`, fiyat 95, `kind 'L'`, `fromTs = t0` → `t0 + 6h`.
  - `firstTouch birleşim`: 1H dokunuşu `t0+6h` kapanışlı, 1m tablosunda `t0+5h+10min` mumu `l ≤ 95` → `t0 + 5h + 10min`.
  - `firstTouch 1H'den sonraki 1m`: 1H deposu `t0+10h`'de bitiyor, dokunuş yalnızca `t0+12h+3min` 1m mumunda → o ts.
  - `firstTouch POC yalnızca sentetik mumla`: önceki mum c=100 ve l=97, 2 saat boşluk, sonraki mum o=90 ve h=93, POC 95.
    - `fillHourlyGaps` sonrası → `t0+2h` (ilk sentetik saatin kapanışı).
    - `fillHourlyGaps` olmadan → null.

  `test/server/db/deep.test.ts`:
  - `upsertExtreme/listExtremes` gidiş-dönüş.
  - `markExtremeTouched` yalnızca küçültür (önce 200, sonra 300 → 200; sonra 100 → 100).
  - `upsertProfile(..., '1h')` sonrası `SELECT source` = `'1h'`; `session: 'Y'` satırı `listProfiles(db, SYM, 'Y', 0)` ile döner.
- [ ] **Step 3: Testlerin kırıldığını gör.** `npx vitest run test/server/db/candles1h.test.ts test/server/db/deep.test.ts`. Beklenen: FAIL (modül yok).
- [ ] **Step 4: Migration'ı, iki modülü ve `levels.ts` değişikliğini yaz.** Sentetik satırlar `firstTouch`'a dahildir.
- [ ] **Step 5: Doğrula.** `npx vitest run test/server/db` ve `npm run typecheck`. Beklenen: PASS, tip hatası yok. `ProfileRow.session` genişlediği için `engine.ts` içindeki `NPOC_KIND[p.session]` kırılırsa `NpocTracker.onForming` dönüş tipini D/W/M satırlarına daraltarak düzelt; davranış değişmez.
- [ ] **Step 6: Commit.** `feat: 1H mum deposu ve derin seviye şeması`. Bu commit tasarım belgesini (`docs/superpowers/specs/2026-12-04-derin-seviyeler-design.md`) ve bu planı da içerir.

### Task 2: DeepTracker — derin seviyelerin hesabı

**Files:**
- Create: `src/server/levels/deep.ts`
- Create: `test/helpers/deep.ts` (paylaşılan tohum; Task 3 ve Task 6 testleri de kullanır)
- Modify: `src/shared/types.ts` (`LevelKind`'e `'NMH' | 'NML' | 'NYH' | 'NYL' | 'NPOC_Y' | 'VAH_Y' | 'VAL_Y'`)
- Modify: `src/server/levels/engine.ts` (yalnızca `LevelSettings` ve `DEFAULT_LEVEL_SETTINGS`'e `deep: { maxDistancePct: 15 }`)
- Test: `test/server/levels/deep.test.ts`

**Interfaces:**
- Consumes: Task 1'in tüm üretimleri; `buildProfile`, `rowSizeFor` (`src/server/market/profile.ts`); `tfStart` ve `tfEnd` (`'1w' | '1M'`); `kvGet` ve `kvSet`.
- Produces:
  - `export const DEEP_START = Date.UTC(2020, 0, 1)`
  - `export const deepReadyKey = (symbol: string) => \`deep1h:ready:${symbol}\``
  - `export const deepCheckedKey = (symbol: string) => \`deep1h:checked:${symbol}\`` — dokunulmamış satırların hangi zamana kadar denetlendiği (ms).
  - `class DeepTracker`, `constructor(db: DatabaseSync, inst: InstrumentInfo)` — **yazmaz**.
    - `ensure(now: number, limits: NpocLimits): void` — yazan tek giriş noktası.
    - `onCandle(h: number, l: number, ts: number): void`
    - `levelsAt(price: number, asOf: number, s: LevelSettings, live = false): Level[]` — **yazmaz**, salt okunur DB'de çalışır.
  - `test/helpers/deep.ts`: `seedDeep(db: DatabaseSync, symbol: string): { asOf: number; price: number }` — Task 2 test kurgusunun ortak kısmı (1H mumlar + hazır bayrağı).

**Davranış** (testler bunları sabitler):

**`ensure(now, limits)`** — hazır bayrağı yoksa hiçbir şey yapmaz. Kapsama sonu `cov = newestCandle1hTs + HOUR` olsun.

1. **Eksik W ve M profilleri:**
   - Hangi oturumlar: başı ≥ `DEEP_START`, başı < `now − limits.maxAgeDays[W|M] · DAY`, sonu ≤ `cov`.
   - Nasıl kurulur: `getCandles1h` + `buildProfile(…, rowSizeFor(ilk mum.o, tickSz))`, `upsertProfile(…, '1h')`.
   - Var olan satır (her kaynaktan) yeniden kurulmaz. Mumsuz ya da `buildProfile` null dönen oturum atlanır.
2. **Eksik Y profilleri:** sonu ≤ min(`cov`, `now`) olan yıllar, aynı yöntemle.
3. **Eksik ay ve yıl uçları:**
   - Hangi dönemler: sonu ≤ min(`cov`, `now`) olan tüm aylar ve yıllar. Hiç `synthetic = 0` mumu olmayan dönem atlanır.
   - Değer: `synthetic = 0` mumların max `h` / min `l` değeri. `at_ts` = o değerin görüldüğü ilk mumun ts'i.
4. **Yeni yazılan her satırın `touched_at`'i:** `firstTouch(dönem sonu, …)`.
5. **Var olan dokunulmamış her derin satırın denetimi:**
   - Kapsam: uçlar, Y profilleri, yaş sınırının gerisindeki W/M profilleri (her kaynaktan).
   - Yöntem: `firstTouch(max(dönem sonu, checked − HOUR), …)`; bulunursa `touched_at` olarak yazılır. `checked = kvGet(deepCheckedKey)`, yoksa `DEEP_START`.
   - Bu, uygulama kapalıyken ya da yakalama sırasında (yakalama `candle1m:stored` yaymaz) gelen dokunuşları yakalar. Dönem sonu alt sınırı, kendi dönemindeki mumun seviyeyi emekli etmesini önler.
6. **İşaret:** `kvSet(deepCheckedKey, max(cov, son 1m mum ts + MIN))`.
7. Önbelleği tazele.

**`onCandle(h, l, ts)`** — bellekteki dokunulmamış uç ve Y satırlarından, dönem sonu ≤ `ts` olup `h`/`l` ile kesişenleri `ts` ile işaretler. Bu yalnızca canlı yol; W/M satırları mevcut `NpocTracker.onForming` tarafından işleniyor. Önbellek ilk `onCandle`'da tembelce yüklenir; her forming güncellemesinde DB taranmaz.

**`levelsAt(price, asOf, s, live)`** — hazır değilse `[]`.
- **Okuma:** her çağrıda DB'den okur (`listExtremes` + `listProfiles` W/M/Y; sembol başına en çok birkaç yüz satır), önbellekten değil. Böylece `NpocTracker`'ın işaretlediği W/M dokunuşları ve salt okunur DB anında görülür.
- **Dokunma süzgeci** (VA_Y hariç hepsi):
  - `live = true` (canlı yük): `touched_at !== null` olan gizlenir, mevcut `npocLevels` gibi.
  - `live = false` (anlık görüntü, replay, kontrol): Global Constraints'teki "o anda" kuralı.
- **Mesafe süzgeci:** `s.deep.maxDistancePct`.
- `prevMonthStart = tfStart(tfStart(asOf, '1M') − 1, '1M')`.
- **NYH/NYL:**
  - Yıl sonu ≤ `asOf`.
  - **Ocak kuralı:** önceki ayın (`prevMonthStart`) aynı yöndeki ucu bu fiyata eşitse gizlenir; o fiyat zaten PMH/PML'dir.
- **NMH/NML:**
  - Ay başı < `prevMonthStart`.
  - Aynı yılın aynı yöndeki NYH/NYL'si bu `asOf`'ta listelenmeye uygunsa (dokunma süzgeci dahil) ve **fiyatı eşitse** atlanır. Birleştirme fiyata göre yapılır, `at_ts`'e göre değil; ikili tepe de birleşir.
- **NPOC_W/NPOC_M:** başı < `asOf − maxAgeDays · DAY`, sonu ≤ `asOf`.
- **NPOC_Y:** sonu ≤ `asOf`.
- **VAH_Y/VAL_Y:** yalnızca bir önceki takvim yılının Y profili; dokunma süzgeci yok.

- [ ] **Step 1: Başarısız testleri yaz** (`test/server/levels/deep.test.ts`). `:memory:` DB, `makeHourlyCandles` ile tohum, hazır bayrağı `kvSet(db, deepReadyKey(SYM), true)`.
  - **`hazır değilse boş ve yazmaz`:** bayrak yok → `ensure` sonrası `listExtremes` boş, `levelsAt` `[]`.
  - **`dokunulmamış ay dibi listelenir, tekrar ziyaret edilen listelenmez`:**
    - Tohum içinde bulunulan (kapanmamış) yıldadır, yıl seviyesi devreye girmez.
    - 2026-08 dibi 49.000, sonra hiç inilmiyor.
    - 2026-09 dibi 52.000, 2026-10'da 51.500 görülüyor.
    - `asOf` 2026-12-04, fiyat 50.000.
    - Beklenen: `NML:${Date.UTC(2026,7,1)}` var, etiket `Ay D 2026-08`, aile `monthly`, fiyat 49000. `NML:${Date.UTC(2026,8,1)}` yok.
  - **`önceki ay derin kümede yok`:** `asOf` 2026-12-04'te `NML:${Date.UTC(2026,10,1)}` yok; 2026-10 uygunsa var.
  - **`ocak kuralı`:**
    - 2025 dibi 2025-12'de, hiç tekrar ziyaret edilmemiş.
    - `asOf` 2026-01-15: `NYL:${Date.UTC(2025,0,1)}` yok ve `NML:${Date.UTC(2025,11,1)}` yok.
    - `asOf` 2026-02-10: `NYL:${Date.UTC(2025,0,1)}` var (etiket `Yıl D 2025`), `NML:${Date.UTC(2025,11,1)}` yok.
  - **`ocak kuralı, fiyat önce kasımda görülmüş`:** 2025 dibi önce kasımda, aynı fiyat aralıkta tekrar. `asOf` 2026-01-15'te NYL:2025 yok.
  - **`yıl ucu aynı fiyattaki ay ucunu bastırır`:**
    - 2024 tepesi Mart'ta, dokunulmamış → `NYH:${Date.UTC(2024,0,1)}` var, `NMH:${Date.UTC(2024,2,1)}` yok.
    - Dokunulmamış başka bir ayın NMH'si var.
  - **`ikili tepe tek seviye`:** 2024 tepesi X Mart'ta, Temmuz'da yine tam X. Yalnızca NYH:2024 listelenir; NMH Mart ve NMH Temmuz yok.
  - **`1H dokunuşu kapanışta sayılır`:**
    - Seviyeyi T saatindeki 1H mumu kesiyor.
    - `levelsAt(…, T + 30·MIN)` seviyeyi içerir.
    - `levelsAt(…, T + HOUR + 1)` içermez.
  - **`sentetik boşluk POC'u emekli eder`:**
    - Dokunulmamış bir NPOC_Y (POC 95), sonraki yılda önceki mum c=100 ve l=97, 2 saat boşluk, sonraki mum o=90 ve h=93.
    - `fillHourlyGaps` + `ensure` sonrası listelenmez, `touched_at` = boşluğun ilk saatinin kapanışı.
  - **`ayın son saatindeki uç kendini emekli etmez`:**
    - Kasım dibi 30 Kasım 23:00 mumunda. `deepCheckedKey` 30 Kasım 23:00'e ayarlı.
    - `ensure` sonrası NML Kasım dokunulmamış, `asOf` = 1 Şubat'ta listelenir.
  - **`yakalanan 1m dokunuşu ensure'da işlenir`:**
    - Listelenen bir NML var, `ensure` bir kez koşmuş.
    - `upsertCandles` ile (olay yok) onu kesen bir 1m mum eklenir.
    - Tekrar `ensure` → `touched_at` o 1m ts, seviye listelenmez.
  - **`yaşlanmış 1m H oturumu yeniden kurulmaz`:**
    - `upsertProfile(…, '1m')` ile yaşı 182 günü geçmiş bir H oturumu, poc 100.05, dokunulmamış. `ensure` sonrası poc ve source `'1m'` aynı.
    - Satırı olmayan daha eski bir H oturumu `source = '1h'` ile kurulur.
    - Fiyat yakınken ikisi de `NPOC_W` olarak listelenir; etiket örneği `nPOC-H 2025-05-05`.
  - **`yaş sınırı içindeki H oturumu derin listede yok`** (mevcut izleyicinin alanı).
  - **`yıllık POC ve geçen yıl VA`:**
    - `NPOC_Y:${Date.UTC(2024,0,1)}` dokunulmamışken var, dokunulunca yok.
    - `asOf` 2026'da `VAH_Y:${Date.UTC(2025,0,1)}` ve `VAL_Y:${Date.UTC(2025,0,1)}` dokunulmuş olsalar da var.
    - 2024 VA'sı hiç yok.
  - **`±%15 sınırı`:** fiyat 50.000; 42.500 (tam %15) dahil, 42.400 hariç.
  - **`onCandle ve live`:** listelenen bir NML'yi `ts`'deki `onCandle` keser. Sonra:
    - `levelsAt(…, ts, s, true)` onu içermez;
    - `levelsAt(…, ts)` içerir (o anda kuralı);
    - `levelsAt(…, ts + 1)` içermez.
  - **`levelsAt salt okunur DB'de çalışır`:** tohumlu DB dosyası geçici dizine yazılır (`ensure` sonrası), `new DatabaseSync(path, { readOnly: true })` üzerinde yeni bir `DeepTracker` aynı listeyi döner.
- [ ] **Step 2: Testlerin kırıldığını gör.** `npx vitest run test/server/levels/deep.test.ts`. Beklenen: FAIL.
- [ ] **Step 3: `deep.ts`'i, `test/helpers/deep.ts`'i yaz ve `LevelKind` / `LevelSettings` eklerini yap.** Dönem başlarını `tfStart` ve `tfEnd` ile, yılı `Date.UTC(y, 0, 1)` ile üret. Etiket tarihleri `new Date(start).toISOString()` dilimiyle.
- [ ] **Step 4: Doğrula.** `npx vitest run test/server/levels` ve `npm run typecheck`. Beklenen: PASS.
- [ ] **Step 5: Commit.** `feat: DeepTracker — eski ay/yıl uçları, eski ve yıllık nPOC, geçen yıl VA`.

### Task 3: Seviye motoru, sinyal anlık görüntüsü, ayarlar ve parametre sürümü

**Files:**
- Modify: `src/server/levels/engine.ts` (DeepTracker örnekleri, `settings()` birleştirme, `init`, `stored`/`forming` dinleyicileri, `compute`, `deepFor`, `refreshDeep`)
- Modify: `src/server/levels/npoc.ts` + `src/server/db/levels.ts` — `onForming` yalnızca dokunulmamış satırları SQL ile okur. Yeni `listUntouchedProfiles(db, symbol, session, ts)`: `touched_at IS NULL OR touched_at > ?`. Davranış aynı; ~400 eski H/A satırı her forming güncellemesinde taranmasın.
- Modify: `src/server/signals/snapshot.ts`, `src/server/signals/engine.ts:140` (snapshot'a `deep`)
- Modify: `src/server/signals/settings.ts:76-83` (`currentParamVersion`)
- Modify: `docs/superpowers/specs/2026-12-03-seviye-radar-design.md` §9.1 (tabloya derin seviyeler satırı + bu tasarıma bağlantı, tek paragraf)
- Test: `test/server/levels/engine.test.ts`, `test/server/levels/npoc.test.ts` (değişmeden geçmeli), `test/server/signals/snapshot.test.ts`, `test/server/signals/settings.test.ts`

**Interfaces:**
- Consumes: `DeepTracker`, `deepReadyKey`, `seedDeep` (Task 2).
- Produces:
  - `LevelEngine.deepFor(symbol: string): DeepTracker` (bilinmeyen sembolde `trackerFor` gibi fırlatır).
  - `LevelEngine.refreshDeep(symbol: string): void` — `deep.ensure(now, settings().npoc)`, sonra `recompute(symbol)`.
  - `snapshotAt` bağımlılık nesnesine `deep: DeepTracker` eklenir.
  - `LevelEngine.settings()` kayıtlı ayarı varsayılanla birleştirir: `{ ...DEFAULT, ...saved, deep: { ...DEFAULT.deep, ...saved.deep } }`.

**Bağlantı:**
- **`compute`:** üçüncü argüman `[...tracker.npocLevels(price, now, s.npoc), ...deep.levelsAt(price, now, s, true)]` olur. `composeLevels` imzası değişmez, aile süzgeci derin seviyeleri de kapsar.
- **`snapshotAt`:** `[...npocLevelsAt(open, openTs, npoc), ...d.deep.levelsAt(open, openTs, d.settings)]`.
- **`init`:** her sembol için `deep.ensure(now, npoc)`. `init` her yakalamadan sonra çağrıldığı için kapalıyken gelen dokunuşlar burada işlenir.
- **`candle1m:stored` ve `candle1m:forming`:** `deep.onCandle(h, l, ts)`. `onForming`'de mevcut `tracker.onForming`'den önce çağrılır.

- [ ] **Step 1: Başarısız testleri yaz.** Engine testleri fiyat için en az bir 1m mum tohumlar (ya da `ticker` yayar).
  - **`engine.test.ts`:**
    - **`derin seviye yükte ve bölgede`:** `seedDeep` + `init` sonrası `get(SYM).levels` tohumdaki NML'yi içerir ve bir bölgenin üyesidir.
    - **`derin seviyeye dokunuş bir kez level:touch yayar`:** aynı dakikada iki forming güncellemesi → bir olay. Sonraki recompute'ta (`now` aynı kalsa bile, `live`) seviye listede yok.
    - **`yaşlanmış 1m H oturumu canlıda dokunulunca emekli olur`:** satır `'1m'` kaynaklı, yaş sınırı gerisinde. Forming dokunuşu → sonraki yükte yok, olay bir kez.
    - **`kapalıyken gelen dokunuş init'te işlenir`:** `upsertCandles` (olay yok) ile NML'yi kesen 1m mum eklenir, `init` → seviye yükte yok.
    - **`deep içermeyen kayıtlı ayar varsayılanla birleşir`:** `kvSet(db, 'levelSettings', { ...DEFAULT_LEVEL_SETTINGS, deep: undefined })` sonrası `settings().deep.maxDistancePct === 15`.
    - **`sources.monthly kapalıyken NML yok`.**
  - **`snapshot.test.ts`:**
    - Mevcut `deps()` yardımcısına `deep: new DeepTracker(db, inst)` ekle; mevcut 10 test değişmeden geçmeli.
    - Yeni test: dokunuş `stored` yoluyla (`deep.onCandle`) `openTs + 5·MIN`'de gelir. `snapshotAt(openTs, closeTs)` seviyeyi içerir. Dokunuşu `openTs`'den önce olan seviye görünmez.
  - **`settings.test.ts`:** `currentParamVersion` aynı ayarla iki çağrıda aynı sürümü döner. Saklanan JSON `"deep":"1h-v1"` ve `levels.deep` içerir.
- [ ] **Step 2: Testlerin kırıldığını gör.** `npx vitest run test/server/levels/engine.test.ts test/server/signals/snapshot.test.ts test/server/signals/settings.test.ts`. Beklenen: yeni testler FAIL.
- [ ] **Step 3: Kodu yaz. Ana tasarım §9.1'e satırı ekle.**
- [ ] **Step 4: Doğrula.** `npm test` ve `npm run typecheck`. Beklenen: tüm testler PASS (önceki 744 + yeniler), tip hatası yok.
- [ ] **Step 5: Commit.** `feat: derin seviyeler bileşime, sinyal anlık görüntüsüne ve parametre sürümüne`.

### Task 4: OKX 1H eşitleme ve saatlik servis

**Files:**
- Modify: `src/server/feeds/okx/backfill.ts` — sayfalama döngüsünü `pageHistoryCandles` olarak çıkar; `backfillCandles` onu kullanır, davranışı aynı.
- Create: `src/server/feeds/okx/hourly.ts`
- Create: `src/server/levels/hourlySync.ts`
- Modify: `src/server/startup.ts` (oluştur, `follow` içinde `profiles.start()` yanında başlat, kapanışta `profiles.stop()` yanında durdur)
- Modify: `README.md` (ilk açılışta 1H geri doldurmanın birkaç dakika sürdüğü, derin seviyelerin ondan sonra geldiği; tek paragraf)
- Test: `test/server/feeds/okx/backfill.test.ts` (değişmeden geçmeli), `test/server/feeds/okx/hourly.test.ts`, `test/server/levels/hourlySync.test.ts`

**Interfaces:**
- Consumes:
  - Task 1: `upsertCandles1h`, `fillHourlyGaps`, `oldestCandle1hTs`, `newestCandle1hTs`.
  - Task 2: `DEEP_START`, `deepReadyKey`.
  - Task 3: `LevelEngine.refreshDeep`.
- Produces:
  - **`pageHistoryCandles`:** `pageHistoryCandles(rest, instId, bar: '1m' | '1H', limit: number, fromTs, toTs, onPage: (confirmed: Candle[]) => void, o?: { onProgress?: (doneMs: number, totalMs: number) => void; shouldStop?: () => boolean }): Promise<'reachedFrom' | 'emptyPage' | 'stalled' | 'stopped'>`.
    - `after = toTs`'ten geriye; `[fromTs, toTs)` dışını ve onaysızı atar.
    - Dönüş: imleç `fromTs`'e ulaştı → `'reachedFrom'`; boş sayfa → `'emptyPage'`; imleç ilerlemedi → `'stalled'`; her sayfadan önce `shouldStop()` true → `'stopped'`.
  - **`syncHourly`:** `syncHourly(rest, db, instId, now, shouldStop?: () => boolean): Promise<{ added: number; complete: boolean }>`:
    1. **İleri:** `newest + HOUR`'dan `tfStart(now, '1h')`'e kadar, depo boş değilse. Sayfalar **bellekte toplanır, yalnızca `'reachedFrom'` ile bitince** tek seferde yazılır. Yarıda kalan ileri adım hiçbir şey yazmaz; ara boşluk oluşmaz.
    2. **Geri:** hazır bayrağı yoksa `oldest`'ten (boşsa `tfStart(now, '1h')`'ten) `DEEP_START`'a kadar, sayfa sayfa yazılır.
    3. **Boşluklar:** `fillHourlyGaps(db, instId)` (deponun tamamı).
    4. **Bayrak:** geri adım `'reachedFrom'` ya da `'emptyPage'` ile bittiyse `kvSet(db, deepReadyKey(instId), true)`. `'stalled'` ya da `'stopped'` bayrak koymaz. Bayrak 3. adımdan **sonra** konur.
    5. `complete` = bayrak var.
  - **`HourlySync`:** `class HourlySync`, `constructor(d: { db; bus; rest; engine: LevelEngine; instruments: InstrumentInfo[]; now?: () => number })`, metotlar `start(): void` ve `stop(): void`.
    - **Ne zaman çalışır:** **her** `catchup:done`'da ve her saat başından 2 dk sonra. Süren tur varken yeni tur başlamaz, bir sonraki tetiğe kalır.
    - **Tur:** sembolleri sırayla `syncHourly` ile eşitler, sonra `engine.refreshDeep(symbol)` çağırır.
    - **Hata:** Türkçe log (`[derin] …`), bir sonraki tetikte yeniden.
    - **`stop`:** zamanlayıcı kalmaz; süren sayfalama `shouldStop` ile bir sonraki sayfada kesilir, bayrak konmaz.

- [ ] **Step 1: Başarısız testleri yaz.** Sahte `rest.get`: `after` ve `bar`'a göre sabit 1H satırları döndürür; satır biçimi `[ts, o, h, l, c, vol, volCcy, volQuote, confirm]`. Testlerde `now = DEEP_START + 1000·HOUR` sabit.
  - **`hourly.test.ts`:**
    - **`boş depodan DEEP_START'a geri doldurur ve hazır işaretler`:** sahte geçmiş `DEEP_START`'tan 1000 saat. Sonuç: 1000 satır, bayrak `true`, `complete: true`. Tüm isteklerde `bar: '1H'` ve `limit: 300`.
    - **`yarıda kesilince bayrak yok, ikinci çağrı kaldığı yerden sürer`:** sahte `rest` 2. sayfada fırlatır. İlk çağrı reddeder, bayrak yok. İkinci çağrının ilk geri isteğinin `after`'ı = ilk çağrının yazdığı en eski ts; bayrağı koyar.
    - **`sınırdaki eksik saat sentetik olur`:** OKX'te ilk çağrının en eskisinin hemen altındaki saat yok. İkinci çağrıdan sonra o saat `synthetic = 1`.
    - **`shouldStop bayrak koymaz`:** ilk sayfadan sonra `shouldStop` true → bayrak yok.
    - **`ileri adım yarıda kalırsa hiçbir şey yazmaz`:** çok sayfalı ileri eşitlemede 2. sayfa fırlatır → depo değişmez. Sonraki çağrı tüm aralığı doldurur.
    - **`ileri eşitleme yalnızca kapanmış ve onaylı saatleri ekler`:** son satır `confirm '0'` → yazılmaz.
  - **`hourlySync.test.ts`** (vitest sahte zamanlayıcı):
    - `catchup:done` → her sembol için `syncHourly` ve `refreshDeep` bir kez.
    - İkinci `catchup:done` yeni bir tur açar.
    - Saat başı + 2 dk geçince tekrar.
    - Süren tur varken gelen tetik ikinci eşzamanlı tur açmaz.
    - `stop` sonrası çağrı yok.
    - `rest` hatası sonraki tura engel olmaz.
- [ ] **Step 2: Testlerin kırıldığını gör.** `npx vitest run test/server/feeds/okx test/server/levels/hourlySync.test.ts`. Beklenen: yeni testler FAIL, `backfill.test.ts` PASS.
- [ ] **Step 3: Kodu yaz.** `pageHistoryCandles` çıkarımı, `hourly.ts`, `hourlySync.ts`, startup bağlantısı, README.
- [ ] **Step 4: Doğrula.** `npm test` ve `npm run typecheck`. Beklenen: PASS.
- [ ] **Step 5: Commit.** `feat: OKX 1H eşitleme ve saatlik derin seviye servisi`.

### Task 5: Replay'de derin seviyeler

**Files:**
- Modify: `scripts/replay-signals.ts`
- Test: `test/scripts/replay.test.ts`

**Interfaces:**
- Consumes: `candles_1h` şeması, `deepReadyKey`, `deepCheckedKey`, `LevelEngine.refreshDeep` (Task 3).
- Produces: `copyHourlyCandles(src: DatabaseSync, dst: DatabaseSync, fromTs: number, beforeTs: number): number` — `ts ≥ fromTs` ve `ts + HOUR ≤ beforeTs` satırlarını kopyalar, sayıyı döner. Kaynakta `candles_1h` tablosu yoksa 0.

**Kurallar:**
- **Kopyalama:** `replaySignals`, `levels.init()`'ten önce `copyHourlyCandles(src, db, 0, o.fromTs)` çağırır. `settings` kopyasından sonra `deepCheckedKey` satırlarını geçici DB'den siler; kaynağın işareti replay saatinden sonrasını bilir.
- **Saat sınırları:** replay saati her saat sınırını (`H`) geçtiğinde, o mumu beslemeden önce `copyHourlyCandles(src, db, H − HOUR, H)` ve her sembol için `levels.refreshDeep(symbol)` çağrılır. Bu canlı `HourlySync`'in aynısıdır, yalnızca kapanmış saatleri kullanır, ileri bakış yoktur. Böylece pencere içinde kapanan aylar/yıllar da kurulur.
- **Kurma:** derin profiller ve uçlar kopyalanmaz, geçici DB'de 1H mumlardan kurulur. Dokunuşlar geçici DB'deki 1H ve 1m mumlarından gelir.

- [ ] **Step 1: Başarısız testleri yaz.**
  - **`copyHourlyCandles yalnızca beforeTs'den önce kapanmış saatleri kopyalar`:** `beforeTs` saat başı; `ts = beforeTs − HOUR` kopyalanır, `ts = beforeTs` kopyalanmaz.
  - **`kaynakta tablo yoksa 0`.**
  - **`replay başında derin seviye, kaynakta sonradan gelen dokunuşa rağmen yaşar`:**
    - Kaynak DB'de bir NML var, ona `fromTs`'den sonra bir 1H mumu dokunuyor. Hazır bayrağı var.
    - Replay ilk tetik anındaki anlık görüntüde (`levelsSnapshot`) bu NML var.
    - Mevcut replay testlerinin sinyal kurgusunu yeniden kullan.
  - **`pencere içinde kapanan ay replay'de kurulur`:** pencere bir ay sınırını geçer. Sınırdan bir ay sonraki tetikte, kapanan aydan önceki ayın NML'si anlık görüntüde var.
- [ ] **Step 2: Testlerin kırıldığını gör.** `npx vitest run test/scripts/replay.test.ts`. Beklenen: yeni testler FAIL.
- [ ] **Step 3: Kodu yaz.** Replay belgelemesindeki "İleri bakış yok" yorumuna derin seviyeler için bir cümle ekle.
- [ ] **Step 4: Doğrula.** `npx vitest run test/scripts` ve `npm run typecheck`. Beklenen: PASS.
- [ ] **Step 5: Commit.** `feat: replay derin seviyeleri ileri bakışsız kurar`.

### Task 6: Kontrol betiği `check:deep`

**Files:**
- Create: `scripts/check-deep.ts`
- Modify: `package.json` (`"check:deep": "node --env-file-if-exists=.env scripts/check-deep.ts"`)
- Test: `test/scripts/checkDeep.test.ts`

**Interfaces:**
- Consumes: `DeepTracker.levelsAt`, `seedDeep`, `getCandles1h`, `getCandles`, `buildProfile`, `rowSizeFor`, `listExtremes`, `listProfiles`.
- Produces:
  - `export function independentDeepLevels(db, inst, price, asOf, s: LevelSettings): Array<{ id: string; price: number; nearestTs: number | null; nearestGap: number | null }>` — `DeepTracker` kullanmadan ham mumlardan hesap:
    - ay/yıl uçları ve dokunulmamışlıkları, ocak kuralı ve fiyata göre yıl/ay birleşimi dahil;
    - `source = '1h'` W/M ve Y satırlarının POC'u 1H'den yeniden kurulur, `'1m'` satırlarında yalnızca dokunulmamışlık denetlenir;
    - VA_Y;
    - her seviye için dokunulmamışlık kanıtı: dönem sonundan `asOf`'a kadar seviyeye en çok yaklaşan mumun zamanı ve fiyat farkı (`nearestTs`, `nearestGap`).
  - `export function compareDeep(a, b): { missing: string[]; extra: string[]; priceDiff: string[] }`.

**Kurallar:**
- `main()`: `DB_PATH` (varsayılan `data/radar.db`) **salt okunur** açılır: `new DatabaseSync(path, { readOnly: true })`.
- Sembol başına son 1m kapanışını fiyat alır, `levelsAt(price, now, s)` ile karşılaştırır.
- Tablo sütunları: etiket, fiyat, fiyata uzaklık %, altta/üstte, en yakın geçiş zamanı ve farkı.
- Uyumsuzlukta kodu 1 ile çıkar. Hazır değilse sembolü "hazır değil" diye yazar, kod 0.

- [ ] **Step 1: Başarısız testleri yaz.**
  - **`uyumlu tohumda fark yok`:** `seedDeep` + `ensure`.
  - **`satır elle bozulunca fark yakalanır`:** bir `deep_extremes.touched_at` null yapılınca (yeni `DeepTracker` ile) `extra` dolu; bir uç fiyatı değiştirilince `priceDiff` dolu.
  - **`nearestGap pozitif`:** dokunulmamış bir seviye için `nearestGap > 0` ve `nearestTs` dönem sonundan sonra.
- [ ] **Step 2: Testlerin kırıldığını gör.** `npx vitest run test/scripts/checkDeep.test.ts`. Beklenen: FAIL.
- [ ] **Step 3: Betiği ve npm komutunu yaz.**
- [ ] **Step 4: Doğrula.** `npx vitest run test/scripts`, `npm test` ve `npm run typecheck`. Beklenen: PASS.
- [ ] **Step 5: Commit.** `feat: check:deep — derin seviyeleri bağımsız hesapla karşılaştırır`.

---

## Uygulama sonrası (controller, kullanıcı onayıyla)

1. Kullanıcının uygulamasını yeniden başlat. Bu, 8787'deki çalışan süreç; kullanıcıya sorulur.
2. Logda `[derin]` geri doldurmanın bittiğini gör.
3. `npm run check:deep` → uyumsuzluk yok; BTC ve ETH için fiyatın altında en az bir derin seviye.
4. Panelde seviyeleri ve bölgeleri gözle.
5. 30 günlük replay'i yeniden koş, sinyal sayısı ve ortalama R'yi öncekiyle karşılaştır (bilgi; kabul ölçütü değil).
