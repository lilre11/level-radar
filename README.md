# Seviye Radar

OKX BTC-USDT-SWAP ve ETH-USDT-SWAP verisiyle çalışan kişisel bir araç. 1 dakikalık mumları, OI, funding ve likidasyonları kaydeder; günlük/haftalık/aylık seviyeleri, nPOC, VWAP ve değer alanlarını hesaplar, confluence bölgelerini grafikte gösterir. Dizüstü bilgisayarda çalışır; kapanıp açıldığında ya da uykudan döndüğünde eksik veriyi kendisi tamamlar.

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

Arayüzün giriş ekranı yoktur. Bu yüzden sunucu **asla `0.0.0.0`'a bağlanmaz**; `HOST=0.0.0.0` (ya da `::`) verilirse başlamaz.

## Telefondan erişim (isteğe bağlı)

Tailscale'in ücretsiz kişisel planıyla telefon ve dizüstü aynı özel ağa alınır. `.env` içinde `HOST` dizüstünün Tailscale adresine (ör. `100.x.y.z`) ayarlanır ve telefonda kullanılacak ad `ALLOWED_HOSTS`'a eklenir (ör. `ALLOWED_HOSTS=laptop:8787`; büyük/küçük harf fark etmez). Telefondan `http://laptop:8787` açılır.

Sunucu iki adreste dinler: her zaman `127.0.0.1:8787` (dizüstünde bu adres kullanılmaya devam eder) ve `HOST:8787` (`HOST` `localhost` ya da `::1` ise ikinci dinleyici açılmaz). Tailscale kapalıysa (adres bilgisayarda yoksa) uygulama yine açılır ve `127.0.0.1`'de çalışır; konsola Türkçe bir uyarı yazılır ve Tailscale adresi 5 sn → 60 sn aralıklarla yeniden denenir. Adres dinlenmeye başlayınca konsola yazılır.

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

## Veri

Tüm veri `data/radar.db` dosyasındadır (depoya girmez). Bu dosyayı saklayın: silinirse sonraki açılışta 400 günlük geçmiş baştan, yaklaşık 20 dakikada yeniden indirilir.
