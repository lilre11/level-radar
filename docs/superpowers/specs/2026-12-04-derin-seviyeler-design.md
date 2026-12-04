# Derin seviyeler — Tasarım Belgesi

Tarih: 2026-12-04 · Durum: **kullanıcı tarafından onaylandı (2026-12-04); bağımsız inşa kontrolünden geçti** · Ana tasarım: [2026-12-03-seviye-radar-design.md](2026-12-03-seviye-radar-design.md) (§9 seviyeler, §10.5 puan ve parametre sürümü)

"(benim kararım)" ile işaretli her şey kullanıcının değil benimdir; §9'da toplu listesi var.

---

## 1. Amaç ve neden

4 Aralık 2026'da BTC 13 ayın en düşüğüne indi (49.321,9). Kayıtlı 1m geçmiş 2025-10-29'da başladığı için fiyatın altında hiçbir seviye kalmadı: önceki gün/hafta/ay düşükleri, nPOC'lar ve değer alanları hepsi fiyatın üstünde. Sinyal motoru bölgelerden çalıştığı için **stratejinin fiyatın altındaki seviyeleri eksik**: aşağı yönde tepki verecek bölge yok.

Kullanıcı yeni bir "Tarihi" ailesi istemiyor. İstediği: mevcut ailelerin daha eski geçmişten doldurulması; böylece eski kilit seviyeler bölgelere ve sinyallere aynı kurallarla girsin. Bu, üstteki seviyeler için de geçerli (simetrik).

## 2. Hedefler, hedef olmayanlar, başarısızlık sayılacaklar

**Hedefler**
- Aşağıdaki seviyeler, 2020-01-01'den bugüne kadar olan geçmişten, **mevcut ailelerde** üretilir (§4).
- Fiyatın **±%15**'i içinde olanlar seviye listesine, bölgelere, sinyal puanına, dokunma/yaklaşma olaylarına girer. Mevcut seviyelerle aynı kurallar.
- Hem fiyatın altı hem üstü.
- Sinyal anlık görüntüsü ve replay ileri bakış içermez.

**Hedef olmayanlar**
- Yeni aile, yeni puan kuralı, strateji ayarı (ayrı iş, teklif açık).
- Mevcut nPOC kuralları (±%8; G 30 gün, H 182 gün, A 365 gün) ve 1m/1 sn profil yöntemi değişmez.
- Spot veya endeks verisi (swap listelenmeden önceki dönem). Swap 1H geçmişi 2020-01-01'de başlar.
- Arayüz yeniden tasarımı. Yeni seviyeler mevcut seviye listesi ve grafikte etiketleriyle görünür.

**Başarısızlık sayılacaklar (çalışsa bile)**
- Dokunulmuş bir seviyenin "dokunulmamış" görünmesi (veri boşluğu yüzünden diriltme).
- Sinyal anlık görüntüsünde ya da replay'de o andan sonraki veriyle hesaplanmış seviye.
- Aynı dönemin iki kez seviye olması (ör. hem PML hem eski ay düşüğü olarak).
- Geri doldurmanın açılışı, akışları ya da sinyal motorunu bloklaması.
- Ücretli veri kaynağı.

## 3. Kısıtlar

- Yalnızca OKX ücretsiz REST: `/api/v5/market/history-candles`, `bar=1H`, sayfa başına 300 mum (mevcut 1m geri doldurmasıyla aynı). Hız kovası (16 / 2 sn) yakalama ve `ProfileRebuilder` ile **paylaşılır**; mevcut `OkxRest` örneği kullanılır.
- Ölçüm (2026-12-04): BTC-USDT-SWAP ve ETH-USDT-SWAP 1H geçmişi 2020-01-01 21:00 UTC'de başlıyor.
- Node 24 type stripping kuralları, `node:sqlite`, yeni migration `004_*.sql`.
- Testler ve alt ajanlar `data/radar.db`'ye yazmaz.
- Kullanıcının uygulaması 8787'de çalışıyor; inşa işi o portu kullanmaz.

## 4. Seviye kümesi (kullanıcı kararı 2026-12-04)

| Seviye | Aile | Kaynak dönemler | "Yaşıyor" koşulu |
|---|---|---|---|
| Eski ay yükseği / düşüğü | Aylık/Yıllık (`monthly`) | Kapanmış aylar, **önceki ay hariç** (o zaten PMH/PML) | Ay bittikten sonra hiçbir mum yükseği ≥ seviye (yüksek için) / düşüğü ≤ seviye (düşük için) olmamış |
| Yıl yükseği / düşüğü | Aylık/Yıllık (`monthly`) | Kapanmış yıllar (2020…geçen yıl) | Aynı "tekrar ziyaret edilmemiş" koşulu |
| Eski haftalık / aylık nPOC | nPOC (`npoc`) | Mevcut yaş sınırının **gerisindeki** oturumlar (H: 182 günden eski, A: 365 günden eski), 2020'ye kadar | Oturum bittikten sonra hiçbir mum `L ≤ POC ≤ H` olmamış |
| Yıllık nPOC | nPOC (`npoc`) | Kapanmış yıllar | Aynı nPOC koşulu |
| Geçen yılın VAH / VAL'i | Değer alanı (`va`) | Yalnızca bir önceki takvim yılı | Dokunulsa da kalır (önceki gün VA'sı gibi) |

- **Mesafe:** hepsi fiyatın ±%15'i içinde gösterilir ve sayılır. Mevcut nPOC'ların ±%8'i değişmez.
- **Tekrar yok:**
  - Önceki ay → PMH/PML (mevcut), eski ay kümesine girmez.
  - Bir yılın yükseği/düşüğü, o yılın bir ayının yükseği/düşüğüyle aynıdır; ikisi de yaşıyorsa yalnızca yıl seviyesi kalır.
  - Ocak ayında geçen yılın yükseği/düşüğü aralıkta oluşmuşsa o fiyat zaten PMH/PML'dir: yıl seviyesi ocak boyunca üretilmez, şubattan itibaren (aralık eski ay kümesine geçince) yıl seviyesi olarak görünür (benim kararım). Kısaca: önceki aya ait uç her zaman PMH/PML'dir, derin kümeye hiçbir adla girmez.
  - Yaş sınırı içindeki H/A oturumları mevcut izleyicide (±%8) kalır; yalnızca sınırın gerisindekiler bu kümeye girer. Sınır `now`'a göre kayar; bir oturum sınırı geçince bu kümeye devredilir, iki yerde aynı anda görünmez.
- **Kaynak açma/kapama:** mevcut aile anahtarları (`settings.sources`) bu seviyeleri de açar/kapatır.

## 5. Değerlendirilen yaklaşımlar

1. **Ayrı 1H mum deposu (seçildi — kullanıcı: "okay build 1").** 2020-01-01'den bugüne 1H mumlar ayrı bir tabloda. Eski dönemlerin yüksek/düşükleri ve profilleri buradan kurulur; yakın dönemler 1m'de kalır. Sembol başına ~61 bin mum, ~205 istek; ikisi birlikte birkaç dakika, ~10–15 MB.
2. **Tüm 1m geçmişi 2020'den indirmek.** Her şey tek yöntemle kurulur ama sembol başına ~3,6 milyon satır, ~36 bin istek (saatler), yüzlerce MB. Kazanç: eski aylık/yıllık profillerde 1H'e göre biraz daha keskin POC. Bu ölçekte fark küçük, maliyet büyük.
3. **Yalnızca 1D mumlar.** En ucuzu, yüksek/düşükler için yeterli; ama hacim profili (POC/VA) günlük mumdan anlamlı kurulamaz. Kullanıcının istediği eski POC'ları vermez.

Kullanıcı yüksek/düşükler için "2019'dan günlük" demişti. Swap'ın 1D geçmişi 2019-12-29'da, 1H geçmişi 2020-01-01'de başlıyor; aradaki 3 gün dışında aynı dönemi kapsıyor. Bu yüzden **tek depo: 1H**; ayrı 1D deposu yok, tekrar ziyaret kontrolü de 1H ile daha ince yapılır (benim kararım).

## 6. Tasarım

### 6.1 1H deposu

- Yeni tablo (ör. `candles_1h`: symbol, ts, o, h, l, c, vol), `candles_1m` ile aynı düzen.
- **Geri doldurma:** açılışta arka planda, sembol başına en yeniden en eskiye sayfalama (`after`), yalnızca onaylı mumlar (`confirm = '1'`), 2020-01-01'e ya da boş sayfaya kadar. Kesilirse kaldığı yerden devam eder. Açılışı ve akışları bloklamaz.
- **Güncel tutma:** geri doldurma bitince her saat kapanışından sonra son kayıtlı mumdan sonrası çekilir (sembol başına saatte 1 istek). Uygulama kapalıyken kaçan saatler bir sonraki açılışta aynı yolla tamamlanır.
- **Hazır olma:** bir sembolün derin seviyeleri yalnızca geri doldurması 2020'ye ulaştıktan sonra üretilir. Bir dönem yalnızca 1H deposu o dönemi sonuna kadar kapsıyorsa kurulur (son kayıtlı 1H mumu ≥ dönem sonu − 1 saat). Yarım veriyle seviye yok.

### 6.2 Dönemler ve profiller

- Takvim UTC: hafta pazartesi 00:00, ay 1'i 00:00, yıl 1 Ocak 00:00 (mevcut `tfStart`/`tfEnd`).
- **Profil:** mevcut `buildProfile` 1H mumlarla aynen kullanılır (hacim mumun düşük–yüksek aralığına eşit dağıtılır, %70 değer alanı, satır boyu `rowSizeFor(oturum açılışı, tickSz)`) (benim kararım: aynı satır kuralı; bkz. §10 riskler).
- **Depolama:** H/A profilleri mevcut `profiles` tablosuna `source = '1h'` ile yazılır (benim kararım). Yıllık oturum için yeni `session = 'Y'`. Yaş sınırının gerisinde zaten 1m ile kurulmuş satır varsa **korunur, yeniden kurulmaz**; yalnızca eksik satırlar 1H'den kurulur. Böylece sınırı geçen oturumun POC'u zıplamaz.
- Mevcut `onForming` tüm `profiles` satırlarını taradığı için eski H/A satırlarının dokunma takibi ve nPOC teması olayı mevcut yoldan çalışır; `Y` oturumları da aynı yoldan izlenmeli.
- **Ay/yıl uçları:** dokunulma zamanıyla birlikte saklanır (yeni tablo, ör. dönem türü, dönem başı, yön, fiyat, `touched_at`). Şema inşa edene bırakılır.

### 6.3 Dokunma / tekrar ziyaret

- Bir derin seviyenin dokunulma zamanı = dönem sonundan itibaren **1H deposu ve 1m deposunun birleşimindeki** ilk kesişen mum. İkisi birlikte okunduğu için aralarında boşluk kalmaz (1m 2025-10-29'dan beri kesintisiz; 1H 2020'den beri).
  - nPOC: `L ≤ POC ≤ H`.
  - Ay/yıl yükseği: mumun yükseği ≥ seviye. Ay/yıl düşüğü: mumun düşüğü ≤ seviye.
- **1H boşlukları:** OKX geçmişinde eksik bir saat varsa, eksik aralıkta fiyatın önceki mumun kapanışı ile sonraki mumun açılışı arasındaki her değerden geçtiği varsayılır (benim kararım). Bilinmeyen bir aralık seviyeyi asla "dokunulmamış" bırakmaz; hata yönü emekliye ayırmaktır.
- Canlıda oluşan 1m mum (`candle1m:forming`) dokunuşu anında işler, mevcut nPOC'larla aynı (§9.5): seviye emekli olur, olay bir kez tetiklenir.

### 6.4 Seviyelerin bileşime girmesi

- `composeLevels` derin seviyeleri mevcut aile süzgecinden geçirerek ekler; `levels:update` yükü, bölgeler ve olay dedektörleri değişmeden onları görür.
- Sinyal anlık görüntüsü için `npocLevelsAt` benzeri bir "o andaki" sorgu: yalnızca `ts`'den önce bitmiş dönemler, dokunuşu yok ya da `ts` veya sonrası, mesafe `ts` anındaki açılışa göre.
- Sinyal puanı değişmez: eski ay/yıl uçları `monthly` ailesi olduğu için mevcut +10 (haftalık/aylık seviye) bonusunu alır.

### 6.5 Kimlik ve etiketler (benim kararım)

- Yeni türler: `NMH`, `NML` (eski ay yükseği/düşüğü), `NYH`, `NYL` (yıl yükseği/düşüğü), `NPOC_Y`, `VAH_Y`, `VAL_Y`. Eski H/A nPOC'ları mevcut `NPOC_W`/`NPOC_M` türünü kullanır.
- Kimlik: `${kind}:${dönem başı}` (mevcut kural). Dönem başları farklı olduğu için çakışmaz.
- Etiketler dönemi taşır, böylece eski olduğu görünür: `Ay Y 2024-08`, `Ay D 2024-08`, `Yıl Y 2024`, `Yıl D 2024`, `nPOC-H 2024-08-05`, `nPOC-A 2024-08`, `nPOC-Y 2024`, `VAH-Y 2025`, `VAL-Y 2025`.

### 6.6 Ayarlar ve parametre sürümü

- `LevelSettings`'e `deep: { maxDistancePct: 15 }` eklenir; ayar doğrulaması `npoc.maxDistancePct` ile aynı sınırlar. Kayıtlı ayarlarda `deep` yoksa varsayılanla birleştirilir. Ayarlar sayfasında alan eklemek inşa edenin kararı (nPOC mesafe alanının yanına).
- `currentParamVersion` JSON'u yeni ayarı ve bir derin kaynak işaretini (ör. `deep: '1h-v1'`) içerir. Böylece bu değişiklikten sonraki sinyaller yeni parametre sürümünde toplanır.

### 6.7 Replay

- Replay geçici DB'ye 1H deposundan yalnızca `fromTs`'den önce kapanmış mumları kopyalar; `source = '1h'` ve `Y` profillerini `touched_at` silinmiş olarak kopyalar (1 sn profilleriyle aynı yaklaşım) ya da geçici DB'de 1H mumlardan yeniden kurar. İnşa edenin seçimi, şu koşulla: replay'deki her derin seviyenin dokunulma durumu yalnızca replay saatinden önceki mumlardan gelir.
- Replay'de 1H güncel tutma çalışmaz (REST yok); replay penceresindeki dokunuşlar 1m beslemesinden gelir.
- Bilinen, mevcut sınır (bu işin kapsamı dışında): replay'in geçici DB'sinde 1m yalnızca ısınma başlangıcından itibaren var; yaş sınırı içindeki ama ısınmadan önceki H/A oturumları replay'de kurulmaz.

### 6.8 Doğrulama aracı

- Bir kontrol betiği (`npm run check:deep` gibi): her sembol için şu anki fiyatta derin seviyeleri listeler (fiyatın altı/üstü, etiket, dokunulmamış olduğu kanıtı olarak son en yakın geçiş zamanı) ve bunları 1H ham verisinden bağımsız ikinci bir hesapla karşılaştırır. POC karşılaştırması yalnızca `source = '1h'` satırları için yapılır; 1m'den kurulmuş korunan satırların POC'u 1H'den yeniden hesapla tutmaz (dokunulmamışlık yine kontrol edilir). Salt okur; `data/radar.db`'ye yazmaz.

## 7. Kabul ölçütleri

- Geri doldurma bittikten sonra BTC ve ETH için fiyatın altında en az bir derin seviye görünür (bugün BTC 13 ayın dibinde olduğu için 2024 dönemi seviyeleri beklenir) ve bunlar bölgelere girer.
- Kontrol betiğinin bağımsız hesabıyla listenin tamamı uyuşur.
- Aynı dönemden iki seviye yok; önceki ay PMH/PML olarak kalır.
- Fiyat bir derin seviyeye dokununca seviye emekli olur ve olay bir kez gelir.
- Replay testleri: ileri bakış yok (ts'den sonra kapanan dönem ve ts'den sonraki dokunuş görülmez).
- Uygulama açılışı ve akışlar geri doldurma sürerken normal çalışır.
- Tüm testler geçer; yeni testler gerçek veri yoluyla (geçici DB) yazılır.

## 8. Maliyet ve sınırlar

- İstek: geri doldurma ~410 istek (iki sembol; `history-candles` 1H için sayfa başına 300 mum döndürüyor, 2026-12-04 ölçümü), sonra saatte 2 istek. 1 sn yeniden kurma sürerken ikisi kovayı paylaşır; ikisi de yavaşlar, hiçbiri durmaz.
- Depolama: ~122 bin satır, ~10–15 MB.
- Hesap: derin aday sayısı yüzlerle sınırlı (aylar ~80, haftalar ~360, yıllar 6); 1m başına filtre ucuz.

## 9. Benim verdiğim kararlar (kontrol et)

1. Tek 1H deposu; ayrı 1D deposu yok (§5).
2. Eski profiller mevcut satır kuralıyla (`rowSizeFor`, ~%0,02) 1H'den kurulur.
3. H/A profilleri `profiles` tablosunda `source = '1h'`; yeni `session = 'Y'`; mevcut 1m satırları yeniden kurulmaz.
4. Yıl uçları ile aynı fiyattaki ay uçları birleşir (yıl etiketi kalır).
5. Geçen yılın VAH/VAL'i dokunulsa da kalır.
6. Etiketler dönem taşır (§6.5).
7. 1H deposu açılışta ve saatlik REST ile güncel tutulur.
8. ±%15 ayarlanabilir (`deep.maxDistancePct`).
9. Ocakta, aralıkta oluşmuş yıl ucu ocak boyunca PMH/PML olarak kalır; yıl seviyesi şubattan başlar (§4).
10. 1H geçmişindeki eksik saatler, fiyatın o aralıktan geçtiği varsayılarak işlenir (§6.3).

## 10. Riskler ve bilinen sınırlar

- **Daha çok bölge, daha çok aday.** Fiyat bölgesi kalabalıklaşabilir; mevcut strateji zaten avantajsız (30 günlük replay: ortalama net −0,71 R). Bu iş stratejiyi düzeltmez; değişiklikten sonra aynı 30 günlük replay tekrar koşulup sinyal sayısı ve R karşılaştırılmalı (kabul değil, bilgi).
- **Uyarı gürültüsü.** Derin seviyeler dokunma/yaklaşma olaylarına da girer; Telegram'a daha çok olay düşebilir.
- **1H'den POC kaba.** Bir 1H mumun hacmi geniş aralığa yayılır; aylık/yıllık POC birkaç satır kayabilir. Haftalık için 1m ile fark daha belirgin olabilir.
- **OKX geçmiş boşlukları.** 2020–2021'de borsa bakım saatleri olabilir; tamlık kontrolü mum sayısına değil son mum zamanına bakar, eksik saat sessizce atlanır.

## 11. İnşa edene bırakılanlar

- Tablo ve modül adları, şemalar, migration içeriği.
- Dokunma durumunun verimli tutulması (önceden hesaplanmış `touched_at` + canlı güncelleme).
- Geri doldurma ilerlemesinin nerede görüneceği (en az log; Sistem sayfası isteğe bağlı).
- Replay için kopyalama mı yeniden kurma mı (§6.7 koşuluyla).
- Ayarlar sayfasındaki alan.
