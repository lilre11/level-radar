# Alarm işlem planı: ileri test kuralları (2026-12-12)

Bu belge, seviye dokunma alarmına eklenen işlem planının kurallarını ve nasıl değerlendirileceğini **kod yazılmadan ve yeni veri görülmeden önce** sabitler. Kurallar bu belgenin ilk commit'inden sonra değişmez; değişirse test baştan başlar.

## Neden

Kurallar 2026-12-07..11 arasındaki 100 kayıtlı alarm üzerinde, sonuçlar görülerek seçildi (yaklaşık 11 deneme). O örnekte sonuç +6,7R / 84 işlem (+0,08R işlem başına), yani sıfırdan yaklaşık bir standart hata uzakta; ayrıca S12 (2020–2025) aynı yön kuralında kenar bulmadı. Bu yüzden **kanıtlanmış bir kenar yoktur**; tek geçerli kanıt bundan sonraki alarmlardır.

## Kurallar

- **Yön:** alarmın yön ipucu. Normal dokunuş: aşağıdan → Long, yukarıdan → Short. Retest yönü çevirir: aşağıdan retest → Short, yukarıdan retest → Long.
- **Giriş:** dokunan 1m mumun kapanışı.
- **Hedef (TP):** yön tarafındaki bir sonraki VWAP-dışı bölgenin orta fiyatı (VWAP ailesi çıkarılarak kurulan bölgeler, `staticZones`). Bölge, dokunulan bölgenin kesin üstünde (Long) ya da altında (Short) olmalıdır.
- **Stop (SL):** giriş ∓ 2 × |TP − giriş| (kazanç:risk = 0,5:1).
- **Ücret sınırı:** ücret R'si = 2 × ücret% × giriş / |giriş − SL|; ücret% kayıtlı pozisyon ayarındaki `feePct` (varsayılan %0,05). Ücret R'si > 0,1 ise işlem yok.
- **İşlem yok nedenleri:** yön tarafında VWAP-dışı bölge yok; TP girişin yanlış tarafında; ücret R'si > 0,1.
- **Sonuç:** dokunan mumdan sonraki 1m mumlardan itibaren. Mumun aralığı TP'ye ulaşırsa kazanç (+0,5R brüt), SL'ye ulaşırsa kayıp (−1R brüt); aynı mumda ikisi birden → kayıp. Zaman sınırı yok. Net R = brüt R − ücret R.

## Değerlendirme

- Yalnızca bu kuralların canlıya alındığı commit'ten sonra üretilen alarmlar sayılır. 2026-12-07..11 alarmları sayılmaz.
- Değerlendirme, **300 işlem sonuçlandığında** bir kez yapılır (açık işlemler sayılmaz, ayrıca son fiyattan değerlenerek raporlanır).
- Ana ölçü: işlem başına ortalama net R ve günler yeniden örneklenerek (gün kümeli bootstrap) %95 güven aralığı (2000 yeniden örnekleme, sabit tohum).
- **Geçer:** ortalama net R > 0 **ve** %95 aralığının alt ucu > 0.
- Ara bakışlar karar için kullanılmaz; kurallar ara sonuçlara göre değiştirilmez.
- Gerçek dolum, kayma ve funding hesaba katılmaz; geçse bile canlı işlem için bunlar ayrıca düşünülmelidir.
