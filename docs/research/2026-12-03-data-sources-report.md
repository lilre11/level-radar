# Crypto perp key-level alert and signal tool: research synthesis (2026-12-03)

The tool is for one person who trades manually. It sends alerts and level-based TP/SL signals, stores every signal and its outcome, and never places orders. Citations are markdown reference links: `[key]` points to a URL in the list at the end. "(unverified)" means the skeptic pass did not check the claim. "Design choice" and "inference" mean the point is not from a source.

**Summary**
- The reference UI is the "Edge Feed" panel of Chart Beyond. Its Turkish labels match your alert list word for word, and its defaults match your thresholds (flash crash 3%, OI divergence 1.5%, OI spike 1.15 / 4, funding +0.05% / −0.02%) [cb-tr][cb-def].
- 27 of the 33 alerts can be built from free, no-key public data. 6 are partial: liquidation imbalance, the 1h liquidation summary, watched addresses, and the three composite alerts.
- Bybit `allLiquidation` is the only free liquidation feed we found that is not sampled [by-allliq][by-chlog]. Binance and OKX only publish samples [bn-liq][okx-liq]. Paid Coinglass is not needed for whale or giant liquidations.
- Some data must be recorded from day one because nobody serves its history: liquidations, OI and funding snapshots, computed levels and nPOC status, and signals with their outcomes.
- Where we differ from Chart Beyond: it does not generate TP/SL signals or track their outcomes. It does have outcome tracking for plans the user draws (see §6) [cb-home][cb-en].

---

## 1. Feasibility matrix

"CB" means Chart Beyond's implementation, read from its public minified bundles [cb-det][cb-en][cb-def].

| # | Alert | Data needed | Best free source | Feasible | Caveats |
|---|---|---|---|---|---|
| **Price & momentum** |||||
| 1 | Range kırılımı (range breakout) | closed klines; high/low of the prior N bars | Binance `GET /fapi/v1/klines` plus `<sym>@kline_<tf>` on `wss://fstream.binance.com/market` [bn-rest][bn-ws] | yes | CB fires on a close above max(prior 6×1h highs)×(1+0.1%) or below min(lows)×(1−0.1%) [cb-det]. N and the timeframe are design choices. |
| 2 | VWAP geçişi (VWAP cross) | 1m klines (hlc3, volume) per anchor | Binance klines [bn-rest] | yes | Volume comes from one venue; CB pools up to 9 [cb-home]. CB's "required opposite bars" is 3, and its logic runs server-side [cb-en][cb-det]. |
| 3 | Flash crash (3%) | price at 1 s or faster | Binance `<sym>@markPrice@1s` or `@aggTrade` [bn-ws-js]; Bybit `tickers.{sym}` every 100 ms [by-tickws] | yes | CB: a move of ≥3% against the oldest sample in a rolling 60 s window, both directions, 10 min cooldown [cb-det]. |
| 4 | Hacim sıkışması (volume squeeze) | kline volume | Binance klines | yes | CB hint: volume below 0.5× the 20-bar average [cb-en]. The exact logic runs server-side [cb-det]. |
| 5 | ATR genişlemesi (ATR expansion) | klines | Binance klines | yes | CB hint: ATR ratio against 12h ago ≥1.5 [cb-en]. Use Wilder ATR(14) [sc-atr]. |
| 6 | RSI aşırı seviye (RSI extreme) | closes | Binance klines | yes | CB fires when RSI(14) crosses 80 or 20, not while it merely sits beyond them [cb-det]. |
| 7 | Hacim patlaması (volume spike) | kline volume | Binance klines | yes | CB: ≥3× the 20-bar average [cb-en][cb-def]. |
| **Open interest & funding** |||||
| 8 | OI / fiyat uyumsuzluğu (OI/price divergence, 1.5%) | OI in coin units at least every minute, price, 30 min lookback | Bybit `tickers.{sym}` WS (OI arrives as deltas) [by-tickws]; Binance `GET /fapi/v1/openInterest` by polling (no OI stream) [bn-rest] | yes | CB fires when coin-unit OI rises ≥1.5% in 30 min while price moves more than 0.5%. That is a "longs/shorts piling" signal, not the classic divergence [cb-det]. |
| 9 | OI sıçraması 24s (OI spike 24h, 1.15) | hourly OI for ≥24h | Bybit `GET /v5/market/open-interest` (history back to listing) [by-oi]; Binance `openInterestHist` (30 days) [bn-oihist] | yes | CB: current OI ÷ mean of hourly OI over 24h ≥1.15, re-arming below 1.09 [cb-det]. Bybit `openInterest` counts both sides and equals 2× `singleOpenInterest` [by-tickers]. |
| 10 | OI sıçraması 30g (OI spike 30d, 4.00) | hourly OI for ≥30 days | Bybit OI history (1h) [by-oi]; Binance daily `metrics` files (5 min OI since 2020-09-01) [bn-metrics] | yes, no warm-up | Binance REST keeps only 30 days [bn-oihist]. Hyperliquid has no OI history [hl-hist]. |
| 11 | Aşırı funding (extreme funding, +0.05% / −0.02%) | current-period funding rate and interval per symbol | Binance `!markPrice@arr@1s`, field `r`, all symbols on one stream [bn-mark] | yes | The thresholds are the fractions 0.0005 and −0.0002. Binance intervals: 466 symbols at 4h, 367 at 8h, 5 at 1h [bn-fundinfo]. Hyperliquid rates are hourly [hl-fund]. Normalize all of them (§5). |
| 12 | Funding değişimi (funding change) | funding samples over time | same | yes | CB's UI says it fires when funding flips sign. Its code fires when the rate changes by ≥0.02 percentage points between 5 min polls, with a 4h cooldown [cb-en][cb-det]. You need to pick one. |
| 13 | Kümülatif funding 24s (cumulative funding 24h) | settled funding history | Binance `GET /fapi/v1/fundingRate` (back to 2019) [bn-fundrate]; Bybit `/v5/market/funding/history` [by-fund] | yes | Sum the settlements that actually happened in 24h; do not assume 3 per day [bn-fundinfo]. Exclude `rateType:"Special"` rows [bn-fundrate]. CB threshold: 0.1% [cb-def]. |
| **Liquidations & whales** |||||
| 14 | Balina likidasyonu (whale liquidation, CB default $1M) | individual liquidation events | Bybit `allLiquidation.{sym}` (every Bybit liquidation, batched every 500 ms) [by-allliq]; also Binance `!forceOrder@arr` [bn-liq] and OKX `liquidation-orders` [okx-liq] | yes | Set thresholds per venue. Bybit notional ≈ v × bankruptcy price. The venues use opposite side conventions [by-allliq][okx-liq]. |
| 15 | Dev likidasyon (giant liquidation, CB default $10M) | same | same | yes | Binance keeps the largest liquidation per symbol per second, so single large ones are very likely captured [bn-liq]. |
| 16 | Likidasyon dengesizliği (liquidation imbalance, 0.8) | all liquidations, long vs short | Bybit `allLiquidation` (complete for Bybit) [by-allliq] | partial | Binance and OKX are samples, so cross-venue totals are lower bounds [bn-liq][okx-liq]. CB: "one-sided ratio (0–1)" [cb-en]. |
| 17 | Likidasyon özeti 1 saat (1h liquidation summary) | same | same | partial | Bucket by event timestamp. OKX delivers entries out of order and up to about 5h late, so dedupe them [okx-liq]. |
| 18 | İzlenen adresler (watched addresses) | positions and fills per address | Hyperliquid `clearinghouseState`, `userFills`, WS `userEvents` [hl-perps][hl-subs] | partial (Hyperliquid only) | Exchange liquidation payloads carry no account field [bn-payload]. The WS allows 10 unique users per IP; beyond that, poll over REST (weight 2 against 1200/min) [hl-rl]. Whales can be found in an undocumented leaderboard file [hl-lb]. |
| **Levels & confluence** |||||
| 19 | nPOC teması (naked POC touch) | volume profile per session (trades or 1m klines) plus touch tracking | data.binance.vision daily `aggTrades` plus live `<sym>@aggTrade` [bn-vision][bn-aggfile]; or 1m klines [tv-vp] | yes | REST aggTrades reaches back only 48h, at 1000 rows and weight 20 per call, so REST backfill is impractical [bn-rest]. Daily files appear the next day [bn-pubdata]. |
| 20 | Kilit seviye teması (key level touch) | 1d/1w/1M klines | Binance klines: UTC-aligned, weeks start Monday [bn-1M] | yes | Hyperliquid 1w/1M candles are epoch-aligned buckets and unusable [hl-api]. OKX needs the `1Dutc/1Wutc/1Mutc` bars [okx]. |
| 21 | Confluence bölgesi teması (confluence zone touch) | all level sources plus clustering | computed locally | yes | Tolerance is the most sensitive parameter [lux-clus]. CB defaults: 5 sources, 0.15% proximity, score 45 [cb-conf]. |
| 22 | Kilit seviyeye ulaşıldı (key level reached, all sources) | same | computed locally | yes | Off by default in CB [cb-def]. Correlated sources can double count (open question). |
| 23 | CRT süpürme (CRT sweep) on 1h/4h/6h/1d/1w/1M | closed klines on all six timeframes | Binance klines (interval list includes 6h, 1w and 1M) [bn-rest-js]; Bybit 360/W/M [by-kline] | yes | Hyperliquid has no 6h interval [hl-info]. CB's mother-candle rule is in §5 [cb-det]. |
| **Timed events & summaries** |||||
| 24 | Seans açılış/kapanış (session open/close) | session calendar | local clock; NY from Binance `GET /fapi/v1/tradingSchedule`, which knows holidays [bn-sched] | yes | You define the Asia and London windows (design choice). |
| 25 | 4S/Günlük/Haftalık/Aylık kapanış (4h/daily/weekly/monthly close) | UTC candle boundaries | clock; Bybit `kline.{interval}.{sym}` sets `confirm=true` on close [by-klinews] | yes | Binance D/W/M candles open at 00:00 UTC, weeks on Monday [bn-1M]. |
| 26 | Makro takvim (macro calendar: FOMC/CPI/NFP/PCE) | release timestamps in ET | Fed [fomc] and BLS [bls-cpi][bls-emp] seeded by hand; BEA JSON fetched automatically [bea-json] | yes (FOMC, CPI and NFP need manual seeding) | The BLS ICS feed returns 403 to scripts [bls-ics]. The Fed publishes no ICS or JSON [fed-feeds]. Skip the `file_last_updated` key in the BEA JSON [bea-json]. |
| 27 | Saatlik özet (hourly summary) | own event store plus a market snapshot | computed locally | yes | 24 messages a day eat into push quotas; ntfy's free tier allows 250/day [ntfy-pub]. |
| 28 | Günlük aralık (daily range) | 1d kline | Binance klines | yes | — |
| 29 | Haftalık özet (weekly summary) | own database | computed locally | yes | — |
| **Cross-asset & composite** |||||
| 30 | Kripto / geleneksel ayrışması (crypto/TradFi divergence) | 1m BTC/ETH plus SPY/QQQ or index data during NYSE hours | Hyperliquid `xyz:SP500` / `xyz:XYZ100`, whose oracle is the spot index during the cash session [xyz][hl-api]; Binance SPYUSDT/QQQUSDT plus `tradingSchedule` [bn-spy][bn-sched] | yes, only during the NYSE session | Off-hours prices come from the perps themselves, not from the real market [xyz][ct-bn]. There is no free live DXY; xyz:DXY is delisted [hl-api]. CB: 5 min change ≥0.8% in crypto and ≥0.5% in TradFi, opposite signs, NYSE regular hours only [cb-det]. |
| 31 | Teslimiyet (capitulation) | liquidations, OI drop, basis | Bybit liquidations and OI; basis from Bybit `basis/basisRate` [by-tickers] or Binance mark vs index [bn-mark] | partial | CB computes this on its server, so the logic is not visible [cb-det]. We set our own thresholds (§5). |
| 32 | Squeeze yakıtı (squeeze fuel) | OI building while price is flat, one-sided funding, a liquidity pocket on the opposite side | OI and funding as above | partial | The "liquidity pocket" needs a liquidation-level estimate, and liquidation heatmaps are paid (Coinglass Professional) [cg-start]. Use a proxy (§5). |
| 33 | Kırılım kabulü (breakout acceptance) | value area, taker-buy volume, OI | Binance klines (include taker-buy base and quote volume) [bn-rest] plus OI | partial | No source defines the retest rule [lux-va], so you must decide it. CB computes this server-side [cb-det]. |

---

## 2. Recommended data sources for v1

**Core sources (free, no key).**
- **Binance USDⓈ-M: levels, candles, volume, funding and the TradFi session schedule.**
  - Klines go back to listing, at up to 1500 rows per request [bn-rest].
  - Daily, weekly and monthly candles are UTC-aligned, weeks start Monday [bn-1M], and all six CRT timeframes are available [bn-rest-js].
  - One stream carries funding for every symbol [bn-mark].
  - data.binance.vision provides aggTrades and metrics files for backfill [bn-vision].
  - Market streams must use the `/market` path [bn-ws].
  - Reachability from your location or host has not been checked.
- **Bybit v5: main liquidation source, plus OI history, live OI and funding, and funding history.**
  - `allLiquidation` is not sampled [by-allliq].
  - OI history goes back to listing [by-oi].
  - The tickers WS pushes every 100 ms [by-tickws].
  - If Binance is blocked, Bybit klines can replace it: they are UTC-aligned with Monday weeks [by-kline-live].
- **Hyperliquid: watched addresses, TradFi reference prices (`xyz:` dex), cross-venue predicted funding, and backstop liquidations.**
  - `predictedFundings` returns predicted rates for Hyperliquid, Binance and Bybit, each with its own interval [hl-perps].
  - Backstop liquidations show up in the fills of four HLP Liquidator vaults: 0x2e3d…dd14, 0xb0a5…9540, 0x5e17…cb70 and 0x2ed5…8308 [hl-api].
- **OKX (optional): a second liquidation sample and a cross-check.**
  - Use only the `*utc` bars and port 443.
  - `openapi.okx.com` is the recommended REST domain [okx][okx-log].
- **Macro calendar.**
  - Seed FOMC, CPI and NFP by hand once a year [fomc][bls-cpi][bls-emp].
  - Fetch PCE automatically from the BEA JSON [bea-json].
  - Optional: the Forex Factory weekly JSON adds forecast and previous values, but it covers the current week only [ff]. Its rate limits and redistribution ban are (unverified) [ff-forum][ff-notices].

**Free, but a key is required (optional).**
- **Coinalyze.** Allows 40 calls/min. It has per-exchange OI, funding and interval liquidation totals, but no individual liquidation orders. Intraday history is kept for only 1500–2000 points [coinalyze]. It is redundant if we read the venues directly.
- **Finnhub.** A WebSocket of US stock trades, one connection per key [finnhub].

**Rejected.**
- Yahoo: returned 429 on the first request and is for personal use only [yahoo].
- Stooq: now needs a key and showed a bot check [stooq].
- Alpha Vantage: 25 requests/day [av].
- Twelve Data: the free Basic plan is for non-display, non-production use, and even the paid Grow plan forbids programmatic processing [td].

**Would need paid services.**
- Cross-exchange individual liquidation orders: Coinglass Standard, $299/mo billed annually or $379 monthly [cg-plans]. It keeps only the last 7 days [cg-liqorder]. Liquidation heatmaps start at the Professional plan [cg-start].
- Coinglass Hyperliquid whale alerts: Startup plan or above [cg-hlwhale].
- Velo: $199/mo [velo].
- Hyperliquid S3 history: requester pays, AWS credentials needed [hl-hist].
- Hosting and push extras: see §4.

---

## 3. Hard limits and risks that shape the architecture

**History depth**

| Data | Binance | Bybit | OKX | Hyperliquid |
|---|---|---|---|---|
| Klines | back to listing, 1500 per request [bn-rest] | 1000 per request [by-kline] | `candles`: latest 1440 only; `history-candles`: years [okx] | most recent 5000 per interval: 1m ≈3.5 days, 15m ≈52 days, 1h ≈7 months [hl-api] |
| OI history | REST: 30 days [bn-oihist]; `metrics` files: 5 min since 2020-09 [bn-metrics] | back to listing [by-oi] | latest 1440 entries (1H ≈ 60 days) [okx] | none; must self-record [hl-hist] |
| Funding history | since 2019 [bn-fundrate] | years [by-fund] | about 3 months [okx] | hourly since 2023-05, 500 per page [hl-info] |
| Trades | REST: 48h [bn-rest]; daily files next day, BTC about 19–26 MB/day [bn-aggfile] | not researched | not researched | `recentTrades` returns 10 [hl-subs] |
| Liquidation history | none: no public REST and no dataset [bn-llms][bn-vision] | live only | REST endpoint delisted from the docs [okx-log] | no public feed [hl-subs] |

**Liquidation feeds**
- **Binance.** Only the largest liquidation per symbol per 1000 ms is pushed, so totals are lower bounds [bn-liq]. All-market arrays mix COIN-M; filter on `st==1` [bn-cmum].
- **Bybit.**
  - Topics are per symbol, so you subscribe to every symbol.
  - The docs cap the `args` array at 21,000 characters per public connection. The 910 liquidation topics alone take 20,986 characters, so put tickers and klines on separate connections [by-connect].
- **OKX.**
  - The docs say the feed "doesn't represent the total number of liquidations" and is not in chronological order [okx-liq].
  - `sz` is in contracts. Linear notional ≈ sz × ctVal × bkPx; inverse notional = sz × ctVal in USD.
  - `bkPx` is the "liquidation mark price", not the bankruptcy price [okx].
- **Hyperliquid.**
  - There is no public market-wide feed. Only backstop liquidations are visible, through the liquidator vaults; book liquidations are not [hl-subs][hl-api].
  - Full coverage would mean running a node or paying for S3 [hl-hist].
- **Gaps.** Liquidations missed during a reconnect cannot be backfilled. Log every gap.

**Rate limits**
- **Binance.**
  - 2400 weight/min per IP, now shared between USDⓈ-M and COIN-M [bn-geninfo][bn-cmum].
  - After a 429, continuing leads to 418 bans lasting from 2 minutes to 3 days [bn-geninfo].
  - Kline weight is 1, 2, 5 or 10 depending on the limit [bn-rest].
  - OI-history and ratio endpoints allow 1000 requests per 5 min [bn-rest-js].
- **Bybit.** 600 requests per 5 s per IP. A "403, access too frequent" means waiting at least 10 minutes. At most 500 WS connections per 5 minutes per domain [by-rl].
- **OKX.** 3 connection requests per second per IP, and 480 subscribe operations per hour per connection [okx].
- **Hyperliquid.** 1200 weight/min per IP. WS limits: ≤10 connections, 1000 subscriptions, 10 unique users, 2000 messages sent per minute [hl-rl].

**WebSocket rules**
- **Binance.**
  - The legacy `/ws` URL still connects but serves only /public streams (0 markPrice messages in tests) [bn-ws].
  - Connections last 24h. The server pings every 3 minutes and disconnects if no pong arrives within 10 minutes.
  - At most 10 incoming messages per second and 1024 streams per connection [bn-connect].
  - TradFi markPrice arrives in a separate message [bn-ws-js].
- **Bybit.** Send `{"op":"ping"}` every 20 s. The docs ask for region-specific hostnames for some registration countries [by-connect].
- **OKX.** The server drops a connection idle for more than 30 s; send `ping`. Candles live on `/ws/v5/business`, so you need two connections [okx].
- **Hyperliquid.**
  - The server closes a connection 60 s after the last client message, and may disconnect without notice [hl-hb].
  - l2Book and allMids were measured at about 12 s per push. Use bbo, l2, pac or activeAssetCtx instead.
  - pac and fastAssetCtxs payloads are raw DEFLATE [hl-subs].
- **All venues.** Build reconnect logic plus REST backfill for candles.

**Store these ourselves from day one**
1. Raw and normalized liquidations from every venue.
2. OI and funding snapshots, about one per minute per symbol. Hyperliquid OI cannot be recovered later. Binance does not archive the predicted rate: `lastFundingRate` behaves like the current-period estimate (inference) [bn-premium].
3. Live aggTrades for watched symbols, or rely on the next-day files.
4. Computed session profiles, nPOCs with touched status, and the level snapshot each signal used.
5. Signals, every outcome state change, the parameter version, and the "took it" flag.
6. A gap log.
7. Snapshots of watched Hyperliquid addresses.

**Unit and convention traps**
- **Funding.** Rates are fractions and intervals differ per symbol. `fundingInfo` lists only symbols whose settings were adjusted, so derive intervals from funding history or from changes in the markPrice `T` field [bn-fundinfo].
- **Binance TradFi perps.** US equity perps settle every 8h with a ±2% cap; commodity perps every 4h with ±0.5% [bn-fundinfo].
- **Hyperliquid funding is hourly** [hl-fund].
- **OI sidedness.** Bybit `openInterest` counts both sides [by-tickers]. Whether OKX `oi` is one-sided is unverified [okx].
- **OI in dollars rises with price**, so compare OI in coin units [lux-oi].
- **Candle alignment.**
  - OKX bars default to UTC+8 [okx].
  - Hyperliquid 1w/1M candles are epoch buckets, and there is no 6h interval [hl-api].
  - Hyperliquid daily candles before 2023-02-26 have zero volume; filter on `n>0` [hl-api].
- **Hyperliquid `liquidationPx`.** A null value does not mean the position is safe [hl-perps].
- **Binance `fundingTime`** can be 1 ms off [bn-fundrate].

**Other risks**
- Binance labels the top-trader long/short endpoints MARKET_DATA, which the docs say requires a key, yet they answer without one today [bn-geninfo][bn-toplsr].
- Geo-blocking from the user's hosting location has not been checked for any venue.
- A home Windows PC restarts after updates (§4).

**Deprecated or changed: avoid**
- **Binance.** Unrouted WS URLs for market streams [bn-ws]. Public `allForceOrders`, discontinued in 2021 [bn-chlog]. `historicalTrades` now needs a key and costs weight 200 (unverified) [bn-chlog].
- **Bybit.** `liquidation.{sym}`, offline since 2025-09-11 [by-ann].
- **OKX.** Port 8443 still connected on 2026-12-03 but sends notice 64010 announcing its retirement. The REST liquidation-orders endpoint was delisted from the docs [okx-log].
- **Hyperliquid.** Replace `allMids` with `fastAssetCtxs` and `allDexsAssetCtxs` with `pac`. `webData2` is now rejected; use `webData3` [hl-subs].
- **Telegram.** The "Markdown" parse mode is legacy [tg-api].
- **Lightweight Charts.** The v4 API is gone in v5 [lwc-mig].
- **Coinglass.** Use V4 only.

---

## 4. Notifications, hosting and charting

**Notification facts**
- **Telegram.**
  - Bot API 10.5 (2026-11-22). A new `callback_query_mode` can deliver `inline_message_id` instead of `message`, so handle both [tg-api].
  - Long polling with `getUpdates` works outbound-only, so no public URL is needed. Updates are kept for at most 24h [tg-api].
  - `callback_data` is limited to 1–64 bytes.
  - The bot must call `answerCallbackQuery` after every button press, then use `editMessageReplyMarkup` / `editMessageText` to update the message.
  - Buttons accept `style` values success, danger and primary.
  - `disable_notification` sends a message without sound.
  - Messages are 1–4096 characters [tg-api].
  - Use the HTML parse mode, where only `< > &` need escaping. MarkdownV2 requires escaping `. - + = | !`, which appear in almost every price [tg-api].
  - Pacing: the FAQ advises about one message per second per chat; going over eventually brings 429s. Honour `retry_after` [tg-faq][tg-api].
  - A bot cannot start a conversation; the user must message it first [tg-bots].
- **ntfy.**
  - Free tier, no sign-up: 250 messages/day, up to 3 action buttons, 4096-byte messages [ntfy-pub][ntfy-tiers].
  - The Supporter tier allows 2,500/day at $5–6/mo [ntfy-tiers].
- **Pushover.** $4.99 one-time per platform, 10,000 messages/month, and an emergency priority that retries until acknowledged [pushover][pushover-api].
- **Discord.** A plain (non-application-owned) webhook cannot send buttons [discord].
- **iOS Web Push.**
  - Works from iOS 16.4 for Home Screen web apps [webkit-164]. Since iOS 26, a manifest is no longer required [webkit-26].
  - Silent pushes are not allowed (Safari revokes permission), and the payload limit is 4 KB [apple-push].
  - Needs an HTTPS origin [mdn-sw].
  - Declarative Web Push on iOS 18.4 is a newer option (unverified) [webkit-decl].

**Recommended default (needs your sign-off).** A Telegram bot in a private chat, with:
- long polling and HTML formatting
- buttons `Took it` / `Skip` / `Mute 1h` carrying a compact ID (`t:<id>`)
- a send queue at ≤1 message/s that honours `retry_after`
- timed events that coincide merged into one message
- low-priority alerts sent with `disable_notification`

Add a free ntfy topic as a backup channel for heartbeat and "watcher down" alerts only.
- Alternatives: Pushover if you want emergency-priority alarms; a PWA if you want everything in one app, but it needs HTTPS.

**Hosting facts**

| Option | Cost | Fit |
|---|---|---|
| Home Windows PC | $0 | Windows restarts after updates outside active hours, and forces a restart once an update deadline passes [win-restart]. Needs auto-start plus backfill. |
| Fly.io shared-cpu-1x | 256 MB $2.19/mo, 512 MB $3.69/mo; $5/mo of usage once a card is added [fly] | Always on; fits inside the credit. |
| Hetzner CPX02 | €5.49/mo at HEL1, excl. VAT, IPv4 included [hetzner-rp] | Flat price cap. The Cost-Optimized line was listed unavailable [hetzner-co]. |
| Oracle Always Free | $0 (A1: 2 OCPU, 12 GB) [oracle] | Oracle can reclaim instances whose 95th-percentile CPU, network and memory all stay under 20% over 7 days [oracle]. A light watcher could meet that. |
| Railway Free | $0 with $5 credit; 0.5 GB per service [railway] | A held-open WebSocket keeps the service awake [railway]. RAM is billed on actual use at $10/GB-month [railway-plans]. |
| Render Free | $0 | Unsuitable: it spins down after 15 min without inbound traffic, and free Postgres expires after 30 days [render-free]. There is no free worker [render-pricing]. |

**Recommendation (needs your sign-off).** Develop on the home PC. Run 24/7 on Hetzner CPX02: always on, flat price, 1 GB RAM. If near-zero cost matters more, use Fly.io with 512 MB. Before committing, check that Binance and Bybit are reachable from the chosen region.

To open the UI from the phone:
- Tailscale Personal is free for private access [tailscale]; whether its public Funnel feature is included is unverified.
- Cloudflare Tunnel connects outbound only [cf-tunnel]; its free-tier status is unverified.

**Charting: TradingView Lightweight Charts 5.3.0 (Apache-2.0)** [lwc-npm]
- **Attribution.** Show the NOTICE text and a link to tradingview.com on a page users can see. `attributionLogo`, on by default, satisfies the link requirement [lwc-gh][lwc-layout].
- **v5 API.** Use `chart.addSeries(CandlestickSeries, …)`, `createSeriesMarkers(series, …)` and `createTextWatermark` [lwc-mig].
- **Levels.** `series.createPriceLine({price, title})` draws and labels them [lwc-series][lwc-pl].
- **Hit testing.** 5.3 adds `hitTestTolerance` (default 7 px). Lower it when levels sit close together [lwc-530].
- **Entry/SL/TP markers.** Use `SeriesMarkerPrice` with `atPriceTop/Bottom/Middle` and a required `price`. A bar marker's `price` does not set its Y position [lwc-mk].
- **Business-day strings** must be zero-padded `YYYY-MM-DD` [lwc-530].
- **Plugins.** The official `session-highlighting` plugin can shade Asia/London/NY, and `vertical-line` can mark macro events and candle closes [lwc-plugins].
- **Confluence zones.** No packaged rectangle plugin exists. Options: adapt the repo's `rectangle-drawing-tool` or `bands-indicator` example, use `hlc-area-series` with constant values, or draw two price lines [lwc-plugins].

---

## 5. Method definitions to implement

**5.0 Conventions**
- **Time.** All times UTC. Days start 00:00 UTC, weeks Monday 00:00 UTC, months on the 1st, matching Binance and Bybit candles [bn-1M][by-kline-live]. Confirm the week start.
- **Closed candles.** Signal decisions use closed candles only [mql5]. Intrabar events (touches, flash crashes, liquidations) are notifications, not signal triggers (design choice).
- **OI units.** OI_coin = OI_usd / price, as CB does [cb-det], or a venue field already in base units. Bybit linear OI is in base coin; use `singleOpenInterest` [by-oi][by-tickers].
- **Funding.** Normalize to an 8h equivalent: `r8 = r × 8 / intervalHours` (design choice; the 8h basis of your thresholds is unconfirmed). On Hyperliquid this is hourly × 8, or equivalently thresholds ÷ 8 = +0.00625% / −0.0025% per hour [hl-fund].

**5.1 Key levels**
- PDH/PDL, PWH/PWL and PMH/PML are the high and low of the previous closed 1d, 1w and 1M candle. Day, week and month opens are the open of the current candle [bn-1M].
- CB also defaults to the yearly open, previous week and month opens, and the Monday high/low [cb-kl].
- **Range high/low** has no source definition. Options: the high/low of the last N closed bars (CB uses 6×1h) [cb-det], or the Monday range. Your choice.
- **Touch:** Low ≤ L ≤ High on the live candle [lux-npoc]. **"Reached":** price within ±0.15%, CB's default proximity [cb-conf].

**5.2 VWAP**
- TP = (H+L+C)/3. VWAP = Σ(TP·V) / ΣV, reset at the anchor (day, week or month). Bands are standard deviations since the anchor [tv-vwap].
- Bands start tight after a reset and widen through the session [lux-vwap]. Discounting early-session band touches is our inference.
- **VWAP cross:** N=3 consecutive closes on the other side. This reads CB's "required opposite bars" hint; CB's actual logic runs server-side (inference) [cb-en].

**5.3 Volume profile, POC, value area, nPOC**
1. Choose a row size per symbol (design choice).
2. Fill the rows:
   - From aggTrades: exact price × quantity [bn-aggfile].
   - From 1m klines: TradingView builds daily sessions this way [tv-vp]. How to spread volume inside a bar is unspecified; using hlc3, or spreading evenly over H–L, is our inference. Validate against aggTrades on a sample day.
3. POC = the row with the most volume.
4. Value area = 70% of volume, expanded from the POC by comparing the two rows above with the two rows below and adding the larger pair [lux-va].
5. nPOC = a completed day/week/month session's POC that has not been touched since. It is touched once a later bar has Low ≤ POC ≤ High, which fires "nPOC teması" once and retires it. Levels never expire, but their relevance decays [lux-npoc]. Filtering by age or distance is a design choice.

**5.4 Confluence zones**
- Tag every level with its source family.
- Sort by price. Greedily merge neighbours while the gap ≤ tol, with tol = max(0.15% × price, k × ATR14). CB uses 0.15% [cb-conf], and an ATR-based tolerance is recommended [lux-clus]; combining them is a design choice.
- Score = number of distinct source families. Weighting by timeframe and de-duplicating correlated sources (daily VWAP vs weekly/monthly VWAP, nPOC vs higher-timeframe profile) are design choices.
- CB alerts at ≥5 sources and a score ≥45/100 [cb-conf], and draws only the top 5 zones [cb-home].

**5.5 Signal triggers**
- **(a) Reaction (CRT sweep, and its generalization to any level)**
  - **Mother candle.** Walk forward through the candles and replace the mother whenever a candle's high ≥ mother.high or low ≤ mother.low. Inside bars therefore never replace it [cb-det].
  - **Sweep.** The newest closed candle's high ≥ mother.high and its close lies within [mother.low, mother.high] → bearish. Mirror it for the low → bullish [cb-det][lux-crt].
  - **Level filter** (design choice, matching your level-centred spec). Require the swept extreme to sit within tol of a key level or confluence zone. A CRT "in open space" is weak [lux-crt].
  - **Entry** (design choice): the close of the sweep candle, or confirmation on a lower timeframe. Practitioners enter on 15m–1h against a daily range [lux-crt].
  - **SL:** beyond the sweep candle's extreme [lux-crt], plus a buffer of b × ATR14 (design choice; b is your decision).
  - **TP1** = the mother candle's 50% level. **TP2** = its opposite extreme [lux-crt].
  - **Invalidation:** a close beyond the swept extreme counts as acceptance and voids the CRT in that direction [lux-crt].
  - **Plain level reaction:** the same rules with the level in place of the mother's extreme. TP1 and TP2 are the next levels or zones (design choice).
- **(b) Breakout acceptance**
  - **Break:** a candle closes beyond the level by a buffer (CB uses 0.1%) [cb-det].
  - **Acceptance:** no source defines it [lux-va], so it is your choice. One option: N more closes beyond the level, then a retest within X bars that touches the level ± tol and closes on the breakout side.
  - **Confirmation** follows CB's description, "held · aggressive buying · fresh OI" [cb-en]: the taker-buy share of volume, from the kline taker fields [bn-rest], and OI_coin rising over the window.
  - **SL:** on the other side of the level by b × ATR. **TP1/TP2:** the next two levels or zones (design choice).
- **(c) Confidence score (design choice)**
  - Start with base points for the trigger type and the zone's source count.
  - Add points for aligned supporting events within the last W minutes: OI piling or a spike, extreme funding against the crowd, liquidations on the swept side, a volume spike.
  - Subtract points within ±30 min of a macro release.
  - Store each component separately so its weight can be calibrated from outcomes later.

**5.6 Supporting-event formulas (CB values unless marked)**
- **Flash crash:** |Δp| ≥ 3% against the oldest sample in a rolling 60 s window, 10 min cooldown per symbol and direction [cb-det].
- **Range break:** close > max(H of the prior N bars)×(1+0.1%), or < min(L)×(1−0.1%), with N=6 on 1h [cb-det].
- **RSI(14):** fires on a cross of 80 or 20 [cb-det].
- **Volume spike:** V ≥ 3× the 20-bar average. **Volume compression:** V ≤ 0.5× the 20-bar average [cb-en].
- **ATR expansion:** ATR14 now ÷ ATR14 12h ago ≥ 1.5 [cb-en]. Using 1h bars is a design choice.
- **OI spike:** OI_coin now ÷ mean(hourly OI_coin over 24h) ≥ 1.15, or ÷ mean over 30 days ≥ 4.00. Re-arm once the ratio falls below 1 + (k−1)×0.6. CB needs ≥18 and ≥500 hourly samples respectively, and pools ≥3 venues [cb-det].
- **OI/price divergence:**
  - CB version: ΔOI_coin over 30 min ≥ 1.5% while |Δp| > 0.5%. Price down means "shorts piling", price up "longs piling". Polled every 60 s, 30 min cooldown [cb-det].
  - Classic quadrants: price↑ OI↑ = new longs; price↑ OI↓ = short covering; price↓ OI↑ = new shorts; price↓ OI↓ = long liquidation [lux-oi].
- **Funding extreme:** r8 ≥ 0.0005 or ≤ −0.0002.
- **Funding change:** |Δr| ≥ 0.0002 between 5 min polls, 4h cooldown, or a sign flip; your choice [cb-det][cb-en].
- **Cumulative funding:** Σ of settled rates with fundingTime in the last 24h, excluding Special rows, firing at |Σ| ≥ 0.1%. It fires once per new settlement [cb-det][bn-fundrate].
- **Liquidation normalization.** Store each event as {venue, symbol, ts, liquidatedSide, qtyBase, price, notionalUsd}.
  - Bybit `S=Buy` means a long was liquidated [by-allliq].
  - On OKX, `posSide=long` or `side=sell` means a long was liquidated. Reading `side` this way in net mode is our inference [okx-liq].
- **Whale / giant liquidation:** a single event with notional ≥ $1M / ≥ $10M [cb-def].
- **Liquidation imbalance:** max(L,S) / (L+S) ≥ 0.8 over the window [cb-en].
- **Crypto/TradFi divergence:**
  - 5 min Δ of BTC/ETH ≥ 0.8% and 5 min Δ of SPY/QQQ ≥ 0.5%, opposite signs.
  - Only during NYSE regular hours, 09:30–16:00 ET (13:00 on half days, holidays excluded).
  - Evaluated every 30 s with a 5 min cooldown [cb-det]. Gate the hours with the `tradingSchedule` REGULAR session [bn-sched].
- **Capitulation (design choice).** Within a window W, all of:
  - long-liquidation notional ≥ X
  - OI_coin drop ≥ y%
  - premium/basis negative (mark < index)
  - optionally, funding reset below zero
  - Reference profile, Glassnode, October 2025: a futures OI contraction (>$10B for BTC, $19B market-wide), funding at FTX-2022 levels, a surge in spot volume, and a collapse in leverage [gn-w41]. A "vertical OI drop paired with a long wick is a forced-liquidation flush" [lux-oi].
- **Squeeze fuel (design choice).**
  - OI_coin up ≥ a% while |Δp| ≤ b% over W, with r8 one-sided for ≥ n intervals. LuxAlgo: crowding "reads best when both align: heavy OI plus persistently one-sided funding" [lux-oi].
  - Proxy for the opposite-side liquidity pocket: the nearest untouched key level or nPOC.

**5.7 Outcome tracking (signal history)**
- **Store per signal:** id, created_ts, symbol, source venue, trigger type, timeframe, direction, entry, SL, TP1, TP2, the level/zone IDs and a snapshot of them, the confidence components, the parameter version, and the user's "took it" / "skip" flag.
- **States** (design choice): pending → entered or expired-unfilled → TP1 → TP2 / SL / timeout, each with a timestamp.
- **Rules [mql5].**
  - Resolve on closed candles only.
  - A bar that touches both TP and SL is **undecided** and is never counted as a win.
  - Timeouts (L bars) are left out of the hit rate.
  - Fix parameters before looking at results.
  - Judge a trigger only after ≥100 decided signals.
  - Compare against random candles drawn 5–200 bars earlier in the same direction, using a two-proportion test.
- **Our additions (inference):**
  - Scan 1m bars, and settle undecided bars with that day's aggTrades file, which gives exact ordering.
  - Record MFE and MAE in R.
  - Never mix parameter versions in one statistic.
- **Report:** % of entries reached, % TP1/TP2/SL, and average duration (Cornix-style) [cornix], split by trigger, timeframe, level type and taken vs all.

---

## 6. Prior art and feature ideas

**What similar tools do**
- **Chart Beyond, the "Edge Feed" panel your list is based on.**
  - It has 33 detectors. Pair cap: 10. Defaults: BTCUSDT and ETHUSDT perps [cb-def].
  - Simple detectors run in the browser. Composite, whale-liquidation, volume, VWAP and ATR detectors run on its server and arrive on an `edge_feed` topic [cb-det].
  - **Confluence Tracker:** 11 primary and 12 extra level sources, 5 must agree, 0.15% proximity, score 45, top 5 zones drawn [cb-conf][cb-home].
  - **Pooled data:** nPOC and VWAP use volume from up to 9 exchanges, and OI is pooled across 13 venues [cb-home].
  - **Alert-fatigue controls:** a confluence-only toggle, "{count} events merged", a repeat marker, cooldowns, one chime for rows that arrive together, presets, per-group switches, and feed sorting by group or by time [cb-en].
  - It admits that its liquidation feeds are samples [cb-en].
  - It describes itself as analysis software that "does not tell you what to buy or sell". It generates no TP/SL signals of its own.
  - Its outcome tracking covers user-drawn plans: a Strategy Tester, alarms on the user's own entry/target/stop, a daily-vote hit rate, and "Similar moments" [cb-home][cb-en].
  - Alert channels: Mobile, Desktop, Telegram, Discord and Webhook [cb-home].
- **Hyblock:** lists "Alerts" and a "Backtesting Lab" (unverified) [hyblock].
- **CoinGlass:** paid API. Its Hyperliquid whale alert covers positions over $1M and needs the Startup plan or above [cg-hlwhale].
- **Coinalyze:** alert features are documented only by third parties (unverified).
- **Cornix:** backtest statistics such as Entries %, TP % and average duration [cornix].
- **MQL5 article:** a random-candle baseline method [mql5].

**Where we differ.** We generate level-centred signals with entry, SL and TP, resolve every outcome automatically, and keep a searchable history. That is exactly the "record signals plus history list" you asked for.

**Feature ideas**
1. **Signal journal and history list (v1).**
   - Every signal is stored with its level snapshot, confidence breakdown and outcome state.
   - "Took it / Skip" buttons in Telegram, with callback IDs ≤64 bytes [tg-api].
   - Filters by symbol, trigger, timeframe and level type.
   - Hit rate per trigger, and taken vs all.
2. **Signal replay chart (v1).**
   - Clicking a signal opens its candles with level price lines and entry/SL/TP markers at exact prices [lwc-mk][lwc-series].
   - Supporting events appear as vertical lines [lwc-plugins].
3. **Alert tiers and batching (v1).**
   - Critical alerts play a sound. Normal alerts are sent silently with `disable_notification` [tg-api]. Info events appear only in the UI feed.
   - Coinciding timed events merge into one message to respect the ~1 msg/s limit [tg-faq].
   - Cooldowns, a repeat marker and a confluence-only mode, matching CB [cb-en].
4. **Data-health monitor (v1).**
   - A heartbeat per stream, and a gap log shown on summaries and on any signal that a gap affects. Liquidation gaps cannot be recovered [bn-vision].
   - A "watcher down" alert through the ntfy backup channel.
5. **Macro-event guard (v1, design choice).** Flag or hold new signals within ±N min of FOMC, CPI, NFP or PCE, using the seeded calendar. FOMC statements come out at 2:00 pm ET, with the press conference at 2:30 [fed-dec].
6. **Edge-vs-random report (later).** Per-trigger hit rate against a random-candle baseline with a significance test. Shown only after ≥100 decided signals, with parameter versioning [mql5].

---

## 7. Open questions for you

**Architecture: needs your sign-off (my recommendation in bold)**
1. **Hosting.** Home PC, Fly.io (512 MB), **Hetzner CPX02**, or Oracle Always Free (risk of idle reclamation)?
2. **Notification channel.** **Telegram plus an ntfy backup**, Pushover, or a PWA? Which phone OS do you use, and which version?
3. **Data venues.** **Binance for candles and funding, Bybit for liquidations and OI, Hyperliquid for addresses and TradFi**, with OKX optional? Is Binance reachable from your location and your host?
4. **Stack.** Language, storage and UI framework were not researched. They need their own options list before we build.

**Scope**
5. Which exchange do you trade on? Which symbols, and how many? CB caps the list at 10.
6. Is it acceptable that watched addresses work on Hyperliquid only? Which addresses, and how many? More than 10 pushes us into REST polling.
7. For TradFi divergence: only during NYSE hours, or weekends too? Is EUR/USD an acceptable stand-in for DXY?
8. Liquidation totals and imbalance: treat Bybit as a representative sample, or add Bybit, Binance and OKX together (a lower bound)? Should whale and giant thresholds be set per venue?

**Alert semantics**
9. Are your funding thresholds 8h-equivalent?
10. Funding change: sign flip, or a change of ≥0.02 percentage points?
11. OI spike: ratio to the mean (CB's code; fits your 1.15 / 4.00), or % change over 5 min (CB's hint)?
12. OI/price divergence: CB's "piling" signal, or the classic version?
13. Should weeks start Monday 00:00 UTC? What are the Asia and London session hours, and should they follow DST?
14. How should range high/low be defined?
15. Confluence: should correlated sources be de-duplicated?

**Signal rules**
16. Entry: at the close of the trigger candle, a limit order at the level, or confirmation on a lower timeframe?
17. The retest rule for breakout acceptance: how many closes beyond the level, what retest tolerance, and within how many bars?
18. SL: how large an ATR buffer? Move SL to breakeven after TP1? After how many bars should an unfilled or open signal expire?
19. Which timeframes may generate signals, and which only send info alerts?

---

### Sources
Note: the Chart Beyond `cb-*` bundles are content-hashed build files retrieved 2026-12-03. Their names will change with the next deploy.

[bn-ws]: https://developers.binance.com/en/docs/products/derivatives-trading-usds-futures/websocket-market-streams/Important-WebSocket-Change-Notice.md
[bn-connect]: https://developers.binance.com/en/docs/products/derivatives-trading-usds-futures/websocket-market-streams/Connect.md
[bn-liq]: https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/ws-streams/market
[bn-payload]: wss://fstream.binance.com/market/ws/!forceOrder@arr
[bn-chlog]: https://developers.binance.com/en/docs/products/derivatives-trading-usds-futures/change-log.md
[bn-ws-js]: https://raw.githubusercontent.com/binance/binance-connector-js/master/clients/derivatives-trading-usds-futures/src/websocket-streams/modules/market-api.ts
[bn-rest]: https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/market-data
[bn-rest-js]: https://raw.githubusercontent.com/binance/binance-connector-js/master/clients/derivatives-trading-usds-futures/src/rest-api/modules/market-data-api.ts
[bn-llms]: https://developers.binance.com/en/docs/llms.txt
[bn-vision]: https://s3-ap-northeast-1.amazonaws.com/data.binance.vision?delimiter=/&prefix=data/futures/um/daily/
[bn-aggfile]: https://data.binance.vision/data/futures/um/daily/aggTrades/BTCUSDT/BTCUSDT-aggTrades-2026-12-01.zip
[bn-metrics]: https://data.binance.vision/data/futures/um/daily/metrics/BTCUSDT/BTCUSDT-metrics-2026-12-01.zip
[bn-pubdata]: https://raw.githubusercontent.com/binance/binance-public-data/master/README.md
[bn-oihist]: https://fapi.binance.com/futures/data/openInterestHist?symbol=BTCUSDT&period=1d&limit=500
[bn-fundrate]: https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT
[bn-fundinfo]: https://fapi.binance.com/fapi/v1/fundingInfo
[bn-premium]: https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT
[bn-mark]: https://raw.githubusercontent.com/binance/binance-connector-js/master/clients/derivatives-trading-usds-futures/src/websocket-streams/types/mark-price-stream-response.ts
[bn-geninfo]: https://developers.binance.com/en/docs/products/derivatives-trading-usds-futures/general-info.md
[bn-toplsr]: https://fapi.binance.com/futures/data/topLongShortAccountRatio?symbol=BTCUSDT&period=5m&limit=1
[bn-sched]: https://fapi.binance.com/fapi/v1/tradingSchedule
[bn-cmum]: https://developers.binance.com/en/docs/products/derivatives-trading-coin-futures/Important-CM-UM-Integration-Notice.md
[bn-1M]: https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1M&startTime=0&limit=2
[bn-spy]: https://fapi.binance.com/fapi/v1/klines?symbol=SPYUSDT&interval=1d&limit=10
[ct-bn]: https://cointelegraph.com/news/binance-changes-off-hours-pricing-method-commodity-perpetual-futures
[by-allliq]: https://bybit-exchange.github.io/docs/v5/websocket/public/all-liquidation
[by-chlog]: https://bybit-exchange.github.io/docs/changelog/v5
[by-ann]: https://t.me/Bybit_API_Announcements/344
[by-connect]: https://bybit-exchange.github.io/docs/v5/ws/connect
[by-kline]: https://bybit-exchange.github.io/docs/v5/market/kline
[by-kline-live]: https://api.bybit.com/v5/market/kline?category=linear&symbol=BTCUSDT&interval=W&limit=3
[by-klinews]: https://bybit-exchange.github.io/docs/v5/websocket/public/kline
[by-oi]: https://bybit-exchange.github.io/docs/v5/market/open-interest
[by-tickers]: https://bybit-exchange.github.io/docs/v5/market/tickers
[by-tickws]: https://bybit-exchange.github.io/docs/v5/websocket/public/ticker
[by-fund]: https://bybit-exchange.github.io/docs/v5/market/history-fund-rate
[by-rl]: https://bybit-exchange.github.io/docs/v5/rate-limit
[okx]: https://www.okx.com/docs-v5/en/
[okx-liq]: https://www.okx.com/docs-v5/en/#public-data-websocket-liquidation-orders-channel
[okx-log]: https://www.okx.com/docs-v5/log_en
[hl-info]: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint.md
[hl-perps]: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint/perpetuals.md
[hl-api]: https://api.hyperliquid.xyz/info
[hl-hist]: https://hyperliquid.gitbook.io/hyperliquid-docs/historical-data.md
[hl-fund]: https://hyperliquid.gitbook.io/hyperliquid-docs/trading/funding.md
[hl-subs]: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/websocket/subscriptions.md
[hl-rl]: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits.md
[hl-hb]: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/websocket/timeouts-and-heartbeats.md
[hl-lb]: https://stats-data.hyperliquid.xyz/Mainnet/leaderboard
[xyz]: https://docs.trade.xyz/llms-full.txt
[fomc]: https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm
[fed-dec]: https://www.federalreserve.gov/newsevents/2026-december.htm
[fed-feeds]: https://www.federalreserve.gov/feeds/feeds.htm
[bls-ics]: https://www.bls.gov/schedule/news_release/bls.ics
[bls-cpi]: https://www.bls.gov/schedule/news_release/cpi.htm
[bls-emp]: https://www.bls.gov/schedule/news_release/empsit.htm
[bea-json]: https://apps.bea.gov/API/signup/release_dates.json
[ff]: https://nfs.faireconomy.media/ff_calendar_thisweek.json
[ff-forum]: https://www.forexfactory.com/thread/post/15159093
[ff-notices]: https://www.forexfactory.com/notices
[yahoo]: https://query1.finance.yahoo.com/v8/finance/chart/ES%3DF?interval=1m&range=1d
[stooq]: https://github.com/pydata/pandas-datareader/issues/1012
[td]: https://twelvedata.com/pricing
[finnhub]: https://finnhub.io/docs/api
[av]: https://www.alphavantage.co/premium/
[cg-start]: https://docs.coinglass.com/reference/getting-started-with-your-api
[cg-plans]: https://docs.coinglass.com/reference/plans-and-permissions
[cg-liqorder]: https://docs.coinglass.com/reference/liquidation-order
[cg-hlwhale]: https://docs.coinglass.com/reference/hyperliquid-whale-alert
[coinalyze]: https://api.coinalyze.net/v1/doc/
[velo]: https://docs.velo.xyz/api
[tg-api]: https://core.telegram.org/bots/api
[tg-faq]: https://core.telegram.org/bots/faq
[tg-bots]: https://core.telegram.org/bots
[ntfy-pub]: https://docs.ntfy.sh/publish/
[ntfy-tiers]: https://ntfy.sh/v1/tiers
[pushover]: https://pushover.net/pricing
[pushover-api]: https://pushover.net/api
[discord]: https://docs.discord.com/developers/resources/webhook
[webkit-164]: https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/
[webkit-26]: https://webkit.org/blog/17333/webkit-features-in-safari-26-0/
[apple-push]: https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers
[mdn-sw]: https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API
[webkit-decl]: https://webkit.org/blog/16535/meet-declarative-web-push/
[oracle]: https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm
[render-free]: https://render.com/docs/free
[render-pricing]: https://render.com/pricing
[fly]: https://docs.fly.io/about/pricing
[railway]: https://railway.com/pricing
[railway-plans]: https://docs.railway.com/reference/pricing/plans
[hetzner-co]: https://www.hetzner.com/cloud/cost-optimized/
[hetzner-rp]: https://www.hetzner.com/cloud/regular-performance/
[win-restart]: https://learn.microsoft.com/en-us/windows/deployment/update/waas-restart
[cf-tunnel]: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/
[tailscale]: https://tailscale.com/pricing
[lwc-npm]: https://registry.npmjs.org/lightweight-charts
[lwc-gh]: https://github.com/tradingview/lightweight-charts#license
[lwc-layout]: https://tradingview.github.io/lightweight-charts/docs/api/interfaces/LayoutOptions#attributionlogo
[lwc-mig]: https://tradingview.github.io/lightweight-charts/docs/migrations/from-v4-to-v5
[lwc-series]: https://tradingview.github.io/lightweight-charts/docs/api/interfaces/ISeriesApi
[lwc-pl]: https://tradingview.github.io/lightweight-charts/docs/api/interfaces/PriceLineOptions
[lwc-mk]: https://tradingview.github.io/lightweight-charts/docs/api/interfaces/SeriesMarkerPrice
[lwc-530]: https://github.com/tradingview/lightweight-charts/releases/tag/v5.3.0
[lwc-plugins]: https://github.com/tradingview/lightweight-charts/releases/tag/plugins-2026-11-13
[cb-tr]: https://chartbeyond.com/assets/B5FprhDB.js
[cb-def]: https://chartbeyond.com/assets/BiW-r30Y.js
[cb-en]: https://chartbeyond.com/assets/B4hlHbs-.js
[cb-det]: https://chartbeyond.com/assets/DW9CzXU9.js
[cb-conf]: https://chartbeyond.com/assets/DIkSPFa9.js
[cb-home]: https://chartbeyond.com/
[cb-kl]: https://chartbeyond.com/crypto-analysis-tools/indicators/key-levels/
[lux-npoc]: https://www.luxalgo.com/library/concept/naked-poc/
[tv-vp]: https://www.tradingview.com/support/solutions/43000502040-volume-profile-indicators-basic-concepts/
[lux-va]: https://www.luxalgo.com/library/concept/value-area/
[tv-vwap]: https://www.tradingview.com/support/solutions/43000502018-volume-weighted-average-price-vwap/
[lux-vwap]: https://docs.luxalgo.com/platform/charts/order-flow/vwap
[lux-crt]: https://www.luxalgo.com/library/concept/candle-range-theory/
[lux-oi]: https://www.luxalgo.com/library/concept/open-interest/
[gn-w41]: https://research.glassnode.com/the-week-onchain-week-41-2025/
[sc-atr]: https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-indicators/average-true-range-atr-and-average-true-range-percent-atrp
[lux-clus]: https://www.luxalgo.com/library/concept/level-clustering-algorithms/
[mql5]: https://www.mql5.com/en/blogs/post/778523
[cornix]: https://help.cornix.io/en/articles/9575281-signals-bot-backtesting-statistics
[hyblock]: https://hyblockcapital.com/features

Source list (visible copy): every `[key]` above resolves to the URL on its definition line. If your renderer hides link definitions, read the raw markdown.
