# Araştırma backtester'ı

Küçük, pozisyon serisi tabanlı backtester (genel emir motoru yok). Veri DB'leri yalnızca **salt okunur** açılır.

```
node scripts/research/run.ts --strategy always-long --split train|validate|trainval [--delay 1] [--holdout]
    [--placebo 200] [--seed 1] [--research-db ..] [--radar-db ..] [--funding-db ..] [--out data/research]
```

- **Veri**: `data/research/candles1h.db` (`candles_1h_research`), yoksa BTC/ETH için `data/radar.db` `candles_1h`.
  1m: `data/research/candles1m.db` (`candles_1m_research`, BTC/ETH, `node scripts/research/fetch-1m.ts [run|report] [--max-minutes N]`, kaldığı yerden devam eder, sonunda boşluk raporu); okuma `loadMinute` ile, 1H gibi hold-out'a mühürlü.
  Akış (Binance USD-M, BTCUSDT/ETHUSDT): `data/research/flow.db` — `binance_1m` (1m mum + taker hacimleri, 2020-01..) ve `binance_oi_5m` (açık faiz + oran serileri, 5 dk; BTC 2020-09'dan, ETH 2021-12'den — öncesi kaynakta yok); `node scripts/research/fetch-flow.ts [run|report] [--max-minutes N]` (data.binance.vision, kaldığı yerden devam eder, sonunda kapsama + Binance↔OKX 1m kapanış farkı raporu); okuma `loadBinance1m` / `loadOi5m` ile, hold-out'a mühürlü.
  Spot (OKX, evrendeki her perp için X-USDT çifti): `data/research/spot1h.db` (`candles_1h_spot`, sembol = spot instId, `vol` = taban coin; `node scripts/research/fetch-spot.ts [run|report] [--max-minutes N]`, kaldığı yerden devam eder, sonunda sembol başına kapsama/boşluk + spot↔perp 1H kapanış farkı (|bps| medyan/p99) raporu, yalnızca veri kalitesi); okuma `loadSpot1h` (perp ya da spot instId kabul eder, `spotInstId` eşlemesi), hold-out'a mühürlü.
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
- **İşlem listesi modu** (`trades.ts`, `trade-run.ts`; S8 ön kaydı `docs/research/2026-12-06-s8-on-kayit.md`):
  `TradeStrategy.signals(bars)` 1H mumlardan niyet edilen işlemleri (yön, giriş türü, stop, hedef, azami tutma)
  döndürür; motor mum içi dolum/stop-önce/iptal, maliyet, fonlama, %0,5 risk + 2× notional tavanı ile kol başına
  simüle eder. Her varyant tek koşuda 2020–2025 simüle edilir, `--split` yalnızca raporlanan dilimi seçer.
  `run.ts --strategy s8-breakout --split train [--variant S8-01] [--level-shift -0.01] [--print-trades 10]`;
  kaydırılmış kontroller `<varyant>.<split>.d<delay>.shift<f>.json` adını ve `trial: false` alır. Seviyeler:
  `levels.ts`. 1m çapraz kontrol: `node scripts/research/s8-crosscheck-1m.ts [--variant ..]` (`data/radar.db` salt okunur).
- **S9, 1m çözünürlük** (`strategies/s9-small-tf.ts`; ön kayıt `docs/research/2026-12-06-s9-on-kayit.md`): aynı motor
  `resolution: '1m'` ve `engine` kurallarıyla (1m mumlar, E1 dolumu en çok 5 dk geç, başarısız dolum, R paydası E_plan,
  verisiz gün pasif) 1m mumlarda koşar; sinyal 1m'den kurulan UTC hizalı TF (1/3/5/15m) kapanışlarında, seviyeler 1H'tan
  (`periodLevelLookup`, S8 ile aynı). E2 limitleri ε geçişiyle dolar, maker (`CostConfig.makerFee`) sayılır.
  `run.ts --strategy s9-small-tf --split validate --variant S9-05 [--delay 1] [--minute-db ..]`. Duman koşusu
  (`data/radar.db` 1m, 2025-10-29 sonrası): `--minute-db data/radar.db --out <geçici dizin>` (sonuçlar Reality Check ailesine karışmasın).
- **S10, süpürme + akış** (`strategies/s10-sweep-flow.ts`; ön kayıt `docs/research/2026-12-06-s10-on-kayit.md`): `source: 'binance-flow'`,
  yalnızca `flow.db` (Binance 1m + taker hacmi `loadBinanceTaker1m`, 5 dk OI `loadOi5m`; OKX mum DB'leri okunmaz). Fonlama
  `fundingSymbol` eşlemesiyle (BTCUSDT -> BTC-USDT-SWAP), al-ve-tut Binance 1m'den kurulan tam 1H kapanışlarla. Simülasyon
  `simFrom` = 2021-12-01'den (sapma kaydı); 2020-01..2021-11 yalnızca ısınma; rapor dilimi en erken simFrom.
  Özellikler: `profile.ts` (log ızgaralı hacim profili, POC/VAH/VAL, oturum geçerliliği, nPOC dokunması), `vwap.ts` (oturum VWAP ±1σ),
  `zones.ts` (M aileli birleşim bölgesi, süpürme), `flow.ts` (Δ, ABS z, OI tutucu hizalama + z, FLIP). Adaylar sembol + TF + kaydırma
  başına bir kez hesaplanır, aynı TF'deki tüm filtreler/çıkış kipleri paylaşır. Motor: `TradeIntent.runner` ile kademeli çıkış
  (TP1'de %50, maliyet dahil başabaş, T2 ya da azami tutma); `Trade.partial`; `exitBreakdown`. OI kırpma denetiminde `ctx.oi` ile kesilir.
  `run.ts --strategy s10-sweep-flow --split train --smoke --variant S10-01 [--print-trades n] [--candidates]`: duman kipi yalnızca
  eğitim verisini (ts < 2024-01-01) yükler/simüle eder, sonucu `<out>/scratch/results/`, satırı `<out>/trials-scratch.jsonl`'a yazar.
  Tam koşu `--split trainval|validate` (duman değil). Kontroller: `--level-shift f`, `--delay 1`, `--param flow=FLIPT` (FLIP zamanlama
  kontrolü, sonek `.flow=FLIPT`, trial: false), `--independent` (havuz adaylarının bağımsız simülasyonu, geçen/geçmeyen ortalama net R
  ve akış plasebosu 2000 çekiliş / tohum 20261205, `<...>.indep.json`), `--candidates` (aday kaydı, `<...>.candidates.json`),
  `--slippage-bps 4` (maliyet duyarlılığı §10 K7: BTC/ETH kayması 4 bps ile simülasyon, bağımsız simülasyon ve al-ve-tut; sonek
  `.slip4`, trial: false; tüm işlem listesi stratejilerinde kullanılabilir).
  Bellek: iki sembolde ~3.2M 1m mumu; duman koşusu `node --max-old-space-size=8192` ile koşuldu (tam pencere varsayılan yığında denenmedi).
- **S11, delta-nötr funding carry** (`carry.ts`, `strategies/s11-carry.ts`; ön kayıt `docs/research/2026-12-07-s11-on-kayit.md`): spot long +
  USDT perp short, kendi iki bacaklı simülatörüyle (mevcut `simulate()` kullanılmaz). Kol: spot kovası Q coin + USDT marj kovası M;
  `E = Q·S + M − Q·(F − F_ref)`; funding (yuva sınırında, oran × Q × perp kapanışı) ve tüm maliyetler M'ye işler. Saatlik sıra: u tetiği
  (perp high, payda önceki kapanıştaki M) -> yuva funding'i -> iki kapanış varsa değerleme ve işlem (çıkış > giriş > yeniden dengeleme;
  u ≥ 0.5 ya da spot ağırlığı < 0.25), yoksa ertelenir. Funding yuvaları `loadFundingSourced` ile (OKX, yoksa Binance; `--okx-only` K8),
  sinyal F_L yalnızca bilinme anı (dakikaya yuvarlanmış kayıt zamanı) ≤ karar anı olan yuvalarla; 00/08/16 karar ızgarası, d1 = 8 saat.
  A (§1) yalnız zaman damgalarıyla (`loadSpot1hTs`, kaynaklı funding) mekanik hesaplanır; `--start-month YYYY-MM` elle verir (Sapma kaydı,
  sonuç dosyasında `aRule`/`startOverride`). Tek simülasyon A − 1h mumundan 2025-12-31 23:00 kapanışına (zorunlu çıkış); `--split` dilim seçer.
  `run.ts --strategy s11-carry --split train|validate|trainval [--variant S11-01,AO-U2] [--delay 1] [--okx-only] [--cost-case spot2x|major4]
  [--k7 200] [--smoke]`. Dosyalar `results/s11-carry/<id>.<split>.d<delay>[.okx][.<maliyet>].json`; AO kıyasları `.bench` soneki alır
  (`*.trainval.d0.json` Reality Check kalıbına girmez), K7 `<id>.validate.d0.k7.json` (kol başına dairesel kaydırma, 200 çekiliş, tohum
  20261205; gerçek değer ana koşunun doğrulama Sharpe'ı, ayrıca kaydırmasız `shift0`). Deneme yalnızca S11-01..08, d0, kontrolsüz.
  Duman kipi veriyi `ts < 2024-01-01` ile yükler, zorunlu çıkış yapmaz; eğitim dilimi tam koşununkiyle son gün hariç aynıdır (2024-01-01 00:00 yuvası yok).
- **S12, seviye dokunma alarmından kaldıraçlı işlem** (`s12-alerts.ts`, `s12-cache.ts`, `strategies/s12-alert-trade.ts`; ön kayıt
  `docs/research/2026-12-07-s12-on-kayit.md`). İki adım:
  1. **Alarm listesi** (§2): uygulamanın kendi `LevelEngine` + `AlertEngine`'i bellek içi DB'de, 1m mumlar 2020-01-01'den tek tek
     (`upsertCandles` + `candle1m:stored`), 1H `radar.db` `candles_1h`'den saat başında (yalnız kapanmış, `synthetic = 0`, < 2026); alarm
     motoru 2020-08-31'de başlar. `node scripts/research/s12-alerts.ts generate --cache [--level-shift f]` ->
     `data/research/s12/alerts[.shift<f>].json` (commit, kirlilik, süre, `prevClose` ile). Kaydırılmış kontroller için listeler baştan
     üretilir (`--level-shift -0.02|-0.01|0.01|0.02`; `AlertEngine` `levelShift`, canlıda 0). `--cache` davranışı değiştirmeyen
     önbellektir (deyim önbelleği, `profiles`/`deep_extremes` sonuç önbelleği yazımda geçersizlenir, 1m JS aynası, kapanmış aralık
     `ohlcRange`); kanıtı `s12-alerts.ts cache-check` (eğitimde rastgele 30 gün, önbellekli ↔ önbelleksiz birebir) ve §2.3(a).
     Hız (radar.db 2025-10-29..12-31, önceki ay tam olan Aralık dahil): önbelleksiz ~18 ms, önbellekli ~3.5 ms / (sembol × dakika),
     RSS ~600 MB; tam liste (6.3M olay) önbellekli ≥ ~6 saat (alt sınır: geçmiş büyüdükçe artan sorgular bu pencerede ölçülmedi).
     Çapraz kontroller (§2.3, işlem simülasyonu yok): `crosscheck-a` (`replaySignals` alarm kipi ↔ üretici, ikisi de radar.db 1m,
     2025-10-29 ısınma, 2025-11..12 birebir), `crosscheck-b` (radar.db ↔ candles1m.db: mum raporu, ≥ %95 eşleşme ve öznitelik),
     `crosscheck-c --full <liste>` (ısınma etkisi, bilgi). Kırpma değişmezliği: `lookahead --full <liste> [--cuts 5]`.
  2. **İşlem** (§4–§7): `run.ts --strategy s12-alert --split train|validate|trainval [--variant S12-01,..] [--delay 1] (G5 = d1)
     [--entry-delay 0] (G0, sonek .g0) [--level-shift f] [--reverse] [--slippage-bps 4] [--independent] [--k7 200] [--smoke]
     [--alerts-dir data/research/s12]`. Varyantlar S12-01..06 = L 3/5/10/20/25/50. Dolum alarm mumu ts + 3 dk açılışı (d0; motor
     `delay` dakika), en çok 5 dk bekleme, başarısız dolum; `TradeIntent.leverage`: marj = %0.5 özsermaye (= 1R), notional = L × M,
     P_liq dolumdan (mmr 0.4%, f_liq 0.05%), likidasyon önce, brüt −1R, çıkış ücreti yok; 72 saat; taker, funding `trades.ts` kurallarıyla.
     Kararlar (§3): aynı dakikada çelişkili -> hepsi atlanır; aynı yönde önceki kapanışa en yakın bölge (diğerleri "aynı dakika");
     sonra hedef yok. Muhasebe (alarm = işlem + her neden; `inactive`, `noTarget`, `conflict`, `sameMinute`, `pending`, `busy`,
     `noData`, `windowEnd`) tutmazsa koşu durur. Sonuç `results/s12-alert/<id>.<split>.d0|d1[.g0][.shift<f>][.reverse][.slip<n>].json`
     (`extra`: muhasebe, çıkış oranları, başabaş isabet, tutma süreleri, funding R, güven grubu/touchNo/dokunma×retest tanıları,
     yıl/rejim/yön, R kovaları; çıkış `stop` = likidasyon), `.indep.json` (bağımsız simülasyon), `.k7.json` (zaman plasebosu, 200
     çekiliş, tohum 20261205). Deneme yalnızca d0, kontrolsüz. Reality Check: `stats.ts` `studentizedRealityCheck` (K1) ve
     `scaledRealityCheck` (geleneksel, c95 ile); aile (K = 104) sonuç dosyalarından elle kurulur.
- **S14, DIV · Delta Divergence** (`strategies/s14-div.ts`; ön kayıt `docs/research/2026-12-11-s14-on-kayit.md`): S10'un
  `binance-flow` yolu ve motor kuralları (OI yüklenir ama okunmaz), `simFrom` = 2020-09-01. TF (1m/5m) mumları `aggregateTfFlow` ile;
  δ, CP, RV (t hariç 20), Wilder ATR14 (t dahil, geçersiz mumda yeniden başlar), salınım uçları (t hariç 6); G1–G4, iki yön kuralı
  (`twoSided`, iki yön de sayılır), aynı yönde 2 TF mumu soğuma (`cooldown`), `atrUndefined`; sayaçlar `diag`'da (`g1L`..`g4_16S`,
  `rawL/S`, `twoSidedBars`, `cooldownL/S`, `signalL/S`). Varyantlar S14-01..12 (TF × FİYAT/DIV8/DIV16 × m). Stop/hedef E_plan ∓/± m × ATR,
  ufuk 10 TF mumu. `run.ts --strategy s14-div --split train|validate|trainval [--variant S14-02] [--delay 1] [--param reverse=1]
  (K8, sonek `.reverse=1`) [--slippage-bps 4] [--independent]` (havuz: soğuma ve iki yön kuralından önceki G1–G3 adayları,
  `info.pass` = G4; delta plasebosu 2000 çekiliş / tohum 20261205, `<...>.indep.json`) `[--smoke]` (yalnız eğitim). Sonuç dosyasına
  `extra.regime` (BTCUSDT Binance 1m, S10 §10 rejimi; strateji kancası `reportExtra`) eklenir.
  **K7 zaman plasebosu** (`s14-k7.ts`): `run.ts --strategy s14-div --split validate --variant S14-xx --k7 200` (yalnız validate, d0, ezmesiz;
  tohum `--placebo-seed`, varsayılan 20261205). v*'ın doğrulama işlemlerinin kol, yön, d_plan, planlanan ufuk (niyetin maxHoldHours'u) ve boyut
  kuralı korunur; giriş işlemin giriş yılındaki uygun 1m mumlarından (önceki mum tam 1 dk önce ve pencerede) düzgün rastgele, o mumun açılışında;
  stop/hedef o açılıştan; çıkış motor kurallarıyla; aynı kolda çakışmada en çok 100 yeniden çekiliş, sığmayan ya da motorun doldurmadığı işlem
  düşer ve sayılır. **Deneme değildir:** `trials.jsonl` satırı ve ana sonuç dosyası yazılmaz, yalnızca `<id>.validate.d0.k7.json`
  (gerçek Sharpe, yüzdelik, p95, çekiliş Sharpe'ları, düşen sayıları).
  **Rapor ve ölçütler** (`s14-report.ts`): `node scripts/research/s14-report.ts [--dir data/research/results/s14-div]` sonuç dosyalarından
  v* (§8), varyant tablosu, K2–K11 (geçti/kaldı/eksik), birincil soru, tanılar ve veto eşiğini yazar ve `report.json`'a koyar; simülasyon yapmaz.
  Beklenen dosyalar (`<id>` = S14-01..12): `<id>.{train,validate,trainval}.d0.json` ve `.d1.json` (--delay 1) her varyant için;
  `.indep.json` (train ve validate, --independent) her varyant için; v* için `.d0.reverse=1.json`, `.d0.slip4.json` ve `validate.d0.k7.json`.
  **K1**: `node --max-old-space-size=8192 scripts/research/s14-report.ts --rc [--vstar S14-xx] [--root data/research/results]` aileyi
  `<root>/*/<id>.trainval.d0.json` dosyalarından kurar (46 eski + S8 12 + S9 16 + S10 16 + S11 8 + S12 6 + S14 12 = 116; sayılar tutmazsa durur),
  2022-02-01..2025-12-31 (n = 1430) penceresine hizalar, işlemsiz S14 varyantını dışlar ve `s14-div/rc.json` yazar (studentize K1: c95, T_{v*}, p;
  geleneksel, yalnız S14 ortak/tam pencere ve d1 ek bilgi). Rapor K1'i oradan okur. Önce `--rc --gate-s12` ile S12'nin yayımlanmış K = 104 satırı
  (studentize c95 3.276, T −3.765; geleneksel c95 8.251) yeniden üretilmeli; üretilemezse K1'e güvenilmez.
- **Yazı-tura keşfi** (`coinflip.ts`; deneme değil, kayıtsız): her 1H mumda hash'ten ±1 yön, stop = 2×ATR(14), hedef RR×stop (1:2 ve 1:3,
  aynı tohumda eşli), `runSleeve` (DEFAULT_COSTS, gerçek fonlama, delay 0), BTC/ETH trainval, çok tohum; rapor konsola ve
  `data/research/scratch/coinflip.json`'a (trials.jsonl/results yazmaz): `node scripts/research/coinflip.ts [--seeds 200] [--seed0 1] [--rr 2,3] [--atr-mult 2] [--symbols a,b]`.

Testler: `npx vitest run test/research`.
