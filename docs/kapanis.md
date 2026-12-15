# Kapanış notu (2026-12-15)

**Durum: Proje temiz biçimde kapatıldı.** Bu depo ve içindeki araştırma/öğrenme çıktıları korunmuştur; canlı servis
durdurulmuş, yeni araştırma/geliştirme durdurulmuştur ve proje gelir hedefiyle çalıştırılmamalıdır.

## Neden kapatıldı

- Dondurulmuş canlı plan erken ileri testte negatifti: 19 çözülmüş, 5 TP / 14 SL, toplam −12,57R, ortalama −0,66R.
- Önceki araştırma hatları (S11, S12, S14) maliyet sonrası kenar bulamadı; mevcut tüm sinyal aileleri devre dışı.
- S15 ön kayıtlı 11 varyantın hiçbiri aday koşulunu sağlamadı. Temel plan H0 doğrulamada 3.257 işlemde ortalama
  −0,0347R (CI95 −0,0660 / −0,0029) verdi: brüt +0,0161R, ücret −0,0511R. Küçük yön avantajı gerçek işlem
  maliyetlerini karşılamıyor.
- H8'in küçük pozitif örneği (doğrulama 69 işlem, +0,0213R, CI −0,2190 / +0,2235) aday için yeterli değil.
- Sonuç: bu mekanizmayla gerçek işlem geliri beklenmiyor; daha fazla varyant denemek yerine proje kapatıldı.

Ayrıntılar: [S15 ön kaydı](research/2026-12-15-s15-on-kayit.md), [S15 sonuçları](research/2026-12-15-s15-sonuclari.md),
[canlı ileri test kuralları](alarm-ileri-test.md). Canlı plan/ileri test dosyaları kapanış sırasında değiştirilmedi.

## Yapılan kapanış işlemleri

- Çalışan sunucu durduruldu (PID 7740, `node --env-file-if-exists=.env src/server/main.ts`); port 8787'de dinleyici yok.
- Zamanlanmış görev veya Startup kısayolu içinde bu projeye ait otomatik başlatma bulunmadı.
- SQLite WAL/checkpoint tamamlandı (`PRAGMA wal_checkpoint(TRUNCATE)`: busy 0), `PRAGMA integrity_check`: `ok`.
- Yerel `.env` silindi. İçindeki tek gizli bilgi Telegram bot token'ıydı; OKX API anahtarı yoktu (uygulama yalnızca
  herkese açık OKX uçlarını kullanıyordu).
- Veritabanı (`data/radar.db`, 173 MB), araştırma çıktıları (`data/research/s15/`) ve belgeler yerinde korundu.
  Depo bir portföy/öğrenme kaydı olarak bırakıldı; büyük `data/research/` çıktıları `.gitignore` ile depo dışında
  tutulur, özet sonuç JSON'u `docs/research/2026-12-15-s15-results.json` altında incelemeye açıktır. İngilizce vaka
  çalışması: [PORTFOLIO.md](../PORTFOLIO.md).

## Kullanıcının yapması gereken tek dış işlem

- Telegram botunu BotFather üzerinden silin (`/deletebot`) ya da eski token'ı iptal ettirin (`/revoke`). Yerel `.env`
  silindiği için uygulama artık botu kullanamaz; ancak eski token'ın Telegram tarafında geçersiz olması için bu adım
  gerekir. İlgili botu/sohbeti Telegram'dan kaldırmak isteğe bağlıdır.

## Yeniden çalıştırma

Önerilmez. Gerekirse `.env.example`'dan yeni `.env` oluşturulup bot yeniden yapılandırılmalı ve
`npm ci && npm run build && npm start` çalıştırılmalıdır. Silinen bot token'ı geri kullanılamaz. Projeyi yeniden
açmak, önce yeni ve bağımsız bir ekonomik hipotez, yeni ön kayıt ve maliyet sonrası pozitif ileri doğrulama gerektirir.
