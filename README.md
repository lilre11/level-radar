# Seviye Radar

> **Durum: kapatıldı (2026-12-15).** Proje canlı kullanımdan ve aktif araştırmadan kaldırıldı; gelir hedefiyle
> çalıştırılmamalıdır. Sunucu durduruldu, yerel `.env` silindi; veri ve belgeler korunuyor. Kapanış gerekçesi ve
> yapılacaklar: [docs/kapanis.md](docs/kapanis.md).
>
> **Portfolio / case study (English):** [PORTFOLIO.md](PORTFOLIO.md) — problem, architecture, S15 research results
> and why the project was closed.

OKX BTC-USDT-SWAP ve ETH-USDT-SWAP verisiyle çalışan kişisel bir araç. 1 dakikalık mumları, OI, funding ve likidasyonları kaydeder; günlük/haftalık/aylık seviyeleri, nPOC, VWAP ve değer alanlarını hesaplar, confluence bölgelerini grafikte gösterir. Varsayılanda işlem sinyali üretmez; bunun yerine kapanan 1 dakikalık mumun aralığı herhangi bir seviye bölgesine (tek seviyeler dahil) dokunduğunda "seviye dokunma alarmı" verir (her alarma sabit kurallı bir işlem planı yazılır; kenarı kanıtlanmamış bir ileri testtir) ve isteğe bağlı olarak Telegram'a gönderir. Eski işlem sinyalleri (tepki/CRT/kırılım) geriye dönük testlerde doğrulamayı geçmediği için kapalıdır. Dizüstü bilgisayarda çalışır; kapanıp açıldığında ya da uykudan döndüğünde eksik veriyi kendisi tamamlar.

## Gereksinimler

- Node.js 24
- İnternet bağlantısı (OKX'in herkese açık uçları; API anahtarı gerekmez)

## Kurulum ve çalıştırma

```sh
npm ci
npm run build
npm start
```

Ardından tarayıcıda http://127.0.0.1:8787 adresini açın.

İlk açılışta veritabanı boş olduğu için 400 günlük 1 dakikalık mum geçmişi indirilir. Bu **yaklaşık 20 dakika** sürer; arayüz hemen açılır ve ilerleme Sistem sayfasındaki "Geri doldurma" bölümünde görünür. Sonraki açılışlarda yalnızca kapalı kalınan süre tamamlanır.

Ayrıca arka planda 2020'den bu yana 1 saatlik mumlar indirilir (OKX ücretsiz geçmişi; her sembol için yaklaşık 61 bin mum). Bu indirme 1 dakikalık geçmiş bittikten sonra başlar (yeni kurulumda yaklaşık 20 dakika sonra) ve birkaç dakika daha sürer; derin seviyeler (eski ay/yıl uçları, yıllık nPOC vb.) ancak ondan sonra görünür. Hazır olup olmadığını `npm run check:deep` gösterir (bkz. Derin seviye kontrolü). Sonraki açılışlarda ve her saat başından 2 dakika sonra yalnızca yeni kapanan saatler eklenir.

Derin seviyelerle birlikte parametre sürümü değişir ve yeni sürüm açılışta hemen geçerli olur: 1 saatlik geçmiş tamamlanmadan gönderilen sinyaller yeni sürümde ama derin seviyeler olmadan kaydedilir.

İnternet yokken açılırsa uygulama son kayıtlı enstrüman bilgileriyle başlar ve kayıtlı veriyi gösterir; OKX'e ulaşılınca eksikleri kendisi tamamlar. İlk açılışta (kayıt yokken) OKX'e ulaşılana kadar 5 sn → 60 sn aralıklarla yeniden dener; bu sırada adres "başlatılıyor" yanıtı verir.

Uygulama zaten çalışıyorsa (port kullanımdaysa) ikinci `npm start` hiçbir şey açmadan `Port 8787 kullanımda: Seviye Radar zaten çalışıyor olabilir` yazıp çıkar.

`npm run build` yapılmadan `npm start` çalıştırılırsa API çalışır ama arayüz sunulmaz; konsolda uyarı çıkar.

Durdurmak için konsolda `Ctrl+C`.

## Geliştirme

İki ayrı konsolda:

```sh
npm run dev       # sunucu, değişiklikte yeniden başlar
npm run dev:web   # arayüz (Vite)
```

Arayüz: http://localhost:5173 (API istekleri 8787'deki sunucuya yönlendirilir).

Denetimler: `npm run typecheck`, `npm test`, `npm run build`.

## Ayarlar (`.env`)

`.env.example` dosyasını `.env` olarak kopyalayıp düzenleyin. `.env` depoya girmez. Tüm alanlar isteğe bağlıdır.

| Alan | Varsayılan | Açıklama |
|---|---|---|
| `PORT` | `8787` | Sunucu portu |
| `HOST` | `127.0.0.1` | Ek dinleme adresi (ör. Tailscale); sunucu her durumda `127.0.0.1`'de de dinler |
| `DB_PATH` | `data/radar.db` | Veritabanı dosyası |
| `ALLOWED_HOSTS` | — | Ek izinli `Host` başlıkları, virgülle ayrılmış `ad:port` (ör. Tailscale adı `laptop:8787`) |
| `TELEGRAM_BOT_TOKEN` | — | Telegram bot token'ı; yoksa Telegram kapalıdır (bkz. aşağıda) |
| `TELEGRAM_CHAT_ID` | — | Bildirimlerin gideceği sohbetin kimliği |

Arayüzün giriş ekranı yoktur. Bu yüzden sunucu **asla `0.0.0.0`'a bağlanmaz**; `HOST=0.0.0.0` (ya da `::`) verilirse başlamaz.

## Telefondan erişim (isteğe bağlı)

Tailscale'in ücretsiz kişisel planıyla telefon ve dizüstü aynı özel ağa alınır. `.env` içinde `HOST` dizüstünün Tailscale adresine (ör. `100.x.y.z`) ayarlanır ve telefonda kullanılacak ad `ALLOWED_HOSTS`'a eklenir (ör. `ALLOWED_HOSTS=laptop:8787`; büyük/küçük harf fark etmez). Telefondan `http://laptop:8787` açılır.

Sunucu iki adreste dinler: her zaman `127.0.0.1:8787` (dizüstünde bu adres kullanılmaya devam eder) ve `HOST:8787` (`HOST` `localhost` ya da `::1` ise ikinci dinleyici açılmaz). Tailscale kapalıysa (adres bilgisayarda yoksa) uygulama yine açılır ve `127.0.0.1`'de çalışır; konsola Türkçe bir uyarı yazılır ve Tailscale adresi 5 sn → 60 sn aralıklarla yeniden denenir. Adres dinlenmeye başlayınca konsola yazılır.

## Telegram bildirimleri (isteğe bağlı)

Token yoksa bildirimler kapalıdır ve uygulama normal çalışır. Token ve sohbet kimliği yalnızca `.env`'de durur; veritabanına ve günlüğe yazılmaz. Kurulum adımlarını **kendiniz** yapın:

1. Telegram'da [@BotFather](https://t.me/BotFather)'a `/newbot` yazıp bir bot oluşturun; size bir token verir.
2. Token'ı `.env` dosyasına `TELEGRAM_BOT_TOKEN=...` olarak yazın.
3. Uygulamayı yeniden başlatın (Sistem sayfası "Sohbet bağlı değil" gösterir).
4. Telegram'da botunuza `/start` yazın; bot bu sohbetin kimliğini yanıtlar.
5. Gelen kimliği `.env` dosyasına `TELEGRAM_CHAT_ID=...` olarak yazın.
6. Uygulamayı yeniden başlatın. Sistem sayfasındaki Telegram durumu "Çalışıyor" olur.

Kurulumu denemek için bota `/test` yazın: son kaydedilen sinyalin (yoksa sabit bir örneğin) mesajı "TEST" etiketiyle gelir. Uygulama yalnızca `TELEGRAM_CHAT_ID`'deki sohbete yazar ve yalnızca oradan gelen komut ve düğmeleri işler. `/start`'a, sohbet bağlı değilken her sohbetten, bağlıyken yalnızca kendi sohbetinizden yanıt verilir; başka sohbetler yanıt almaz.

Gönderilen her sinyal mesajında "✅ Girdim" ve "❌ Geçtim" düğmeleri vardır; seçim Sinyaller sayfasına yansır. Sinyalin durumu değiştiğinde (TP1, TP2, BE, SL, zaman aşımı) mesaja sessiz bir takip yanıtı gelir.

Sinyalleri ve seviye alarmlarını sessize almak için `/sessiz [dk]` yazın (1-1440 dk, verilmezse 60): bu sürede bildirimler yine gelir ama bildirim sesi çalmaz; yanıt "Sinyaller HH:MM TSİ'ye kadar sessiz gelecek" der. `/ac` sesi hemen geri açar. Sessiz süre veritabanında tutulur, yeniden başlatmada korunur. Son 30 dk'da 6'dan fazla sinyal gelirse taşma sigortası devreye girer: 7. sinyal ve sonraki 30 dk'dakiler sessiz gelir, bunu bildiren tek bir uyarı gönderilir (`/ac` ile açılır). Seviye alarmlarının ayrı sayacı vardır: 30 dk'da 12 (bkz. Seviye dokunma alarmları).

Sinyal mesajı gönderim anında denetlenir: Telegram'a ulaşılamadığı için kuyrukta beklerken sonuçlanan (ya da TP1'i gelen) sinyal gönderilmez, günlüğe yazılır; takip mesajları da gitmez. Mum kapanışından 5 dk'dan geç giden sinyalin ilk satırı "⚠️ N dk gecikmeli" olur.

Sistem sayfasındaki Telegram durumları: "Kapalı — token yok", "Sohbet bağlı değil", "Çalışıyor", "Hata" (ör. geçersiz token ya da Telegram'a ulaşılamıyor; uygulama çalışmaya devam eder ve bağlantıyı yeniden dener).

## Seviye dokunma alarmları

Kapanan 1m mumun [düşük, yüksek] aralığı, bir önceki mum anındaki bir bölgeye dokunursa alarm üretilir. Yön bir önceki 1m kapanışa göre belirlenir: bölgenin altındaysa "aşağıdan dokundu", üstündeyse "yukarıdan dokundu"; kapanış zaten bölgenin içindeyse alarm yoktur. Mesaj bölgenin seviye etiketlerini ve üstteki/alttaki sonraki bölgeyi listeler. Tekrar koruması: aynı sembol + aynı yön + fiyat aralığı ya da seviyelerinden biri son 4 saatteki bir alarmla ortak olan bölge için yeni alarm gelmez (hareketli VWAP gibi tek seviyelik bölgeler her dakika yeniden alarm vermesin diye seviye ortaklığı da sayılır).

Her alarm, aynı bölgeye son 24 saatte (iki yönden) kaçıncı dokunma olduğunu ve önceki dokunma ters yöndense **retest** olduğunu da kaydeder (`touch_no`, `retest`; migration 006). Telegram mesajı güven puanı vermez, ama artık sabit kurallı bir işlem planı önerir (aşağıdaki "İşlem planı (ileri test)" başlığı): hangi bölge, hangi yönden, kaçıncı dokunma, retest mi, ardından plan satırı (yön, giriş, TP, SL, ücret R'si ya da "İşlem yok" ve nedeni). Plan satırı geriye dönük testlerle doğrulanmış bir kenara dayanmaz. Son satır gönderim anındaki son fiyatı ve bölgeye uzaklığını gösterir; son ticker 1 dk'dan eskiyse satır eklenmez.

Telegram'da alarmların kendi taşma sınırı vardır (30 dk'da 12; fazlası sessiz gönderilir, düşürülmez); işlem sinyallerinde 30 dk'da 6 kalır. `/sessiz` ve `/ac` ikisine de uygulanır. Mumu 5 dk'dan eski alarmlar (uyku/tamamlama sonrası) kaydedilir ama gönderilmez; uykuda REST ile tamamlanan dakikalar alarm üretmez.

### İşlem planı (ileri test)

Her yeni alarma, mesaj gönderilmeden önce sabit kurallı bir plan yazılır (`plan`, `outcome`, `telegram_msg_id`; migration 007). **Bu bir ileri testtir ve kanıtlanmış bir kenar yoktur**: kurallar 100 kayıtlı alarm üzerinde sonuçlar görülerek seçildi, S12 (2020–2025) aynı yön kuralında kenar bulmadı. Tek geçerli kanıt bundan sonraki alarmlardır. Kurallar, değerlendirme ölçütü ve geçme koşulu [docs/alarm-ileri-test.md](docs/alarm-ileri-test.md) dosyasında sabittir; değişirse test baştan başlar.

- **Yön:** normal dokunuşta aşağıdan → Long, yukarıdan → Short; retest yönü çevirir (aşağıdan retest → Short, yukarıdan retest → Long).
- **Giriş:** dokunan 1m mumun kapanışı.
- **TP:** yön tarafındaki, dokunulan bölgenin kesin üstündeki (Long) ya da altındaki (Short) en yakın VWAP-dışı bölgenin orta fiyatı.
- **SL:** giriş ∓ 2 × |TP − giriş| (kazanç:risk = 0,5:1). TP'de brüt +0,5R, SL'de −1R.
- **Ücret sınırı:** ücret R'si = 2 × ücret% × giriş / |giriş − SL|; ücret%, kayıtlı pozisyon ayarındaki `positionSettings.feePct` (varsayılan %0,05). Ücret R'si 0,1'i aşarsa işlem yok.
- **İşlem yok nedenleri:** yön tarafında VWAP-dışı bölge yok; TP girişin yanlış tarafında; ücret R'si > 0,1. İşlem yok alarmları da gönderilir, ama her zaman sessiz (bildirim sesi çalmadan), "İşlem yok" satırıyla ve taşma sayacına girmeden.
- **Sonuç takibi:** dokunan mumdan sonraki her 1m mum, açık planın TP/SL'sine bakılır; aynı mumda ikisi de görülürse stop sayılır; zaman sınırı yoktur. Uyku ya da yakalama sonrası REST ile tamamlanan mumlar da planları sonuçlandırır (açılışta ve her yakalama bitişinde açık planlar kayıtlı mumlardan baştan taranır). Net R = brüt R − ücret R. Plan kapanınca alarm mesajına sessiz bir takip yanıtı gider ("TP geldi" / "Stop oldu" ve net R).

Web'de "Alarmlar" sekmesi son 200 alarmı gösterir (30 sn'de bir yenilenir; Panel grafiğinde kehribar işaretçiler görünür). Listede Yön, Giriş, TP, SL, Ücret R, Sonuç (TP / Stop / Açık) ve Net R sütunları vardır; planı olmayan eski alarmlar "—" gösterir, işlem yok satırlarında neden yazar. Listenin üstündeki özet şeridi yüklü alarmlardan (seçili sembol süzgeciyle) planlı işlem, kapanan/açık, kazanç %, toplam ve ortalama net R ile işlem yok sayısını hesaplar; "İleri test — kanıtlanmış kenar yok" notunu taşır. Gerçek dolum, kayma ve funding hesaba katılmaz. API: `GET /api/alerts?symbol=<instId>&limit=N` (en çok 200, en yeni önce).

## Sinyaller sayfası

Sinyaller sayfası artık eski, doğrulanmamış sinyal geçmişini salt okunur gösterir (üstte uyarı bandı ile). Sinyaller yalnızca uygulama uyanıkken, canlı mum kapanışında üretilir. Uyku ya da kapalı kalınan sürede REST ile tamamlanan mumlar yeni sinyal üretmez, ama açık sinyalleri sonuçlandırır.

Hangi tetiklerin çalışacağını sinyal ayarlarındaki `triggers` listesi belirler (`reaction` = seviye tepkisi, `crt`, `breakout` = kırılım); varsayılan boştur (`[]`), yani sinyal üretilmez. CRT ve kırılım seçilebilir kalır, ama `signalSettings` içinde `triggers: ["reaction", "crt", "breakout"]` verilerek açılır; tepki ve kırılım `timeframes`'te, CRT `crtTimeframes`'te çalışır, kapalı bir tetiğin zaman dilimi hiç değerlendirilmez. Zaman dilimi olarak 1m ve 5m de seçilebilir (`timeframes: ["1m", "5m"]`) ama varsayılan 15m/1h/4h'tir; zaman aşımı mum sayısıyla ölçülür (1m sinyal 48 dakikada, 4h sinyal 8 günde zaman aşımına uğrar). `triggers` parametre sürümüne girer: değişince yeni sürüm oluşur.

- Liste: sembol, tetik, zaman dilimi, aile, durum ve tarih süzgeçleri; "Gönderilmeyen adayları göster" ile eşik altında kalan ya da filtrelenen adaylar da (soluk, nedenleriyle) görünür. "Girdiklerim" kapsamı yalnızca "Girdim" ile işaretlenenleri gösterir.
- Özet şeridi: yalnızca gönderilen sinyallerin sonuç dağılımı ve R değerleri; parametre sürümüne göre süzülebilir.
- Bir satır seçilince sinyal anının grafiği, seviyeleri, puan bileşenleri ve sonuç geçmişi açılır; "Girdim / Geçtim" buradan da değiştirilebilir. Panel grafiğinde sinyaller işaretçi olarak görünür.
- "Pozisyon ve ücret" formu: bakiye, risk yüzdesi ve taraf başına ücret; pozisyon büyüklüğü ve net R bunlarla hesaplanır.

## Güç ve uyku

- Veri yalnızca dizüstü uyanıkken toplanır. Uykudan dönünce akışlar yeniden bağlanır ve 1 dakikalık mumlar tamamlanır; sonradan alınamayan akışların (likidasyonlar, tahmini funding, 1 dk OI, alıcı hacmi) kapalı kalınan süresi Sistem sayfasında boşluk olarak listelenir.
- Pildeyken ekran kapandıktan yaklaşık 5 dakika sonra Windows uygulamaları askıya alır; prizde ve ekran açıkken sorun yoktur.
- Kapak kapalıyken de çalışsın isterseniz, **yalnızca prizdeyken** kapak kapama eylemi "hiçbir şey yapma" yapılabilir. Bu komutları isterseniz **kendiniz, yönetici olarak açtığınız PowerShell'de** çalıştırın (pil ayarlarına dokunmaz):

  ```powershell
  powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0
  powercfg /setactive SCHEME_CURRENT
  ```

- Windows Update etkin saatlerini, aracın çalışmasını istediğiniz saatleri kapsayacak şekilde (en çok 18 saat) ayarlayın.

## Seviye doğrulaması

```sh
npm run verify:levels
```

Yerel 1 dakikalık mumlardan oluşturulan günlük, haftalık, aylık ve 4 saatlik barları OKX'in UTC barlarıyla karşılaştırır. Uyuşmazlık yoksa çıkış kodu 0'dır.

## Sinyal tekrar oynatma

```sh
npm run replay:signals -- --days 30
```

Triggers varsayılanda boş olduğundan eski sinyalleri yeniden üretmek için `--set triggers=reaction` gerekir.

Kayıtlı geçmiş 1 dakikalık mumları sırayla seviye, sinyal ve sonuç motorlarından geçirir ve son `--days` günde üretilecek sinyalleri, sonuçlarını ve sinyal sıklığını listeler. Veritabanını salt okunur açar (ayrı bir bellek veritabanında çalışır) ve Telegram'a bir şey göndermez. `--warm-days` (varsayılan 400) ısınma için kopyalanan geçmişi belirler; `--all` gönderilmeyen adayları da listeler.

```sh
npm run replay:signals -- --days 30 --end-days-ago 30
```

`--end-days-ago N` (N >= 0, ondalık olabilir, varsayılan 0): kaynağın son N gününü dışarıda bırakır. Pencere `bitiş = en erken son mumun kapanışı − N gün`, `başlangıç = bitiş − --days` (en geç ortak ilk mumdan önce olamaz) olur. Bitiş ilk mumdan önceye düşerse araç hata verir.

```sh
npm run replay:signals -- --days 30 --set bufferAtr=0.5,minSlAtr=0.4
npm run replay:signals -- --days 30 --set timeframes=1m/5m/15m/1h/4h,triggers=reaction/crt
```

`--set anahtar=değer,...` kaynak veritabanındaki sinyal ayarlarının üzerine yalnızca tekrar oynatmada geçerli olacak değerler yazar (SL varyantlarını karşılaştırmak için); kaynak değişmez. Sayısal ayarlar (`bufferAtr`, `minSlAtr`, `maxSlPct`, `minR`, `minScore`, `dedupHours`, `timeoutBars`, `breakoutAcceptBars`, `breakoutRetestTo`, `breakoutBufferPct`) sayı alır; liste ayarları (`timeframes`, `crtTimeframes`: `1m`, `5m`, `15m`, `1h`, `4h`; `triggers`: `reaction`, `crt`, `breakout`) öğeleri `/` ile ayrılmış olarak alır (örn. `timeframes=1m/5m/15m/1h/4h`; boş değer, örn. `crtTimeframes=`, boş liste demektir). Bilinmeyen anahtar, sayı olmayan değer, bilinmeyen/boş/tekrarlanan liste öğesi ve tekrarlanan anahtar hata verir, bayrak bir kez verilir. Geçersiz kılmalar başlık satırında ve deneme günlüğünde (`overrides`) görünür, paramHash'e de yansır.

```sh
npm run replay:signals -- --days 30 --control-shift 0.01
```

`--control-shift f` (sonlu, |f| <= 0,2, varsayılan 0) kontrol denemesidir: sinyal motoru her seviyenin fiyatını (tüm aileler: günlük/haftalık/aylık, VWAP, değer alanı, nPOC, derin, manuel) bölgeler kurulmadan önce `(1 + f)` ile çarpar; mum verisi, ATR ve toleranslar aynı kalır. Seviyelerin gerçek bir anlamı varsa kaymış seviyelerde sonuçlar belirgin biçimde kötüleşmelidir; kayma ile sonuç değişmiyorsa avantaj seviyelerden gelmiyordur. 0 iken canlı yol aynen eskisi gibidir. Başlık satırında (`KONTROL`) ve deneme günlüğünde (`controlShift`) görünür; paramHash'e girmez. Kayma yalnızca replay'de vardır (`SignalEngine` bağımlılığı `levelShift`, canlıda verilmez).

Rapor, mevcut "ortalama R" satırının ardından aynı küme (gönderilmiş ve netR'si çözülmüş sinyaller) üzerinden şunları basar: isabet oranı, ortalama kazanç/kayıp, beklenti (= ortalama net R), toplam net R ve en iyi işlem hariç toplam, ortalama net R için %95 bootstrap güven aralığı (2000 yeniden örnekleme, sabit tohum; n < 2 ise "yok"), ve başa baş ücret (ortalama brüt R'nin sıfırlandığı işlem başına tek yön ücret %; brüt ortalama ≤ 0 ya da riski 0 olan sinyal varsa "yok"). Ardından "elenme nedenine göre sonuçlar" tablosu tüm adayları (gönderilen ve gönderilmeyen) ilk elenme nedenine göre gruplayıp aday, çözülen, TP1 oranı, ortalama brüt/net R ve net R %95 aralığını verir; bir filtrenin kaybedenleri mi kazananları mı elediğini kontrol etmenin yolu budur (no_target ve data_gap adayları hiç çözülmez).

Elenme tablosunun ardından üç tablo daha basılır:
- **Sinyal zaman dilimine göre sonuçlar:** her sinyal TF'si (1m → 4h) için çözülmüş tüm adaylar (`tümü`) ve yalnızca gönderilenler (`gönderilen`): n, TP1 %, ortalama brüt/net R, net R %95 aralığı (aynı sabit tohumlu bootstrap).
- **TP1'e planlanan net R aralığına göre sonuçlar:** çözülmüş tüm adaylar, planlanan net R = `netR(rMultiple(giriş, SL, TP1), ücret)` (motorun minR süzgecindeki değerle aynı; ücret kaynaktaki `positionSettings.feePct`) aralıklarına göre: `<0.5`, `0.5-1`, `1-1.5`, `1.5-2`, `2-3`, `>=3` (alt sınır dahil, üst hariç; boş aralıklar da görünür). Aynı sütunlar.
- **minR benzetimi (yaklaşık):** eşikler 0,5 / 1,0 / 1,5. Uygun adaylar = çözülmüş ve nedenleri arasında `no_target`, `sl_too_wide`, `data_gap`, `low_score` olmayanlar; benzetimde gönderilen = uygun ve planlanan net R >= eşik. n, gün başına n, TP1 %, ortalama brüt/net R ve %95 aralık verilir. **Yaklaşık:** çakışma (`conflict`) ve tekrar (`dedup`) kuralları yok sayılır; bu kurallar gönderilmiş sinyallere bağlı olduğundan farklı eşikte farklı sonuç verirdi. Gerçek bir yeniden oynatma değildir; kesin sayı için `--set minR=...` ile çalıştırın.

Deneme günlüğü: her çalıştırma `data/logs/replay-trials.jsonl` dosyasına (yol `REPLAY_TRIALS_PATH` ile değişir; klasör yoksa açılır, `data/logs/` git'te yoktur) tek JSON satırı ekler: runAt, fromTs, toTs, days, endDaysAgo, commit, dirty, paramHash (kullanılan ayar sürümü JSON'larının sha256'sının ilk 12 hex'i), sent, resolved, avgNet, ci95, breakEvenFeePct, overrides, controlShift. Çıktının son satırı `deneme: bu ayarlarla N. çalıştırma, kayıtta toplam M` olur; yani aynı ayarlarla kaç kez, toplamda kaç kez denendiği görünür. Çok sayıda ayar denenirse en iyi sonuç şansla da çıkabilir; bu sayı onu hesaba katmak içindir.

Protokol: ayar denemeleri `--end-days-ago 30` ile yapılır; son 30 gün yalnızca son kontrolde açılır (`--end-days-ago` olmadan veya 0 ile). Araç bunu kilitlemez, kural yazılıdır. Manuel seviyelerden yalnızca pencere bitişinden önce eklenenler kopyalanır; böylece saklı dönemde eklenen seviyeler denemelere sızmaz. Hiç aday çıkmayan çalıştırmalarda da paramHash etkin ayarları yansıtır.

## Hacim profili kontrolü

```sh
npm run check:profile -- --days 3
```

Son `--days` günün hacim profilini (POC/VAH/VAL) yerel 1 dakikalık mumlardan ve OKX'in 1 saniyelik mumlarından kurup farkı satır cinsinden gösterir. Herhangi bir günde POC farkı 2 satırı aşarsa çıkış kodu 1'dir. Veritabanını salt okunur açar. Kapanan günlerin hacim profili gün kapanışından ~6 dk sonra (ve açılışta kaçan günler için) OKX 1 sn mumlarından yeniden kurulur; ilerleme Sistem sayfasında.

## Derin seviye kontrolü

```sh
npm run check:deep
```

BTC ve ETH için şu anki fiyatta derin seviyeleri (eski ay/yıl uçları, eski H/A nPOC'ları, yıllık nPOC, geçen yılın VAH/VAL'i) listeler; her seviye için dokunulmamışlık kanıtı olarak dönem sonundan bugüne seviyeye en çok yaklaşan mumun zamanını ve fiyat farkını yazar. Aynı listeyi ham 1H/1m mumlardan `DeepTracker` kullanmadan yeniden hesaplayıp karşılaştırır; uyumsuzlukta çıkış kodu 1'dir. POC yalnızca `source = '1h'` satırları için yeniden kurulur. 1H geri doldurması bitmemiş sembol "hazır değil" diye yazılır. Veritabanını salt okunur açar.

## Veri

Tüm veri `data/radar.db` dosyasındadır (depoya girmez). Bu dosyayı saklayın: silinirse sonraki açılışta 400 günlük geçmiş baştan, yaklaşık 20 dakikada yeniden indirilir.
