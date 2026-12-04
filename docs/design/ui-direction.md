# Arayüz yönü (onaylandı 2026-12-03)

Kaynak: `docs/design/ui-draft.html` (belirteçler `<style>` başında). Kullanıcı 2026-12-03 tarihinde onayladı.

## His
Uzun saatler ikinci ekranda açık duran, sakin ama yoğun bir işlem terminali. Temel ilke **renk = veri**: kabuk (zemin, paneller, düğmeler) gri kalır; renk yalnızca seviye ailelerinde, mum yönünde ve bağlantı durumlarında görünür. Mumlar bilerek soluk (yükselen içi boş, düşen dolu); öne çıkan şey seviyelerdir. Uyarılar bağırmaz: çevrimdışı ve geri doldurma bir şerit ve düz bir cümleyle anlatılır. Yerleşim grafikle aynı yönde: "Yakındaki seviyeler" listesinde üstteki seviyeler fiyat satırının üstünde, alttakiler altında durur.

## Renk belirteçleri (OKLCH)
| Belirteç | Değer | Kullanım |
|---|---|---|
| `--bg` | `oklch(0.185 0.005 260)` | sayfa |
| `--surface` | `oklch(0.215 0.006 260)` | panel, grafik zemini |
| `--surface-2` / `-3` | `oklch(0.25 0.007 260)` / `oklch(0.29 0.008 260)` | girdi, üzerine gelme / seçili |
| `--border` / `-strong` | `oklch(0.32 0.008 260)` / `oklch(0.42 0.010 260)` | çizgiler |
| `--text` / `-2` / `-3` | `oklch(0.945 0.004 260)` / `oklch(0.80 0.007 260)` / `oklch(0.68 0.009 260)` | metin; soluk metin bile yüzeyde ≥ 4,5:1 |
| `--pos` / `--neg` | `oklch(0.78 0.12 165)` / `oklch(0.72 0.15 28)` | artış/bağlı · düşüş/kopuk (her zaman ▲▼/+− ve metinle) |
| `--warn` | `oklch(0.84 0.12 85)` | yeniden bağlanma, geri doldurma |
| `--accent` / `-strong` | `oklch(0.74 0.13 262)` / `oklch(0.52 0.17 262)` | seçili sekme, bağlantı / birincil düğme (beyaz metin 5,6:1) |
| `--focus` | `oklch(0.80 0.11 262)` | 2 px odak halkası, 2 px boşluk |
| `--candle-up` / `-down` | `oklch(0.72 0.06 195)` / `oklch(0.60 0.09 25)` | düşük doygunluklu mumlar |

## Seviye aileleri
Okabe-Ito paletinden, koyu zemine uyarlandı; Okabe-Ito'nun koyu mavisi vurgu rengiyle karışmasın diye çıkarıldı, Manuel için açık gri eklendi.

| Aile | Renk | Belirteç | Ek ipucu |
|---|---|---|---|
| Günlük (PDH, PDL, DO) | gök mavisi | `oklch(0.78 0.11 235)` | — |
| Haftalık (PWH, PWL, WO, Pzt Y/D) | turuncu | `oklch(0.80 0.155 72)` | — |
| Aylık/Yıllık (PMH, PML, MO, YO) | kırmızımsı mor | `oklch(0.70 0.14 345)` | — |
| nPOC (G/H/A) | sarı | `oklch(0.93 0.17 106)` | — |
| VWAP (G/H) | mavimsi yeşil | `oklch(0.62 0.12 168)` | noktalı çizgi (hareketli) |
| Değer alanı (VAH, VAL) | kırmızı-turuncu | `oklch(0.66 0.17 38)` | — |
| Manuel | açık gri | `oklch(0.86 0.005 260)` | silme düğmesi |
| Bölge (puan ≥ 2) | nötr | `oklch(0.80 0.007 260)` | hafif dolgulu bant (sınırlarda kesikli çizgi) + "bölge · N aile" |

Renk körlüğü: protan, deutan ve tritan benzetiminde (Machado 2009) en yakın iki aile arasındaki OKLab farkı ≥ 0,08. Hepsi yüzeyde ≥ 5:1 kontrastlı. Renk hiçbir yerde tek başına bilgi taşımaz: grafikte her çizginin etiketi var, listede renk karesi + etiket, aile düğmelerinde ad + sayı.

## Tipografi
- Tek aile, sistem yazısı: `"Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, …`. NOTICE metni için `ui-monospace, "Cascadia Mono", Consolas`.
- Bütün sayılar `font-variant-numeric: tabular-nums`. Türkçe biçim: `60.828,7`, `+%3,25`, eksi işareti U+2212.
- Sabit rem ölçeği (~1,125): 11 px eksen/mikro · 12 px üst bilgi/tablo başlığı · 13 px gövde · 14 px kontrol/fiyat listesi · 16 px bölüm başlığı · 20 px üst çubuk fiyatı. Ağırlıklar 400 / 500 / 600.

## Boşluk, köşe, hareket
- Boşluk ölçeği (4 px tabanlı): 4 · 8 · 12 · 16 · 24 · 32 · 48.
- Köşe yarıçapı: 4 px (düğme, girdi, çip) · 6 px (panel, açılır pencere). Yuvarlak "hap" kullanılmıyor.
- Geçişler 160 ms, ease-out. `prefers-reduced-motion` açıkken kapanır.

## Düzen
- Masaüstü (1440×900): üst çubuk 52 px; grafik + 360 px sağ sütun; aile düğmeleri grafiğin altında.
- 860 px altında tek sütun: grafik (≤ 460 px yükseklik), aileler, yakındaki seviyeler, ekleme formu.
- Zamanlar TSİ: Lightweight Charts saat dilimi bilmediği için mum zamanları +3 sa kaydırılır.

## Kullanıcı kararları (2026-12-03)
- **Bölgeler:** iki kesikli çizginin arası hafif dolgulu bant olarak çizilir (taslaktaki "Bölge dolgusu" açık hali varsayılan).
- **Mumlar:** soluk renkler, yükselen mum içi boş, düşen dolu (taslaktaki gibi).
- **Yakındaki seviyeler listesi:** yalnızca fiyata ±%10 içindeki bölgeler listelenir (her yönde en çok 5). Daha uzak seviyeler grafikte çizilmeye devam eder.

## Sinyaller sayfası (onaylandı 2026-12-04)

Referans taslak: `docs/design/signals-draft.html` ve `docs/design/signals-draft.png`. Taslak çizildiği gibi onaylandı.

- **Sekmeler:** Panel · Sinyaller · Sistem ve bir Telegram bağlantı noktası. Uyarılar sekmesi sonra eklenecek.
- **Üst istatistikler:** ayrı kartlar yerine tek şerit; sonuç dağılımını gösteren bölünmüş çubuk içerir.
- **Dağılım tablosu:** n = karara bağlanan sayısı. Vurma oranında %95 aralığı varsayılan olarak gösterilir. Karara bağlanan sayısı 100'ün altındaki satırlar soluk çizilir ("örnek az").
- **Ayrıntı çekmecesi:** 1360 px ve üzeri ekranlarda listenin yanında sağ sütundur; daha dar ekranlarda sayfanın üzerine kayarak açılır.
- **"Gönderilmeyen adayları göster" anahtarı:** yalnızca listeye aday satırları ekler. İstatistikler her zaman yalnızca gönderilen sinyalleri sayar.
- **"Pozisyon ve ücret" formu:** şimdilik Sinyaller sayfasının altında durur; Uyarılar sayfası yapılınca oraya taşınacak.
- **Yüzde ve oran kuralları:**
  - API yüzde değerlerini 0–100 olarak verir.
  - TP1 % paydası = karara bağlanan + zaman aşımı.
  - Vurma oranı = karara bağlananlar içinde TP1.
  - Belirsiz sonuçlar karara bağlananlara dahil edilmez, ortalamalarda −1R sayılır.
