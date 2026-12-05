# Seviye Radar — Tasarım Belgesi

Tarih: 2026-12-03 · Durum: **kullanıcı tarafından onaylandı (2026-12-03), §15 kütüphaneleri dahil** · Çalışma adı: "Seviye Radar" (değiştirilebilir)

Kaynaklar (İngilizce):
- [Veri kaynakları ve olay fizibilitesi](../../research/2026-12-03-data-sources-report.md) — **R1**
- [OKX, ücretsiz çalıştırma ve kütüphaneler](../../research/2026-12-03-okx-hosting-stack-report.md) — **R2**
- [Bağımsız inceleme bulguları](../../research/2026-12-03-builder-check.md) — bu sürümde işlendi

"(öneri)" ile işaretli her şey kullanıcının değil benim kararımdır; §19'da toplu listesi var.

---

## 1. Amaç ve neden

Kullanıcı OKX'te BTC ve ETH sürekli vadeli kontratlarında **elle** işlem yapıyor. Kendine ait bir stratejisi yok; **kilit seviyelerle** ilgileniyor. İstediği:

1. Piyasayı izleyip tanımlı olaylarda (33 olay türü, §11) bildirim gönderen bir araç.
2. Olayları kilit seviyeler etrafında birleştirip **giriş + SL + TP1/TP2** içeren işlem sinyali üretmesi.
3. Her sinyalin kaydedilip sonucunun (önce TP mi SL mi) otomatik takip edilmesi, bir **geçmiş listesi** ve istatistik.
4. Bütün bunları ayarlayıp görebileceği bir **arayüz** (olay ayarları, sinyal geçmişi, seviyeli grafik).

Stratejisi olmadığı için aracın asıl değeri, zamanla **hangi seviye türünün ve hangi tetiğin gerçekten işe yaradığını** ölçmesi.

## 2. Hedefler, hedef olmayanlar, başarısızlık sayılacaklar

**Hedefler**
- Sinyal, tetik mumunun kapanışından en geç ~3 sn sonra Telegram'a düşer; yön, giriş, SL, TP1, TP2, R değerleri, güven puanı, gerekçe ve pozisyon büyüklüğü içerir.
- Her sinyal (ve gönderilmeyen her aday) saklanır, 1 dakikalık mumlarla otomatik sonuçlanır; istatistikler tetik türü, seviye ailesi, zaman dilimi ve "girdim / hepsi" ayrımıyla, brüt ve net R olarak gösterilir.
- 33 olay türünün hepsi arayüzden açılıp kapatılabilir, eşikleri ve bildirim kanalı ayarlanabilir.
- Dizüstünde günde 10–12 saat çalışır; uyku, kapanma ve yeniden başlamaya dayanıklıdır.
- Toplam maliyet 0 ₺.

**Hedef olmayanlar (v1)**
- Geriye dönük test modülü (sonra).
- Emir gönderme, borsa hesabına bağlanma.
- Çok kullanıcı, giriş sistemi, mobil uygulama.
- BTC ve ETH dışındaki coinler (sembol listesi yapılandırılabilir ama v1 yalnızca bu ikisiyle test edilir).
- Borsalar arası kesin likidasyon toplamı (ücretsiz veriyle mümkün değil, R1 §3).
- DXY (ücretsiz canlı kaynağı yok, R1 §1 #30).

**Başarısızlık sayılacaklar (çalışsa bile)**
- Araç herhangi bir şekilde emir verebiliyorsa ya da işlem yetkili API anahtarı istiyorsa.
- Varsayılan ayarlarla günde ~30'dan fazla **sesli** bildirim geliyorsa.
- Çevrimdışıyken kaçırılan ya da geç gelen veriden üretilmiş bir sinyal veya olay canlıymış gibi gönderiliyorsa.
- İstatistikler ileriye bakma (lookahead) içeriyorsa ya da farklı parametre sürümlerini karıştırıyorsa.
- Chart Beyond'un kodu, adı ("Confluence Tracker" dahil) ya da görünüşü kopyalanmışsa. Yalnızca herkese açık yöntem tanımları ve kullanıcının verdiği eşik değerleri kullanılır.
- Ücretli bir servise ihtiyaç duyuyorsa.

## 3. Kısıtlar

- **Maliyet:** Ücretli API, veri ya da sunucu yok.
- **Çalışma yeri:** Kullanıcının dizüstü bilgisayarı (HP Pavilion Gaming 15, Windows 11 Home, 16 GB, Node 24.22.3). Günde 10–12 saat açık; 7/24 gerekmiyor. Bildirimler yalnızca dizüstü **uyanıkken** akar (§14).
- **Dil:** TypeScript (kullanıcı kararı).
- **Borsa:** İşlemler OKX'te. Seviyeler ve sinyaller **OKX'in kendi fiyatlarından** hesaplanır (OKX ile Binance arasında günlük diplerde 50 $'a varan fark var, R2 §3.4).
- **Erişim:** OKX, Bybit, Hyperliquid ve Binance genel API'lerine dizüstünden erişim 2026-12-03'te doğrulandı. Bybit ABD IP'lerini engelliyor; Türkiye'den sorun yok.
- **Arayüz dili:** Türkçe. Saatler kullanıcıya **Türkiye saatiyle (UTC+3)** gösterilir; tüm hesaplar UTC'dir.

## 4. Değerlendirilen yaklaşımlar

| Yaklaşım | Artı | Eksi | Sonuç |
|---|---|---|---|
| **A. Tek parça TypeScript uygulaması** (tek Node süreci + SQLite + React arayüz) | Tek dil, tek kurulum, canlı veriye çok uygun, grafik kütüphanesi zaten JS | İleride ağır istatistik/backtest Python kadar rahat değil | **Seçildi** (kullanıcı) |
| B. Python motor + ayrı React arayüz | Analiz ve backtest için en güçlü | İki dil, iki parça; ilk sürüm daha geç | Elendi |
| C. Motor + Supabase + Expo telefon uygulaması | Gerçek mobil uygulama | En çok parça; Telegram'ın verdiğini daha zahmetli verir | Elendi |

**Çalışma yeri:** dizüstü (kullanıcı kararı). Değerlendirilen diğerleri: yedek Android telefon (Termux), Railway Free, Oracle Always Free; GCP/AWS/Azure/Render/Koyeb/Fly/Northflank elendi (R2 §1). Uygulama tek Node süreci + tek SQLite dosyası olduğundan ileride taşımak yeniden yazma gerektirmez.

**Bildirim kanalı:** Telegram botu (öneri). Long polling ile çalışır, dışarıya açık adres gerekmez, butonları destekler, ücretsizdir. ntfy yedeği yok: dizüstü her gün kapanacağı için "izleyici çöktü" uyarısı anlamsız (öneri).

## 5. Sistem genel görünümü

```
           ┌──────────── Dizüstü: tek Node 24 süreci ────────────────────────────┐
OKX WS ───►│ feeds/okx ─┐                                                         │
OKX REST ─►│            │   normalize   ┌────────────┐   ┌──────────────┐         │
Bybit WS ─►│ feeds/bybit├──────────────►│ market     │──►│ levels       │         │
HL WS/REST►│ feeds/hl  ─┘  (olay yolu)  │ mumlar,    │   │ seviyeler,   │         │
           │                            │ OI,funding,│   │ nPOC, VWAP,  │         │
           │                            │ likidasyon │   │ confluence   │         │
           │                            └─────┬──────┘   └──────┬───────┘         │
           │                                  ▼                 ▼                 │
           │                         ┌────────────────┐  ┌──────────────┐         │
           │                         │ detectors (33) │─►│ signals      │         │
           │                         └───────┬────────┘  │ tetik, puan, │         │
           │                                 │           │ TP/SL, takip │         │
           │                                 ▼           └──────┬───────┘         │
           │        ┌───────────┐     ┌─────────────┐           │                 │
           │        │ SQLite    │◄────│ alerts bus  │◄──────────┘                 │
           │        │ (dosya)   │     └──┬───────┬──┘                             │
           │        └───────────┘        ▼       ▼                                │
           │                      notify/telegram  api (Hono + SSE) ──► Arayüz     │
           └────────────────────────────────────────────────────────────────────────┘
```

- Modüller süreç içi tipli bir olay yoluyla (EventEmitter) konuşur.
- Arayüz aynı süreçten sunulur; canlı akış Server-Sent Events ile gelir.
- Sunucu yalnızca `127.0.0.1`'e bağlanır; telefondan erişim isteğe bağlı olarak Tailscale üzerinden (§14).

## 6. Veri kaynakları

Ayrıntılar ve kaynak linkleri R2 §3 ve R1 §1–3'te.

### 6.1 OKX (birincil, anahtarsız)

- **REST host:** `https://openapi.okx.com`. **WS:** `wss://ws.okx.com/ws/v5/public` ve `wss://ws.okx.com/ws/v5/business` (port yazılmaz; 8443 kullanılmaz).
- **Enstrümanlar:** `BTC-USDT-SWAP` (ctVal 0,01 BTC, tickSz 0,1), `ETH-USDT-SWAP` (ctVal 0,1 ETH, tickSz 0,01). Her açılışta `/api/v5/public/instruments` ile okunur, sabit yazılmaz.
- **WS kanalları:**
  - `/business`: `candle1m`. Oluşmakta olan mumun güncellemeleri dokunma algılamada kullanılır (§9.5); yalnızca `confirm=1` olanlar saklanır; tekrarlar ayıklanır.
  - `/public`: `tickers` (son fiyat; flash crash ve arayüz fiyatı), `open-interest` (~3 sn), `funding-rate` (30–90 sn; tahmini oran ve `premium` alanı), `trades` (alıcı/satıcı hacmi), `liquidation-orders` (`instType=SWAP`).
- **OKX likidasyonları (örneklem, sırasız ve geç gelebilir):**
  - Tam `instId` eşleşmesiyle süzülür (`BTC-USDT-SWAP`, `ETH-USDT-SWAP`).
  - Olay zamanı (`ts`) ile saklanır; (instId, ts, side, sz, bkPx) ile tekrar ayıklanır.
  - **Yalnızca `varış − ts ≤ 2 dk` olanlar** canlı olaylara (#14, #15, #31) ve sinyal puanına girer. Daha eskiler saklanır, yalnızca panelde görünür. (Abone olduktan sonraki ilk dakikalarda kayıtların yaklaşık yarısının saatlerce eski olduğu ölçüldü, R1.)
  - Yön: `posSide` long/short ise o; net modda `side=sell` → long likide edildi (çıkarım; kaydedilmiş fikstürle doğrulanacak).
- **REST (geri doldurma):** `history-candles` (1m 2019'a kadar, 1s ~3 ay; 300 bar/istek, 20 istek/2 sn), `candles` (kısa boşluklar), `funding-rate` ve `funding-rate-history` (~3 ay), `open-interest` ve `rubik/stat/contracts/open-interest-history` (5m ~5 gün, 1H ~60 gün).
- **Geleneksel piyasa:** OKX `US500-USDT-SWAP` (`tickers`). İnşa sırasında endeksinin NYSE saatlerinde nakit S&P 500'ü izleyip izlemediği kontrol edilir; izlemiyorsa Hyperliquid `xyz:SP500` kullanılır (R1 §1 #30'da doğrulandı). Not: `SPX-USDT-SWAP` bir kripto token'dır.
- **Bağlantı kuralları:** sessizlik 30 sn'ye yaklaşmadan `ping` metni gönderilir, `pong` beklenir; saniyede en fazla 3 bağlantı isteği; 64008 bildirimi gelince 60 sn içinde yeniden bağlanılır.
- **Birimler:** `sz` ve `oi` kontrat cinsinden; coin = kontrat × ctVal. OI karşılaştırmaları **coin cinsinden** yapılır.
- **Mum hizalaması:** Üst zaman dilimleri 1m mumlardan **yerel olarak** üretilir (§7.2); OKX'in UTC+8 hizalı `1D/1W/1M` barları kullanılmaz.

### 6.2 Bybit (yalnızca likidasyon)

- `wss://stream.bybit.com/v5/public/linear`, konular `allLiquidation.BTCUSDT` ve `allLiquidation.ETHUSDT`. **Örneklenmemiş tek ücretsiz likidasyon akışı** (R1). 20 sn'de bir `{"op":"ping"}`.
- `S=Buy` → long likide edildi. Notional ≈ `v × p`.
- Bunlar Bybit'in likidasyonlarıdır; mesajlarda borsa adı her zaman yazılır.

### 6.3 Hyperliquid (yalnızca izlenen adresler)

- `wss://api.hyperliquid.xyz/ws` ve `POST https://api.hyperliquid.xyz/info`.
- Kullanıcı olayları/fill aboneliği + `clearinghouseState` yoklaması (60 sn). IP başına en fazla 10 benzersiz kullanıcı aboneliği; v1 adres sayısını **10 ile sınırlar** (öneri). `webData2` kullanılmaz.
- **Anlık görüntüler bildirim üretmez:** abonelikteki ilk mesaj (`isSnapshot:true`) ve yeniden bağlanmada gelen telafi verisi yalnızca saklanan adres durumunu günceller. Bildirim yalnızca abonelik sonrası gelen artımlı mesajlarla gider. Açma/büyütme/küçültme/kapama, saklanan `clearinghouseState` ile karşılaştırılarak sınıflanır.
- Adres eklenince bir kez `clearinghouseState` çağrılır; sonuç boşsa arayüzde "bu adres bir ajan cüzdanı olabilir, hiçbir şey izlenmeyebilir" uyarısı gösterilir.
- 60 sn içinde istemci mesajı yoksa sunucu kapatır: 30 sn'de bir `{"method":"ping"}`.
- Kesin abonelik adları ve alanlar inşa sırasında dokümandan doğrulanır.

### 6.4 Makro takvim

- FOMC, CPI ve NFP tarihleri Fed ve BLS'nin resmi takvimlerinden **elle** `data/seed/macro-2026-2027.json` dosyasına girilir. Kayıtlar **New York yerel saati + saat dilimi** olarak saklanır, yüklenirken UTC'ye çevrilir (yaz saati değişimleri doğru işlenir).
- PCE tarihleri BEA'nın JSON dosyasından (`apps.bea.gov/API/signup/release_dates.json`) günde bir çekilir.
- Arayüzden olay eklenip düzenlenebilir. FOMC tarihleri bir önceki toplantıya kadar kesinleşmediği için takvim ekranında "son kontrol" tarihi gösterilir; 4 haftayı geçince hatırlatma çıkar.
- OKX'in ekonomik takvimi API anahtarı istediği için kullanılmaz (öneri).

## 7. Veri saklama

### 7.1 SQLite

`node:sqlite` (`DatabaseSync`), WAL modu, dosya `data/radar.db`. İşlemler `BEGIN/COMMIT` ile. Şema göçleri numaralı SQL dosyalarıyla.

| Tablo | İçerik | Not |
|---|---|---|
| `candles_1m` | symbol, ts (açılış, UTC ms), o, h, l, c, vol_coin, vol_quote, taker_buy_coin, taker_coverage | Tek doğruluk kaynağı. `taker_*` yalnızca canlı `trades`'ten gelir; kapsam tam değilse işaretlenir |
| `oi` | symbol, ts, period (`1m`/`5m`/`1h`), oi_coin | Canlıdan 1m'ye indirgenmiş + REST geri doldurma |
| `funding` | symbol, ts, kind (`predicted`/`settled`), rate, premium, interval_h, funding_time | Tahmini oran sonradan geri alınamaz; ~5 dk'da bir örnek |
| `liquidations` | venue, symbol, ts, received_at, liq_side, qty_coin, price, notional_usd, late (bool) | Ham olay |
| `profiles` | symbol, session (`D`/`W`/`M`), session_start, row_size, poc, vah, val, touched_at | Hacim profili özetleri ve nPOC durumu |
| `levels_manual` | id, symbol, price, label, created_at | |
| `events` | id, ts, type, symbol, severity, payload (JSON), channel, repeat_count | |
| `signals` | id, ts, symbol, tf, trigger, direction, entry, sl, tp1, tp2, score, score_parts (JSON), zone_members (JSON), levels_snapshot (JSON), param_version, sent (bool), reasons (JSON), primary_state, user_action, telegram_msg_id | Gönderilmeyen adaylar da burada |
| `signal_updates` | signal_id, ts, state, price, r_gross, r_net | Durum geçişleri |
| `param_versions` | version, created_at, settings (JSON) | Her sürümün tüm ayarları |
| `settings` | key, value (JSON) | |
| `gaps` | stream, from_ts, to_ts, reason | Yalnızca geri alınamayan akışlar |
| `macro_events` | id, local_time, tz, ts_utc, kind, title, source, checked_at | |
| `watched_addresses` | address, label, min_notional_usd, last_state (JSON) | |

Veriler silinmez (BTC+ETH için 1m mumlar yılda ~1 milyon satır, yaklaşık 60–80 MB).

### 7.2 Zaman dilimleri

- 5m, 15m, 1h, 4h, 6h, 1d, 1w ve 1M mumlar `candles_1m`'den UTC sınırlarıyla üretilir: 6h → 00/06/12/18 UTC; gün 00:00 UTC; hafta **pazartesi** 00:00 UTC; ay ayın 1'i.
- Bellekte her sembol × zaman dilimi için indikatörlere yetecek uzunlukta tampon tutulur. 1m kapanışında tamamlanan üst mumlar yayınlanır.

## 8. Başlangıç, geri doldurma ve kesintiler

**Başlangıç sırası**
1. Veritabanını aç, göçleri uygula, ayarları yükle. Enstrüman bilgilerini çek.
2. **WebSocket'leri bağla.** Gelen `confirm=1` mumlar ara belleğe alınır. Likidasyon, OI ve funding hemen kaydedilmeye başlar. Dedektörler ve sinyal motoru henüz kapalı.
3. **1m mum geri doldurma:** son kayıtlı mumdan, ara bellekteki ilk muma kadar (`history-candles`, kısa boşlukta `candles`); sonra ara bellek boşaltılır. Böylece REST ile WS arasında delik kalmaz. Veritabanı boşsa **400 gün** (sembol başına ~1.900 istek, birkaç dakika; arayüz ilerlemeyi gösterir).
4. OI (1H 60 gün, 5m 5 gün) ve uzlaşmış funding geçmişi (3 ay) geri doldurulur; BEA takvimi çekilir.
5. Seviyeler, profiller, nPOC dokunulma durumları, VWAP'lar ve indikatör tamponları mumlardan yeniden hesaplanır.
6. Açık sinyaller ve adaylar geri doldurulan mumlarla sonuçlandırılır (§10.7).
7. Geri alınamayan akışların boşlukları `gaps`'e yazılır: likidasyonlar, tahmini funding/premium, 5 dk'dan ince OI, `trades`'ten türetilen alıcı hacmi.
8. Boşluk ≥ 5 dk ise (ya da ilk açılışsa) **başlangıç özeti** gönderilir (§12.4).
9. Dedektörler ve sinyal motoru açılır.

**Uyanma ve kısa kesintiler**
- 5 sn'lik bir saat kontrolü; duvar saati 30 sn'den fazla atlarsa uyanma kabul edilir → WS'ler yeniden açılır ve adım 2–9 tekrarlanır.
- **5 dk'dan kısa boşluklar** (WS kopması, kısa uyku) çevrimiçi sayılır: özet gönderilmez; geri doldurmada sonuçlanan sinyaller normal takip yanıtı olarak gider.
- Bir zaman dilimi kapanışı, mumun bitişinden **60 sn'den sonra** işlenirse sinyal ya da olay üretmez (yalnızca durum güncellenir).
- Gün dönümü özeti uygulama çalışıyorsa 00:00 UTC'de gider; çalışmıyorsa o andan sonraki ilk özete eklenir.

**Kurallar**
- Çevrimdışı dönem için sinyal ve olay bildirimi üretilmez (öneri). Geçmiş veri yalnızca seviyeleri, profilleri, indikatörleri ve açık sinyallerin sonucunu günceller.
- Dedektörler geçmiş barlarla "ısınır" ama yalnızca canlıyken kapanan barlarda tetiklenir.
- Yeniden bağlanma: üstel bekleme (1 sn → 60 sn tavan). Gelen eski/tekrar kayıtlar ayıklanır.
- REST çağrıları uç nokta başına bir token kovasıyla OKX sınırlarının altında tutulur; 50011 hatasında geri çekilir.

## 9. Kilit seviyeler ve confluence

### 9.1 Seviye kaynakları

Her seviye bir **aileye** aittir.

| Aile | Seviyeler |
|---|---|
| Günlük | Önceki gün yüksek/düşük (PDH/PDL), gün açılışı (DO) |
| Haftalık | Önceki hafta yüksek/düşük (PWH/PWL), hafta açılışı (WO), pazartesi yüksek/düşük (salı 00:00 UTC'den itibaren) |
| Aylık/Yıllık | Önceki ay yüksek/düşük (PMH/PML), ay açılışı (MO), yıl açılışı (YO) |
| nPOC | Dokunulmamış günlük, haftalık ve aylık POC'lar |
| VWAP | Günlük ve haftalık çapalı VWAP (hareketli) |
| Değer alanı | Önceki günün VAH/VAL'i |
| Manuel | Kullanıcının elle eklediği seviyeler |
| Derin (Aylık/Yıllık, nPOC, Değer alanı ailelerinde) | 2020'den 1H mumlarla: dokunulmamış eski ay/yıl yüksek/düşükleri (NMH/NML, NYH/NYL), yaş sınırının gerisindeki haftalık/aylık nPOC'lar, yıllık nPOC (NPOC_Y), geçen yılın VAH/VAL'i |

Derin seviyeler kendi ailelerinin anahtarıyla açılıp kapanır, fiyatın ±%15'i içinde (`deep.maxDistancePct`) ve yalnızca sembolün 1H geri doldurması 2020'ye ulaştıktan sonra listelenir; canlı 1m mum dokununca emekli olur, sinyal anlık görüntüsü mum açılışındaki durumu kullanır. Ayrıntılar: [Derin seviyeler tasarımı](2026-12-04-derin-seviyeler-design.md).

- Her kaynak arayüzden açılıp kapatılabilir.
- nPOC'lar varsayılan olarak fiyatın ±%8'i içinde ve şu yaşa kadar dikkate alınır: günlük 30 gün, haftalık 26 hafta, aylık 12 ay (öneri; ayarlanabilir).

### 9.2 Hacim profili, POC, değer alanı

- Profil **1m mumlardan** kurulur (öneri): her mumun hacmi düşük–yüksek aralığındaki satırlara eşit dağıtılır. Geçmiş ve canlı aynı yöntemle hesaplanır.
- Satır boyu: oturum açılış fiyatının ~%0,02'sine en yakın tickSz katı (BTC'de ~20 $, ETH'de ~0,7 $). Ayarlanabilir.
- POC = en çok hacimli satır. Değer alanı = hacmin %70'i; POC'tan başlayıp üstteki iki satır ile alttaki iki satırdan büyük olanı ekleyerek genişler.
- **nPOC:** tamamlanmış bir oturumun POC'u, sonraki bir 1m mum `L ≤ POC ≤ H` olana kadar dokunulmamıştır. Dokunulunca "nPOC teması" bir kez tetiklenir ve seviye emekli olur (sinyal motoru yine de tetik mumunun açılışındaki anlık görüntüyü kullandığı için nPOC tepkileri sinyal üretebilir, §10.1).
- Doğrulama: inşa sırasında bir günün profili OKX 1 saniyelik mumlarından hesaplanan profille karşılaştırılır; POC farkı 2 satırdan fazlaysa yöntem gözden geçirilir.
- Kapanmış günlük oturumların profili 1 sn mumlardan yeniden kurulur (kullanıcı kararı 2026-12-04; Task 16 ölçümü); haftalık/aylık ve 1 sn saklama süresinin (~3 ay) gerisindeki günler 1m'dir.

### 9.3 VWAP

`TP = (H+L+C)/3`, `VWAP = Σ(TP·V)/ΣV`, çapa anında sıfırlanır (gün 00:00 UTC, hafta pazartesi 00:00 UTC). Standart sapma bantları arayüzde isteğe bağlı.

### 9.4 Confluence bölgeleri

- Aktif seviyeler fiyata göre sıralanır; komşular arasındaki fark `tol` değerinden küçükse aynı bölgeye birleştirilir. `tol = max(%0,15 × fiyat, 0,25 × ATR14(1h))` (öneri; R1 §5.4).
- **Bölge genişliği en fazla 2 × tol**; aşılırsa yeni bölge başlar (zincirleme genişlemeyi önler).
- **Puan = bölgedeki farklı aile sayısı** (en çok 7). Tek başına bir seviye, puanı 1 olan bir bölgedir.
- Bölge sınırları: içindeki en düşük ve en yüksek seviye.
- Bölgeler her 1m kapanışta yeniden hesaplanır. Bölgelerin kimliği yoktur; eşleştirme her zaman **üye seviye kimlikleriyle** yapılır.

### 9.5 Dokunma ve yaklaşma (#19–#22 için tek kural)

- **Dokunma:** oluşmakta olan 1m mumun o ana kadarki yükseği/düşüğü (`candle1m` güncellemelerinden) seviyeye ulaşır ya da onu kapsar. Ticker atlamaları yüzünden fitil kaçırılmaz; nPOC ile aynı kural.
- **Yaklaşma:** fiyatın seviyeye ±%0,15 içine girmesi.
- Bir seviye için aynı olay 60 dk içinde tekrar bildirilmez (ayarlanabilir).

## 10. Sinyal motoru

### 10.1 Temel kurallar

- **Zaman dilimleri:** seviye tepkisi ve kırılım kabulü için 15m, 1h, 4h; CRT sinyali için yalnızca 1h ve 4h (öneri; ayarlanabilir). 1m ve 5m de seçilebilir ama varsayılan değildir. Kararlar **yalnızca kapanmış mumlarla** verilir.
- **Etkin tetikler (`triggers`):** varsayılan yalnızca seviye tepkisi (`['reaction']`); CRT ve kırılım seçilebilir kalır ama varsayılanda kapalıdır. Tepki ve kırılım `timeframes`'te, CRT `crtTimeframes`'te çalışır; kapalı tetiğin zaman dilimi değerlendirilmez (CRT kapalıyken anne mum durumu da kurulmaz). `triggers` sinyal ayarlarının parçasıdır, bu yüzden parametre sürümünü değiştirir.
- **Seviye anlık görüntüsü (lookahead önlemi):** Bir tetik mumu, **açılışındaki** sabit seviyelere (günlük/haftalık/aylık/yıllık OHLC, nPOC dokunulmamış durumu, değer alanı, manuel), o andaki bölge üyeliğine ve kapanıştaki VWAP değerine göre değerlendirilir. Bu tek anlık görüntü tetik, hedef seçimi ve `levels_snapshot` için kullanılır. Böylece 00:00 UTC'de kapanan bir mum, kendisini de içeren bir PDH'yi "süpürmüş" görünmez.
- **Tetikler bölge üzerinde çalışır** (§9.4).
- **Yakınlık toleransı tetik zaman dilimine göre:** `tol_tf = max(%0,15 × fiyat, 0,25 × ATR14(tetik TF))`. Bölge kurmak için 1h tabanlı `tol` kullanılmaya devam eder.
- **ATR tamponu:** `0,25 × ATR14(tetik TF)`.

### 10.2 Tetikler

**(a) Seviye tepkisi (süpürme ve geri dönüş)**
- Direnç bölgesi Z (mum `Z.low`'un altında açılmış): `yüksek ≥ Z.low`, `yüksek ≤ Z.high + tol_tf` ve `kapanış < Z.low` → **SHORT**. Destek için tersi → **LONG**.
- Birden çok bölge uygunsa fitil ucuna en yakın olan seçilir; diğerleri gerekçeye eklenir.
- Giriş = tetik mumunun kapanışı. SL = fitil ucu ± ATR tamponu. Hedefler §10.3.

**(b) CRT süpürmesi (aynı zaman diliminde anne ve süpürme: 1h veya 4h)**
- Anne mum: mumlar ileriye taranır; bir mumun yükseği ≥ annenin yükseği **ya da** düşüğü ≤ annenin düşüğü ise yeni anne o olur.
- **Önce süpürme kontrolü:** yeni kapanan mum, **kendisinden önceki** anneye göre değerlendirilir: yükseği ≥ annenin yükseği ve kapanışı annenin aralığı içinde → **SHORT** (tersi → LONG). Hedefler bu anneden alınır. Anne güncellemesi ancak bundan sonra yapılır.
- Sinyal için süpürülen uç bir bölgeye `tol_tf` mesafesinde olmalı. Değilse ve o zaman dilimi #23'ün çiplerinde seçiliyse yalnızca "CRT süpürme" olayı bildirilir.
- Mum annenin iki ucunu birden süpürürse yalnızca olay bildirilir, sinyal yok.
- SL = süpürme mumunun ucu ± ATR tamponu. TP1 = annenin %50'si, TP2 = annenin karşı ucu. Giriş zaten %50'yi geçmişse tek hedef = karşı uç (R1 §5.5).
- Süpürülen ucun ötesinde bir kapanış, o anneden yeni CRT sinyali çıkmasını durdurur; açık sinyaller yalnızca SL/TP ile sonuçlanır.

**(c) Kırılım kabulü** (VWAP üyeleri hariç tutulur; seviye fiyatı kırılım mumunda dondurulur)
- Kırılım: mum, bölgenin uzak kenarının en az %0,1 ötesinde kapanır (yukarı kırılımda `Z.high`).
- Kabul: sonraki **2** mum bölgenin tekrar içine/öbür tarafına kapanmaz. Bundan sonraki herhangi bir geri kapanış kurulumu iptal eder.
- Geri test: kırılımdan sonraki **3.–14.** mumlar arasında bir mum kenara `tol_tf` kadar yaklaşır ve kırılım tarafında kapanır → sinyal o kapanışta. Kurulum başına tek sinyal.
- SL = bölgenin diğer kenarı ile geri test mumunun ucundan **uzak olanın** ötesi + ATR tamponu. Hedefler §10.3.
- Bu sayılar kaynaklarda tanımlı değil (R1 §5.5); öneridir ve ayarlanabilir.

### 10.3 Hedefler (TP)

- Hedef adayları: aynı anlık görüntüdeki, sinyal yönündeki bölgeler; **tetik bölgesi ve yakın kenarı girişe `tol_tf`'den yakın olanlar hariç**.
- TP fiyatı = hedef bölgenin **yakın kenarı**. TP1 = en yakın, TP2 = sonraki. (CRT istisnası §10.2(b).)
- TP1 yoksa aday düşer (`no_target`). TP2 yoksa tek hedef: pozisyonun tamamı TP1'de kapanmış sayılır.

### 10.4 Filtreler, çakışmalar ve öncelik

- **En az R:** TP1'in brüt R değeri < **1,5** → `filtered` (kullanıcıya anlatılan kural).
- **SL mesafesi:** `0,3 × ATR14`'ten küçükse SL bu değere genişletilir; **%3**'ten büyükse `dropped` (öneri).
- **Çakışma:** sembol × kapanış başına her yön için tek aday. Aynı yönde en yüksek zaman dilimi, sonra CRT kazanır (tepki ve kırılım eşit); diğerleri gerekçeye eklenir. **Aynı kapanışta zıt yönler** → ikisi de `conflict` olarak kaydedilir, hiçbiri gönderilmez.
- **Tekrar:** son 4 saatte, ortak bir üye seviyesi olan ve aynı yönde **gönderilmiş** bir sinyal varsa yeni aday `dedup`. Yalnızca gönderilen sinyaller bu pencereyi açar.
- **Makro olay:** ±30 dk içinde FOMC/CPI/NFP/PCE varsa puandan 15 düşülür; sert engel yok, eşik karar verir. Gönderilirse uyarı satırı eklenir.
- **Düşük puan:** puan < 50 → `low_score`.
- **Her aday saklanır** (`sent=false`, tüm sebepler listede) ve gönderilen sinyallerle aynı şekilde sonuçlandırılır; böylece puan ağırlıkları ve filtreler sonradan yansız veriyle ayarlanabilir. Ana durum önceliği: `dropped` > `conflict` > `filtered` > `dedup` > `low_score`.

### 10.5 Güven puanı (0–100, öneri)

Her bileşen `score_parts` içinde ayrı saklanır.

| Bileşen | Puan |
|---|---|
| Tetik: CRT / seviye tepkisi / kırılım kabulü | 30 / 25 / 25 |
| Bölgedeki ek her aile (en çok 3) | +8 |
| Haftalık veya aylık/yıllık aileden seviye var | +10 |
| Tetik zaman dilimi 4h | +5 |
| Son 60 dk'da süpürülen tarafta canlı likidasyon (Bybit + zamanında gelmiş OKX) ≥ 1 M$ | +10 |
| Tepkide OI düşüşü ≥ %0,5 (30 dk) / kırılımda OI artışı ≥ %0,5 | +10 |
| Funding kalabalık tarafın aleyhine aşırı (§11 #11 eşikleri) | +10 |
| Tetik mumunda hacim ≥ 2 × 20 mum ortalaması | +5 |
| Kırılımda alıcı (taker) payı ≥ %55, yönle uyumlu | +5 |
| ±30 dk içinde makro olay | −15 |

- Gönderme eşiği **50**.
- Tetik mumunun alıcı hacmi kapsamı eksikse (açılış/uyanma sonrası) bu bileşen "bilinmiyor" olarak saklanır ve puana katılmaz (0 sayılmaz).
- **Parametre sürümü** şunlardan biri değişince artar: sinyal ayarları, seviye kaynaklarının açık/kapalı durumu, nPOC sınırları, confluence toleransı, profil satır boyu. Manuel seviye düzenlemeleri (anlık görüntüde zaten var), bakiye/risk, olay ve bildirim ayarları sürüm artırmaz. Her sürümün tüm ayarları `param_versions`'ta saklanır. Sürümü etkileyen ayarlara ücret (`feePct`) ve filtre yöntemi işareti (`gate: 'net'`) da eklenir; bakiye ve risk % hâlâ sürüme girmez.

### 10.6 Pozisyon büyüklüğü

Ayarlar: bakiye (USDT) ve işlem başına risk (%). `kontrat = floor(risk_usd / (|giriş − SL| × ctVal) / lotSz) × lotSz`. Mesajda kontrat, coin miktarı, notional ve gereken en düşük kaldıraç (`notional / bakiye`) yazılır. Bakiye girilmemişse bu satır gösterilmez.

### 10.7 Sonuç takibi

- Sinyal (ve aday) oluştuğu anda **girilmiş** sayılır (giriş = kapanış). Tarama, tetik kapanışından sonraki **ilk 1m mumdan** başlar.
- Durumlar:
  - SL'ye değmek → **SL** (−1R).
  - TP1'e değmek → **TP1**; SL girişe çekilmiş varsayılır. BE kontrolü TP1'den **sonraki** mumda başlar.
  - TP1 sonrası TP2 → **TP2**. TP1 sonrası girişe dönüş → **BE**. TP1 sonrası aynı mumda hem TP2 hem giriş → **BE**.
  - Sinyal zaman diliminde **48 mum** içinde sonuçlanmazsa → **zaman aşımı**: TP1 öncesiyse o anki kapanışla R; TP1 sonrasıysa `0,5·R1 + 0,5·R(kapanış)`. Zaman aşımları isabet oranına katılmaz.
- **Belirsiz mum** (TP1 öncesi aynı 1m mumda hem hedef hem stop): o dakikanın 1 sn mumları çekilir (tek istek, ~3 ay geriye) ve ilk dokunana göre karar verilir. Aynı saniyede ikisi de varsa **belirsiz**: kazanç sayılmaz, karar verilmiş sayıya ve isabet oranı paydasına girmez, ortalama R'de −1R sayılır.
- **R hesabı** (öneri): yarısı TP1'de, yarısı TP2'ye ya da BE'ye. TP2 = `0,5·R1 + 0,5·R2`; BE = `0,5·R1`; SL = −1; tek hedefli sinyalde TP1 = R1.
- **Net R:** taraf başına işlem ücreti ayarı (varsayılan **%0,05** taker; kullanıcı kendi oranını girer). Ücretin R cinsinden maliyeti `2 × ücret × giriş / |giriş − SL|`. İstatistiklerde brüt ve net R yan yana. minR (1,5R) filtresi NET R'ye uygulanır: TP1'e brüt R'den gidiş-dönüş ücreti düşülür (netR = R − 2·ücret%/100·giriş / |giriş − SL|; ücret = Pozisyon ayarlarındaki feePct, varsayılan %0,05 taraf başına). Net R < minR ise aday 'filtered' olur. Telegram mesajındaki TP R değerleri brüt kalır. Ücret net-R filtresini etkilediği için param sürümüne girer (`feePct`); filtrenin brüt/net olduğu `gate: 'net'` işaretiyle sürüme yazılır, böylece istatistikler öncesini/sonrasını ayırır.
- TP1 % = TP1'e ulaşan tüm sinyaller (son durumları ne olursa olsun).
- Her sinyal için MFE ve MAE (R cinsinden) saklanır.
- "Girdim / Geçtim" Telegram'dan ya da arayüzdeki sinyal detayından işaretlenir (düzeltilebilir).
- Dizüstü kapalıyken açık kalan sinyaller açılışta geri doldurulan mumlarla sonuçlandırılır ve başlangıç özetinde listelenir.

## 11. Olay dedektörleri

Kaynak: kullanıcının yapıştırdığı liste. Kalın eşikler kullanıcının verdiği değerler; diğerleri R1 §5.6'daki herkese açık tanımlardan (öneri). Hepsi ayarlanabilir. Kanal: **S** = Telegram sesli, **s** = Telegram sessiz, **P** = sadece panel.

| # | Olay | Tanım (varsayılan) | Kanal |
|---|---|---|---|
| **Fiyat ve momentum** ||||
| 1 | Range kırılımı | 1h kapanış, önceki 6 adet 1h mumun en yükseğinin %0,1 üstünde / en düşüğünün %0,1 altında | s |
| 2 | VWAP geçişi | Günlük VWAP'ın diğer tarafında art arda 3 adet 15m kapanış | s |
| 3 | Flash crash | Son 60 sn içinde en eski örneğe göre ≥ **%3** hareket (iki yön; yukarıdaysa "ani yükseliş"). `tickers` ile. Bekleme 10 dk | S |
| 4 | Hacim sıkışması | Art arda 3 adet 1h mumun hacmi ≤ 0,5 × önceki 20 mum ortalaması | P |
| 5 | ATR genişlemesi | ATR14(1h) ÷ 12 mum önceki ATR14(1h) ≥ 1,5 | s |
| 6 | RSI aşırı seviye | RSI14(1h) 80'in üstüne veya 20'nin altına **geçiş** anı | s |
| 7 | Hacim patlaması | 15m hacim ≥ 3 × önceki 20 mum ortalaması | s |
| **Açık pozisyon ve funding** ||||
| 8 | OI / fiyat uyumsuzluğu | 30 dk'da coin cinsinden \|ΔOI\| ≥ **%1,5** ve \|Δfiyat\| ≥ %0,5. Mesaj durumu yazar: fiyat↑OI↑ yeni long, fiyat↑OI↓ short kapanışı, fiyat↓OI↑ yeni short, fiyat↓OI↓ long tasfiyesi. 60 sn'de bir | s |
| 9 | OI sıçraması (24s) | OI ÷ son 24 saatlik saatlik OI ortalaması ≥ **1,15**; 1,09'un altında yeniden kurulur | s |
| 10 | OI sıçraması (30g) | **z-skoru** = (OI − 30 günlük saatlik ortalama) ÷ standart sapma ≥ **4,00** (öneri; oran olarak 4,00'ün BTC/ETH'de pratikte tetiklenmeyeceğini tahmin ediyorum, doğrulanmadı). Aşama 3'te iki yorum 60 günlük geçmişte denenir, kaç kez tetiklendikleri kullanıcıya gösterilir | s |
| 11 | Aşırı funding | 8 saate normalize tahmini oran ≥ **+%0,05** veya ≤ **−%0,02**. Funding dönemi başına bir kez | s |
| 12 | Funding değişimi | İşaret değişimi **veya** 1 saat öncesine göre \|Δoran\| ≥ 0,02 puan. Karşılaştırma **asla bir uzlaşma anını (00/08/16 UTC) aşmaz**. Bekleme 4 sa | P |
| 13 | Kümülatif funding (24s) | Son 24 saatte gerçekleşen uzlaşmaların toplamı \|Σ\| ≥ %0,1; her yeni uzlaşmadan sonra | P |
| **Likidasyonlar ve balinalar** ||||
| 14 | Balina likidasyonu | Tek likidasyon ≥ 1 M$ (Bybit veya zamanında gelmiş OKX; borsa adıyla). Aynı borsa/sembol/yöndeki 1 sn içindeki kayıtlar tek likidasyon sayılır | s |
| 15 | Dev likidasyon | Aynı kural, ≥ 10 M$ | S |
| 16 | Likidasyon dengesizliği | Son 15 dk, yalnızca Bybit: toplam ≥ 2 M$ ve max(L,S)/(L+S) ≥ 0,8 | s |
| 17 | Likidasyon özeti (1 saat) | Saat başında borsa başına long/short toplamı ve en büyük olay. OKX satırı "örneklem, geç gelenler eksik olabilir" notu taşır | P |
| 18 | İzlenen adresler | Hyperliquid'de izlenen adreste açma, büyütme, küçültme, kapama veya likidasyon (notional ≥ adres eşiği, varsayılan 100 k$); anlık görüntüler bildirim üretmez (§6.3) | s |
| **Seviyeler ve confluence** ||||
| 19 | nPOC teması | Dokunulmamış bir POC'a dokunma (§9.5); seviye emekli olur | s |
| 20 | Kilit seviye teması | Bir kilit seviyeye dokunma (§9.5); seviye başına 60 dk bekleme | P |
| 21 | Confluence bölgesi teması | Puanı ≥ 3 olan bir bölgeye dokunma | s |
| 22 | Kilit seviyeye yaklaşma (tüm kaynaklar) | Herhangi bir seviyeye ±%0,15 yaklaşma. **Varsayılan kapalı** | P |
| 23 | CRT süpürme | §10.2(b) kuralı; zaman dilimi çipleri 1h, 4h, 6h, 1d, 1w, 1M (varsayılan 4h, 1d, 1w) | s |
| **Zamanlı olaylar ve özetler** ||||
| 24 | Seans açılış/kapanış | Asya 00:00–09:00 UTC; Londra 08:00–16:30 Londra saati; New York 09:30–16:00 New York saati (yarım günlerde 13:00; tatillerde yok) | P |
| 25 | 4S/Günlük/Haftalık/Aylık kapanış | Kapanış fiyatı, mumun yüzdesi, hangi seviyelerin üstünde/altında kapandığı | s |
| 26 | Makro takvim | 60 dk önce (sessiz) ve 15 dk önce (sesli) hatırlatma | S |
| 27 | Saatlik özet | Saatlik değişim, aralık, OI değişimi, funding, likidasyonlar | P |
| 28 | Günlük aralık | Gün kapanışında: dünkü aralık ve 14 günlük ortalamaya oranı, kapanışın aralıktaki yeri | P |
| 29 | Haftalık özet | Pazartesi 00:00 UTC'de (kapalıysa bir sonraki özette bir kez) | s |
| **Çapraz varlık** ||||
| 30 | Kripto / geleneksel ayrışma | NYSE normal saatlerinde (tatil ve yarım gün listesine göre) 5 dk'lık BTC (veya ETH) değişimi ≥ %0,8 ve US500 değişimi ≥ %0,5, zıt işaretli. 30 sn'de bir, bekleme 5 dk. Aşama 4'te son 3–6 ayda kaç kez tetikleneceği ölçülür; ayda birden azsa kullanıcıya gevşetme önerilir | s |
| 31 | Teslimiyet | 60 dk içinde hepsi: fiyat ≥ %3 düşüş, Bybit long likidasyonu ≥ 10 M$ (BTC) / 5 M$ (ETH), coin cinsinden OI ≥ %3 düşüş, funding ≤ 0 veya `premium < 0` (öneri) | S |
| 32 | Squeeze yakıtı | 24 saatte coin OI ≥ %5 artış, \|Δfiyat\| ≤ %2, son 3 uzlaşmada funding aynı işaretli. Kalabalık tarafı ve karşı yöndeki en yakın dokunulmamış seviyeyi ("likidite cebi" vekili) yazar (öneri) | s |
| 33 | Kırılım kabulü | §10.2(c)'de kabul gerçekleştiğinde | s |

**Ortak kurallar**
- **Durum geçişinde tetiklenir:** koşul yanlıştan doğruya döndüğünde bir kez; en az bir değerlendirme boyunca yanlış olunca yeniden kurulur. Oran ve z-skoru dedektörleri eşik tabanlı gecikmeyle yeniden kurulur (eşiğin %75'inin altına inince; #9'daki gibi).
- Sembol başına bekleme süresi (tabloda yazmayanlar için 30 dk, öneri). Bekleme içinde tekrar ederse yeni mesaj yerine panelde "×N" sayacı artar.
- Aynı mum sınırına denk gelen zamanlı olaylar sembol başına tek mesajda birleşir.

## 12. Bildirimler (Telegram)

### 12.1 Kurulum

Kullanıcı BotFather'dan bir bot oluşturur, token'ı `.env` dosyasına kendisi yazar, sonra bota `/start` gönderir. `TELEGRAM_CHAT_ID` doluyken `/start`'a yalnızca o sohbetten yanıt verilir. `TELEGRAM_CHAT_ID` boşsa arayüzde "bu sohbeti bağla" onayı gösterilir. Token ve sohbet kimliği kodda ya da veritabanında saklanmaz, depoya girmez.

### 12.2 Kanallar ve gürültü kontrolü

- Her olay için kanal: **Sesli / Sessiz / Sadece panel / Kapalı**. Sessiz = `disable_notification`.
- **Sessiz saatler** (varsayılan kapalı): bu saatlerde sesli olanlar sessize düşer.
- **/sessiz [dk] ve /ac** (yalnızca bağlı sohbet): sinyaller verilen süre (1-1440 dk, varsayılan 60) `disable_notification` ile gelir, bırakılmaz; bitiş zamanı `settings` tablosunda `telegramMuteUntil` (ms) olarak saklanır. `/ac` temizler.
- **Taşma sigortası:** 30 dk'lık kayan pencerede 7. sinyal gönderilecekse sessiz süre şimdi + 30 dk yapılır, o sinyal sessiz gider ve tek bir sesli uyarı gönderilir. Sayaç bellektedir.
- **Gönderim anı denetimi:** kuyruktayken sonuçlanan ya da TP1'i gelen sinyal gönderilmez (takip mesajları da); mum kapanışından 5 dk'dan geç gidende ilk satır "⚠️ N dk gecikmeli".
- **Öncelikli kuyruk:** önce sinyaller, sonra sesli, sonra sessiz bildirimler. Sohbet başına saniyede en fazla 1 mesaj; 429'da `retry_after`'a uyulur. Sinyaller asla birleştirilmez ve başka mesajların arkasında beklemez. Kuyrukta beklerken sonuçlanan sinyal ise hiç gönderilmez.
- Biçim HTML (`< > &` kaçışlanır). Mesajlar 4096 karakteri geçmez.

### 12.3 Mesaj örnekleri

**Sinyal (sesli):**
```
🟢 LONG · BTC · 1h · Güven 72
Tetik: Seviye tepkisi — PDL 94.200 (+ haftalık nPOC · 2 aile)
Giriş 94.310 · SL 93.880 (−%0,46)
TP1 95.100 (1,8R) · TP2 96.400 (4,9R)
Destek: OI −%1,2 (30 dk) · Bybit long lik. 3,1 M$ · Funding −%0,03
Boyut: 23 kontrat = 0,23 BTC ≈ 21.700 $ · risk 100 $ · ≥ 4,4x
⚠ 40 dk sonra CPI (16:30)
[✅ Girdim] [❌ Geçtim] [🔕 1 sa sustur]
```
- Butonların `callback_data`'sı kısa kimlik taşır (`t:<id>`, `k:<id>`, `m:1h`; ≤ 64 bayt). Her basışta `answerCallbackQuery` çağrılır ve mesaj seçimi gösterecek şekilde güncellenir.
- Dizüstü kapalıyken basılan butonlar Telegram'da 24 saate kadar bekler; açılışta işlenip kaydedilir (geç `answerCallbackQuery` başarısız olsa da devam edilir). Daha uzun kapalı kalınırsa kayıt arayüzden düzeltilir.
- "1 sa sustur": sinyaller hariç tüm olay bildirimlerini 1 saat panele düşürür.

**Sinyal takibi** (sinyal mesajına yanıt olarak, sessiz):
```
🎯 TP1 geldi · BTC LONG #128 · +1,8R — stopu girişe çekmeyi düşün
```
Durumlar: TP1, TP2, SL, BE, zaman aşımı, belirsiz.

**Olay (sessiz):**
```
⚡ BTC · OI / fiyat uyumsuzluğu · fiyat↓ OI↑ → yeni short
30 dk: fiyat −%0,8 · OI +%1,9 (coin) · 14:32
```

### 12.4 Başlangıç özeti

Açılışta ve ≥ 5 dk'lık uyanmalarda; gün dönümünde çalışıyorsa 00:00 UTC'de.
- Kapalı kalınan süre ve geri alınamayan veri.
- Kapalıyken sonuçlanan sinyaller.
- Dünkü aralık (#28 ile birleşik).
- Fiyatın üstündeki ve altındaki en yakın 5'er seviye/bölge (uzaklık yüzdesiyle).
- Bugünün makro olayları.
- Hafta dönümü kaçırıldıysa haftalık özet.

## 13. Arayüz

Türkçe, koyu temalı, yoğun ama düzenli bir işlem terminali hissi. Görsel yön inşa öncesi bir taslakla kullanıcıya gösterilir (§20); Chart Beyond'un görünüşü taklit edilmez. Masaüstü öncelikli, telefonda da okunur.

**Üst çubuk:** sembol seçici (BTC / ETH), canlı fiyat ve 24 saatlik değişim, bağlantı göstergeleri (OKX · Bybit · Hyperliquid · Telegram), çevrimdışı/geri doldurma durumu, sayfa sekmeleri.

### 13.1 Panel

```
┌ BTC 94.312 ▲%1,2 ───────────── OKX● Bybit● HL○ TG● ─ [Panel][Sinyaller][Uyarılar][Sistem] ┐
│ [15m][1h][4h][1D]                                    │ YAKINDAKİ SEVİYELER                │
│                                                      │ ▲ 95.100  PDH            +%0,84    │
│   ── PWH 96.400 ────────────────────────────         │ ▲ 96.400  PWH · MO (2)   +%2,22    │
│   ░░ bölge 95.050–95.140 (3 aile) ░░░░░░░░░           │ ▼ 94.200  PDL · nPOC-W   −%0,12    │
│   ── PDH 95.100 ────────────────────────             │ ▼ 93.400  VWAP-W         −%0,97    │
│        ▮▮ ▮  ▮▮▮                                     ├────────────────────────────────────┤
│   ▮▮ ▮▮  ▮▮    ▮  ▲ LONG #128                         │ CANLI AKIŞ   [Hepsi▾] [Sinyaller]  │
│   ── PDL 94.200 ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─                 │ 14:32 ⚡ OI/fiyat: yeni short      │
│   ── VWAP-D 93.900 (hareketli)                        │ 14:30 🟢 LONG #128 · güven 72      │
│   [Seviye aileleri: ☑Günlük ☑Haftalık ☑Aylık ☑nPOC ☑VWAP ☐VA ☑Manuel]                     │
└──────────────────────────────────────────────────────┴────────────────────────────────────┘
```

- Grafik: TradingView Lightweight Charts. Seviyeler `createPriceLine` ile, aile rengi ve etiketle. Bölgeler v1'de iki fiyat çizgisi (ya da resmi `bands-indicator` / `rectangle-drawing-tool` örneğinden uyarlanmış bir seri ilkeli) ile; hazır bir bant eklentisi yok (R1 §4). Sinyaller işaretçi; seçili sinyalin giriş/SL/TP çizgileri görünür. Seanslar `session-highlighting`, makro olaylar `vertical-line` resmi eklentileriyle.
- Grafiğe tıklayarak manuel seviye eklenebilir.
- **Lisans:** TradingView atıf logosu açık kalır; NOTICE metni ve tradingview.com bağlantısı Sistem sayfasında gösterilir.

### 13.2 Sinyaller

- **Üst kartlar:** toplam sinyal, TP1 %, TP2 %, SL %, ortalama brüt ve net R, belirsiz/zaman aşımı sayısı; "Hepsi / Girdiklerim" geçişi; parametre sürümü seçici; "gönderilmeyen adayları göster" geçişi.
- **Dağılım tablosu:** tetik × zaman dilimi × seviye ailesi için n (karar verilmiş sayı), isabet oranı, ortalama R. Çok aileli bir sinyal **her üye ailesinin** satırında sayılır; ayrıca "aile sayısı" sütunu var. **100'den az** karar verilmiş sinyali olan satırlar soluk ve "örnek az" notlu (R1 §5.7); isabet oranı için Wilson aralığı isteğe bağlı.
- **Liste:** tarih, sembol, yön, zaman dilimi, tetik, bölge, güven, durum, brüt/net R, girdim/geçtim. Süzgeçler: sembol, tetik, zaman dilimi, aile, durum, tarih aralığı.
- **Detay çekmecesi:** sinyal anının grafiği (seviye anlık görüntüsüyle), puan bileşenleri, sebepler (gönderilmediyse), durum zaman çizelgesi, MFE/MAE, girdim/geçtim düzeltme.

### 13.3 Uyarılar (ayarlar)

Kullanıcının yapıştırdığı ekranın düzeni: altı grup ve her olay için bir satır.
- Satırda: aç/kapa anahtarı, olay adı, ⓘ açıklama (tanım ve örnek), eşik adımlayıcıları (− değer +), kanal seçici, bekleme süresi. CRT satırında zaman dilimi çipleri.
- Grup başlığında hepsini aç/kapa.
- Ek bölümler:
  - **Sinyal ayarları:** zaman dilimleri, eşik puanı, en az R, ATR tamponu, zaman aşımı, tekrar süresi, puan ağırlıkları.
  - **Seviyeler:** kaynaklar, nPOC yaş ve mesafe sınırları, confluence toleransı, manuel seviyeler.
  - **Bildirimler:** Telegram bağlantı durumu, test mesajı, sessiz saatler.
  - **Pozisyon ve ücret:** bakiye, risk %, taraf başına işlem ücreti.
  - **İzlenen adresler:** ekle, düzenle, sil (en çok 10).
  - **Makro takvim:** liste, ekle, düzenle, son kontrol tarihi.
- Değişiklikler anında kaydedilir; parametre sürümünü artıran bir ayar değişince (§10.5) "yeni parametre sürümü başladı" uyarısı gösterilir.

### 13.4 Sistem

Akış başına son mesaj zamanı, yeniden bağlanma sayısı, boşluk günlüğü, geri doldurma ilerlemesi, veritabanı boyutu, lisans bildirimleri.

## 14. Çalıştırma ve erişim

- **Çalıştırma:** `npm start` → `node --env-file=.env src/server/main.ts`. Geliştirme için `--watch`.
- **Otomatik başlatma (isteğe bağlı):** `scripts/install-autostart.ps1`, Görev Zamanlayıcı'ya "oturum açılınca başlat" görevi ekler; görevin varsayılan "yalnızca prizdeyken başlat", "pile geçince durdur" ve 3 günlük süre sınırı kapatılır. Kullanıcı bir kez kendisi çalıştırır.
- **Güç ve uyku (kullanıcıya not):**
  - Bildirimler yalnızca dizüstü uyanıkken gelir. Pildeyken ekran kapandıktan ~5 dk sonra Windows uygulamaları askıya alır; prizde ve ekran açıkken sorun yok.
  - Kapak kapalıyken de çalışsın istenirse, **yalnızca prizdeyken** kapak kapama eylemi "hiçbir şey yapma" yapılır (kullanıcı yönetici PowerShell'de kendisi çalıştırır): `powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0` ve `powercfg /setactive SCHEME_CURRENT`. Pil ayarlarına dokunulmaz.
  - Windows Update etkin saatleri işlem saatlerini kapsayacak şekilde (en çok 18 saat) ayarlanır.
- **Telefondan erişim (isteğe bağlı):** Tailscale ücretsiz kişisel plan; sunucu `HOST` ayarıyla Tailscale adresine de bağlanır. Arayüzün giriş ekranı yok; bu yüzden asla `0.0.0.0`'a bağlanmaz.
- **Gizli bilgiler:** `.env` (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `PORT`, `HOST`) depoya girmez; `.env.example` girer.

## 15. Teknik yığın ve bağımlılıklar (onay gerekiyor)

Sürümler R2 §4'te 2026-12-03 itibarıyla doğrulandı; kurulumda `npm view` ile tekrar kontrol edilip **tam sürüm** sabitlenir.

**Çalışma ortamı:** Node **24** LTS (kurulu 24.22.3; 24.23.0'a güncellemek isteğe bağlı). `.ts` dosyaları doğrudan çalışır. `tsconfig`: `target esnext`, `module nodenext`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `noEmit` — böylece `enum`, parametre özellikleri gibi Node'un çalıştıramayacağı sözdizimi tip kontrolünde yakalanır. İçe aktarmalar `.ts` uzantılı; `paths` takma adları kullanılmaz.

**Yerleşikler:** `node:sqlite`, global `WebSocket`, `fetch`, `--watch`, `--env-file`.

| Paket | Sürüm | Neden |
|---|---|---|
| hono | 4.13.x | Küçük HTTP sunucu; yerleşik SSE (`streamSSE`) |
| @hono/node-server | 2.1.x | Node bağdaştırıcısı ve statik dosya sunumu |
| grammy | 1.48.x | Telegram: long polling, satır içi butonlar, callback'ler |
| react, react-dom | 19.3.x | Arayüz |
| lightweight-charts | 5.3.x | TradingView grafikleri (Apache-2.0) |
| vite, @vitejs/plugin-react | 8.4.x / 6.3.x | Arayüz derleme ve geliştirme sunucusu |
| tailwindcss, @tailwindcss/vite | 4.3.x | Tutarlı boşluk/tipografi ölçekleri |
| typescript (geliştirme) | 6.0.x | Yalnızca `tsc --noEmit`. 7.0 yerine 6.0: araç uyumluluğu daha geniş, 7.0 yerelde denenmedi (öneri) |
| @types/node, @types/react, @types/react-dom (geliştirme) | 24.x / 19.x | Tipler |
| vitest (geliştirme) | güncel | Birim testleri |

**Bilerek kullanılmayanlar:** borsa SDK'ları (gereksiz axios/ws getiriyor ya da bakımı zayıf); `ws` (borsalar uygulama düzeyi ping kullanıyor); better-sqlite3 (yerel derleme; `node:sqlite` değişirse yedek); Fastify/Express (SSE desteği zayıf ya da elle); tsx, nodemon, dotenv (Node karşılıyor); pm2, NSSM, node-windows, WinSW (7/24 gerekmiyor, Görev Zamanlayıcı yeterli); ESLint (v1'de tip kontrolü + testler).

## 16. Proje yapısı

```
seviye-radar/
  package.json · tsconfig.json · .env.example · .gitignore
  data/                      (radar.db, logs/ — git dışında; seed/ depoda)
  src/
    shared/                  sunucu ve arayüzün ortak tipleri (yalnızca tip)
    server/
      main.ts                başlangıç sırası (§8)
      bus.ts                 tipli olay yolu
      db/                    şema göçleri, depo fonksiyonları
      feeds/okx/ bybit/ hl/  WS istemcileri, REST geri doldurma, normalizasyon
      market/                1m deposu, zaman dilimi üretimi, ATR, RSI, VWAP, hacim profili
      levels/                kaynaklar, nPOC, confluence, dokunma/yaklaşma, anlık görüntü
      detectors/             grup başına bir dosya (§11)
      signals/               tetikler, hedefler, filtreler, puan, sonuç takibi
      notify/                Telegram, biçimlendirme, öncelikli kuyruk, kanallar
      calendar/              makro takvim, seanslar, NYSE saatleri
      api/                   Hono rotaları, SSE
    web/                     Vite kökü: sayfalar, bileşenler
  scripts/                   install-autostart.ps1
  test/                      birim testleri ve kaydedilmiş fikstürler
```

## 17. Test ve doğrulama

- **Birim testleri (Vitest):** zaman dilimi üretimi; ATR, RSI, VWAP'ın bilinen değerlerle karşılaştırılması; hacim profili/POC/VA; nPOC dokunma; confluence kümeleme ve 2×tol sınırı; her dedektör sentetik dizilerle (tetiklenmeli / tetiklenmemeli / bekleme / durum geçişi); üç sinyal tetiği (CRT'de süpürme-önce-güncelleme sırası dahil); hedef seçimi, filtreler, çakışma ve tekrar kuralları; puan (bilinmeyen bileşen dahil); sonuç takibi (belirsiz mum, TP1 sonrası BE, zaman aşımı, net R); funding normalizasyonu ve uzlaşma sınırı; Bybit/OKX likidasyon yön eşlemesi ve geç kayıt süzgeci; Hyperliquid anlık görüntü mesajlarının bildirim üretmemesi; Telegram biçimlendirme (HTML kaçış, 4096 sınırı).
- **Lookahead testleri:** sinyal motoru yalnızca kapanmış mumları ve tetik mumunun açılışındaki seviye anlık görüntüsünü görmeli; 00:00 UTC, pazartesi ve ayın 1'i sınırında kapanan mumlar için ayrı test.
- **Kaydedilmiş fikstürler:** gerçek OKX/Bybit/Hyperliquid WS mesajları birkaç dakika kaydedilip yeniden oynatılır; normalizasyon ve dedektör zinciri uçtan uca test edilir.
- **Seviye doğrulama (otomatik):** yerelde üretilen günlük/haftalık/aylık ve 4h OHLC, OKX REST `1Dutc/1Wutc/1Mutc` ve `4H` barlarıyla son N dönem için **birebir** karşılaştırılır. OKX web grafiğiyle görsel karşılaştırma isteğe bağlı.
- **Komutlar:** `npm run typecheck`, `npm test`, `npm run build`.
- **Canlı duman testi:** 30 dk canlı çalıştırma; Sistem sayfasında akışlar yeşil; test Telegram mesajı ulaşır.
- **Uyku testi:** kapak kapatılıp açılır (pilde ve, ayar yapıldıysa, prizde kapak kapalı birkaç saat); boşluk günlüğe yazılır, geri doldurma deliksiz tamamlanır, yeniden bağlanılır, çevrimdışı dönem için bildirim gitmez, ≥ 5 dk'lık boşlukta özet gelir.

## 18. Aşamalar

Her aşama tek başına kullanılabilir bir şey bırakır.

1. **Veri ve seviyeler.** Proje iskeleti, veritabanı, OKX akışları ve geri doldurma, zaman dilimleri, seviyeler, nPOC, VWAP, confluence, Panel grafiği, Sistem sayfası. *Bitti sayılır:* otomatik seviye doğrulaması BTC ve ETH için geçiyor; uyku sonrası 1m mumlarda delik yok.
2. **Sinyaller.** Üç tetik, hedefler, filtreler, puan, sonuç takibi, Telegram (kurulum, sinyal mesajı, butonlar, takip yanıtları, öncelikli kuyruk), Sinyaller sayfası ve istatistikler, pozisyon büyüklüğü ve ücret, kırılım kabulü olayı. *Bitti sayılır:* fikstür günü beklenen sinyalleri ve sonuçları üretiyor, canlı test mesajı geliyor.
3. **Olaylar.** Fiyat/momentum, OI/funding, seviye, zamanlı olaylar ve özetler; Uyarılar sayfası; kanallar, bekleme, sessiz saatler; başlangıç özeti; makro takvim; #10 için iki yorumun karşılaştırması.
4. **Likidasyon ve çapraz varlık.** Bybit ve OKX likidasyon dedektörleri, Hyperliquid izlenen adresler, geleneksel piyasa ayrışması (US500 endeks kontrolü ve tetiklenme sıklığı ölçümü dahil), teslimiyet, squeeze yakıtı; otomatik başlatma betiği.

## 19. Benim verdiğim kararlar (kontrol et)

**Bildirim ve çalışma**
1. Telegram tek kanal; ntfy yedeği yok.
2. Çevrimdışı dönem ve 60 sn'den geç işlenen kapanışlar için sinyal/olay bildirimi yok; ≥ 5 dk'lık boşluktan sonra özet.
3. Otomatik başlatma Görev Zamanlayıcı ile; servis yok.

**Veri**
4. Tüm zaman dilimleri 1m mumlardan yerel üretilir; ilk kurulumda 400 günlük geri doldurma.
5. Hacim profili 1m mumlardan.
6. Dokunma, oluşan 1m mumun yükseği/düşüğüyle algılanır.
7. OKX likidasyonlarından yalnızca 2 dk içinde gelenler canlı sayılır; dengesizlik yalnızca Bybit verisiyle.
8. Makro takvim elle girilen resmi tarihler + BEA; OKX takvimi yok.
9. İzlenen adres sayısı en çok 10.

**Sinyal**
10. Sinyal zaman dilimleri 15m/1h/4h (1m/5m seçilebilir, varsayılan değil); varsayılan tetik yalnızca seviye tepkisi (CRT ve kırılım ayarla açılır); CRT yalnızca 1h/4h; giriş = tetik mumunun kapanışı.
11. Tetikler confluence bölgeleri üzerinde; seviyeler tetik mumunun açılışında dondurulur.
12. TP = hedef bölgenin yakın kenarı; TP1'de brüt R < 1,5 ise gönderilmez.
13. Kırılım kabulü: 2 mum kabul + 3.–14. mumlarda geri test; VWAP hariç.
14. SL tamponu 0,25 × ATR14; en küçük SL 0,3 × ATR14; en büyük %3.
15. Aynı kapanışta zıt yönlü sinyaller gönderilmez.
16. Güven puanı ağırlıkları ve gönderme eşiği 50; makro olayda −15.
17. Gönderilmeyen tüm adaylar da sonuçlandırılır ve saklanır.
18. Sonuç hesabı: yarısı TP1'de, yarısı TP2'ye/BE'ye; 48 mum zaman aşımı; belirsiz mumlar 1 sn verisiyle çözülür.
19. İşlem ücreti varsayılanı taraf başına %0,05; net R ayrıca gösterilir.
20. İstatistikte "örnek az" eşiği 100.

**Olaylar**
21. OI sıçraması 30g eşiği z-skoru olarak yorumlanır (Aşama 3'te oranla karşılaştırılır).
22. OI/fiyat uyumsuzluğu dört durumlu yazılır.
23. Funding değişimi: işaret değişimi veya 0,02 puan; uzlaşma sınırı aşılmaz.
24. Seans saatleri (Asya 00–09 UTC; Londra ve NY yerel saatleriyle).
25. Tüm olayların varsayılan kanalları (§11), 30 dk ortak bekleme, durum geçişinde tetikleme.
26. Teslimiyet ve squeeze yakıtı eşikleri (§11 #31, #32).

**Teknik**
27. TypeScript 6.0 (7.0 değil), Tailwind var, ESLint yok.

## 20. İnşa edene bırakılanlar

- Modül içi kod düzeni, isimlendirme, SQL indeksleri.
- Arayüzün görsel yönü (renkler, tipografi, bileşen ayrıntıları) — §13 düzenine ve CLAUDE.md arayüz standartlarına uyarak; inşa öncesi kullanıcıya bir görsel taslak gösterilir.
- Hyperliquid abonelik adları ve alanları (dokümandan doğrulanarak).
- NYSE tatil/yarım gün listesi ve 2026–2027 FOMC/CPI/NFP tarihlerinin resmi kaynaklardan girilmesi.
- OKX US500 endeks bileşiminin kontrolü (§6.1).
- Yeniden bağlanma bekleme ayrıntıları, token kovası değerleri.

## 21. Riskler ve bilinen sınırlar

- **Çevrimdışı boşluklar:** dizüstü kapalıyken likidasyon, tahmini funding ve ince OI verisi kaybolur; istatistikler yalnızca açık kalınan saatleri kapsar. Kullanıcı bunu kabul etti (günde 10–12 saat yeterli).
- **Örnek sayısı:** iki sembol ve günde ~11 saatle her tetik türünde ~100 karar verilmiş sinyale ulaşmak aylar sürebilir. Arayüz az örnekli satırları işaretler; gönderilmeyen adayların takibi kalibrasyon verisini artırır.
- **Likidasyon kapsamı:** Bybit eksiksiz ama yalnızca Bybit; OKX örneklem ve geç gelebilir. Borsalar arası toplam yok.
- **OKX değişiklikleri:** belgelenmemiş uç noktalar kullanılmaz; 8443 portu kullanılmaz; sembol bilgileri her açılışta yeniden okunur.
- **`node:sqlite` henüz "release candidate":** API değişirse yedek better-sqlite3.
- **Yöntem belirsizlikleri:** kırılım kabulü, confluence puanı ve puan ağırlıkları için standart tanım yok; değerler ayarlanabilir, parametre sürümüyle izleniyor ve gönderilmeyen adaylarla kalibre edilebiliyor.
