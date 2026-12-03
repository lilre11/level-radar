# Seviye Radar — Aşama 1 (Veri ve seviyeler) Uygulama Planı

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** OKX'ten BTC ve ETH verisini kesintisiz toplayıp saklayan, kilit seviyeleri, nPOC'ları, VWAP'ları ve confluence bölgelerini hesaplayan, bunları bir grafik paneli ve sistem sayfasıyla gösteren çalışır bir uygulama.

**Architecture:** Tek Node 24 süreci. OKX WebSocket akışları süreç içi bir olay yoluna normalize edilmiş olaylar yayar. 1m mumlar SQLite'a yazılır ve tek doğruluk kaynağıdır; üst zaman dilimleri, profiller, VWAP ve seviyeler bundan türetilir. Hono, JSON API'yi ve SSE akışını sunar. React + Lightweight Charts arayüzü Vite ile derlenir ve aynı süreçten sunulur.

**Tech Stack:** Node 24 (tip silme ile `.ts`), `node:sqlite`, global `WebSocket`/`fetch`, hono + @hono/node-server, React 19, Vite 8, Tailwind 4, lightweight-charts 5, Vitest, TypeScript 6.0 (yalnızca tip kontrolü).

**Spec:** [docs/superpowers/specs/2026-12-03-seviye-radar-design.md](../specs/2026-12-03-seviye-radar-design.md) (bundan sonra "spec"). Bu plan spec §18 Aşama 1'i uygular. Aşama 2–4 için ayrı planlar yazılacak.

## Global Constraints

- Node 24 LTS. Sunucu `.ts` dosyaları doğrudan çalışır: `enum`, çalışma zamanı `namespace`, parametre özellikleri yok; içe aktarmalar `.ts` uzantılı; yalnızca tip olanlar `import type`; `paths` takma adı yok.
- `tsconfig.json`: `target esnext`, `module nodenext`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `noEmit`, `strict`.
- Bağımlılıklar yalnızca spec §15'teki onaylı liste; kurulumda `npm view <paket> version` ile kontrol edilip `--save-exact` ile sabitlenir. Aşama 1'de grammy kurulmaz. Listede olmayan bir paket gerekiyorsa durup kullanıcıya sorulur.
- OKX REST host `https://openapi.okx.com`; WS `wss://ws.okx.com/ws/v5/public` ve `wss://ws.okx.com/ws/v5/business`; 8443 portu kullanılmaz. API anahtarı yok.
- Semboller: `BTC-USDT-SWAP`, `ETH-USDT-SWAP`. ctVal/tickSz/lotSz her açılışta `/api/v5/public/instruments`'tan okunur, koda yazılmaz.
- Tüm hesaplar UTC. Gün 00:00 UTC; hafta **pazartesi** 00:00 UTC; ay ayın 1'i; 6h kovaları 00/06/12/18 UTC. Kullanıcıya gösterilen saatler Türkiye saati (UTC+3).
- OI karşılaştırmaları coin cinsinden; coin = kontrat × ctVal.
- Sunucu varsayılan olarak `127.0.0.1`'e bağlanır; `0.0.0.0` / `::` reddedilir.
- `.env` depoya girmez; kodda veya veritabanında gizli bilgi yok.
- Arayüz metinleri Türkçe. Chart Beyond adı, kodu ya da görünüşü kullanılmaz. Lightweight Charts atıf logosu açık kalır; NOTICE metni Sistem sayfasında.
- Ücretli servis yok.
- Commit mesajları şu satırla biter: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
- Doğrulama komutları: `npm run typecheck`, `npm test`, `npm run build`.

## Review Focus

1. **Geri doldurma ortasında hız sınırı ya da ağ hatası** (OKX 50011, HTTP 429, zaman aşımı): kalan sayfalar yeniden denenir, yeniden çalıştırmada kaldığı yerden devam eder, 1m mumlarda delik kalmaz. → Görev 4 ve Görev 7 testleri.
2. **Tekrarlanan ve sırasız mum mesajları** (OKX `confirm=1`'i iki kez gönderebiliyor; eski dakikaya ait "oluşan mum" güncellemesi kapanıştan sonra gelebilir): mum bir kez saklanır, eski dakika güncellemesi yok sayılır. → Görev 6 testi.
3. **Dizüstü uyku/uyanma** (duvar saati atlaması): WS'ler yeniden bağlanır, uyku süresindeki 1m mumlar doldurulur, geri alınamayan akışlar için boşluk yazılır. → Görev 7 testi.
4. **Dönem sınırları:** pazartesi gün içinde (henüz pazartesi H/L yok), salı 00:00, ayın/yılın ilk günü, artık yıl şubatı, 00:00 UTC geçişi: seviyeler tam sınırda değişir, eksik dönem çökme yerine seviyeyi atlar. → Görev 1 ve Görev 9 testleri.
5. **Seyrek veri:** hacmi 0 olan 1m mumlar, ilk açılışta ATR'nin hesaplanamaması, boş profil: çökme yok, tanımlı geri dönüş (ATR yoksa tol = %0,15 × fiyat, boş profil → `null`). → Görev 8 ve Görev 10 testleri.

---

## Dosya yapısı

```
package.json · tsconfig.json · tsconfig.web.json · vitest.config.ts · vite.config.ts
.gitignore · .env.example · README.md · data/.gitkeep
src/shared/types.ts        ortak tipler
src/shared/time.ts         UTC kova yardımcıları (sunucu + arayüz)
src/shared/format.ts       Türkçe sayı/saat biçimleri
src/server/bus.ts          tipli olay yolu
src/server/config.ts       ortam değişkenleri
src/server/db/             db.ts, migrations/001_init.sql, candles.ts, tf.ts, series.ts, gaps.ts, kv.ts, levels.ts
src/server/util/tokenBucket.ts
src/server/feeds/socket.ts             yeniden bağlanan WebSocket
src/server/feeds/okx/                  rest.ts, normalize.ts, backfill.ts, history.ts, feed.ts
src/server/market/                     aggregate.ts, indicators.ts, recorder.ts, ingest.ts, profile.ts, vwap.ts
src/server/levels/                     sources.ts, npoc.ts, confluence.ts, engine.ts
src/server/system/                     wake.ts, catchup.ts, health.ts
src/server/verify/compareBars.ts
src/server/api/                        app.ts, sse.ts
src/server/startup.ts · src/server/main.ts
src/web/                               index.html, main.tsx, App.tsx, styles.css, api.ts, useStream.ts,
                                       components/TopBar.tsx, components/Chart.tsx, components/NearbyLevels.tsx,
                                       chart/levelsToLines.ts, pages/Panel.tsx, pages/System.tsx
scripts/record-okx.ts · scripts/verify-levels.ts
test/                                  src yapısını izler; test/helpers/candles.ts, test/fixtures/okx/*.jsonl
docs/design/ui-draft.html · docs/design/ui-direction.md
```

---

### Görev 1: Proje iskeleti, ortak tipler, zaman yardımcıları, olay yolu

**Files:**
- Create: `package.json`, `tsconfig.json`, `tsconfig.web.json`, `vitest.config.ts`, `.gitignore`, `.env.example`, `data/.gitkeep`
- Create: `src/shared/types.ts`, `src/shared/time.ts`, `src/shared/format.ts`, `src/server/bus.ts`
- Test: `test/shared/time.test.ts`, `test/shared/format.test.ts`, `test/server/bus.test.ts`, `test/helpers/candles.ts`

**Interfaces:**
- Produces (`src/shared/types.ts`):
  ```ts
  export type Tf = '1m' | '15m' | '1h' | '4h' | '6h' | '1d' | '1w' | '1M'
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
  export interface Level { id: string; symbol: string; kind: LevelKind; family: LevelFamily; price: number; label: string }
  export interface Zone { low: number; high: number; mid: number; score: number; members: Level[] }
  export interface LevelsPayload { symbol: string; levels: Level[]; zones: Zone[]; tol: number; price: number | null }
  export interface StreamStatus { name: string; connected: boolean; connectedSince: number | null; lastMessageAt: number | null; reconnects: number }
  export interface GapRow { stream: string; fromTs: number; toTs: number; reason: string }
  ```
- Produces (`src/shared/time.ts`): `MIN = 60_000`, `HOUR`, `DAY`; `tfStart(ts: number, tf: Tf): number`; `tfEnd(start: number, tf: Tf): number` (bir sonraki kovanın başı, dışlayıcı).
- Produces (`src/shared/format.ts`): `formatTR(ts: number): string` → `'dd.MM HH:mm'` UTC+3; `formatPct(x: number): string` → `'+%0,84'` / `'−%1,20'` (2 ondalık, virgül, U+2212 eksi); `formatPrice(p: number, tickSz: number): string` → tickSz ondalığıyla, binlik ayırıcı nokta (`94.312,5`).
- Produces (`src/server/bus.ts`):
  ```ts
  export interface BusEvents {
    'candle1m:forming': { symbol: string; candle: Candle }
    'candle1m:closed': { symbol: string; candle: Candle; receivedAt: number }
    'candle1m:stored': { symbol: string; candle: Candle; live: boolean }
    'ticker': Ticker
    'oi': OiSample
    'funding': FundingSample
    'trade': TradeTick
    'liquidation': Liquidation
    'stream:status': StreamStatus
    'levels:update': LevelsPayload
    'level:touch': { symbol: string; level: Level; ts: number; price: number }
    'system:wake': { from: number; to: number }
    'backfill:progress': { symbol: string; doneMs: number; totalMs: number }
  }
  export class Bus { on<K extends keyof BusEvents>(k: K, fn: (p: BusEvents[K]) => void): () => void; emit<K extends keyof BusEvents>(k: K, p: BusEvents[K]): void }
  ```
- Produces (`test/helpers/candles.ts`): `makeCandles(startTs: number, n: number, f?: (i: number) => Partial<Candle>): Candle[]` — 1m aralıklı, varsayılan o=h=l=c=100, volCoin=1; `seededCandles(startTs: number, n: number, seed: number): Candle[]` — deterministik rastgele yürüyüş (geçerli OHLC: h ≥ max(o,c), l ≤ min(o,c)).

- [ ] **Step 1: Depoyu başlat.** `git init`; `.gitignore`: `node_modules/`, `dist/`, `data/*.db*`, `data/logs/`, `.env`. `.env.example`: `PORT=8787`, `HOST=127.0.0.1`, `DB_PATH=data/radar.db`.
- [ ] **Step 2: `package.json`.** `"type": "module"`, `"engines": {"node": ">=24"}`, scripts:
  `start`: `node --env-file-if-exists=.env src/server/main.ts` · `dev`: aynısı `--watch` ile · `dev:web`: `vite` · `build`: `vite build` · `typecheck`: `tsc -p tsconfig.json && tsc -p tsconfig.web.json` · `test`: `vitest run` · `verify:levels`: `node --env-file-if-exists=.env scripts/verify-levels.ts` · `record:okx`: `node scripts/record-okx.ts`.
  `--env-file-if-exists` bayrağının Node 24'te var olduğunu `node --help` ile doğrula; yoksa `--env-file` kullan ve `.env` yoksa çalışmayacağını README'ye yaz.
- [ ] **Step 3: Bağımlılıkları kur.** Her biri için önce `npm view <p> version`, sonra:
  `npm i -E hono @hono/node-server react react-dom lightweight-charts`
  `npm i -D -E typescript@6.0 @types/node@24 @types/react @types/react-dom vite @vitejs/plugin-react tailwindcss @tailwindcss/vite vitest`
  Beklenen: `npm ls` peer uyarısı yok (vitest ↔ vite 8 uyumsuzsa vitest'in uyumlu en yeni sürümünü seç, kullanıcıya bildir).
- [ ] **Step 4: tsconfig dosyaları.** `tsconfig.json`: Global Constraints'teki seçenekler, `include: ["src/server", "src/shared", "scripts", "test"]`, `types: ["node"]`. `tsconfig.web.json`: `jsx: "react-jsx"`, `moduleResolution: "bundler"`, `module: "esnext"`, `allowImportingTsExtensions`, `noEmit`, `strict`, `lib: ["dom","esnext"]`, `include: ["src/web", "src/shared"]`. `vitest.config.ts`: `environment: 'node'`, `include: ['test/**/*.test.ts']`.
- [ ] **Step 5: Başarısız testleri yaz.**
  ```ts
  // test/shared/time.test.ts — 2026-12-03 perşembe
  expect(tfStart(Date.UTC(2026,11,3,15,7), '1w')).toBe(Date.UTC(2026,10,30))
  expect(tfStart(Date.UTC(2026,10,30,0,0), '1w')).toBe(Date.UTC(2026,10,30))
  expect(tfStart(Date.UTC(2026,10,29,23,59), '1w')).toBe(Date.UTC(2026,10,23))
  expect(tfStart(Date.UTC(2026,11,3,5), '1M')).toBe(Date.UTC(2026,11,1))
  expect(tfEnd(Date.UTC(2026,11,1), '1M')).toBe(Date.UTC(2027,0,1))
  expect(tfEnd(Date.UTC(2028,1,1), '1M')).toBe(Date.UTC(2028,2,1))
  expect(tfStart(Date.UTC(2026,11,3,13,59), '6h')).toBe(Date.UTC(2026,11,3,12))
  expect(tfStart(Date.UTC(2026,11,3,7,30), '4h')).toBe(Date.UTC(2026,11,3,4))
  expect(tfStart(Date.UTC(2026,11,3,7,44,59), '15m')).toBe(Date.UTC(2026,11,3,7,30))
  expect(tfEnd(Date.UTC(2026,10,30), '1w')).toBe(Date.UTC(2026,11,7))
  // test/shared/format.test.ts
  expect(formatTR(Date.UTC(2026,11,3,13,30))).toBe('03.12 16:30')
  expect(formatTR(Date.UTC(2026,11,31,22,15))).toBe('01.01 01:15')
  expect(formatPct(0.0084)).toBe('+%0,84'); expect(formatPct(-0.012)).toBe('−%1,20')
  expect(formatPrice(94312.5, 0.1)).toBe('94.312,5'); expect(formatPrice(3512.07, 0.01)).toBe('3.512,07')
  // test/server/bus.test.ts: on → emit çağırır; dönen fonksiyon aboneliği kaldırır; başka anahtar dinleyiciyi tetiklemez
  ```
- [ ] **Step 6:** `npm test` → FAIL (modüller yok).
- [ ] **Step 7:** `types.ts`, `time.ts`, `format.ts`, `bus.ts`, `test/helpers/candles.ts` yaz. `1M` ve `1w` dışındakiler epoch aritmetiğiyle (`ts - ts % size`); `1w` için pazartesiye geri sayım; `1M` için `Date.UTC(y, m, 1)`.
- [ ] **Step 8:** `src/web/vite-env.d.ts` dosyasını `/// <reference types="vite/client" />` içeriğiyle oluştur (web tsconfig'in girdisi olsun). `npm test` ve `npm run typecheck` → PASS.
- [ ] **Step 9: Commit** — `chore: proje iskeleti, ortak tipler ve zaman yardımcıları`

---

### Görev 2: Veritabanı ve depo fonksiyonları

**Files:**
- Create: `src/server/db/db.ts`, `src/server/db/migrations/001_init.sql`, `src/server/db/candles.ts`, `src/server/db/series.ts`, `src/server/db/gaps.ts`, `src/server/db/kv.ts`
- Test: `test/server/db/db.test.ts`, `test/server/db/candles.test.ts`, `test/server/db/series.test.ts`

**Interfaces:**
- Consumes: Görev 1 tipleri, `MIN`.
- Produces:
  - `openDb(path: string): DatabaseSync` — `:memory:` değilse `PRAGMA journal_mode=WAL`; `schema_version` tablosuyla `migrations/` içindeki `NNN_*.sql` dosyalarını sırayla, her biri `BEGIN/COMMIT` içinde uygular; tekrar çağrıda yeniden uygulamaz.
  - `upsertCandles(db, symbol: string, candles: Candle[]): void` — tek işlem; `(symbol, ts)` çakışmasında OHLC/hacim güncellenir, `taker_buy_coin = COALESCE(excluded.taker_buy_coin, candles_1m.taker_buy_coin)` ve `taker_coverage` için aynısı (REST geri doldurma canlı alıcı verisini silmez).
  - `getCandles(db, symbol, fromTs, toTs): Candle[]` — `[from, to)`, artan.
  - `lastCandleTs(db, symbol): number | null`
  - `findMissingMinutes(db, symbol, fromTs, toTs): Array<{ from: number; to: number }>` — eksik dakika aralıkları, `[from, to)`.
  - `insertOi(db, s: OiSample): void` (çakışmada güncelle), `getOi(db, symbol, period, fromTs, toTs): OiSample[]`
  - `insertFunding(db, f: FundingSample): void`, `getFunding(db, symbol, kind, fromTs, toTs): FundingSample[]`
  - `insertLiquidation(db, l: Liquidation): boolean` — tekrar ise `false`.
  - `addGap(db, g: GapRow): void`, `listGaps(db, limit: number): GapRow[]` (yeniden eskiye)
  - `kvGet<T>(db, key: string): T | undefined`, `kvSet(db, key: string, value: unknown): void` (`settings` tablosu, JSON)
- Şema (`001_init.sql`): spec §7.1'deki Aşama 1 tabloları — `candles_1m` (PK symbol, ts; `WITHOUT ROWID`), `oi` (PK symbol, period, ts), `funding` (PK symbol, kind, ts), `liquidations` (UNIQUE venue, symbol, ts, liq_side, qty_coin, price), `profiles` (PK symbol, session, session_start; touched_at NULL), `levels_manual` (id AUTOINCREMENT), `gaps`, `settings`. `events`, `signals` vb. sonraki aşamaların göçleridir.

- [ ] **Step 1: Başarısız testleri yaz.**
  ```ts
  // candles.test.ts (db = openDb(':memory:'), t0 = Date.UTC(2026,11,1))
  upsertCandles(db, 'BTC-USDT-SWAP', makeCandles(t0, 3, i => ({ c: 100 + i })))
  expect(getCandles(db, 'BTC-USDT-SWAP', t0, t0 + 3*MIN).map(c => c.c)).toEqual([100, 101, 102])
  expect(lastCandleTs(db, 'BTC-USDT-SWAP')).toBe(t0 + 2*MIN)
  // canlı alıcı verisi korunur
  upsertCandles(db, 'X', [{ ...makeCandles(t0,1)[0], takerBuyCoin: 5, takerCoverage: 1 }])
  upsertCandles(db, 'X', [{ ...makeCandles(t0,1)[0], c: 101, takerBuyCoin: null, takerCoverage: null }])
  expect(getCandles(db,'X',t0,t0+MIN)[0]).toMatchObject({ c: 101, takerBuyCoin: 5, takerCoverage: 1 })
  // eksik dakikalar
  upsertCandles(db, 'Y', [t0, t0+MIN, t0+3*MIN].map(ts => ({ ...makeCandles(ts,1)[0] })))
  expect(findMissingMinutes(db, 'Y', t0, t0 + 5*MIN)).toEqual([{ from: t0+2*MIN, to: t0+3*MIN }, { from: t0+4*MIN, to: t0+5*MIN }])
  // series.test.ts: aynı likidasyon iki kez → true, false; kvSet/kvGet nesne gidiş-dönüş
  // db.test.ts: openDb iki kez aynı dosyada (geçici dizin) → schema_version 1, hata yok
  ```
- [ ] **Step 2:** `npx vitest run test/server/db` → FAIL.
- [ ] **Step 3:** Dosyaları yaz. `findMissingMinutes` için `ts` listesini tek sorguda çekip JS'te ardışıklığa bak (aralık başına satır sayısı makul; 400 günlük tam taramada ~576 bin satır kabul edilebilir).
- [ ] **Step 4:** `npx vitest run test/server/db` → PASS; `npm run typecheck` → PASS.
- [ ] **Step 5: Commit** — `feat(db): SQLite şeması ve depo fonksiyonları`

---

### Görev 3: Zaman dilimi üretimi ve ATR

**Files:**
- Create: `src/server/market/aggregate.ts`, `src/server/market/indicators.ts`, `src/server/db/tf.ts`
- Test: `test/server/market/aggregate.test.ts`, `test/server/market/indicators.test.ts`, `test/server/db/tf.test.ts`

**Interfaces:**
- Consumes: `tfStart`, `tfEnd`, `getCandles`, `upsertCandles`, `seededCandles`.
- Produces:
  - `aggregate(candles1m: Candle[], tf: Tf): Candle[]` — kovalar `tfStart` ile; o ilk, c son, h max, l min, hacimler toplam; `takerBuyCoin` yalnızca tüm üyeler null değilse toplam, aksi halde `null`; `takerCoverage` tüm üyeler 1 ise 1, aksi halde 0 (hepsi null ise null). Yarım kovalar dahil, artan.
  - `isBucketComplete(start: number, tf: Tf, lastClosed1mTs: number): boolean` — `tfEnd(start, tf) <= lastClosed1mTs + MIN`.
  - `queryTfCandles(db, symbol, tf: Tf, fromTs, toTs): Candle[]` — sonuç `aggregate(getCandles(db, symbol, fromTs, toTs), tf)` ile birebir aynı olmalı (SQL ya da JS, uygulayıcı seçer; 1D × 500 gün sorgusu 1 sn'nin altında kalmalı).
  - `ohlcRange(db, symbol, fromTs, toTs): Ohlc | null` — `[from,to)` aralığının tek OHLC'si, veri yoksa `null`.
  - `atrWilder(candles: Candle[], period = 14): number | null` — TR = max(h−l, |h−öncekiC|, |l−öncekiC|); ilk ATR = ilk `period` TR'nin ortalaması (TR'ler 2. mumdan başlar); sonra `ATR = (ATR·(period−1) + TR)/period`; `period+1`'den az mum → `null`.
  - `sma(values: number[], n: number): number | null`

- [ ] **Step 1: Başarısız testleri yaz.**
  ```ts
  // aggregate: 15 adet 1m (o=100+i, h=101+i, l=99+i, c=100.5+i, vol=1) → tek 15m mum
  expect(aggregate(cs, '15m')).toEqual([{ ts: t0, o: 100, h: 115, l: 99, c: 114.5, volCoin: 15, volQuote: 15, takerBuyCoin: null, takerCoverage: null }])
  // hafta sınırı: pazar 23:59 ve pazartesi 00:00 iki ayrı 1w kovası
  // tf.test: seededCandles(Date.UTC(2026,9,28), 60*24*40, 7) yazılı; her tf için
  for (const tf of ['15m','1h','4h','6h','1d','1w','1M'] as const)
    expect(queryTfCandles(db, S, tf, from, to)).toEqual(aggregate(getCandles(db, S, from, to), tf))
  expect(ohlcRange(db, S, t0, t0 + 3*MIN)).toEqual({ o: ..., h: ..., l: ..., c: ..., volCoin: ... }) // elle kurulan 3 mum
  // indicators: 15 mum h=110,l=100,c=105 → ATR 10; 16. mum h=130,l=120 → (10*13+25)/14
  expect(atrWilder(fifteen)).toBe(10)
  expect(atrWilder(sixteen)).toBeCloseTo(11.0714, 3)
  expect(atrWilder(fifteen.slice(0, 14))).toBeNull()
  ```
- [ ] **Step 2:** ilgili testler → FAIL.
- [ ] **Step 3:** Uygula.
- [ ] **Step 4:** testler → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(market): zaman dilimi üretimi, OHLC aralığı ve Wilder ATR`

---

### Görev 4: OKX REST istemcisi ve 1m mum geri doldurma

**Files:**
- Create: `src/server/util/tokenBucket.ts`, `src/server/feeds/okx/rest.ts`, `src/server/feeds/okx/normalize.ts`, `src/server/feeds/okx/backfill.ts`
- Test: `test/server/feeds/okx/rest.test.ts`, `test/server/feeds/okx/backfill.test.ts`, `test/helpers/fakeOkx.ts`

**Interfaces:**
- Consumes: `upsertCandles`, `findMissingMinutes`, `MIN`, `tfStart`.
- Produces:
  - `class TokenBucket { constructor(capacity: number, windowMs: number, deps?: { now?: () => number; sleep?: (ms: number) => Promise<void> }); take(): Promise<void> }`
  - `class OkxError extends Error { code: string }`
  - `class OkxRest { constructor(opts?: { baseUrl?: string; fetchFn?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number }); get<T>(path: string, params: Record<string, string | number>): Promise<T[]> }` — varsayılan `baseUrl = 'https://openapi.okx.com'`. Yol başına kova (2 sn pencerede): `history-candles` 16, `candles` 32, `funding-rate-history` 8, `rubik/stat/contracts/open-interest-history` 8, `instruments` 16, diğerleri 8 (OKX sınırlarının %80'i). `code !== '0'` → `OkxError`. `50011`, HTTP 429 ve ağ hatasında 1, 2, 4, 8, 16 sn bekleyerek en çok 5 yeniden deneme; diğer kodlarda yeniden deneme yok.
  - `fetchInstrument(rest: OkxRest, instId: string): Promise<InstrumentInfo>`
  - `parseCandleRow(row: string[]): { candle: Candle; confirm: boolean }` — OKX satırı `[ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]`; `volCoin = volCcy`, `volQuote = volCcyQuote`, taker alanları `null`.
  - `backfillCandles(rest, db, instId: string, fromTs: number, toTs: number, onProgress?: (doneMs: number, totalMs: number) => void): Promise<number>` — `/api/v5/market/history-candles`, `bar=1m`, `limit=300`, `after` imleciyle `toTs`'ten geriye sayfalar; yalnızca `confirm=1` ve `[fromTs, toTs)` içindeki satırları sayfa sayfa yazar; yazılan satır sayısını döner. Sayfa yazıldıktan sonra hata olursa önceki sayfalar kalır.
  - `fillMissing(rest, db, instId, fromTs, toTs): Promise<number>` — `findMissingMinutes` aralıklarının her biri için `backfillCandles`; aralık son 1440 dakika içindeyse `/api/v5/market/candles` kullanılabilir.
  - `after`/`before`/`limit` anlamlarını OKX dokümanından doğrula (R2 §3.4); farklıysa imleç mantığını ona göre kur, testi değiştirme.
- `test/helpers/fakeOkx.ts`: `fakeOkxFetch(store: Map<string, Candle[]>, opts?: { failOnce?: { path: string; page: number; code: string } }): typeof fetch` — `history-candles`/`candles` isteklerini OKX biçiminde (yeniden eskiye, `confirm` alanıyla) yanıtlar ve gelen istekleri kaydeder.

- [ ] **Step 1: Başarısız testleri yaz.**
  ```ts
  // backfill: sahte sunucuda 1000 dakika
  const n = await backfillCandles(rest, db, I, t0, t0 + 1000*MIN)
  expect(n).toBe(1000); expect(findMissingMinutes(db, I, t0, t0 + 1000*MIN)).toEqual([])
  // hata: 2. sayfada bir kez 50011 → yeniden dener, sonuç tam
  // confirm=0 olan son satır yazılmaz
  // OkxError: '51000' → yeniden denemeden fırlatır (istek sayısı 1)
  // tokenBucket: kapasite 2/2000ms; 3 take() → 3.'sü sahte saatte 1000 ms bekler
  // yeniden çalıştırma: ilk çalıştırma 3. sayfada kalıcı hatayla düşer → ikinci çalıştırma eksikleri tamamlar (fillMissing) → findMissingMinutes boş
  ```
  Testlerde `sleep` enjekte edilir, gerçek bekleme yok.
- [ ] **Step 2:** testler → FAIL.
- [ ] **Step 3:** Uygula.
- [ ] **Step 4:** testler → PASS; typecheck → PASS.
- [ ] **Step 5: Canlı duman kontrolü.** Küçük bir betik ya da `node -e` ile `fetchInstrument(new OkxRest(), 'BTC-USDT-SWAP')` → `ctVal 0.01`, `tickSz 0.1` beklenir.
- [ ] **Step 6: Commit** — `feat(okx): REST istemcisi, hız sınırı ve 1m geri doldurma`

---

### Görev 5: Yeniden bağlanan WebSocket ve OKX normalizasyonu

**Files:**
- Create: `src/server/feeds/socket.ts`, `scripts/record-okx.ts`, `test/fixtures/okx/*.jsonl`
- Modify: `src/server/feeds/okx/normalize.ts`
- Test: `test/server/feeds/socket.test.ts`, `test/server/feeds/okx/normalize.test.ts`

**Interfaces:**
- Consumes: Görev 1 tipleri, `parseCandleRow`.
- Produces:
  ```ts
  export interface SocketOptions {
    name: string; url: string; idlePingMs: number; pingText: string; isPong: (text: string) => boolean
    onOpen: (sock: ReconnectingSocket) => void
    onMessage: (text: string, receivedAt: number) => void
    onStatus?: (s: StreamStatus) => void
    WebSocketImpl?: typeof WebSocket; now?: () => number
    setTimeoutFn?: typeof setTimeout; clearTimeoutFn?: typeof clearTimeout
  }
  export class ReconnectingSocket { constructor(o: SocketOptions); start(): void; stop(): void; reconnect(): void; send(text: string): void; readonly status: StreamStatus }
  ```
  Davranış: `idlePingMs` boyunca mesaj yoksa `pingText` gönder; sonraki `idlePingMs` içinde mesaj yoksa kapat ve yeniden bağlan. Yeniden bağlanma beklemesi 1 sn'den başlayıp ikiye katlanır, tavan 60 sn; bağlantı 60 sn açık kalırsa sıfırlanır. Her bağlantıda `onOpen` (abonelikler burada). `reconnects` her yeniden bağlanmada artar.
- Produces (`normalize.ts`, hepsi saf):
  - `routeOkxMessage(text: string): { kind: 'pong' } | { kind: 'event'; event: string; code?: string; msg?: string } | { kind: 'data'; channel: string; instId?: string; data: unknown[] }`
  - `parseTicker(d): Ticker` (`last`, `open24h`, `ts`)
  - `parseOi(d, ctVal: number): OiSample` — `oiCcy` varsa o, yoksa `oi × ctVal`; `period: '1m'`
  - `parseFunding(d): FundingSample` — `kind: 'predicted'`, `rate = fundingRate`, `premium` (yoksa `null`), `fundingTime`, `intervalH = (nextFundingTime − fundingTime) / 3.6e6` (ikisi de varsa; yoksa 8), `ts` = mesaj zamanı.
  - `parseTrade(d, ctVal: number): TradeTick` — `qtyCoin = sz × ctVal`
  - `parseLiquidations(data: unknown[], ctVals: Record<string, number>, receivedAt: number): Liquidation[]` — yalnızca `ctVals` anahtarlarındaki tam `instId`'ler; her `details` satırı için `liqSide` = `posSide` long/short ise o, değilse `side === 'sell' ? 'long' : 'short'`; `qtyCoin = sz × ctVal`; `price = bkPx`; `notionalUsd = qtyCoin × price`; `late = receivedAt − ts > 120_000`; `venue: 'okx'`.
- `scripts/record-okx.ts`: iki uç noktaya bağlanır, her iki sembol için `candle1m` (business), `tickers`, `open-interest`, `funding-rate`, `trades` ve `liquidation-orders` (`instType: SWAP`) aboneliklerini açar; `--seconds N` (varsayılan 180) boyunca ham mesajları kanal başına en çok 50 satır `test/fixtures/okx/<kanal>.jsonl` dosyalarına yazar.

- [ ] **Step 1: Fikstür kaydet.** `npm run record:okx -- --seconds 180` → her kanal dosyası en az 1 satır. Likidasyon dosyası boş kalırsa OKX dokümanındaki örnek mesajı `test/fixtures/okx/liquidation-orders.doc.jsonl` olarak elle kaydet.
- [ ] **Step 2: Başarısız testleri yaz.**
  ```ts
  // socket.test.ts — sahte WebSocket sınıfı + sahte zamanlayıcılar
  // 20 sn mesaj yok → send('ping') çağrıldı; 20 sn daha yok → kapandı ve 1000 ms sonra yeni bağlantı
  // art arda bağlantı hataları: beklemeler [1000, 2000, 4000]; status.reconnects === 3
  // normalize.test.ts — fikstürlerden:
  // her candle satırı: candle.ts % 60000 === 0, h >= Math.max(o,c), l <= Math.min(o,c)
  // trades: qtyCoin === Number(sz) * ctVal
  // elle: parseLiquidations([{ instId:'BTC-USDT-SWAP', details:[{ side:'sell', posSide:'net', sz:'10', bkPx:'90000', ts:'1000' }] }], { 'BTC-USDT-SWAP': 0.01 }, 1000 + 121_000)
  //   → [{ liqSide:'long', qtyCoin:0.1, notionalUsd:9000, late:true }]
  // posSide 'short' → 'short'; instId 'BTC-USDT-250327' → filtrelenir
  // routeOkxMessage('pong') → {kind:'pong'}; '{"event":"notice","code":"64008","msg":"..."}' → event notice 64008
  ```
- [ ] **Step 3:** testler → FAIL.
- [ ] **Step 4:** Uygula.
- [ ] **Step 5:** testler → PASS; typecheck → PASS.
- [ ] **Step 6: Commit** — `feat(feeds): yeniden bağlanan WebSocket ve OKX normalizasyonu`

---

### Görev 6: OKX akışı ve kaydedici

**Files:**
- Create: `src/server/feeds/okx/feed.ts`, `src/server/market/recorder.ts`
- Test: `test/server/feeds/okx/feed.test.ts`, `test/server/market/recorder.test.ts`

**Interfaces:**
- Consumes: `ReconnectingSocket`, `SocketOptions`, normalizasyon fonksiyonları, `Bus`, `insertOi`, `insertFunding`, `insertLiquidation`.
- Produces:
  - `class OkxFeed { constructor(d: { bus: Bus; instruments: InstrumentInfo[]; socketFactory?: (o: SocketOptions) => ReconnectingSocket; now?: () => number }); start(): void; stop(): void; reconnect(): void; statuses(): StreamStatus[] }`
    - `okx:public` soketi: her `instId` için `tickers`, `open-interest`, `funding-rate`, `trades`; bir kez `liquidation-orders` (`instType: SWAP`). `okx:business` soketi: her `instId` için `candle1m`. `idlePingMs: 20_000`, `pingText: 'ping'`, `isPong: t => t === 'pong'`.
    - Mum güncellemeleri: `confirm=0` → `candle1m:forming` (yalnızca h/l/c/vol değiştiyse; o sembolün son kapanmış dakikasından eski bir dakika ise yok sayılır). `confirm=1` → `candle1m:closed`, `(instId, ts)` başına bir kez.
    - `event: notice` + `code: '64008'` → ilgili soket `reconnect()`. `event: error` → `stream:status`'a yansıt ve konsola yaz.
    - Her durum değişikliğinde `stream:status` yayınlar.
  - `class Recorder { constructor(d: { bus: Bus; db: DatabaseSync; now?: () => number }); start(): void; takerFor(symbol: string, minuteTs: number): { takerBuyCoin: number | null; takerCoverage: 0 | 1 | null } }`
    - `oi`: sembol × dakika başına son değeri tutar; dakika değişince öncekini `period '1m'` olarak yazar.
    - `funding`: sembol başına son yazımdan ≥ 5 dk geçtiyse `predicted` olarak yazar.
    - `trade`: sembol × dakika başına `side === 'buy'` toplamı. `takerFor`: `okx:public` o dakikanın başından beri kesintisiz bağlıysa `takerCoverage 1`, değilse `0`; dakikada hiç işlem kaydı yoksa ve bağlıysa `takerBuyCoin 0`. 10 dakikadan eski dakika kovaları silinir.
    - `liquidation`: `insertLiquidation`.

- [ ] **Step 1: Başarısız testleri yaz.**
  ```ts
  // feed.test.ts — sahte socketFactory, onMessage'ı testten tetikler
  // aynı confirm=1 mumu iki kez → 'candle1m:closed' 1 kez
  // kapanmış dakika T'den sonra T için gelen confirm=0 → 'candle1m:forming' yayılmaz
  // notice 64008 → ilgili sahte soketin reconnect'i çağrıldı
  // onOpen: business soketine 2 candle1m aboneliği, public sokete 8 + 1 abonelik gönderildi
  // recorder.test.ts
  // aynı dakikada 3 'oi' + sonraki dakikada 1 → getOi(..., '1m') tek satır, son değerle
  // 'funding' t, t+2dk, t+6dk → 2 satır
  // trade'ler: buy 0.5, sell 0.2, buy 0.1 aynı dakikada; bağlantı dakikadan önce açık → takerFor = {0.6, 1}
  // bağlantı dakika ortasında açıldı → takerCoverage 0
  ```
- [ ] **Step 2:** testler → FAIL.
- [ ] **Step 3:** Uygula.
- [ ] **Step 4:** testler → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(okx): akış yönetimi ve OI/funding/işlem/likidasyon kaydı`

---

### Görev 7: Mum alımı, yakalama (catch-up) ve uyanma algılama

**Files:**
- Create: `src/server/market/ingest.ts`, `src/server/feeds/okx/history.ts`, `src/server/system/catchup.ts`, `src/server/system/wake.ts`
- Test: `test/server/market/ingest.test.ts`, `test/server/system/catchup.test.ts`, `test/server/system/wake.test.ts`

**Interfaces:**
- Consumes: `Bus`, `Recorder.takerFor`, `upsertCandles`, `lastCandleTs`, `backfillCandles`, `fillMissing`, `OkxRest`, `insertOi`, `insertFunding`, `addGap`, `kvGet/kvSet`, `tfStart`, `tfEnd`.
- Produces:
  - `class CandleIngest { constructor(d: { bus: Bus; db: DatabaseSync; recorder: Recorder; now?: () => number }); start(): void; hold(): void; release(): void }` — `candle1m:closed` gelince: tutuluyorsa ara belleğe alır; değilse `takerFor` ile birleştirip `upsertCandles` ve `candle1m:stored` yayar. `live = !heldAtArrival && now − tfEnd(ts,'1m') <= 60_000`. `release()` ara belleği sırayla yazar (hepsi `live: false`).
  - `backfillOiHistory(rest, db, inst: InstrumentInfo, now: number): Promise<void>` — `/api/v5/rubik/stat/contracts/open-interest-history`: `1H` son 60 gün → `period '1h'`; `5m` son 5 gün → `period '5m'`; coin = yanıttaki coin alanı ya da kontrat × ctVal (alanları dokümandan doğrula).
  - `backfillFundingHistory(rest, db, inst, now): Promise<void>` — `/api/v5/public/funding-rate-history` son 3 ay → `kind 'settled'`, `ts = fundingTime`, `intervalH` ardışık farklardan (ilk satır 8).
  - `catchUp(d: { rest: OkxRest; db: DatabaseSync; bus: Bus; ingest: CandleIngest; instruments: InstrumentInfo[]; now: () => number; initialDays?: number /* 400 */; candlesOnly?: boolean /* true → yalnızca adım 1–4 */ }): Promise<void>`:
    1. `ingest.hold()`.
    2. Her sembol için `from = lastCandleTs + MIN` ya da yoksa `tfStart(now − initialDays·DAY, '1d')`; `to = tfStart(now(), '1m')`; `backfillCandles` (ilerleme `backfill:progress` olarak yayılır).
    3. `fillMissing(from, to)`.
    4. `ingest.release()`; ardından `fillMissing(to − 10·MIN, tfStart(now(), '1m'))` (yarış penceresini kapatır).
    5. `backfillOiHistory`, `backfillFundingHistory`.
    6. `lastAlive = kvGet('lastAlive')`; `now − lastAlive >= 60_000` ise şu akışlar için `addGap({ from: lastAlive, to: now, reason: 'offline' })`: `okx:liquidations`, `okx:funding-predicted`, `okx:oi-1m`, `okx:trades-taker`.
  - `startHeartbeat(db, now, setIntervalFn = setInterval): () => void` — dakikada bir `kvSet('lastAlive', now())`.
  - `class WakeDetector { constructor(o: { checkMs?: number /* 5000 */; jumpMs?: number /* 30000 */; now?: () => number; setIntervalFn?: typeof setInterval }); start(onWake: (from: number, to: number) => void): void; stop(): void }`

- [ ] **Step 1: Başarısız testleri yaz.**
  ```ts
  // ingest: hold → 3 closed → stored yok; release → 3 stored (live:false), DB'de 3 satır
  // tutulmuyorken bitişten 61 sn sonra işlenen kapanış → live:false; 5 sn sonra → live:true
  // catchup (fakeOkxFetch, initialDays: 2, boş DB) → findMissingMinutes(now−2g, şimdiki dakika) boş
  // mevcut veri t−3sa'e kadar → yalnızca ~180 dakika istendi (istek kaydından)
  // geri doldurma sırasında bus'a gelen 'candle1m:closed' → sonunda DB'de, delik yok
  // kalıcı REST hatasıyla düşen catchUp ikinci çağrıda tamamlanır → delik yok
  // lastAlive 10 dk önce → 4 gap satırı; 30 sn önce → 0
  // wake: sahte saat 40 sn atlar → onWake(from, to) bir kez; 4 sn ilerlemelerde hiç
  ```
- [ ] **Step 2:** testler → FAIL.
- [ ] **Step 3:** Uygula.
- [ ] **Step 4:** testler → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(system): mum alımı, yakalama akışı ve uyanma algılama`

---

### Görev 8: Hacim profili ve VWAP

**Files:**
- Create: `src/server/market/profile.ts`, `src/server/market/vwap.ts`
- Test: `test/server/market/profile.test.ts`, `test/server/market/vwap.test.ts`

**Interfaces:**
- Consumes: `Candle`, `getCandles` (SQL VWAP için doğrudan sorgu).
- Produces:
  - `rowSizeFor(sessionOpen: number, tickSz: number, pct = 0.0002): number` — `max(tickSz, round(sessionOpen·pct / tickSz)·tickSz)`, ondalık gürültüsü tickSz ondalığına yuvarlanarak temizlenir.
  - `interface Profile { rowSize: number; poc: number; vah: number; val: number; totalVol: number }`
  - `buildProfile(candles: Candle[], rowSize: number): Profile | null` — algoritma:
    ```
    satır indeksi = floor(fiyat / rowSize); her mumun volCoin'i floor(l/rs)..floor(h/rs) satırlarına eşit bölünür; volCoin = 0 olan mumlar atlanır
    toplam 0 → null
    POC satırı = en yüksek hacim; eşitlikte oturumun (maxH+minL)/2 orta noktasına en yakın satır
    poc = POC satırının orta noktası
    değer alanı: hedef = 0,7·toplam; [lo, hi] = [POC, POC]; toplam < hedef iken:
      yukarı çift = hi+1, hi+2 satırları (profil aralığı içinde olanlar); aşağı çift = lo−1, lo−2 (aralık içinde olanlar)
      hangisinin hacmi büyükse o eklenir (eşitlikte yukarı); hiçbiri kalmadıysa dur
    vah = (hi+1)·rowSize (en üst satırın üst kenarı); val = lo·rowSize
    ```
  - `vwap(candles: Candle[]): number | null` — `Σ((h+l+c)/3 · volCoin) / Σ volCoin`; Σvol = 0 → `null`.
  - `vwapSince(db, symbol, anchorTs: number, toTs: number): number | null` — aynı formül SQL ile.

- [ ] **Step 1: Başarısız testleri yaz.**
  ```ts
  // rowSize 0.5; A: h=100.9 l=100.0 vol=10 (satır 200, 201 → 5+5); B: h=100.4 l=100.1 vol=6 (satır 200 → +6)
  expect(buildProfile([A, B], 0.5)).toEqual({ rowSize: 0.5, poc: 100.25, vah: 101.0, val: 100.0, totalVol: 16 })
  expect(buildProfile([{ ...A, volCoin: 0 }], 0.5)).toBeNull()
  expect(rowSizeFor(95000, 0.1)).toBe(19); expect(rowSizeFor(3500, 0.01)).toBe(0.7)
  expect(vwap([{ h:100,l:100,c:100, volCoin:1 }, { h:110,l:110,c:110, volCoin:3 }] as Candle[])).toBe(107.5)
  // vwapSince: aynı iki mum DB'de → 107.5; hacimsiz aralık → null
  ```
- [ ] **Step 2:** testler → FAIL.
- [ ] **Step 3:** Uygula.
- [ ] **Step 4:** testler → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(market): hacim profili, değer alanı ve VWAP`

---

### Görev 9: Statik seviyeler ve nPOC takibi

**Files:**
- Create: `src/server/levels/sources.ts`, `src/server/levels/npoc.ts`, `src/server/db/levels.ts`
- Test: `test/server/levels/sources.test.ts`, `test/server/levels/npoc.test.ts`

**Interfaces:**
- Consumes: `tfStart`, `tfEnd`, `ohlcRange`, `buildProfile`, `rowSizeFor`, `getCandles`.
- Produces:
  - `computeStaticLevels(symbol: string, now: number, q: (from: number, to: number) => Ohlc | null): Level[]`
    - `dayStart = tfStart(now,'1d')`, `weekStart = tfStart(now,'1w')`, `monthStart = tfStart(now,'1M')`, `yearStart = Date.UTC(yıl,0,1)`.
    - PDH/PDL = `q(dayStart − DAY, dayStart)`; DO = `q(dayStart, now + MIN).o`; PWH/PWL = önceki hafta; WO; MONH/MONL = `q(weekStart, weekStart + DAY)` yalnızca `now >= weekStart + DAY`; PMH/PML = önceki ay; MO; YO.
    - `id = \`${kind}:${dayanılan dönemin başlangıcı}\`` (ör. PDH için önceki günün başı). Etiketler: `PDH`, `PDL`, `DO`, `PWH`, `PWL`, `WO`, `Pzt Y`, `Pzt D`, `PMH`, `PML`, `MO`, `YO`. Aileler: PDH/PDL/DO → `daily`; PWH/PWL/WO/MONH/MONL → `weekly`; PMH/PML/MO/YO → `monthly`.
    - `q` `null` dönerse ilgili seviye(ler) atlanır.
  - Depo (`db/levels.ts`): `interface ProfileRow { symbol: string; session: 'D' | 'W' | 'M'; sessionStart: number; rowSize: number; poc: number; vah: number; val: number; touchedAt: number | null }`; `upsertProfile(db, r)`, `listProfiles(db, symbol, session, sinceTs): ProfileRow[]`, `markTouched(db, symbol, session, sessionStart, ts)`; `addManualLevel(db, symbol, price, label): number`, `deleteManualLevel(db, id): boolean`, `listManualLevels(db, symbol): Array<{ id: number; price: number; label: string }>`.
  - `interface NpocLimits { maxDistancePct: number /* 8 */; maxAgeDays: { D: number /* 30 */; W: number /* 182 */; M: number /* 365 */ } }`
  - `class NpocTracker { constructor(db: DatabaseSync, inst: InstrumentInfo); ensureProfiles(now: number, limits: NpocLimits): void; onForming(h: number, l: number, ts: number): ProfileRow[]; npocLevels(price: number, now: number, limits: NpocLimits): Level[]; prevDayValueArea(now: number): Level[] }`
    - `ensureProfiles`: yaş sınırı içindeki tamamlanmış günlük/haftalık/aylık oturumlardan profili olmayanları `buildProfile(getCandles(...), rowSizeFor(oturum açılışı, tickSz))` ile kurar; dokunulmamış her profil için `touchedAt` = oturum bitişinden sonraki ilk `l ≤ poc ≤ h` 1m mumun ts'i (tek SQL `MIN(ts)`), yoksa `null`.
    - `onForming`: dokunulmamış profiller arasında `l ≤ poc ≤ h` olanları `markTouched` ile işaretler ve döndürür.
    - `npocLevels`: dokunulmamış, `|poc − price|/price ≤ maxDistancePct/100` ve yaş sınırı içindekiler; `kind` `NPOC_D/W/M`, `family 'npoc'`, `id \`NPOC_D:${sessionStart}\``, etiket `nPOC-G`, `nPOC-H`, `nPOC-A`.
    - `prevDayValueArea`: önceki günün profilinden `VAH`/`VAL`, `family 'va'`, `id \`VAH:${önceki gün başı}\``.

- [ ] **Step 1: Başarısız testleri yaz.**
  ```ts
  // sources: sahte q → bilinen OHLC'ler
  // perşembe 2026-12-03 10:00 → PDH = 2 Aralık yükseği, id 'PDH:' + Date.UTC(2026,11,2)
  // pazartesi 2026-11-30 10:00 → MONH/MONL yok; salı 2026-12-01 00:00 → var ve 30 Kasım'ın H/L'si
  // 2027-01-01 00:05 → YO = o günün ilk açılışı; PMH = Aralık 2026 yükseği
  // q her yerde null → [] (çökme yok)
  // npoc: 3 günlük sentetik 1m veri; 1. günün POC'u p; 2. gün p'ye hiç değmiyor
  //   3. gün: ensureProfiles → npocLevels(p'ye yakın fiyat) 'NPOC_D:'+gün1 içerir
  //   onForming(h ≥ p ≥ l) → [gün1 profili]; sonra npocLevels içermez; DB touched_at dolu
  //   fiyat p'den %9 uzak → listelenmez; 31 gün önceki profil → listelenmez
  //   tarihte zaten dokunulmuş profil → ensureProfiles sonrası touchedAt dolu
  ```
- [ ] **Step 2:** testler → FAIL.
- [ ] **Step 3:** Uygula.
- [ ] **Step 4:** testler → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(levels): statik seviyeler, profiller ve nPOC takibi`

---

### Görev 10: Confluence bölgeleri ve seviye motoru

**Files:**
- Create: `src/server/levels/confluence.ts`, `src/server/levels/engine.ts`
- Test: `test/server/levels/confluence.test.ts`, `test/server/levels/engine.test.ts`

**Interfaces:**
- Consumes: `computeStaticLevels`, `NpocTracker`, `vwapSince`, `queryTfCandles`, `atrWilder`, `ohlcRange`, `listManualLevels`, `kvGet`, `Bus`.
- Produces:
  - `zoneTolerance(price: number, atr1h: number | null, pct = 0.0015, atrMult = 0.25): number` — `max(pct·price, atrMult·atr1h)`; atr `null` ise `pct·price`.
  - `buildZones(levels: Level[], tol: number): Zone[]` — fiyata göre sıralı; sıradaki seviye `fiyat − önceki ≤ tol` **ve** `fiyat − bölge.low ≤ 2·tol` ise bölgeye eklenir, değilse yeni bölge. `mid` = üye fiyatlarının ortalaması; `score` = farklı aile sayısı.
  - `interface LevelSettings { sources: Record<LevelFamily, boolean>; npoc: NpocLimits; confluencePct: number; atrMult: number }`; `DEFAULT_LEVEL_SETTINGS` = tüm aileler açık, `npoc` §Görev 9 değerleri, `confluencePct 0.0015`, `atrMult 0.25`. Ayarlar `kvGet('levelSettings')` ile okunur.
  - `class LevelEngine { constructor(d: { db: DatabaseSync; bus: Bus; instruments: InstrumentInfo[]; now?: () => number }); init(): void; start(): void; recompute(symbol: string): void; get(symbol: string): LevelsPayload }`
    - `init`: her sembol için `ensureProfiles` + `recompute`.
    - Seviyeler = statik + nPOC + önceki gün VA + `VWAP_D` (`dayStart`'tan beri; id `VWAP_D:${dayStart}`) + `VWAP_W` (`weekStart`'tan beri) + manuel (`MANUAL:${id}`, `family 'manual'`), kapalı aileler süzülerek.
    - `tol = zoneTolerance(price, ATR14(son 100 tamamlanmış 1h mum))`; `price` = son ticker, yoksa son 1m kapanış.
    - `candle1m:stored` → `recompute`; mumun bitişi gün/hafta/ay sınırıysa önce `ensureProfiles`. Her `recompute` sonunda `levels:update`.
    - `candle1m:forming` → `onForming` sonucu ve tüm seviyeler için o dakikada ilk kez `l ≤ fiyat ≤ h` olanlar için `level:touch` (seviye × dakika başına bir kez).
    - `ticker` → fiyat güncellenir (yeniden hesap yok).

- [ ] **Step 1: Başarısız testleri yaz.**
  ```ts
  // aileler: a=daily, b=weekly, c=npoc, d=daily
  const zs = buildZones([L(100,'daily'), L(100.1,'weekly'), L(100.25,'npoc'), L(101,'daily')], 0.15)
  expect(zs.map(z => [z.low, z.high, z.score])).toEqual([[100, 100.25, 3], [101, 101, 1]])
  // genişlik sınırı: 100, 100.14, 100.28, 100.42 (tol 0.15) → [[100,100.28],[100.42,100.42]]
  expect(zoneTolerance(95000, 400)).toBe(142.5); expect(zoneTolerance(95000, 800)).toBe(200); expect(zoneTolerance(95000, null)).toBe(142.5)
  // engine: 3 günlük sentetik veri + ticker → get().levels PDH, PDL, DO, VWAP_D, VWAP_W içerir; zones boş değil
  // 'candle1m:stored' yayınla → 'levels:update' bir kez
  // kvSet('levelSettings', {...DEFAULT, sources: {...all, vwap:false}}) + recompute → VWAP seviyesi yok
  // PDH'yi kesen forming mum iki kez (aynı dakika) → 'level:touch' PDH için bir kez
  // 1h mum yokken (ATR null) tol = 0.0015·fiyat, çökme yok
  ```
- [ ] **Step 2:** testler → FAIL.
- [ ] **Step 3:** Uygula.
- [ ] **Step 4:** testler → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(levels): confluence bölgeleri ve seviye motoru`

---

### Görev 11: Seviye doğrulama betiği

**Files:**
- Create: `src/server/verify/compareBars.ts`, `scripts/verify-levels.ts`
- Test: `test/server/verify/compareBars.test.ts`

**Interfaces:**
- Consumes: `openDb`, `OkxRest`, `fetchInstrument`, `parseCandleRow`, `catchUp` (yalnızca mum adımları için `initialDays` ile), `queryTfCandles`, `isBucketComplete`.
- Produces: `compareBars(local: Candle[], remote: Candle[], tickSz: number): { matched: number; mismatches: Array<{ ts: number; field: 'o' | 'h' | 'l' | 'c' | 'missing'; local: number | null; remote: number | null }> }` — ts'e göre eşleştirir; `|a − b| < tickSz/2` eşit sayılır; yerelde olmayan uzak kova `missing`.
- `scripts/verify-levels.ts`: `DB_PATH` veritabanını açar, `catchUp({ ..., candlesOnly: true })` ile mumları günceller (WS olmadan; `CandleIngest` tutulmadan kullanılabilir), sonra her sembol için `[['1Dutc','1d',30], ['1Wutc','1w',12], ['1Mutc','1M',6], ['4H','4h',60]]`: OKX `history-candles`'tan `confirm=1` barları, yerelden `queryTfCandles` ile yalnızca yerel verinin tamamen kapsadığı tamamlanmış kovaları karşılaştırır. Tablo yazdırır; uyuşmazlık varsa çıkış kodu 1.

- [ ] **Step 1: Başarısız test yaz.** Aynı barlar → `matched` = n, `mismatches` boş; h'de 1 tick fark → `{ field: 'h' }`; yarım tick fark → eşleşir; uzakta olup yerelde olmayan → `missing`.
- [ ] **Step 2:** test → FAIL.
- [ ] **Step 3:** Uygula.
- [ ] **Step 4:** test → PASS; `npm test` → PASS.
- [ ] **Step 5: Canlı çalıştır.** `npm run verify:levels` (ilk çalıştırmada 400 günlük geri doldurma birkaç dakika sürer). Beklenen: her iki sembol ve dört bar türü için `mismatches: 0`, çıkış kodu 0. Uyuşmazlık varsa: hafta/ay hizalaması ya da OKX `after` anlamı yanlış olabilir — kök nedeni bul, toleransı gevşetme.
- [ ] **Step 6: Commit** — `feat(verify): yerel barların OKX UTC barlarıyla karşılaştırılması`

---

### Görev 12: API sunucusu ve SSE

**Files:**
- Create: `src/server/api/app.ts`, `src/server/api/sse.ts`, `src/server/system/health.ts`, `src/server/config.ts`
- Test: `test/server/api/app.test.ts`, `test/server/config.test.ts`

**Interfaces:**
- Consumes: `LevelEngine`, `queryTfCandles`, `addManualLevel`, `deleteManualLevel`, `listGaps`, `findMissingMinutes`, `Bus`, `OkxFeed.statuses`.
- Produces:
  - `loadConfig(env: Record<string, string | undefined>): { host: string; port: number; dbPath: string; symbols: string[] }` — varsayılanlar `127.0.0.1`, `8787`, `data/radar.db`, `['BTC-USDT-SWAP','ETH-USDT-SWAP']`; `host` `0.0.0.0` ya da `::` ise `Error('HOST 0.0.0.0 olamaz: arayüzün giriş ekranı yok')`.
  - `interface SystemStatus { streams: StreamStatus[]; gaps: GapRow[]; backfill: Array<{ symbol: string; doneMs: number; totalMs: number }>; missingMinutes7d: Record<string, number>; dbSizeBytes: number; licenceNotice: string }`
  - `class Health { constructor(d: { bus: Bus; db: DatabaseSync; dbPath: string; feedStatuses: () => StreamStatus[]; symbols: string[]; licenceNotice: string; now?: () => number }); start(): void; snapshot(): SystemStatus }` — `backfill:progress`'i izler; `missingMinutes7d` = son 7 gündeki (veri başlangıcından itibaren) eksik dakika sayısı; `licenceNotice` = `node_modules/lightweight-charts/NOTICE` dosyasının içeriği (yoksa paket README'sindeki lisans bölümü), açılışta bir kez okunur.
  - `createApi(d: { db: DatabaseSync; bus: Bus; engine: LevelEngine; health: Health; instruments: InstrumentInfo[]; staticDir?: string }): Hono` — rotalar:
    - `GET /api/instruments` → `InstrumentInfo[]`
    - `GET /api/candles?symbol&tf&limit` → `Candle[]` artan; `tf ∈ {15m,1h,4h,1d}` (ayrıca `1w`, `1M` kabul); `limit` varsayılan 500, en çok 1500; son kova yarım olabilir.
    - `GET /api/levels?symbol` → `LevelsPayload`
    - `POST /api/levels/manual` `{ symbol, price, label }` → `201 { id }`; bilinmeyen sembol, sonlu olmayan ya da ≤ 0 fiyat, 40 karakterden uzun etiket → `400 { error }`; başarıda `engine.recompute(symbol)`.
    - `DELETE /api/levels/manual/:id` → `204`, yoksa `404`; başarıda yeniden hesap.
    - `GET /api/system` → `SystemStatus`
    - `GET /api/stream` (SSE, `streamSSE`) — olaylar: `price` (sembol başına en çok 4/sn; `Ticker`), `candle` (`{ symbol, candle, closed: boolean }`), `levels` (`LevelsPayload`), `system` (`StreamStatus`); 15 sn'de bir yorum satırı (kalp atışı); istemci kapanınca abonelikler bırakılır.
    - `staticDir` verilmişse `serveStatic` + bilinmeyen `GET`'ler için `index.html` (SPA).

- [ ] **Step 1: Başarısız testleri yaz.** `app.request()` ile: `/api/candles?symbol=BTC-USDT-SWAP&tf=1h&limit=3` → 3 artan mum; `POST` fiyat `-1` → 400; geçerli `POST` → 201 ve sonraki `/api/levels` yanıtında `MANUAL:<id>`; bilinmeyen id ile `DELETE` → 404; `/api/stream` → `content-type: text/event-stream`. `loadConfig({ HOST: '0.0.0.0' })` fırlatır; `loadConfig({})` varsayılanları döner.
- [ ] **Step 2:** testler → FAIL.
- [ ] **Step 3:** Uygula.
- [ ] **Step 4:** testler → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(api): JSON API, manuel seviyeler, sistem durumu ve SSE`

---

### Görev 13: Arayüz görsel taslağı — **kullanıcı onayı kapısı**

**Files:**
- Create: `docs/design/ui-draft.html`, `docs/design/ui-direction.md`

- [ ] **Step 1:** `impeccable` (ya da `frontend-design`) becerisini yükle; spec §13 düzenine (üst çubuk, Panel: grafik + yakındaki seviyeler, Sistem sayfası) uygun, Türkçe metinli, koyu temalı statik bir HTML taslak hazırla. Sahte veriler gerçekçi BTC fiyatlarıyla; seviye aileleri için ayırt edilebilir, renk körlüğüne dikkat eden 7 renk. Chart Beyond'a benzetme.
- [ ] **Step 2:** Taslağı kullanıcıya göster (`SendUserFile`, `display: 'render'`) ve açıkça onay ya da değişiklik iste. **Onay gelmeden Görev 14'e geçme.**
- [ ] **Step 3:** Onaylanan yönü `docs/design/ui-direction.md`'ye yaz: renk belirteçleri (arka plan, yüzey, kenarlık, metin, olumlu/olumsuz, 7 aile rengi), tipografi (yazı tipi, boyut ölçeği, rakamlar için `tabular-nums`), boşluk ölçeği, köşe yarıçapı, odak halkası.
- [ ] **Step 4: Commit** — `docs(design): onaylanan arayüz yönü`

---

### Görev 14: Arayüz kabuğu

**Files:**
- Create: `vite.config.ts`, `src/web/index.html`, `src/web/main.tsx`, `src/web/App.tsx`, `src/web/styles.css`, `src/web/api.ts`, `src/web/useStream.ts`, `src/web/components/TopBar.tsx`
- Test: yok (bileşen testi için ek bağımlılık onaylı listede değil); doğrulama typecheck, build ve elle kontrol

**Interfaces:**
- Consumes: Görev 12 rotaları, `src/shared/*`, `ui-direction.md` belirteçleri.
- Produces:
  - `vite.config.ts`: `root: 'src/web'`, `build.outDir: '../../dist/web'`, `emptyOutDir: true`, eklentiler React + Tailwind, geliştirmede `/api` → `http://127.0.0.1:8787` vekili.
  - `api.ts`: `getInstruments()`, `getCandles(symbol, tf, limit)`, `getLevels(symbol)`, `addManualLevel(symbol, price, label)`, `deleteManualLevel(id)`, `getSystem()` — hata durumunda `Error(sunucu mesajı)`.
  - `useStream(): { prices: Record<string, Ticker>; lastCandle: Record<string, { candle: Candle; closed: boolean }>; levels: Record<string, LevelsPayload>; streams: Record<string, StreamStatus>; connected: boolean }` — `EventSource('/api/stream')`, kopunca tarayıcının yeniden bağlanmasına güvenir.
  - `App`: sekmeler yalnızca **Panel** ve **Sistem** (sonraki aşamaların sekmeleri o aşamalarda eklenir; boş yer tutucu yok). Seçili sembol URL'de (`?s=BTC`).
  - `TopBar`: sembol seçici (BTC / ETH), canlı fiyat ve `formatPct((last − open24h)/open24h)`, `okx:public` ve `okx:business` bağlantı noktaları (yeşil/kırmızı, metin etiketli — yalnızca renge dayanmaz), SSE kopuksa uyarı şeridi.
- [ ] **Step 1:** Dosyaları yaz; stiller `ui-direction.md` belirteçlerini CSS değişkenleri olarak tanımlar.
- [ ] **Step 2:** `npm run typecheck` ve `npm run build` → PASS (`dist/web/index.html` oluşur).
- [ ] **Step 3: Elle doğrula.** `npm run dev` + `npm run dev:web`; tarayıcıda üst çubukta BTC fiyatı akıyor, sembol değişince ETH'ye geçiyor, sunucu kapatılınca uyarı şeridi çıkıyor.
- [ ] **Step 4: Commit** — `feat(web): arayüz kabuğu, API istemcisi ve canlı akış`

---

### Görev 15: Panel — grafik ve seviyeler

**Files:**
- Create: `src/web/pages/Panel.tsx`, `src/web/components/Chart.tsx`, `src/web/components/NearbyLevels.tsx`, `src/web/chart/levelsToLines.ts`
- Test: `test/web/levelsToLines.test.ts`

**Interfaces:**
- Consumes: `api.ts`, `useStream`, `tfStart` (canlı 1m'yi seçili kovaya katmak için), `formatPrice`, `formatPct`, `ui-direction.md` aile renkleri.
- Produces:
  - `levelsToLines(p: LevelsPayload, enabled: Record<LevelFamily, boolean>, colors: Record<LevelFamily, string>): Array<{ price: number; title: string; color: string; style: 'solid' | 'dashed'; key: string }>` — açık ailelerin seviyeleri düz çizgi (`title` = etiket); puanı ≥ 2 olan bölgeler için `low` ve `high`'da kesikli iki çizgi, `title` = `bölge · N aile` (üst çizgide), renk = bölgedeki en yüksek önemli aile (sıra: monthly > weekly > npoc > daily > va > vwap > manual); `key` kararlı (seviye id'si ya da `zone:low:high`).
  - `Chart`: Lightweight Charts v5 — `createChart`, `chart.addSeries(CandlestickSeries)`; zaman dilimi düğmeleri 15m / 1h / 4h / 1G (`'1d'`); `levelsToLines` çıktısını `series.createPriceLine` ile çizer, değişince farkı uygular (gereksiz silip yeniden çizmez); canlı 1m mumları seçili kovaya katarak son barı günceller; zamanlar Türkiye saatinde gösterilir; atıf logosu açık; `subscribeClick` ile tıklanan fiyatta "Seviye ekle" mini formu.
  - `NearbyLevels`: güncel fiyatın üstündeki ve altındaki en yakın 5'er bölge — fiyat, üye etiketleri, aile sayısı, `formatPct` uzaklık; manuel seviyelerde sil düğmesi; altta fiyat + etiket girişli "Seviye ekle" formu.
  - Panel altında aile anahtarları (yalnızca görünümü süzer; sunucu ayarını değiştirmez).
- [ ] **Step 1: Başarısız test yaz.** `levelsToLines`: kapalı aile çizgisi yok; puanı 1 olan bölge için kesikli çizgi yok; puanı 3 olan bölge için `low` ve `high`'da iki kesikli çizgi; `key`'ler benzersiz ve iki çağrıda aynı.
- [ ] **Step 2:** test → FAIL. **Step 3:** Uygula. **Step 4:** test → PASS; typecheck ve build → PASS.
- [ ] **Step 5: Elle doğrula** (`run` becerisi ya da tarayıcı paneliyle): BTC 1h grafikte PDH/PDL/DO/VWAP çizgileri görünüyor; TF ve sembol değişimi çalışıyor; tıklayarak manuel seviye eklenip siliniyor ve sayfa yenilenince kalıyor; aile anahtarı VWAP'ı gizliyor. Ekran görüntüsü al.
- [ ] **Step 6: Commit** — `feat(web): seviyeli grafik paneli`

---

### Görev 16: Sistem sayfası

**Files:**
- Create: `src/web/pages/System.tsx`

**Interfaces:**
- Consumes: `api.getSystem()` (10 sn'de bir yenileme), `useStream().streams`, `formatTR`.
- Produces: Akış tablosu (ad, durum, "son mesaj x sn önce", yeniden bağlanma sayısı); sembol başına geri doldurma ilerleme çubuğu; "Son 7 günde eksik dakika" (sıfır değilse vurgulu); boşluk günlüğü (akış, başlangıç–bitiş Türkiye saati, süre, sebep); veritabanı boyutu; **Lisanslar** bölümü: `licenceNotice` metni ve `https://www.tradingview.com/` bağlantısı.
- [ ] **Step 1:** Uygula. **Step 2:** typecheck ve build → PASS.
- [ ] **Step 3: Elle doğrula:** sayfa açık iken sunucunun ağını kısa süre kes (ya da `okx:public` soketini test için kapat) → durum kırmızıya dönüp tekrar yeşile geçiyor; yeniden bağlanma sayısı artıyor.
- [ ] **Step 4: Commit** — `feat(web): sistem ve veri sağlığı sayfası`

---

### Görev 17: Bağlama, README ve Aşama 1 kabulü

**Files:**
- Create: `src/server/startup.ts`, `src/server/main.ts`, `README.md`
- Test: `test/server/startup.test.ts`

**Interfaces:**
- Consumes: önceki tüm görevler.
- Produces:
  - `startApp(cfg: ReturnType<typeof loadConfig>, deps?: { fetchFn?: typeof fetch; WebSocketImpl?: typeof WebSocket; now?: () => number; initialDays?: number }): Promise<{ api: Hono; stop: () => Promise<void> }>` — sıra (spec §8): `openDb` → `OkxRest` → `fetchInstrument` (her sembol) → `Bus` → `Recorder.start` → `CandleIngest.start` + `hold` → `OkxFeed.start` → abonelik onayları ya da 10 sn → `catchUp` → `LevelEngine.init/start` → `Health.start` → `startHeartbeat` → `WakeDetector.start(onWake)`. `onWake`: `feed.reconnect()` ve ardından `catchUp` (tekrar giren çağrıları sıraya alır, iki `catchUp` aynı anda çalışmaz). `stop` her şeyi kapatır.
  - `main.ts`: `loadConfig(process.env)` → `startApp` → `serve({ fetch: api.fetch, hostname, port })` → konsola `Seviye Radar: http://127.0.0.1:8787`. `dist/web` varsa statik sunar.
  - `README.md` (kısa, Türkçe): kurulum (`npm ci`), çalıştırma (`npm start`, geliştirme komutları), ilk açılışta 400 günlük geri doldurmanın süreceği, `.env` alanları, telefondan erişim için isteğe bağlı Tailscale ve `HOST` ayarı, güç notları (spec §14 metni ve `powercfg` komutları — kullanıcının kendisinin çalıştıracağı belirtilerek), `npm run verify:levels`.
- [ ] **Step 1: Başarısız test yaz.** `startApp` sahte fetch (`fakeOkxFetch`'i instruments, funding ve OI geçmişi yanıtlarıyla genişlet) ve sahte WebSocket ile, `initialDays: 2`: başlar, `/api/levels?symbol=BTC-USDT-SWAP` seviye döner; sahte saat 40 sn atlatılınca sahte soketler yeniden bağlanır ve ikinci `catchUp` çalışır; `stop()` hatasız.
- [ ] **Step 2:** test → FAIL. **Step 3:** Uygula. **Step 4:** `npm run typecheck && npm test && npm run build` → hepsi PASS.
- [ ] **Step 5: Canlı kabul.**
  1. `npm start` (boş veritabanıyla): Sistem sayfasında geri doldurma ilerliyor ve bitiyor; iki akış yeşil.
  2. `npm run verify:levels` → çıkış kodu 0.
  3. 30 dakika çalıştır: "Son 7 günde eksik dakika" her iki sembol için 0; konsolda yakalanmamış hata yok.
  4. Uyku testi (kullanıcıyla): dizüstünü en az 6 dakika uyut, uyandır → Sistem sayfasında `okx:liquidations`, `okx:funding-predicted`, `okx:oi-1m`, `okx:trades-taker` için yeni boşluk satırları; eksik dakika yine 0; akışlar yeniden bağlı.
  5. Panel ve Sistem sayfalarının ekran görüntüsünü kullanıcıya gönder.
- [ ] **Step 6: Commit** — `feat: uygulama bağlantısı, README ve Aşama 1 kabulü`

---

## Spec kapsamı (Aşama 1)

| Spec | Görev |
|---|---|
| §6.1 OKX REST/WS, birimler, likidasyon süzgeci | 4, 5, 6 |
| §7.1 Aşama 1 tabloları, §7.2 zaman dilimleri | 2, 3 |
| §8 başlangıç sırası, ara bellek, geri doldurma, uyanma, boşluklar, 60 sn geç kapanış (`live`) | 7, 17 |
| §9.1–9.4 seviyeler, profil, nPOC, VWAP, confluence, 2×tol | 8, 9, 10 |
| §9.5 dokunma (1m oluşan mumdan) | 10 (olay yayını; bildirim Aşama 3) |
| §13.1 Panel (grafik, seviyeler, bölgeler, tıklayarak ekleme, atıf) | 15 |
| §13.4 Sistem + lisans bildirimi | 12, 16 |
| §14 çalıştırma, `HOST`, güç notları | 12, 17 |
| §15 Aşama 1 bağımlılıkları | 1 |
| §17 birim testleri, otomatik seviye doğrulaması, uyku testi | tüm görevler, 11, 17 |
| §18 Aşama 1 "bitti" ölçütü | 11, 17 |

Aşama 1'de **yok** (sonraki planlar): Bybit ve Hyperliquid akışları, makro takvim, olay dedektörleri ve canlı akış listesi, sinyal motoru, Telegram, başlangıç özeti, Sinyaller ve Uyarılar sayfaları, seans gölgeleme ve makro dikey çizgileri, otomatik başlatma betiği.
