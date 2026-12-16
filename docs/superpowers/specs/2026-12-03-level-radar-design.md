# Level Radar — Design Document

Date: 2026-12-03 · Status: **approved by the user (2026-12-03), including the §15 libraries** · Working name: "Level Radar" (changeable)

Sources (in English):
- [Data sources and event feasibility](../../research/2026-12-03-data-sources-report.md) — **R1**
- [OKX, free hosting and libraries](../../research/2026-12-03-okx-hosting-stack-report.md) — **R2**
- [Independent review findings](../../research/2026-12-03-builder-check.md) — incorporated in this version

Everything marked "(proposal)" is my decision, not the user's; §19 has the full list.

---

## 1. Purpose and why

The user trades BTC and ETH perpetual futures on OKX **by hand**. They have no strategy of their own; they care about **key levels**. What they want:

1. A tool that watches the market and sends notifications on defined events (33 event types, §11).
2. It combines events around key levels and produces a trade signal with **entry + SL + TP1/TP2**.
3. Every signal is recorded and its outcome (TP first or SL first) is tracked automatically, with a **history list** and statistics.
4. A **UI** where they can configure and see all of this (event settings, signal history, chart with levels).

Since they have no strategy, the tool's real value is to measure over time **which level type and which trigger actually works**.

## 2. Goals, non-goals, what counts as failure

**Goals**
- A signal reaches Telegram at most ~3 s after the trigger candle's close; it contains direction, entry, SL, TP1, TP2, R values, confidence score, rationale and position size.
- Every signal (and every candidate that is not sent) is stored and settled automatically with 1-minute candles; statistics are shown as gross and net R, broken down by trigger type, level family, timeframe and "took it / all".
- All 33 event types can be turned on and off from the UI, and their thresholds and notification channel can be configured.
- Runs 10–12 hours a day on a laptop; resilient to sleep, shutdown and restart.
- Total cost ₺0.

**Non-goals (v1)**
- Backtest module (later).
- Placing orders, connecting to an exchange account.
- Multi-user, login system, mobile app.
- Coins other than BTC and ETH (the symbol list is configurable but v1 is tested only with these two).
- Exact cross-exchange liquidation totals (not possible with free data, R1 §3).
- DXY (no free live source, R1 §1 #30).

**What counts as failure (even if it works)**
- If the tool can place orders in any way, or asks for a trade-enabled API key.
- If, with default settings, more than ~30 **audible** notifications a day arrive.
- If a signal or event produced from data missed while offline, or arriving late, is sent as if it were live.
- If the statistics contain look-ahead or mix different parameter versions.
- If Chart Beyond's code, name (including "Confluence Tracker") or look has been copied. Only publicly available method definitions and the threshold values given by the user are used.
- If it needs a paid service.

## 3. Constraints

- **Cost:** No paid API, data or server.
- **Where it runs:** The user's laptop (HP Pavilion Gaming 15, Windows 11 Home, 16 GB, Node 24.22.3). On 10–12 hours a day; 24/7 is not required. Notifications flow only while the laptop is **awake** (§14).
- **Language:** TypeScript (user decision).
- **Exchange:** Trades are on OKX. Levels and signals are computed **from OKX's own prices** (between OKX and Binance there is a difference of up to $50 at daily lows, R2 §3.4).
- **Access:** Access to the OKX, Bybit, Hyperliquid and Binance public APIs from the laptop was verified on 2026-12-03. Bybit blocks US IPs; no problem from Turkey.
- **UI language:** English. Times are shown to the user in **Turkey time (TRT, UTC+3)**; all computation is in UTC.

## 4. Approaches considered

| Approach | Pro | Con | Result |
|---|---|---|---|
| **A. Single-piece TypeScript app** (one Node process + SQLite + React UI) | One language, one setup, very suitable for live data, charting library is already JS | Heavy statistics/backtesting later is not as comfortable as Python | **Chosen** (user) |
| B. Python engine + separate React UI | Strongest for analysis and backtesting | Two languages, two parts; first version later | Rejected |
| C. Engine + Supabase + Expo phone app | A real mobile app | The most parts; delivers what Telegram gives, with more effort | Rejected |

**Where it runs:** laptop (user decision). Others considered: spare Android phone (Termux), Railway Free, Oracle Always Free; GCP/AWS/Azure/Render/Koyeb/Fly/Northflank rejected (R2 §1). Since the app is a single Node process + a single SQLite file, moving it later does not require a rewrite.

**Notification channel:** Telegram bot (proposal). It works with long polling, needs no externally reachable address, supports buttons, and is free. There is no ntfy fallback: since the laptop will be shut down every day, a "watcher crashed" warning is meaningless (proposal).

## 5. System overview

```
           ┌──────────── Laptop: single Node 24 process ─────────────────────────┐
OKX WS ───►│ feeds/okx ─┐                                                         │
OKX REST ─►│            │   normalize   ┌────────────┐   ┌──────────────┐         │
Bybit WS ─►│ feeds/bybit├──────────────►│ market     │──►│ levels       │         │
HL WS/REST►│ feeds/hl  ─┘  (event bus)  │ candles,   │   │ levels,      │         │
           │                            │ OI,funding,│   │ nPOC, VWAP,  │         │
           │                            │ liqs       │   │ confluence   │         │
           │                            └─────┬──────┘   └──────┬───────┘         │
           │                                  ▼                 ▼                 │
           │                         ┌────────────────┐  ┌──────────────┐         │
           │                         │ detectors (33) │─►│ signals      │         │
           │                         └───────┬────────┘  │ trig., score,│         │
           │                                 │           │ TP/SL, track │         │
           │                                 ▼           └──────┬───────┘         │
           │        ┌───────────┐     ┌─────────────┐           │                 │
           │        │ SQLite    │◄────│ alerts bus  │◄──────────┘                 │
           │        │ (file)    │     └──┬───────┬──┘                             │
           │        └───────────┘        ▼       ▼                                │
           │                      notify/telegram  api (Hono + SSE) ──► UI        │
           └────────────────────────────────────────────────────────────────────────┘
```

- Modules talk through a typed in-process event bus (EventEmitter).
- The UI is served from the same process; the live stream comes via Server-Sent Events.
- The server binds only to `127.0.0.1`; access from a phone is optional, over Tailscale (§14).

## 6. Data sources

Details and source links are in R2 §3 and R1 §1–3.

### 6.1 OKX (primary, keyless)

- **REST host:** `https://openapi.okx.com`. **WS:** `wss://ws.okx.com/ws/v5/public` and `wss://ws.okx.com/ws/v5/business` (no port is written; 8443 is not used).
- **Instruments:** `BTC-USDT-SWAP` (ctVal 0.01 BTC, tickSz 0.1), `ETH-USDT-SWAP` (ctVal 0.1 ETH, tickSz 0.01). Read from `/api/v5/public/instruments` at every startup, not hard-coded.
- **WS channels:**
  - `/business`: `candle1m`. Updates of the forming candle are used for touch detection (§9.5); only `confirm=1` ones are stored; duplicates are removed.
  - `/public`: `tickers` (last price; flash crash and UI price), `open-interest` (~3 s), `funding-rate` (30–90 s; predicted rate and the `premium` field), `trades` (buyer/seller volume), `liquidation-orders` (`instType=SWAP`).
- **OKX liquidations (a sample, unordered and may arrive late):**
  - Filtered by exact `instId` match (`BTC-USDT-SWAP`, `ETH-USDT-SWAP`).
  - Stored by event time (`ts`); deduplicated by (instId, ts, side, sz, bkPx).
  - **Only those with `arrival − ts ≤ 2 min`** enter live events (#14, #15, #31) and the signal score. Older ones are stored and appear only on the panel. (In the first minutes after subscribing, about half the records were measured to be hours old, R1.)
  - Direction: if `posSide` is long/short, that; in net mode `side=sell` → long was liquidated (inference; to be verified with a recorded fixture).
- **REST (backfill):** `history-candles` (1m back to 2019, 1h ~3 months; 300 bars/request, 20 requests/2 s), `candles` (short gaps), `funding-rate` and `funding-rate-history` (~3 months), `open-interest` and `rubik/stat/contracts/open-interest-history` (5m ~5 days, 1H ~60 days).
- **Traditional market:** OKX `US500-USDT-SWAP` (`tickers`). During the build it is checked whether its index tracks cash S&P 500 during NYSE hours; if not, Hyperliquid `xyz:SP500` is used (verified in R1 §1 #30). Note: `SPX-USDT-SWAP` is a crypto token.
- **Connection rules:** a `ping` text is sent before silence nears 30 s, and `pong` is awaited; at most 3 connection requests per second; on notice 64008 reconnect within 60 s.
- **Units:** `sz` and `oi` are in contracts; coin = contracts × ctVal. OI comparisons are made **in coin terms**.
- **Candle alignment:** Higher timeframes are produced **locally** from 1m candles (§7.2); OKX's UTC+8-aligned `1D/1W/1M` bars are not used.

### 6.2 Bybit (liquidations only)

- `wss://stream.bybit.com/v5/public/linear`, topics `allLiquidation.BTCUSDT` and `allLiquidation.ETHUSDT`. **The only free liquidation stream that is not sampled** (R1). `{"op":"ping"}` every 20 s.
- `S=Buy` → long was liquidated. Notional ≈ `v × p`.
- These are Bybit's liquidations; the exchange name is always written in messages.

### 6.3 Hyperliquid (watched addresses only)

- `wss://api.hyperliquid.xyz/ws` and `POST https://api.hyperliquid.xyz/info`.
- User events/fill subscription + `clearinghouseState` polling (60 s). At most 10 unique user subscriptions per IP; v1 **limits the number of addresses to 10** (proposal). `webData2` is not used.
- **Snapshots produce no notifications:** the first message in a subscription (`isSnapshot:true`) and catch-up data arriving on reconnect only update the stored address state. Notifications go out only with incremental messages arriving after the subscription. Open/increase/decrease/close are classified by comparing with the stored `clearinghouseState`.
- When an address is added, `clearinghouseState` is called once; if the result is empty, the UI shows the warning "this address may be an agent wallet, nothing may be watched".
- If there is no client message within 60 s the server closes: `{"method":"ping"}` every 30 s.
- Exact subscription names and fields are verified from the docs during the build.

### 6.4 Macro calendar

- FOMC, CPI and NFP dates are entered **by hand** into `data/seed/macro-2026-2027.json` from the official Fed and BLS calendars. Records are stored as **New York local time + time zone** and converted to UTC on load (daylight saving changes are handled correctly).
- PCE dates are fetched once a day from BEA's JSON file (`apps.bea.gov/API/signup/release_dates.json`).
- Events can be added and edited from the UI. Since FOMC dates are not final until the previous meeting, the calendar screen shows a "last checked" date; after 4 weeks a reminder appears.
- OKX's economic calendar is not used because it requires an API key (proposal).

## 7. Data storage

### 7.1 SQLite

`node:sqlite` (`DatabaseSync`), WAL mode, file `data/radar.db`. Transactions with `BEGIN/COMMIT`. Schema migrations with numbered SQL files.

| Table | Contents | Note |
|---|---|---|
| `candles_1m` | symbol, ts (open, UTC ms), o, h, l, c, vol_coin, vol_quote, taker_buy_coin, taker_coverage | Single source of truth. `taker_*` comes only from live `trades`; flagged if coverage is incomplete |
| `oi` | symbol, ts, period (`1m`/`5m`/`1h`), oi_coin | Live reduced to 1m + REST backfill |
| `funding` | symbol, ts, kind (`predicted`/`settled`), rate, premium, interval_h, funding_time | The predicted rate cannot be retrieved afterwards; a sample every ~5 min |
| `liquidations` | venue, symbol, ts, received_at, liq_side, qty_coin, price, notional_usd, late (bool) | Raw event |
| `profiles` | symbol, session (`D`/`W`/`M`), session_start, row_size, poc, vah, val, touched_at | Volume profile summaries and nPOC state |
| `levels_manual` | id, symbol, price, label, created_at | |
| `events` | id, ts, type, symbol, severity, payload (JSON), channel, repeat_count | |
| `signals` | id, ts, symbol, tf, trigger, direction, entry, sl, tp1, tp2, score, score_parts (JSON), zone_members (JSON), levels_snapshot (JSON), param_version, sent (bool), reasons (JSON), primary_state, user_action, telegram_msg_id | Candidates that are not sent are here too |
| `signal_updates` | signal_id, ts, state, price, r_gross, r_net | State transitions |
| `param_versions` | version, created_at, settings (JSON) | All settings of each version |
| `settings` | key, value (JSON) | |
| `gaps` | stream, from_ts, to_ts, reason | Only for streams that cannot be retrieved |
| `macro_events` | id, local_time, tz, ts_utc, kind, title, source, checked_at | |
| `watched_addresses` | address, label, min_notional_usd, last_state (JSON) | |

Data is never deleted (for BTC+ETH, 1m candles are ~1 million rows a year, roughly 60–80 MB).

### 7.2 Timeframes

- 5m, 15m, 1h, 4h, 6h, 1d, 1w and 1M candles are produced from `candles_1m` with UTC boundaries: 6h → 00/06/12/18 UTC; day 00:00 UTC; week **Monday** 00:00 UTC; month the 1st.
- In memory, a buffer long enough for the indicators is kept for each symbol × timeframe. Higher candles completed on a 1m close are published.

## 8. Startup, backfill and interruptions

**Startup order**
1. Open the database, apply migrations, load settings. Fetch instrument info.
2. **Connect the WebSockets.** Incoming `confirm=1` candles are buffered. Liquidations, OI and funding start being recorded immediately. Detectors and the signal engine are still off.
3. **1m candle backfill:** from the last recorded candle to the first buffered candle (`history-candles`, `candles` for a short gap); then the buffer is flushed. This way no hole remains between REST and WS. If the database is empty, **400 days** (~1,900 requests per symbol, a few minutes; the UI shows progress).
4. OI (1H 60 days, 5m 5 days) and settled funding history (3 months) are backfilled; the BEA calendar is fetched.
5. Levels, profiles, nPOC touch states, VWAPs and indicator buffers are recomputed from the candles.
6. Open signals and candidates are settled with the backfilled candles (§10.7).
7. Gaps in streams that cannot be retrieved are written to `gaps`: liquidations, predicted funding/premium, OI finer than 5 min, taker volume derived from `trades`.
8. If the gap is ≥ 5 min (or it is the first startup), a **startup summary** is sent (§12.4).
9. Detectors and the signal engine are turned on.

**Wake-up and short interruptions**
- A clock check every 5 s; if the wall clock jumps by more than 30 s it is treated as a wake-up → WSs are reopened and steps 2–9 are repeated.
- **Gaps shorter than 5 min** (WS drop, short sleep) count as online: no summary is sent; signals settled during backfill go out as normal tracking replies.
- If a timeframe close is processed **more than 60 s** after the candle's end, it produces no signal or event (only state is updated).
- The day-rollover summary goes out at 00:00 UTC if the app is running; if not, it is added to the first summary after that moment.

**Rules**
- No signal or event notification is produced for the offline period (proposal). Historical data only updates levels, profiles, indicators and the outcome of open signals.
- Detectors "warm up" with historical bars but trigger only on bars that close while live.
- Reconnect: exponential backoff (1 s → 60 s cap). Old/duplicate records that arrive are removed.
- REST calls are kept under OKX's limits with one token bucket per endpoint; back off on error 50011.

## 9. Key levels and confluence

### 9.1 Level sources

Every level belongs to a **family**.

| Family | Levels |
|---|---|
| Daily | Previous day high/low (PDH/PDL), day open (DO) |
| Weekly | Previous week high/low (PWH/PWL), week open (WO), Monday high/low (from Tuesday 00:00 UTC) |
| Monthly/Yearly | Previous month high/low (PMH/PML), month open (MO), year open (YO) |
| nPOC | Untouched daily, weekly and monthly POCs |
| VWAP | Daily and weekly anchored VWAP (moving) |
| Value area | Previous day's VAH/VAL |
| Manual | Levels the user adds by hand |
| Deep (within the Monthly/Yearly, nPOC, Value area families) | From 2020 with 1H candles: untouched old month/year highs/lows (NMH/NML, NYH/NYL), weekly/monthly nPOCs beyond the age limit, yearly nPOC (NPOC_Y), last year's VAH/VAL |

Deep levels are switched on and off with their own family's key, are listed within ±15% of the price (`deep.maxDistancePct`) and only after the symbol's 1H backfill has reached 2020; they retire when a live 1m candle touches them, and the signal snapshot uses the state at the candle's open. Details: [Deep levels design](2026-12-04-deep-levels-design.md).

- Each source can be turned on and off from the UI.
- nPOCs are by default considered within ±8% of the price and up to this age: daily 30 days, weekly 26 weeks, monthly 12 months (proposal; adjustable).

### 9.2 Volume profile, POC, value area

- The profile is built **from 1m candles** (proposal): each candle's volume is spread evenly over the rows in its low–high range. History and live are computed with the same method.
- Row size: the tickSz multiple closest to ~0.02% of the session's open price (~$20 for BTC, ~$0.7 for ETH). Adjustable.
- POC = the row with the most volume. Value area = 70% of the volume; it starts at the POC and expands by adding the larger of the two rows above and the two rows below.
- **nPOC:** the POC of a completed session is untouched until a later 1m candle has `L ≤ POC ≤ H`. When touched, an "nPOC touch" fires once and the level retires (since the signal engine still uses the snapshot at the trigger candle's open, nPOC reactions can still produce signals, §10.1).
- Validation: during the build, a day's profile is compared with the profile computed from OKX 1-second candles; if the POC differs by more than 2 rows, the method is reviewed.
- The profiles of closed daily sessions are rebuilt from 1 s candles (user decision 2026-12-04; Task 16 measurement); weekly/monthly sessions and days beyond the 1 s retention period (~3 months) use 1m.

### 9.3 VWAP

`TP = (H+L+C)/3`, `VWAP = Σ(TP·V)/ΣV`, reset at the anchor moment (day 00:00 UTC, week Monday 00:00 UTC). Standard deviation bands are optional in the UI.

### 9.4 Confluence zones

- Active levels are sorted by price; if the difference between neighbors is smaller than `tol`, they are merged into the same zone. `tol = max(0.15% × price, 0.25 × ATR14(1h))` (proposal; R1 §5.4).
- **Zone width is at most 2 × tol**; if exceeded, a new zone starts (prevents chain expansion).
- **Score = number of distinct families in the zone** (at most 7). A single level on its own is a zone with score 1.
- Zone bounds: the lowest and highest level inside.
- Zones are recomputed on every 1m close. Zones have no identity; matching is always done **by member level ids**.

### 9.5 Touch and approach (a single rule for #19–#22)

- **Touch:** the high/low so far of the forming 1m candle (from `candle1m` updates) reaches or covers the level. Wicks are not missed because of ticker jumps; same rule as nPOC.
- **Approach:** the price comes within ±0.15% of the level.
- The same event for a level is not notified again within 60 min (adjustable).

## 10. Signal engine

### 10.1 Basic rules

- **Timeframes:** 15m, 1h, 4h for level reaction and breakout acceptance; only 1h and 4h for the CRT signal (proposal; adjustable). 1m and 5m can also be selected but are not the default. Decisions are made **only with closed candles**.
- **Active triggers (`triggers`):** by default only level reaction (`['reaction']`); CRT and breakout remain selectable but are off by default. Reaction and breakout run on `timeframes`, CRT on `crtTimeframes`; the timeframe of a disabled trigger is not evaluated (while CRT is off, the mother candle state is not built either). `triggers` is part of the signal settings, so it changes the parameter version.
- **Level snapshot (look-ahead guard):** A trigger candle is evaluated against the fixed levels as of its **open** (daily/weekly/monthly/yearly OHLC, nPOC untouched state, value area, manual), the zone membership at that moment, and the VWAP value at the close. This single snapshot is used for the trigger, target selection and `levels_snapshot`. This way a candle closing at 00:00 UTC does not appear to have "swept" a PDH that includes itself.
- **Triggers work on a zone** (§9.4).
- **Proximity tolerance by trigger timeframe:** `tol_tf = max(0.15% × price, 0.25 × ATR14(trigger TF))`. The 1h-based `tol` continues to be used for building zones.
- **ATR buffer:** `0.25 × ATR14(trigger TF)`.

### 10.2 Triggers

**(a) Level reaction (sweep and return)**
- Resistance zone Z (candle opened below `Z.low`): `high ≥ Z.low`, `high ≤ Z.high + tol_tf` and `close < Z.low` → **SHORT**. The reverse for support → **LONG**.
- If several zones qualify, the one closest to the wick tip is chosen; the others are added to the rationale.
- Entry = the trigger candle's close. SL = wick tip ± ATR buffer. Targets §10.3.

**(b) CRT sweep (mother and sweep on the same timeframe: 1h or 4h)**
- Mother candle: candles are scanned forward; if a candle's high ≥ the mother's high **or** its low ≤ the mother's low, that candle becomes the new mother.
- **Sweep check first:** the newly closed candle is evaluated against the mother **before it**: its high ≥ the mother's high and its close inside the mother's range → **SHORT** (the reverse → LONG). Targets are taken from this mother. The mother is updated only after this.
- For a signal, the swept extreme must be within `tol_tf` of a zone. If not, and that timeframe is selected in #23's chips, only a "CRT sweep" event is notified.
- If a candle sweeps both ends of the mother, only the event is notified, no signal.
- SL = the sweep candle's extreme ± ATR buffer. TP1 = 50% of the mother, TP2 = the mother's opposite extreme. If the entry is already past 50%, single target = the opposite extreme (R1 §5.5).
- A close beyond the swept extreme stops new CRT signals from that mother; open signals are settled only by SL/TP.

**(c) Breakout acceptance** (VWAP members are excluded; the level price is frozen at the breakout candle)
- Breakout: a candle closes at least 0.1% beyond the far edge of the zone (`Z.high` for an upward breakout).
- Acceptance: the next **2** candles do not close back inside/on the other side of the zone. Any closing back after that cancels the setup.
- Retest: between the **3rd–14th** candles after the breakout, a candle approaches the edge to within `tol_tf` and closes on the breakout side → signal at that close. One signal per setup.
- SL = beyond the **farther of** the zone's other edge and the retest candle's extreme + ATR buffer. Targets §10.3.
- These numbers are not defined in the sources (R1 §5.5); they are proposals and adjustable.

### 10.3 Targets (TP)

- Target candidates: zones in the signal direction in the same snapshot; **excluding the trigger zone and those whose near edge is closer to the entry than `tol_tf`**.
- TP price = the **near edge** of the target zone. TP1 = the nearest, TP2 = the next. (CRT exception §10.2(b).)
- If there is no TP1, the candidate is dropped (`no_target`). If there is no TP2, a single target: the whole position is considered closed at TP1.

### 10.4 Filters, conflicts and priority

- **Minimum R:** if TP1's gross R < **1.5** → `filtered` (the rule explained to the user).
- **SL distance:** if smaller than `0.3 × ATR14`, SL is widened to this value; if larger than **3%**, `dropped` (proposal).
- **Conflict:** one candidate per direction per symbol × close. In the same direction the highest timeframe wins, then CRT (reaction and breakout are equal); the others are added to the rationale. **Opposite directions at the same close** → both are recorded as `conflict`, neither is sent.
- **Duplicate:** if in the last 4 hours there is a **sent** signal in the same direction with a common member level, the new candidate is `dedup`. Only sent signals open this window.
- **Macro event:** if there is an FOMC/CPI/NFP/PCE within ±30 min, 15 is deducted from the score; no hard block, the threshold decides. If sent, a warning line is added.
- **Low score:** score < 50 → `low_score`.
- **Every candidate is stored** (`sent=false`, all reasons in the list) and settled the same way as sent signals; this way the score weights and filters can later be tuned with unbiased data. Main status priority: `dropped` > `conflict` > `filtered` > `dedup` > `low_score`.

### 10.5 Confidence score (0–100, proposal)

Each component is stored separately in `score_parts`.

| Component | Points |
|---|---|
| Trigger: CRT / level reaction / breakout acceptance | 30 / 25 / 25 |
| Each extra family in the zone (at most 3) | +8 |
| A level from the weekly or monthly/yearly family is present | +10 |
| Trigger timeframe 4h | +5 |
| Live liquidation on the swept side in the last 60 min (Bybit + OKX that arrived in time) ≥ $1 M | +10 |
| OI drop ≥ 0.5% in a reaction (30 min) / OI rise ≥ 0.5% in a breakout | +10 |
| Funding extreme against the crowded side (§11 #11 thresholds) | +10 |
| Volume on the trigger candle ≥ 2 × the 20-candle average | +5 |
| Taker buy share ≥ 55% in a breakout, consistent with the direction | +5 |
| Macro event within ±30 min | −15 |

- Send threshold **50**.
- If the trigger candle's taker volume coverage is incomplete (after startup/wake-up), this component is stored as "unknown" and does not count toward the score (it is not counted as 0).
- The **parameter version** increases when any of these changes: signal settings, on/off state of level sources, nPOC limits, confluence tolerance, profile row size. Manual level edits (already in the snapshot), balance/risk, event and notification settings do not increase the version. The fee (`feePct`) and the filter method marker (`gate: 'net'`) are also added to the settings that affect the version; balance and risk % still do not enter the version.

### 10.6 Position size

Settings: balance (USDT) and risk per trade (%). `contracts = floor(risk_usd / (|entry − SL| × ctVal) / lotSz) × lotSz`. The message shows contracts, coin amount, notional and the minimum leverage required (`notional / balance`). If no balance is entered, this line is not shown.

### 10.7 Outcome tracking

- A signal (and candidate) is considered **entered** the moment it is created (entry = close). Scanning starts from the **first 1m candle** after the trigger close.
- States:
  - Touching SL → **SL** (−1R).
  - Touching TP1 → **TP1**; SL is assumed moved to entry. The BE check starts on the candle **after** TP1.
  - TP2 after TP1 → **TP2**. Return to entry after TP1 → **BE**. Both TP2 and entry on the same candle after TP1 → **BE**.
  - If it does not resolve within **48 candles** of the signal timeframe → **timeout**: if before TP1, R at the current close; if after TP1, `0.5·R1 + 0.5·R(close)`. Timeouts are not counted in the hit rate.
- **Ambiguous candle** (both target and stop in the same 1m candle before TP1): that minute's 1 s candles are fetched (a single request, ~3 months back) and the decision is made by whichever touched first. If both are in the same second, **ambiguous**: not counted as a win, not included in the decided count or the hit-rate denominator, counted as −1R in the average R.
- **R calculation** (proposal): half at TP1, half at TP2 or BE. TP2 = `0.5·R1 + 0.5·R2`; BE = `0.5·R1`; SL = −1; for a single-target signal TP1 = R1.
- **Net R:** a per-side trade fee setting (default **0.05%** taker; the user enters their own rate). The fee's cost in R is `2 × fee × entry / |entry − SL|`. Gross and net R side by side in the statistics. The minR (1.5R) filter is applied to NET R: the round-trip fee is deducted from the gross R to TP1 (netR = R − 2·fee%/100·entry / |entry − SL|; fee = feePct in the Position settings, default 0.05% per side). If net R < minR the candidate becomes 'filtered'. The TP R values in the Telegram message remain gross. Since the fee affects the net-R filter, it enters the param version (`feePct`); that the filter is gross/net is written to the version with the `gate: 'net'` marker, so the statistics separate before/after.
- TP1 % = all signals that reached TP1 (whatever their final state).
- MFE and MAE (in R) are stored for each signal.
- "Took it / Skipped" is marked from Telegram or from the signal detail in the UI (can be corrected).
- Signals left open while the laptop is off are settled on startup with the backfilled candles and listed in the startup summary.

## 11. Event detectors

Source: the list the user pasted. Bold thresholds are values given by the user; the others are from the public definitions in R1 §5.6 (proposal). All are adjustable. Channel: **S** = Telegram audible, **s** = Telegram silent, **P** = panel only.

| # | Event | Definition (default) | Channel |
|---|---|---|---|
| **Price and momentum** ||||
| 1 | Range breakout | 1h close above 0.1% over the highest high / below 0.1% under the lowest low of the previous 6 1h candles | s |
| 2 | VWAP cross | 3 consecutive 15m closes on the other side of the daily VWAP | s |
| 3 | Flash crash | A move ≥ **3%** versus the oldest sample within the last 60 s (both directions; if up, "flash spike"). Via `tickers`. Cooldown 10 min | S |
| 4 | Volume squeeze | Volume of 3 consecutive 1h candles ≤ 0.5 × the average of the previous 20 candles | P |
| 5 | ATR expansion | ATR14(1h) ÷ ATR14(1h) 12 candles earlier ≥ 1.5 | s |
| 6 | RSI extreme | The moment RSI14(1h) **crosses** above 80 or below 20 | s |
| 7 | Volume spike | 15m volume ≥ 3 × the average of the previous 20 candles | s |
| **Open interest and funding** ||||
| 8 | OI / price divergence | In 30 min, \|ΔOI\| in coin terms ≥ **1.5%** and \|Δprice\| ≥ 0.5%. The message states the situation: price↑OI↑ new longs, price↑OI↓ short covering, price↓OI↑ new shorts, price↓OI↓ long liquidation. Every 60 s | s |
| 9 | OI spike (24h) | OI ÷ the average of hourly OI over the last 24 hours ≥ **1.15**; re-arms below 1.09 | s |
| 10 | OI spike (30d) | **z-score** = (OI − 30-day hourly average) ÷ standard deviation ≥ **4.00** (proposal; I expect that as a ratio 4.00 would practically never trigger on BTC/ETH, not verified). In phase 3, two interpretations are tried on 60 days of history, and how many times they triggered is shown to the user | s |
| 11 | Extreme funding | Predicted rate normalized to 8 hours ≥ **+0.05%** or ≤ **−0.02%**. Once per funding period | s |
| 12 | Funding change | Sign change **or** \|Δrate\| ≥ 0.02 points versus 1 hour earlier. The comparison **never crosses a settlement moment (00/08/16 UTC)**. Cooldown 4 h | P |
| 13 | Cumulative funding (24h) | Sum of the settlements realized in the last 24 hours \|Σ\| ≥ 0.1%; after each new settlement | P |
| **Liquidations and whales** ||||
| 14 | Whale liquidation | A single liquidation ≥ $1 M (Bybit or OKX that arrived in time; with the exchange name). Records within 1 s on the same exchange/symbol/direction count as one liquidation | s |
| 15 | Giant liquidation | Same rule, ≥ $10 M | S |
| 16 | Liquidation imbalance | Last 15 min, Bybit only: total ≥ $2 M and max(L,S)/(L+S) ≥ 0.8 | s |
| 17 | Liquidation summary (1 hour) | At the top of the hour, long/short total per exchange and the largest event. The OKX row carries the note "sample, late arrivals may be missing" | P |
| 18 | Watched addresses | Open, increase, decrease, close or liquidation on an address watched on Hyperliquid (notional ≥ the address threshold, default $100 k); snapshots produce no notification (§6.3) | s |
| **Levels and confluence** ||||
| 19 | nPOC touch | Touching an untouched POC (§9.5); the level retires | s |
| 20 | Key level touch | Touching a key level (§9.5); 60 min cooldown per level | P |
| 21 | Confluence zone touch | Touching a zone with score ≥ 3 | s |
| 22 | Approaching a key level (all sources) | Approaching any level within ±0.15%. **Off by default** | P |
| 23 | CRT sweep | The §10.2(b) rule; timeframe chips 1h, 4h, 6h, 1d, 1w, 1M (default 4h, 1d, 1w) | s |
| **Timed events and summaries** ||||
| 24 | Session open/close | Asia 00:00–09:00 UTC; London 08:00–16:30 London time; New York 09:30–16:00 New York time (13:00 on half days; none on holidays) | P |
| 25 | 4H/Daily/Weekly/Monthly close | Close price, the candle's percentage, which levels it closed above/below | s |
| 26 | Macro calendar | Reminder 60 min before (silent) and 15 min before (audible) | S |
| 27 | Hourly summary | Hourly change, range, OI change, funding, liquidations | P |
| 28 | Daily range | At the day's close: yesterday's range and its ratio to the 14-day average, where the close sits in the range | P |
| 29 | Weekly summary | On Monday 00:00 UTC (once at the next summary if off) | s |
| **Cross-asset** ||||
| 30 | Crypto / traditional divergence | During NYSE regular hours (per the holiday and half-day list), a 5-min BTC (or ETH) change ≥ 0.8% and a US500 change ≥ 0.5%, with opposite signs. Every 30 s, cooldown 5 min. In phase 4, how many times it would trigger over the last 3–6 months is measured; if less than once a month, loosening is suggested to the user | s |
| 31 | Capitulation | All within 60 min: price drop ≥ 3%, Bybit long liquidations ≥ $10 M (BTC) / $5 M (ETH), OI in coin terms down ≥ 3%, funding ≤ 0 or `premium < 0` (proposal) | S |
| 32 | Squeeze fuel | In 24 hours coin OI up ≥ 5%, \|Δprice\| ≤ 2%, funding with the same sign for the last 3 settlements. States the crowded side and the nearest untouched level in the opposite direction (a "liquidity pocket" proxy) (proposal) | s |
| 33 | Breakout acceptance | When acceptance occurs in §10.2(c) | s |

**Common rules**
- **Fires on state transition:** once when the condition goes from false to true; re-arms after being false for at least one evaluation. Ratio and z-score detectors re-arm with threshold-based hysteresis (when it falls below 75% of the threshold; as in #9).
- Per-symbol cooldown (30 min for those not stated in the table, proposal). If it repeats within the cooldown, instead of a new message a "×N" counter increases on the panel.
- Timed events that fall on the same candle boundary are merged into a single message per symbol.

## 12. Notifications (Telegram)

### 12.1 Setup

The user creates a bot from BotFather, writes the token into the `.env` file themselves, then sends `/start` to the bot. While `TELEGRAM_CHAT_ID` is filled, `/start` is answered only from that chat. If `TELEGRAM_CHAT_ID` is empty, the UI shows a "connect this chat" confirmation. The token and chat id are not stored in code or in the database and do not enter the repository.

### 12.2 Channels and noise control

- Channel for each event: **Audible / Silent / Panel only / Off**. Silent = `disable_notification`.
- **Quiet hours** (off by default): during these hours the audible ones drop to silent.
- **/mute [min] and /unmute** (connected chat only): signals arrive with `disable_notification` for the given duration (1-1440 min, default 60), they are not dropped; the end time is stored in the `settings` table as `telegramMuteUntil` (ms). `/unmute` clears it.
- **Flood guard:** if a 7th signal is to be sent in a sliding 30-min window, the silent period is set to now + 30 min, that signal goes out silent and a single audible warning is sent. The counter is in memory.
- **Send-time check:** a signal that is settled or reaches TP1 while in the queue is not sent (tracking messages neither); for one sent more than 5 min after the candle close, the first line is "⚠️ N min late".
- **Priority queue:** first signals, then audible, then silent notifications. At most 1 message per second per chat; on 429, `retry_after` is obeyed. Signals are never merged and never wait behind other messages. A signal that is settled while waiting in the queue is not sent at all.
- Format is HTML (`< > &` are escaped). Messages do not exceed 4096 characters.

### 12.3 Message examples

**Signal (audible):**
```
🟢 LONG · BTC · 1h · Confidence 72
Trigger: Level reaction — PDL 94,200 (+ weekly nPOC · 2 families)
Entry 94,310 · SL 93,880 (−0.46%)
TP1 95,100 (1.8R) · TP2 96,400 (4.9R)
Support: OI −1.2% (30 min) · Bybit long liq. $3.1 M · Funding −0.03%
Size: 23 contracts = 0.23 BTC ≈ 21,700 $ · risk 100 $ · ≥ 4.4x
⚠ CPI in 40 min (16:30)
[✅ Took it] [❌ Skipped] [🔕 Mute 1 h]
```
- The buttons' `callback_data` carries a short id (`t:<id>`, `k:<id>`, `m:1h`; ≤ 64 bytes). `answerCallbackQuery` is called on every press and the message is updated to show the selection.
- Buttons pressed while the laptop is off wait on Telegram for up to 24 hours; they are processed and recorded on startup (it continues even if a late `answerCallbackQuery` fails). If it stays off longer, the record is corrected from the UI.
- "Mute 1 h": routes all event notifications except signals to the panel for 1 hour.

**Signal tracking** (as a reply to the signal message, silent):
```
🎯 TP1 hit · BTC LONG #128 · +1.8R — consider moving the stop to entry
```
States: TP1, TP2, SL, BE, timeout, ambiguous.

**Event (silent):**
```
⚡ BTC · OI / price divergence · price↓ OI↑ → new shorts
30 min: price −0.8% · OI +1.9% (coin) · 14:32
```

### 12.4 Startup summary

On startup and on wake-ups of ≥ 5 min; at 00:00 UTC at day rollover if running.
- The time spent offline and the data that could not be recovered.
- Signals settled while offline.
- Yesterday's range (merged with #28).
- The nearest 5 levels/zones above and below the price (with distance percentage).
- Today's macro events.
- The weekly summary if the week rollover was missed.

## 13. UI

English, dark theme, the feel of a dense but orderly trading terminal. The visual direction is shown to the user as a draft before the build (§20); Chart Beyond's look is not imitated. Desktop first, readable on a phone too.

**Top bar:** symbol selector (BTC / ETH), live price and 24-hour change, connection indicators (OKX · Bybit · Hyperliquid · Telegram), offline/backfill status, page tabs.

### 13.1 Panel

```
┌ BTC 94,312 ▲1.2% ───────────── OKX● Bybit● HL○ TG● ─ [Panel][Signals][Alerts][System] ┐
│ [15m][1h][4h][1D]                                    │ NEARBY LEVELS                      │
│                                                      │ ▲ 95,100  PDH            +0.84%    │
│   ── PWH 96,400 ────────────────────────────         │ ▲ 96,400  PWH · MO (2)   +2.22%    │
│   ░░ zone 95,050–95,140 (3 families) ░░░░░░          │ ▼ 94,200  PDL · nPOC-W   −0.12%    │
│   ── PDH 95,100 ────────────────────────             │ ▼ 93,400  VWAP-W         −0.97%    │
│        ▮▮ ▮  ▮▮▮                                     ├────────────────────────────────────┤
│   ▮▮ ▮▮  ▮▮    ▮  ▲ LONG #128                         │ LIVE FEED    [All▾] [Signals]      │
│   ── PDL 94,200 ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─                 │ 14:32 ⚡ OI/price: new short       │
│   ── VWAP-D 93,900 (moving)                           │ 14:30 🟢 LONG #128 · confidence 72 │
│   [Level families: ☑Daily ☑Weekly ☑Monthly ☑nPOC ☑VWAP ☐VA ☑Manual]                       │
└──────────────────────────────────────────────────────┴────────────────────────────────────┘
```

- Chart: TradingView Lightweight Charts. Levels with `createPriceLine`, with family color and label. Zones in v1 are two price lines (or a series primitive adapted from the official `bands-indicator` / `rectangle-drawing-tool` examples); there is no ready-made band plugin (R1 §4). Signals as markers; the selected signal's entry/SL/TP lines are visible. Sessions with the official `session-highlighting` and macro events with the `vertical-line` plugins.
- A manual level can be added by clicking on the chart.
- **License:** The TradingView attribution logo stays visible; the NOTICE text and the tradingview.com link are shown on the System page.

### 13.2 Signals

- **Top cards:** total signals, TP1 %, TP2 %, SL %, average gross and net R, ambiguous/timeout count; "All / My trades" toggle; parameter version selector; "show unsent candidates" toggle.
- **Breakdown table:** n (decided count), hit rate, average R for trigger × timeframe × level family. A multi-family signal is counted **in the row of each member family**; there is also a "family count" column. Rows with **fewer than 100** decided signals are faded and carry a "small sample" note (R1 §5.7); a Wilson interval for the hit rate is optional.
- **List:** date, symbol, direction, timeframe, trigger, zone, confidence, state, gross/net R, took it/skipped. Filters: symbol, trigger, timeframe, family, state, date range.
- **Detail drawer:** the chart at the signal moment (with the level snapshot), score components, reasons (if not sent), state timeline, MFE/MAE, took it/skipped correction.

### 13.3 Alerts (settings)

The layout of the screen the user pasted: six groups and one row per event.
- In the row: on/off switch, event name, ⓘ description (definition and example), threshold steppers (− value +), channel selector, cooldown. On the CRT row, timeframe chips.
- In the group header, turn all on/off.
- Additional sections:
  - **Signal settings:** timeframes, threshold score, minimum R, ATR buffer, timeout, duplicate window, score weights.
  - **Levels:** sources, nPOC age and distance limits, confluence tolerance, manual levels.
  - **Notifications:** Telegram connection status, test message, quiet hours.
  - **Position and fee:** balance, risk %, per-side trade fee.
  - **Watched addresses:** add, edit, delete (at most 10).
  - **Macro calendar:** list, add, edit, last checked date.
- Changes are saved immediately; when a setting that increases the parameter version changes (§10.5), a "new parameter version started" warning is shown.

### 13.4 System

Last message time per stream, reconnect count, gap log, backfill progress, database size, license notices.

## 14. Running and access

- **Running:** `npm start` → `node --env-file=.env src/server/main.ts`. `--watch` for development.
- **Autostart (optional):** `scripts/install-autostart.ps1` adds a "start at logon" task to Task Scheduler; the task's defaults "start only on AC power", "stop when switching to battery" and the 3-day time limit are turned off. The user runs it themselves once.
- **Power and sleep (note to the user):**
  - Notifications arrive only while the laptop is awake. On battery, Windows suspends apps ~5 min after the screen turns off; on AC with the screen on there is no problem.
  - If it should keep running with the lid closed, the lid-close action is set to "do nothing" **on AC only** (the user runs it themselves in an admin PowerShell): `powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0` and `powercfg /setactive SCHEME_CURRENT`. Battery settings are not touched.
  - Windows Update active hours are set to cover trading hours (at most 18 hours).
- **Access from a phone (optional):** Tailscale free personal plan; the server also binds to the Tailscale address via the `HOST` setting. The UI has no login screen; so it never binds to `0.0.0.0`.
- **Secrets:** `.env` (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `PORT`, `HOST`) does not enter the repository; `.env.example` does.

## 15. Technical stack and dependencies (approval needed)

Versions were verified as of 2026-12-03 in R2 §4; at install they are checked again with `npm view` and the **exact version** is pinned.

**Runtime:** Node **24** LTS (24.22.3 installed; updating to 24.23.0 is optional). `.ts` files run directly. `tsconfig`: `target esnext`, `module nodenext`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `noEmit` — so syntax Node cannot run, such as `enum` and parameter properties, is caught in type checking. Imports carry the `.ts` extension; `paths` aliases are not used.

**Built-ins:** `node:sqlite`, global `WebSocket`, `fetch`, `--watch`, `--env-file`.

| Package | Version | Why |
|---|---|---|
| hono | 4.13.x | Small HTTP server; built-in SSE (`streamSSE`) |
| @hono/node-server | 2.1.x | Node adapter and static file serving |
| grammy | 1.48.x | Telegram: long polling, inline buttons, callbacks |
| react, react-dom | 19.3.x | UI |
| lightweight-charts | 5.3.x | TradingView charts (Apache-2.0) |
| vite, @vitejs/plugin-react | 8.4.x / 6.3.x | UI build and dev server |
| tailwindcss, @tailwindcss/vite | 4.3.x | Consistent spacing/typography scales |
| typescript (dev) | 6.0.x | Only `tsc --noEmit`. 6.0 instead of 7.0: wider tooling compatibility, 7.0 not tried locally (proposal) |
| @types/node, @types/react, @types/react-dom (dev) | 24.x / 19.x | Types |
| vitest (dev) | latest | Unit tests |

**Deliberately not used:** exchange SDKs (they pull in unnecessary axios/ws or are poorly maintained); `ws` (the exchanges use application-level ping); better-sqlite3 (native build; fallback if `node:sqlite` changes); Fastify/Express (weak or manual SSE support); tsx, nodemon, dotenv (Node covers them); pm2, NSSM, node-windows, WinSW (24/7 not required, Task Scheduler is enough); ESLint (in v1, type checking + tests).

## 16. Project structure

```
level-radar/
  package.json · tsconfig.json · .env.example · .gitignore
  data/                      (radar.db, logs/ — outside git; seed/ is in the repo)
  src/
    shared/                  types shared by server and UI (types only)
    server/
      main.ts                startup order (§8)
      bus.ts                 typed event bus
      db/                    schema migrations, repository functions
      feeds/okx/ bybit/ hl/  WS clients, REST backfill, normalization
      market/                1m store, timeframe production, ATR, RSI, VWAP, volume profile
      levels/                sources, nPOC, confluence, touch/approach, snapshot
      detectors/             one file per group (§11)
      signals/               triggers, targets, filters, score, outcome tracking
      notify/                Telegram, formatting, priority queue, channels
      calendar/              macro calendar, sessions, NYSE hours
      api/                   Hono routes, SSE
    web/                     Vite root: pages, components
  scripts/                   install-autostart.ps1
  test/                      unit tests and recorded fixtures
```

## 17. Testing and verification

- **Unit tests (Vitest):** timeframe production; ATR, RSI, VWAP compared with known values; volume profile/POC/VA; nPOC touch; confluence clustering and the 2×tol limit; each detector with synthetic series (should trigger / should not trigger / cooldown / state transition); the three signal triggers (including the sweep-first-then-update order in CRT); target selection, filters, conflict and duplicate rules; score (including the unknown component); outcome tracking (ambiguous candle, BE after TP1, timeout, net R); funding normalization and the settlement boundary; Bybit/OKX liquidation direction mapping and the late-record filter; Hyperliquid snapshot messages producing no notification; Telegram formatting (HTML escaping, the 4096 limit).
- **Look-ahead tests:** the signal engine must see only closed candles and the level snapshot at the trigger candle's open; separate tests for candles closing at the 00:00 UTC, Monday and 1st-of-month boundaries.
- **Recorded fixtures:** real OKX/Bybit/Hyperliquid WS messages are recorded for a few minutes and replayed; normalization and the detector chain are tested end to end.
- **Level validation (automatic):** the locally produced daily/weekly/monthly and 4h OHLC are compared **exactly** for the last N periods with OKX REST `1Dutc/1Wutc/1Mutc` and `4H` bars. A visual comparison with the OKX web chart is optional.
- **Commands:** `npm run typecheck`, `npm test`, `npm run build`.
- **Live smoke test:** 30 min of live running; streams green on the System page; the test Telegram message arrives.
- **Sleep test:** the lid is closed and opened (on battery and, if configured, a few hours with the lid closed on AC); the gap is written to the log, the backfill completes with no holes, it reconnects, no notification goes out for the offline period, and a summary arrives for a gap of ≥ 5 min.

## 18. Phases

Each phase leaves something usable on its own.

1. **Data and levels.** Project skeleton, database, OKX streams and backfill, timeframes, levels, nPOC, VWAP, confluence, Panel chart, System page. *Counts as done:* the automatic level validation passes for BTC and ETH; no holes in the 1m candles after sleep.
2. **Signals.** Three triggers, targets, filters, score, outcome tracking, Telegram (setup, signal message, buttons, tracking replies, priority queue), Signals page and statistics, position size and fee, the breakout acceptance event. *Counts as done:* the fixture day produces the expected signals and outcomes, the live test message arrives.
3. **Events.** Price/momentum, OI/funding, level, timed events and summaries; Alerts page; channels, cooldown, quiet hours; startup summary; macro calendar; comparison of the two interpretations for #10.
4. **Liquidation and cross-asset.** Bybit and OKX liquidation detectors, Hyperliquid watched addresses, traditional market divergence (including the US500 index check and measuring trigger frequency), capitulation, squeeze fuel; the autostart script.

## 19. Decisions I made (check)

**Notifications and running**
1. Telegram is the only channel; no ntfy fallback.
2. No signal/event notification for the offline period and for closes processed later than 60 s; a summary after a gap of ≥ 5 min.
3. Autostart with Task Scheduler; no service.

**Data**
4. All timeframes are produced locally from 1m candles; a 400-day backfill on first setup.
5. Volume profile from 1m candles.
6. Touch is detected with the forming 1m candle's high/low.
7. Of the OKX liquidations, only those arriving within 2 min count as live; imbalance uses Bybit data only.
8. Macro calendar is hand-entered official dates + BEA; no OKX calendar.
9. Watched addresses at most 10.

**Signal**
10. Signal timeframes 15m/1h/4h (1m/5m selectable, not default); the default trigger is only level reaction (CRT and breakout are turned on via settings); CRT only 1h/4h; entry = the trigger candle's close.
11. Triggers work on confluence zones; levels are frozen at the trigger candle's open.
12. TP = the near edge of the target zone; not sent if gross R at TP1 < 1.5.
13. Breakout acceptance: 2 candles of acceptance + retest on the 3rd–14th candles; VWAP excluded.
14. SL buffer 0.25 × ATR14; minimum SL 0.3 × ATR14; maximum 3%.
15. Opposite-direction signals at the same close are not sent.
16. Confidence score weights and the send threshold 50; −15 on a macro event.
17. All unsent candidates are also settled and stored.
18. Outcome calculation: half at TP1, half at TP2/BE; 48-candle timeout; ambiguous candles are resolved with 1 s data.
19. Default trade fee 0.05% per side; net R is shown separately.
20. The "small sample" threshold in statistics is 100.

**Events**
21. The OI spike 30d threshold is interpreted as a z-score (compared with the ratio in phase 3).
22. The OI/price divergence is written in four cases.
23. Funding change: sign change or 0.02 points; the settlement boundary is not crossed.
24. Session hours (Asia 00–09 UTC; London and NY in local time).
25. Default channels of all events (§11), 30 min common cooldown, firing on state transition.
26. Capitulation and squeeze fuel thresholds (§11 #31, #32).

**Technical**
27. TypeScript 6.0 (not 7.0), Tailwind yes, ESLint no.

## 20. Left to the builder

- Code layout within modules, naming, SQL indexes.
- The visual direction of the UI (colors, typography, component details) — following the §13 layout and the CLAUDE.md UI standards; a visual draft is shown to the user before the build.
- Hyperliquid subscription names and fields (verified from the docs).
- The NYSE holiday/half-day list and entering the 2026–2027 FOMC/CPI/NFP dates from official sources.
- Checking the composition of OKX's US500 index (§6.1).
- Reconnect backoff details, token bucket values.

## 21. Risks and known limits

- **Offline gaps:** while the laptop is off, liquidation, predicted funding and fine OI data are lost; the statistics cover only the hours it was on. The user accepted this (10–12 hours a day is enough).
- **Sample size:** with two symbols and ~11 hours a day, reaching ~100 decided signals for each trigger type can take months. The UI marks rows with few samples; tracking the unsent candidates increases the calibration data.
- **Liquidation coverage:** Bybit is complete but only Bybit; OKX is a sample and may arrive late. No cross-exchange total.
- **OKX changes:** undocumented endpoints are not used; port 8443 is not used; instrument info is re-read on every startup.
- **`node:sqlite` is still "release candidate":** if the API changes, fall back to better-sqlite3.
- **Method uncertainties:** there is no standard definition for breakout acceptance, the confluence score and the score weights; the values are adjustable, tracked with the parameter version, and can be calibrated with the unsent candidates.
