# Seviye Radar

OKX BTC-USDT-SWAP ve ETH-USDT-SWAP verisiyle çalışan kişisel bir araç. 1 dakikalık mumları, OI, funding ve likidasyonları kaydeder; günlük/haftalık/aylık seviyeleri, nPOC, VWAP ve değer alanlarını hesaplar, confluence bölgelerini grafikte gösterir. 15m/1h/4h kapanışlarında seviyelere tepki, CRT ve kırılım sinyalleri üretir, sonuçlarını takip eder ve isteğe bağlı olarak Telegram'a gönderir. Dizüstü bilgisayarda çalışır; kapanıp açıldığında ya da uykudan döndüğünde eksik veriyi kendisi tamamlar.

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

Sinyalleri sessize almak için `/sessiz [dk]` yazın (1-1440 dk, verilmezse 60): bu sürede sinyaller yine gelir ama bildirim sesi çalmaz; yanıt "Sinyaller HH:MM TSİ'ye kadar sessiz gelecek" der. `/ac` sesi hemen geri açar. Sessiz süre veritabanında tutulur, yeniden başlatmada korunur. Son 30 dk'da 6'dan fazla sinyal gelirse taşma sigortası devreye girer: 7. sinyal ve sonraki 30 dk'dakiler sessiz gelir, bunu bildiren tek bir uyarı gönderilir (`/ac` ile açılır).

Sinyal mesajı gönderim anında denetlenir: Telegram'a ulaşılamadığı için kuyrukta beklerken sonuçlanan (ya da TP1'i gelen) sinyal gönderilmez, günlüğe yazılır; takip mesajları da gitmez. Mum kapanışından 5 dk'dan geç giden sinyalin ilk satırı "⚠️ N dk gecikmeli" olur.

Sistem sayfasındaki Telegram durumları: "Kapalı — token yok", "Sohbet bağlı değil", "Çalışıyor", "Hata" (ör. geçersiz token ya da Telegram'a ulaşılamıyor; uygulama çalışmaya devam eder ve bağlantıyı yeniden dener).

## Sinyaller sayfası

Sinyaller yalnızca uygulama uyanıkken, canlı mum kapanışında üretilir. Uyku ya da kapalı kalınan sürede REST ile tamamlanan mumlar yeni sinyal üretmez, ama açık sinyalleri sonuçlandırır.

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

Kayıtlı geçmiş 1 dakikalık mumları sırayla seviye, sinyal ve sonuç motorlarından geçirir ve son `--days` günde üretilecek sinyalleri, sonuçlarını ve sinyal sıklığını listeler. Veritabanını salt okunur açar (ayrı bir bellek veritabanında çalışır) ve Telegram'a bir şey göndermez. `--warm-days` (varsayılan 400) ısınma için kopyalanan geçmişi belirler; `--all` gönderilmeyen adayları da listeler.

```sh
npm run replay:signals -- --days 30 --end-days-ago 30
```

`--end-days-ago N` (N >= 0, ondalık olabilir, varsayılan 0): kaynağın son N gününü dışarıda bırakır. Pencere `bitiş = en erken son mumun kapanışı − N gün`, `başlangıç = bitiş − --days` (en geç ortak ilk mumdan önce olamaz) olur. Bitiş ilk mumdan önceye düşerse araç hata verir.

```sh
npm run replay:signals -- --days 30 --set bufferAtr=0.5,minSlAtr=0.4
```

`--set anahtar=değer,...` kaynak veritabanındaki sinyal ayarlarının üzerine yalnızca tekrar oynatmada geçerli olacak değerler yazar (SL varyantlarını karşılaştırmak için); kaynak değişmez. Yalnızca sayısal ayarlar (`bufferAtr`, `minSlAtr`, `maxSlPct`, `minR`, `minScore`, `dedupHours`, `timeoutBars`, `breakoutAcceptBars`, `breakoutRetestTo`, `breakoutBufferPct`) verilebilir; bilinmeyen anahtar, sayı olmayan değer ve tekrarlanan anahtar hata verir, bayrak bir kez verilir. Geçersiz kılmalar başlık satırında ve deneme günlüğünde (`overrides`) görünür, paramHash'e de yansır.

Rapor, mevcut "ortalama R" satırının ardından aynı küme (gönderilmiş ve netR'si çözülmüş sinyaller) üzerinden şunları basar: isabet oranı, ortalama kazanç/kayıp, beklenti (= ortalama net R), toplam net R ve en iyi işlem hariç toplam, ortalama net R için %95 bootstrap güven aralığı (2000 yeniden örnekleme, sabit tohum; n < 2 ise "yok"), ve başa baş ücret (ortalama brüt R'nin sıfırlandığı işlem başına tek yön ücret %; brüt ortalama ≤ 0 ya da riski 0 olan sinyal varsa "yok"). Ardından "elenme nedenine göre sonuçlar" tablosu tüm adayları (gönderilen ve gönderilmeyen) ilk elenme nedenine göre gruplayıp aday, çözülen, TP1 oranı, ortalama brüt/net R ve net R %95 aralığını verir; bir filtrenin kaybedenleri mi kazananları mı elediğini kontrol etmenin yolu budur (no_target ve data_gap adayları hiç çözülmez).

Deneme günlüğü: her çalıştırma `data/logs/replay-trials.jsonl` dosyasına (yol `REPLAY_TRIALS_PATH` ile değişir; klasör yoksa açılır, `data/logs/` git'te yoktur) tek JSON satırı ekler: runAt, fromTs, toTs, days, endDaysAgo, commit, dirty, paramHash (kullanılan ayar sürümü JSON'larının sha256'sının ilk 12 hex'i), sent, resolved, avgNet, ci95, breakEvenFeePct. Çıktının son satırı `deneme: bu ayarlarla N. çalıştırma, kayıtta toplam M` olur; yani aynı ayarlarla kaç kez, toplamda kaç kez denendiği görünür. Çok sayıda ayar denenirse en iyi sonuç şansla da çıkabilir; bu sayı onu hesaba katmak içindir.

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
