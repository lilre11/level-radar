# Zero-cost setup for the OKX BTC/ETH signal tool: research report (2026-12-03)

**Scope.** The user asked to avoid paid APIs and data sources for now: "sunucuda çalıştırmayalım, diğer opsiyonları araştır" ("let's not run it on a server, research other options"). So this report treats the user's own laptop as the main host. Free cloud tiers appear only for comparison and as a possible later fallback. Labels used below:
- "(unverified)" means a low-importance claim that nobody checked.
- "(inference)" means a conclusion that was never tested directly.
- "(design)" means my own recommendation, with no source.

---

## 1. Zero-cost hosting

### 1.1 Comparison

| Option | Truly $0? | Card / phone needed | Always-on? | RAM / disk | SQLite persistence | ToS / termination risk | Fit |
|---|---|---|---|---|---|---|---|
| **User's laptop (Windows service)** | Yes | No | Only while on AC power, awake, and with lid-close set to "do nothing". Down when it sleeps, runs on battery for more than 5 min, is carried, or restarts for updates ([ms-standby], [kb5121772]) | 16 GB / local SSD | Yes, a local file. node:sqlite WAL works (local probe) ([node-sqlite]) | None (own hardware) | **Best match for "no server"** |
| **Spare Android phone + Termux** | Yes, if already owned | No | Only if phantom-process killing is disabled ([phantom]), a wake lock is held and it stays plugged in. OEM battery killers not researched | Depends on device | Yes, local storage. node:sqlite under Termux is untested | Android may kill the process | Good if a phone exists |
| Railway Free | Yes: $5 of usage per month, which resets ([railway-free]) | No card. Unverified accounts get a "Limited Trial" with restricted outbound network. The docs describe this for the trial phase; whether it carries into Free is unknown ([railway-free]) | Yes. An open WebSocket keeps it awake. The service stops when the $5 runs out ([railway-free]) | Up to 0.5 GB RAM and 1 vCPU per service; one 0.5 GB volume ([railway-free]) | Yes, on the 0.5 GB volume | The policy bans bots "that violate applicable terms of service"; trading bots are not named ([railway-aup]). No region choice on Free: "Railway picks the region" ([railway-free]). Regions are US West, US East, EU West and SE Asia ([railway-regions]) | Best cloud option, if it lands in a non-US region |
| Oracle Always Free | Yes, long term | Card (no prepaid or virtual cards), with temporary holds ([oracle-faq]) | Yes, but subject to idle reclamation | 2× E2.1.Micro (1 GB each), or A1 with **2 OCPU / 12 GB total**; 200 GB block storage ([oracle-free]) | Yes, on a block volume. What happens to it on reclamation is undocumented | Reclaimed when 7-day p95 CPU, network and memory are all under 20%. This workload likely qualifies (inference). Accounts idle 30+ days may be terminated, and A1 capacity is often unavailable ([oracle-free], [oracle-faq]) | Medium |
| Northflank Sandbox | Yes, up to $20/month of resources ([nf-pricing]) | Card required ([nf-docs]) | "Always on, no sleeping" ([nf-pricing]) | e.g. 0.5 vCPU / 1 GB = $12/month ([nf-pricing]) | Volumes included; size not stated | "should not be used for production". Behaviour above $20 and which regions Sandbox can use are not stated ([nf-docs]) | Medium-low |
| Fly.io Free | Only with a card ($5/month of usage); without a card, $1 once for 7 days ([fly-free]) | Card | Yes | 256 MB costs $2.19 per 30 days (iad/ewr pricing) ([fly-pricing]) | Volumes up to 5 GB at $0.15/GB/month | Going over $5 bills the whole month to the card ([fly-free]) | Low |
| Cloudflare Durable Objects (Workers Free) | Yes, within daily limits | Not stated | An outbound WebSocket prevents eviction, but each operation blocks eviction for at most 15 min ([cf-do-life]) | 128 MB isolate; 5 GB storage ([cf-do-price]) | The Durable Objects SQLite API. node:sqlite is only a stub in Workers ([cf-node]) | One always-on object uses about 11,059 of the 13,000 GB-s/day limit ([cf-do-price]). Needs a full rewrite | Low |

**Ruled out:**
- **GCP e2-micro:** free only in us-west1, us-central1 and us-east1 ([gcp-free]). Bybit returns 403 to US IPs ([bybit-guide]); that this also blocks Bybit's WebSocket is an inference. An in-use public IPv4 costs $0.005/h, about $3.6/month ([gcp-net]).
- **AWS Free plan:** ends after 6 months or when the credits run out ([aws-free]).
- **Azure:** VMs are free for 12 months only, and sign-up needs a card and a phone number ([azure]).
- **Koyeb:** scales to zero after 1 h without traffic, has no volumes, and places a $29 card hold ([koyeb], [koyeb-faq]).
- **Render:** spins down after 15 min without inbound traffic, has no persistent disk, and may suspend services that make "uncommonly high" outbound traffic ([render]).
- **Hugging Face:** Docker Spaces need PRO ($9/month), and the disk is not persistent ([hf]).
- **Deno Deploy:** shuts down after about 20-30 s idle and shows an April 2027 sunset banner (unverified) ([deno]).
- **GitHub Actions / Codespaces:** jobs are capped at 6 h, and the terms forbid this use ([gh-limits], [gh-terms]).

### 1.2 Ranked recommendation

1. **The laptop as a Windows service, with the UI reached over Tailscale.**
   - Fits the user's "no server" wording. Nothing to sign up for, 16 GB RAM, and all four exchanges were reachable from it.
   - Main risk: no data and no alerts while it sleeps, travels on battery, or does its monthly update restart.
2. **A spare Android phone with Termux, only if the user already owns one.**
   - It can stay home and plugged in while the laptop travels.
   - Main risks: Android or manufacturer process killing. Also, node:sqlite on Termux (`process.platform` = 'android') is untested ([termux-node]).
3. **Later, if a free hosted tier is acceptable: Railway Free.**
   - No card and always on.
   - Main risks: the region cannot be chosen (a US region means Bybit 403s), the service stops for the rest of the month once $5 is used, and both RAM and volume are capped at 0.5 GB.
   - The estimated cost for this workload is about $3.3-4.2/month ([railway-plans]).
4. **Oracle Always Free.** Main risks: idle reclamation, a card on file, and scarce A1 capacity.
5. **Northflank Sandbox.** Main risks: a card on file, and undocumented over-$20 behaviour and regions.
6. **Fly.io.** Main risk: going over $5 bills the whole month to the card.
7. **Cloudflare Durable Objects.** Main risks: a rewrite for the Workers runtime, and it is unclear whether messages received on outbound sockets count toward the 100k requests/day limit ([cf-do-price]).

The app is plain Node plus one SQLite file, so moving from option 1 to option 3 or 4 later is a redeploy, not a rewrite (design).

### 1.3 Setting up the top two options

**Laptop: current state** (local `powercfg /a` and `powercfg /qh`, run 2026-12-03):
- The only sleep states available are Modern Standby (S0 Low Power Idle) and Hibernate.
- Lid close is set to Sleep (1) on both AC and battery.
- Idle standby is "never" on AC and 240 s on battery.

**What Modern Standby does** ([ms-standby]):
- It starts when the display turns off: lid close, power button, Sleep or idle timeout.
- First comes the No-CS phase. Power requests block it indefinitely on AC, but for at most 5 minutes on battery.
- After that, desktop apps are suspended. Services are throttled to at most 1 s of activity per 30 s, and from 24H2 they may be suspended outright.
- So 24/7 operation means AC power only.

**Laptop steps.** The user runs these in an elevated PowerShell. Battery (DC) settings are left alone, since nothing keeps it awake past 5 minutes on battery anyway.
1. Set lid close on AC to "Do nothing" ([ms-lid], [ms-powercfg]):
   `powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0`
   then `powercfg /setactive SCHEME_CURRENT`
2. Turn off idle sleep and hibernate on AC: `powercfg /change standby-timeout-ac 0` (already 0) and `powercfg /change hibernate-timeout-ac 0` ([ms-powercfg]).
3. Windows Update:
   - Set active hours to the 18 h maximum, covering trading hours ([ms-restart]).
   - Pause updates for up to 35 days during important weeks ([ms-pause]).
   - Expect about one restart a month, scheduled outside active hours (KB5121772, rolling out gradually). Defender, critical driver, out-of-band and AI component updates can still install immediately ([kb5121772]).
4. Run the app as a service with WinSW v2.14.2 (`WinSW-x64.exe`, MIT, maintained) ([winsw]), so it starts at boot without a login after an update restart. Servy v11.1 is the alternative ([servy]).
5. Install Tailscale on the laptop and the phone (see section 2).
6. Acceptance test: on AC, close the lid for a few hours and check that the app's own reconnect/gap log shows no drops. Lid-closed-on-AC behaviour has never been tested on this HP.

**Phone steps (option 2):**
1. Install Termux from F-Droid or GitHub, not Google Play ([termux]). Then install `nodejs-lts`, which is 24.22.3 ([termux-node]).
2. Disable phantom-process killing ([phantom]):
   - Android 14+: Developer options > "Disable child process restrictions".
   - Android 12L/13: `settings put global settings_enable_monitor_phantom_procs false` via adb.
   - Android 12: the two `device_config` commands, via adb or root.
3. Install Termux:Boot from the same source as Termux. Its boot script runs `termux-wake-lock` first, then starts the app (unverified) ([termux-boot]).
4. Before committing, run a DatabaseSync smoke test on the phone.

**App behaviour these hosts require (design):**
- Reconnect with backoff.
- Send app-level heartbeats:
  - OKX: `ping` when nothing has arrived for under 30 s ([okx-ws]).
  - Bybit: `{"op":"ping"}` every 20 s ([bybit-ws]).
  - Hyperliquid: `{"method":"ping"}`, since the server closes after 60 s ([hl-ws]).
- Backfill over REST after a resume.
- Send one Telegram "offline from X to Y" message after a gap.

### 1.4 What is lost while the laptop sleeps or is off

**No alert is sent during downtime.** Backfill restores history, not timeliness. Signals computed from backfilled data must be marked historical or suppressed, never sent as live alerts (design). WebSocket channels replay nothing. On subscribe they may push current state or slightly stale records, so dedupe after a reconnect ([okx-mdh]).

| Stream | After resume |
|---|---|
| OKX 1m candles | Recoverable back to 2019-12-16T06:09Z via history-candles ([okx-hcandles]) |
| OKX 1s candles (volume-profile backfill) | Recoverable for about 3 months ([okx-hcandles]) |
| OKX trades | Recoverable for about 89-90 days, but costly: about 10k-33k requests per day of history ([okx-htrades]) |
| Settled funding | Recoverable for about 3 months ([okx-fhist]) |
| Predicted funding between settlements, premium | **Lost**: only the current snapshot is available ([okx-funding]) |
| OI | 5m for about 5 days, 1H for about 60 days, 1D since 2024-01-01 ([okx-oihist]). The roughly 3 s WebSocket resolution is **lost** |
| Ticker, bid/ask, mark and index streams | **Lost**. Mark-price candle history exists (unverified) ([okx-markc]) |
| OKX liquidations | Only about the last 23.5 h, via an undocumented REST endpoint, and incomplete ([okx-liqlog]). Anything older is **lost** |
| Bybit allLiquidation | **Lost**. No replay; Bybit REST history was not researched |
| Hyperliquid watched-address events | Not researched |

---

## 2. Free remote access to the UI from a phone

- Alerts already reach the phone through Telegram long polling, which needs no public URL ([grammy-deploy]). The web UI is secondary.
- **Recommended: Tailscale Personal.** It is $0 for up to 6 users with unlimited devices, for non-commercial use ([ts-pricing]).
  - With both devices in the tailnet, the phone opens `http://<laptop-name>:<port>`.
  - Funnel (public exposure) is not needed. It is in beta and listens only on ports 443, 8443 and 10000 ([ts-funnel]).
- The UI has no login. Bind the HTTP server to 127.0.0.1 and the Tailscale address only, never 0.0.0.0, so it is not exposed on public Wi-Fi when the laptop travels (design).
- **Rejected:**
  - **Cloudflare quick tunnels:** no Server-Sent Events support, which the UI uses for push. They also cap in-flight requests at 200 and get a new hostname on every run ([cf-quick]). A named tunnel needs a domain on Cloudflare ([cf-named]).
  - **ngrok free:** 1 GB and 20,000 HTTP requests a month, plus a warning page shown to browsers ([ngrok]).
- If the app later moves to Railway, the UI would be public and would need its own authentication (not researched).

---

## 3. OKX as the primary source

### 3.1 Hosts and connection rules

- **REST host:** `https://openapi.okx.com` is recommended since 2026-05-20, and `www.okx.com` stays supported ([okx-log-0520]).
  - Accounts registered for the US or AU must use `us.okx.com`, and EU accounts `eea.okx.com`; `openapi.okx.com` "will not work" for them ([okx-overview]).
  - `tr.okx.com` is also a regional domain ([okx-log-0520]).
  - Public market data was identical across all of these domains live, so the rule matters only for authenticated calls.
- **WebSocket hosts:** `wss://ws.okx.com/ws/v5/public` and `wss://ws.okx.com/ws/v5/business`, with no port in the URL (443). Port 8443 was due to stop on 2026-10-31; on 12-03 it still connected and sent notice 64010 ([okx-8443]).
- **Connection rules** ([okx-ws]):
  - At most 3 connection requests per second per IP.
  - At most 480 subscribe, unsubscribe or login requests per connection per hour.
  - A connection is dropped after 30 s with no data. Send `ping` when nothing has arrived for under 30 s and expect `pong`.
  - Subscribe arguments may total at most 64 KB.
  - Notice 64008 arrives 60 s before a disconnect for a service upgrade ([okx-notice]).
  - REST limits are per IP, or per IP plus instId for some endpoints. Exceeding one returns error 50011 ([okx-rate]).
- **No importable official Node/TS SDK.** The docs link only python-okx. OKX's official `okx/agent-trade-kit` is an MCP server and CLI, not a library ([okx-org]). Use the built-in WebSocket and `fetch`.

### 3.2 Units ([okx-instr])

| | BTC-USDT-SWAP | ETH-USDT-SWAP |
|---|---|---|
| ctVal | 0.01 BTC | 0.1 ETH |
| tickSz | 0.1 | 0.01 |
| lotSz / minSz | 0.01 | 0.01 |

- Trade `sz` and liquidation `sz` are in contracts; multiply by ctVal to get coins ([okx-htrades]).
- Candles: `vol` is in contracts, `volCcy` in coins and `volCcyQuote` in USDT ([okx-candles-ws]).
- Open interest: `oi` is in contracts, `oiCcy` = oi × ctVal, plus `oiUsd` ([okx-oi]).

### 3.3 WebSocket channels for v1

| Path | Channel | Arg | Cadence | Use |
|---|---|---|---|---|
| /public | `tickers` | instId | at most every 100 ms, on a trade or best bid/ask change ([okx-tickers]) | last price, level touches |
| /public | `mark-price` | instId | 200 ms on change, else every 10 s ([okx-mark]) | mark-based checks |
| /public | `index-tickers` (optional) | `BTC-USDT`, `ETH-USDT` | 100 ms on change, else every minute ([okx-index]) | spot index |
| /public | `open-interest` | instId | about every 3 s when it changes ([okx-oi-ws]) | OI spikes |
| /public | `funding-rate` | instId | every 30-90 s ([okx-fund-ws]) | predicted funding extremes |
| /public | `trades` | instId | one message per taker order; `count` = number of fills; same volume total as `trades-all` ([okx-trades-ws]) | live volume profile |
| /public | `liquidation-orders` | `instType=SWAP` (no instId filter) | a sample, not the total; may arrive out of order; filter on the client ([okx-liq-ws]) | OKX liquidation sample |
| /business | `candle1m` (optionally also `candle1Dutc`, `candle1Wutc`, `candle1Mutc`) | instId | about 2 pushes/s observed, even though the docs say at most 1/s, so dedupe. `confirm=1` arrives about 1 s after the close ([okx-candles-ws]) | close-based signals |
| /business | `mark-price-candle1m` (optional) | instId | (unverified) ([okx-markc]) | |

- Candle channels on /public fail with error 60018 ([okx-candles-ws]).
- `trades-all` is not needed: it sends about 1.7× the messages for the same volume ([okx-trades-ws]).

### 3.4 REST endpoints for v1 (all public, no key)

| Endpoint | Purpose | Limits / depth |
|---|---|---|
| `GET /api/v5/public/instruments?instType=SWAP&instId=…` | ctVal, tickSz | ([okx-instr]) |
| `GET /api/v5/market/history-candles` | Backfill of 1m, 1H, 1Dutc, 1Wutc and 1Mutc bars; 1s bars for the volume profile | 300 bars per call, 20 req/2s. 1m back to 2019-12-16; 1s about 3 months ([okx-hcandles]) |
| `GET /api/v5/market/candles` | Filling short gaps | Latest 1,440 bars only; 300 per call, 40 req/2s ([okx-candles]) |
| `GET /api/v5/public/funding-rate` | Predicted rate, fundingTime, nextFundingTime, caps | 10 req/2s per IP+instId ([okx-funding]) |
| `GET /api/v5/public/funding-rate-history` | Settled rates | 400 per call, about 3 months ([okx-fhist]) |
| `GET /api/v5/public/open-interest` | OI snapshot | 20 req/2s per IP+instId ([okx-oi]) |
| `GET /api/v5/rubik/stat/contracts/open-interest-history` | OI backfill | 100 per call, 10 req/2s. 5m about 5 days, 1H about 60 days, 1D from 2024-01-01 ([okx-oihist]) |
| Optional: `/api/v5/rubik/stat/taker-volume-contract`, `/api/v5/rubik/stat/contracts/long-short-account-ratio-contract` | Per-instrument taker flow and long/short ratio | 100 rows at 5m; history depth not measured ([okx-rubik]) |
| Optional, undocumented: `GET /api/v5/public/liquidation-orders?instType=SWAP&uly=BTC-USDT&state=filled` | Liquidation supplement | About 23.5 h. Removed from the docs in 2023 and may disappear ([okx-liqlog]) |
| Optional: `GET /api/v5/public/market-data-history` | Official daily or monthly zip files for long backfills | 5 req/2s, no auth. Files lag T+2 and use UTC+8 days ([okx-mdh]) |
| Not for v1: `GET /api/v5/market/history-trades` | — | About 89-90 days, 100 per call as documented. At about 3M-10M trades/day this is impractical ([okx-htrades]) |
| Needs an API key: `GET /api/v5/public/economic-calendar` | Macro calendar | 1 req/5s; the last 3 months are free ([okx-econ]) |

**Bars** ([okx-candles]):
- 1m to 4H bars are UTC-aligned.
- The non-utc 6H, 12H, 1D, 1W and 1M bars follow UTC+8, so 1D opens at 16:00 UTC.
- Use `1Dutc`, `1Wutc` and `1Mutc` for previous day, week and month highs and lows. `1Wutc` weeks start Monday 00:00 UTC ([okx-wutc]).
- `1Hutc` and `4Hutc` do not exist; they return error 51000.

**Funding:** settles every 8 h at 00:00, 08:00 and 16:00 UTC. Caps are ±0.375% for BTC and ±0.75% for ETH. The docs say the interval may be adjusted, so derive it from nextFundingTime − fundingTime ([okx-funding]).

**Volume-profile backfill:** use 1s history-candles, at 288 requests (about 30 s) per day. Each second's price is volCcyQuote/volCcy, the volume-weighted price; skip bars with vol=0 ([okx-htrades]). This is an approximation, since each second's volume is placed at one price.

**Why levels come from OKX data:** compared with Binance, daily closes differ by a median of only −$0.10. Daily lows differ by −$27 to +$52, and 1m lows by −$46 to +$37 ([binance-cmp] vs [okx-candles]).

### 3.5 What must be recorded locally

Some data cannot be fetched later, or only for a short window:
- **Liquidations:** the OKX WebSocket sample, the OKX REST supplement (polled at intervals well under 23.5 h) and Bybit allLiquidation. Store them aggregated, for example per minute and price bucket (design).
- **Funding-rate pushes** (predicted rate, premium): OKX keeps only settled rates, for 3 months ([okx-fhist]).
- **OI from the WebSocket, downsampled** (e.g. to 1m): needed for anything finer than 5m beyond 5 days, or at 1H beyond 60 days ([okx-oihist]).
- **Rubik taker volume and ratios**, if used.
- **Volume-profile bins:** aggregate live `trades` into per-day price bins in memory. Do not persist raw trades, which ran at 350-600 messages/s during the selloff ([okx-trades-ws]). The 1s-candle backfill covers only 3 months.
- **The tool's own** level touches, sweeps, signals and Telegram deliveries.
- **1m candles:** store them for speed, though they can always be fetched again.

### 3.6 Alerts that still need Bybit or Hyperliquid

- **Liquidation-cluster alerts:** Bybit `allLiquidation` on `wss://stream.bybit.com/v5/public/linear` ([bybit-ws]). It is the only unsampled free feed (established earlier). It needs a non-US IP ([bybit-guide]). It counts Bybit's liquidations, not OKX's.
- **Watched-address alerts:** Hyperliquid at `wss://api.hyperliquid.xyz/ws` ([hl-ws]).
- **TradFi context:** no other exchange needed. OKX lists US500-USDT-SWAP, US100, SPY, QQQ, XAU, CL and others. SPX-USDT-SWAP is a crypto token, not the S&P 500 ([okx-instr]).
- **Macro calendar:** OKX's endpoint needs a user-created API key. Otherwise a separate free source is needed; none was researched.
- Node's built-in WebSocket got heartbeat replies from all three exchanges live (local probe, 2026-12-03).

---

## 4. TypeScript runtime and libraries

This is a **proposal that needs the user's sign-off**. Pin exact versions: several packages were published on 2026-12-02.

### 4.1 Runtime

- **Node 24.23.0** (an update from the current 24.22.3):
  - Maintenance LTS until 2028-04-30 ([node-sched], [node-dist]).
  - Same major version as Termux's `nodejs-lts` (24.22.3) ([termux-node]).
  - Alternative: Node 26.14.0 (Active LTS).
- **Run .ts files directly.** Type stripping is Stable since v24.12.0 ([node-ts]). Rules:
  - Erasable syntax only: no `enum`, runtime `namespace` or parameter properties. These throw on Node 24, and Node 26.0.0 removed the flag that allowed them ([node-ts26]).
  - Imports include the `.ts` extension, and type-only imports use `import type`.
  - `tsconfig` `paths` aliases do not work.
  - `.tsx` files are not supported by Node; they exist only in the frontend, which Vite builds.
- **tsconfig:** target `esnext`, module `nodenext`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `noEmit` ([node-ts]).
- `--watch` and `--env-file` are stable (unverified) ([node-cli]), so tsx, nodemon and dotenv are not needed.

### 4.2 Dependencies

| Package | Version | Reason |
|---|---|---|
| Global `WebSocket` | built in | WHATWG client, no longer experimental since v22.4.0. It has no ping frames or auto-reconnect, which these exchanges do not need ([node-globals]) |
| `fetch` | built in | REST calls |
| `node:sqlite` (DatabaseSync) | built in, SQLite 3.54.1 | Release candidate. No native build on Windows or Termux, and WAL worked locally. There is no `transaction()` helper, so use BEGIN/COMMIT. `get`/`all`/`run` live on StatementSync, and backup is the module-level `sqlite.backup()` ([node-sqlite]) |
| hono | 4.13.23 | Built-in `streamSSE` for browser push ([hono-stream], [hono-npm]) |
| @hono/node-server | 2.1.11 | Node adapter plus `serveStatic` ([hono-node]) |
| grammy | 1.48.0 | Bot API 10.5; long polling via `bot.start()`; `InlineKeyboard` and `bot.callbackQuery` ([grammy-rel], [grammy-deploy]) |
| react, react-dom | 19.3.1 | UI ([react-npm]) |
| vite | 8.4.1 | Bundler and dev server; needs Node 20.19+ or 22.12+ ([vite-npm]) |
| @vitejs/plugin-react | 6.3.1 | Peer dependency vite ^8 ([plugin-react]) |
| lightweight-charts | 5.3.0 | TradingView charts; no peer dependencies ([lwc-npm]) |
| tailwindcss + @tailwindcss/vite (optional) | 4.3.5 | Needs no config file (setup unverified) ([tw-vite], [tw-setup]). Plain CSS is also fine |
| typescript (dev) | 7.0.2 | Native `tsc --noEmit`. The options above exist in its source, but it was not run locally. It has no programmatic API, so typescript-eslint would need `@typescript/typescript6` 6.0.2, or use TS 6.0.3 instead ([ts7-npm], [ts7-blog], [ts7-opts]) |
| @types/node (dev) | 24.19.4 (unverified) | Matches Node 24 ([types-node]) |
| @types/react / @types/react-dom (dev) | 19.3.3 / 19.3.0 | ([react-npm]) |
| vitest (dev) | 5.1.2 (unverified) | Unit tests for level and signal logic ([vitest-npm]) |
| WinSW (not npm) | v2.14.2 | Windows service wrapper ([winsw]) |

### 4.3 Rejected alternatives

- **ws 8.23.1:** not needed, since all three exchanges use app-level pings. Use it only if protocol-level pings or a WebSocket server become necessary ([ws-readme]).
- **better-sqlite3 13.2.0:** a native module with no Android prebuild, so it would not load on Termux ([bsq-binding]). It bundles the same SQLite 3.54.1. Keep it as the fallback if node:sqlite changes.
- **fastify 5.12.8:** its SSE plugin, @fastify/sse, is still pre-1.0 at 0.6.2 ([fastify-sse]).
- **express 5.3.0:** works, but SSE has to be written by hand, with no advantage ([express-npm]).
- **hono 5.0.0-rc.1:** still a pre-release ([hono-npm]).
- **okx-api 3.2.11 / bybit-api 4.8.7:** pull in axios and ws, which public data does not need ([okx-api-npm]).
- **@nktkas/hyperliquid 0.33.3:** last main-branch commit was 2026-08-02 ([hl-commits]).
- **node-telegram-bot-api 2.5.0:** went through three major versions in 2026 (unverified) ([ntba]).
- **tsx 4.23.15 (unverified), nodemon, dotenv:** replaced by Node's native type stripping, `--watch` and `--env-file` ([tsx-npm]).
- **pm2 7.1.3:** `pm2 startup` has no Windows support, and the recommended pm2-installer's last release was in 2022 ([pm2-startup]).
- **NSSM:** last stable release is from 2014 ([nssm]).
- **node-windows:** last release is a 2022 beta ([node-windows]).
- **OKX `trades-all` channel:** more messages for the same volume.

---

## 5. Open questions for the user

1. **Hosting target.** Does "sunucuda çalıştırmayalım" mean no server at all (laptop or phone only), or no *paid* server?
   - If the latter, it is worth testing Railway Free (no card): deploy a test service, curl the Bybit API from it to check the region, and check that GitHub verification lifts the outbound restriction.
2. **Laptop usage.** Will the laptop stay plugged in at home with the lid-close change applied, or travel with you? If it travels, is there a spare Android phone to host on instead, and which Android version?
3. **Macro calendar.** Will you create a free read-only OKX API key?
   - If yes, the build adds signed OKX requests. It also needs the site your account was registered on (Global, TR, EEA or US), which decides the REST domain for signed calls.
   - If no, a separate free calendar source still has to be researched.
4. **Stack sign-off:**
   - Hono, Fastify or Express?
   - TypeScript 7.0.2 (no ESLint) or 6.0.3 (works with ESLint)?
   - Node 24.23.0 or 26.14.0?
   - WinSW or Servy?

---

[ms-standby]: https://learn.microsoft.com/en-us/windows-hardware/design/device-experiences/prepare-software-for-modern-standby
[ms-lid]: https://learn.microsoft.com/en-us/windows-hardware/customize/power-settings/power-button-and-lid-settings-lid-switch-close-action
[ms-powercfg]: https://learn.microsoft.com/en-us/windows-hardware/design/device-experiences/powercfg-command-line-options
[ms-restart]: https://learn.microsoft.com/en-us/windows/deployment/update/waas-restart
[ms-pause]: https://support.microsoft.com/en-us/windows/pause-updates-in-windows-643e9ea7-3cf6-7da6-a25c-95d4f7f099fe
[kb5121772]: https://support.microsoft.com/help/5121772
[winsw]: https://api.github.com/repos/winsw/winsw/releases
[servy]: https://api.github.com/repos/aelassas/servy/releases
[nssm]: https://nssm.cc/download
[node-windows]: https://registry.npmjs.org/node-windows
[pm2-startup]: https://pm2.keymetrics.io/docs/usage/startup/
[phantom]: https://github.com/agnostic-apollo/Android-Docs/blob/master/en/docs/apps/processes/phantom-cached-and-empty-processes.md
[termux]: https://github.com/termux/termux-app
[termux-node]: https://raw.githubusercontent.com/termux/termux-packages/master/packages/nodejs-lts/build.sh
[termux-boot]: https://github.com/termux/termux-boot
[railway-free]: https://docs.railway.com/reference/pricing/free-trial
[railway-plans]: https://docs.railway.com/reference/pricing/plans
[railway-regions]: https://docs.railway.com/deployments/regions
[railway-aup]: https://railway.com/legal/acceptable-use
[oracle-free]: https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm
[oracle-faq]: https://www.oracle.com/cloud/free/faq/
[nf-pricing]: https://northflank.com/pricing
[nf-docs]: https://northflank.com/docs/v1/application/billing/pricing-on-northflank
[fly-free]: https://docs.fly.io/about/free-plan
[fly-pricing]: https://docs.fly.io/about/pricing
[cf-do-price]: https://developers.cloudflare.com/durable-objects/platform/pricing/
[cf-do-life]: https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/
[cf-node]: https://developers.cloudflare.com/workers/runtime-apis/nodejs/
[gcp-free]: https://docs.cloud.google.com/free/docs/free-cloud-features
[gcp-net]: https://cloud.google.com/vpc/network-pricing
[bybit-guide]: https://bybit-exchange.github.io/docs/v5/guide
[aws-free]: https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html
[azure]: https://azure.microsoft.com/en-us/pricing/purchase-options/azure-account
[koyeb]: https://www.koyeb.com/docs/reference/instances
[koyeb-faq]: https://www.koyeb.com/docs/faqs/pricing
[render]: https://render.com/docs/free
[hf]: https://huggingface.co/docs/hub/spaces-overview
[deno]: https://deno.com/deploy/pricing
[gh-terms]: https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features
[gh-limits]: https://docs.github.com/en/actions/reference/limits
[ts-pricing]: https://tailscale.com/pricing
[ts-funnel]: https://tailscale.com/kb/1223/funnel
[cf-quick]: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/
[cf-named]: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/
[ngrok]: https://ngrok.com/docs/pricing-limits/free-plan-limits/
[grammy-deploy]: https://raw.githubusercontent.com/grammyjs/website/main/site/docs/guide/deployment-types.md
[grammy-rel]: https://github.com/grammyjs/grammY/releases/tag/v1.48.0
[okx-overview]: https://www.okx.com/docs-v5/en/#overview
[okx-log-0520]: https://www.okx.com/docs-v5/log_en/#2026-05-20-new-rest-api-domain-openapi-okx-com
[okx-8443]: https://www.okx.com/docs-v5/log_en/#upcoming-changes-websocket-port-8443-discontinuation
[okx-ws]: https://www.okx.com/docs-v5/en/#overview-websocket-connect
[okx-notice]: https://www.okx.com/docs-v5/en/#overview-websocket-notification
[okx-rate]: https://www.okx.com/docs-v5/en/#overview-rate-limits
[okx-candles]: https://www.okx.com/docs-v5/en/#order-book-trading-market-data-get-candlesticks
[okx-hcandles]: https://www.okx.com/docs-v5/en/#order-book-trading-market-data-get-candlesticks-history
[okx-candles-ws]: https://www.okx.com/docs-v5/en/#order-book-trading-market-data-ws-candlesticks-channel
[okx-wutc]: https://www.okx.com/api/v5/market/candles?instId=BTC-USDT-SWAP&bar=1Wutc&limit=3
[okx-markc]: https://www.okx.com/docs-v5/en/#public-data-websocket-mark-price-candlesticks-channel
[okx-funding]: https://www.okx.com/docs-v5/en/#public-data-rest-api-get-funding-rate
[okx-fhist]: https://www.okx.com/docs-v5/en/#public-data-rest-api-get-funding-rate-history
[okx-fund-ws]: https://www.okx.com/docs-v5/en/#public-data-websocket-funding-rate-channel
[okx-oi]: https://www.okx.com/docs-v5/en/#public-data-rest-api-get-open-interest
[okx-oi-ws]: https://www.okx.com/docs-v5/en/#public-data-websocket-open-interest-channel
[okx-oihist]: https://www.okx.com/docs-v5/en/#trading-statistics-rest-api-get-contract-open-interest-history
[okx-rubik]: https://www.okx.com/docs-v5/en/#trading-statistics-rest-api-get-contracts-open-interest-and-volume
[okx-instr]: https://www.okx.com/docs-v5/en/#public-data-rest-api-get-instruments
[okx-trades-ws]: https://www.okx.com/docs-v5/en/#order-book-trading-market-data-ws-trades-channel
[okx-htrades]: https://www.okx.com/docs-v5/en/#order-book-trading-market-data-get-trades-history
[okx-mdh]: https://www.okx.com/docs-v5/en/#public-data-rest-api-get-historical-market-data
[okx-liq-ws]: https://www.okx.com/docs-v5/en/#public-data-websocket-liquidation-orders-channel
[okx-liqlog]: https://www.okx.com/docs-v5/log_en/#2023-04-03
[okx-tickers]: https://www.okx.com/docs-v5/en/#order-book-trading-market-data-ws-tickers-channel
[okx-mark]: https://www.okx.com/docs-v5/en/#public-data-websocket-mark-price-channel
[okx-index]: https://www.okx.com/docs-v5/en/#public-data-websocket-index-tickers-channel
[okx-econ]: https://www.okx.com/docs-v5/en/#public-data-rest-api-get-economic-calendar-data
[okx-org]: https://api.github.com/orgs/okx/repos?per_page=100&sort=pushed
[binance-cmp]: https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1d&limit=30
[bybit-ws]: https://bybit-exchange.github.io/docs/v5/ws/connect
[hl-ws]: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/websocket/timeouts-and-heartbeats
[node-sched]: https://raw.githubusercontent.com/nodejs/Release/main/schedule.json
[node-dist]: https://nodejs.org/dist/index.json
[node-ts]: https://raw.githubusercontent.com/nodejs/node/v24.23.0/doc/api/typescript.md
[node-ts26]: https://raw.githubusercontent.com/nodejs/node/v26.14.0/doc/api/typescript.md
[node-cli]: https://raw.githubusercontent.com/nodejs/node/v24.23.0/doc/api/cli.md
[node-globals]: https://raw.githubusercontent.com/nodejs/node/v24.23.0/doc/api/globals.md
[node-sqlite]: https://raw.githubusercontent.com/nodejs/node/v24.23.0/doc/api/sqlite.md
[hono-stream]: https://raw.githubusercontent.com/honojs/website/main/docs/helpers/streaming.md
[hono-node]: https://raw.githubusercontent.com/honojs/node-server/main/README.md
[hono-npm]: https://registry.npmjs.org/hono/latest
[react-npm]: https://registry.npmjs.org/react/latest
[vite-npm]: https://registry.npmjs.org/vite/latest
[plugin-react]: https://registry.npmjs.org/@vitejs%2Fplugin-react/latest
[lwc-npm]: https://registry.npmjs.org/lightweight-charts/latest
[tw-vite]: https://registry.npmjs.org/@tailwindcss%2Fvite/latest
[tw-setup]: https://tailwindcss.com/docs/installation/using-vite
[ts7-npm]: https://registry.npmjs.org/typescript/7.0.2
[ts7-blog]: https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/
[ts7-opts]: https://raw.githubusercontent.com/microsoft/typescript-go/typescript/v7.0.2/internal/tsoptions/declscompiler.go
[types-node]: https://registry.npmjs.org/@types%2Fnode/latest
[vitest-npm]: https://registry.npmjs.org/vitest/latest
[ws-readme]: https://raw.githubusercontent.com/websockets/ws/8.23.1/README.md
[bsq-binding]: https://cdn.jsdelivr.net/npm/better-sqlite3@13.2.0/lib/binding.js
[fastify-sse]: https://registry.npmjs.org/@fastify%2Fsse/latest
[express-npm]: https://registry.npmjs.org/express/latest
[okx-api-npm]: https://registry.npmjs.org/okx-api/latest
[hl-commits]: https://api.github.com/repos/nktkas/hyperliquid/commits?per_page=3
[ntba]: https://registry.npmjs.org/node-telegram-bot-api/2.5.0
[tsx-npm]: https://registry.npmjs.org/tsx/latest