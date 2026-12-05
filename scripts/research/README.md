# Araştırma backtester'ı

Küçük, pozisyon serisi tabanlı backtester (genel emir motoru yok). Veri DB'leri yalnızca **salt okunur** açılır.

```
node scripts/research/run.ts --strategy always-long --split train|validate|trainval [--delay 1] [--holdout]
    [--placebo 200] [--seed 1] [--research-db ..] [--radar-db ..] [--funding-db ..] [--out data/research]
```

- **Veri**: `data/research/candles1h.db` (`candles_1h_research`), yoksa BTC/ETH için `data/radar.db` `candles_1h`.
  Fonlama: `data/research/funding.db` (`funding_research`). 1H → 4H/1D UTC hizalı; eksik kovalar atlanır.
- **Ayrımlar**: train 2020–2023, validate 2024–2025, trainval 2020–2025. **Hold-out (ts ≥ 2026-01-01) mühürlü**:
  yükleyiciler `--holdout` olmadan hata verir ve SQL'de de keser (`--split holdout` yalnızca `--holdout` ile).
- **Strateji**: `strategy.ts` arayüzü; `positions(panel, params)` sembol başına her mum için [-1, 1] hedef pozisyon
  (çapraz kesitte brüt toplam ≤ 1) döndürür ve yalnızca o mumun kapanışına kadarki veriyi kullanmalı.
  Her varyant çalıştırılmadan önce kırpma değişmezliği (5 kesim) ile ileriye bakma denetlenir. Kayıt: `strategies/index.ts`.
- **PnL**: `net[t] = pos[t-1-delay]*ret[t] - maliyet*|Δpos| - fonlama`. Maliyet = taker %0,05 + kayma (BTC/ETH 2 bps,
  diğer 5 bps). Fonlama mumun (açılış, kapanış] aralığındaki gerçek oranlarla; gerçek oranı olmayan 8 saatlik
  yuvada uzunlar %0,03 öder, kısalar 0. Pencere başında pozisyon 0 sayılır (giriş maliyeti ödenir).
- **Çıktı**: varyant başına `data/research/results/<strateji>/<varyant>.<split>.d<delay>.json` (tarihler, günlük net
  getiri, metrikler, kıyaslar, plasebo) ve `data/research/trials.jsonl` satırı (commit + dirty dahil).
- **Metrikler**: Sharpe (günlük, 365) + durağan bootstrap %95 GA, CAGR, MaxDD, işlem, maruziyet, yıl tablosu,
  uzun/kısa bacak. Kıyaslar: al-tut, maruziyet- ve oynaklık-eşlenmiş al-tut. Plasebo: segmentleri koruyup giriş
  zamanlamasını rastgeleleştirir, gerçek Sharpe'ın yüzdeliğini verir.
- **Reality Check** (`stats.ts realityCheck`): durağan blok bootstrap (ort. blok 10 gün, 2000 tekrar) ile varyant
  matrisinin max ortalama/Sharpe istatistiği için p-değeri. `run.ts` bu çalıştırmanın varyantları için yazdırır;
  tüm sonuçlar üzerinde çalıştırmak için JSON dosyalarındaki `daily` dizileri (aynı split/delay) kullanılır.

Testler: `npx vitest run test/research`.
