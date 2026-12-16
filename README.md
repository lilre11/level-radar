# Level Radar

> **Status: closed (2026-12-15).** The project has been removed from live use and active research; it must not be
> run with the aim of earning income. The server is stopped and the local `.env` is deleted; data and documents are
> kept. Reason for closure and follow-ups: [docs/closure.md](docs/closure.md).
>
> **Portfolio / case study (English):** [PORTFOLIO.md](PORTFOLIO.md) — problem, architecture, S15 research results
> and why the project was closed.

A personal tool that works with OKX BTC-USDT-SWAP and ETH-USDT-SWAP data. It records 1-minute candles, OI, funding and liquidations; computes daily/weekly/monthly levels, nPOC, VWAP and value areas; and shows confluence zones on the chart. By default it produces no trade signals; instead it raises a "level touch alert" whenever the range of a closed 1-minute candle touches any level zone (single levels included) (every alert gets a fixed-rule trade plan written to it; this is a forward test with no proven edge) and optionally sends it to Telegram. The old trade signals (reaction/CRT/breakout) are disabled because they did not pass validation in backtests. It runs on a laptop; after the lid is closed and reopened, or on waking from sleep, it fills in the missing data by itself.

## Requirements

- Node.js 24
- An internet connection (OKX's public endpoints; no API key needed)

## Setup and run

```sh
npm ci
npm run build
npm start
```

Then open http://127.0.0.1:8787 in a browser.

On the first run the database is empty, so 400 days of 1-minute candle history are downloaded. This takes **about 20 minutes**; the UI opens immediately and progress is shown in the "Backfill" section of the System page. On later runs only the time the app was off is filled in.

In the background, 1-hour candles since 2020 are also downloaded (OKX's free history; about 61 thousand candles per symbol). This download starts after the 1-minute history is finished (about 20 minutes after a fresh install) and takes a few more minutes; deep levels (old month/year extremes, the yearly nPOC, etc.) appear only after that. `npm run check:deep` shows whether it is ready (see Deep level check). On later runs, and 2 minutes past every hour, only the newly closed hours are added.

With deep levels the parameter version changes, and the new version takes effect immediately at startup: signals sent before the 1-hour history is complete are recorded under the new version but without deep levels.

If started without internet, the app starts with the last saved instrument info and shows the saved data; once OKX is reachable it fills in the gaps by itself. On the first run (with no saved data) it retries at 5 s → 60 s intervals until OKX is reachable; meanwhile the address answers "starting".

If the app is already running (the port is in use), a second `npm start` opens nothing, prints `Port 8787 is in use: Level Radar may already be running` and exits.

If `npm start` is run without `npm run build`, the API works but the UI is not served; a warning appears in the console.

To stop it, press `Ctrl+C` in the console.

## Development

In two separate consoles:

```sh
npm run dev       # server, restarts on change
npm run dev:web   # UI (Vite)
```

UI: http://localhost:5173 (API requests are proxied to the server on 8787).

Checks: `npm run typecheck`, `npm test`, `npm run build`.

## Settings (`.env`)

Copy `.env.example` to `.env` and edit it. `.env` is not committed to the repository. All fields are optional.

| Field | Default | Description |
|---|---|---|
| `PORT` | `8787` | Server port |
| `HOST` | `127.0.0.1` | Additional listen address (e.g. Tailscale); the server always listens on `127.0.0.1` as well |
| `DB_PATH` | `data/radar.db` | Database file |
| `ALLOWED_HOSTS` | — | Additional allowed `Host` headers, comma-separated `name:port` (e.g. the Tailscale name `laptop:8787`) |
| `TELEGRAM_BOT_TOKEN` | — | Telegram bot token; Telegram is off without it (see below) |
| `TELEGRAM_CHAT_ID` | — | ID of the chat notifications are sent to |

The UI has no login screen. For this reason the server **never binds to `0.0.0.0`**; it will not start if `HOST=0.0.0.0` (or `::`) is given.

## Access from a phone (optional)

With Tailscale's free personal plan, the phone and laptop join the same private network. In `.env`, `HOST` is set to the laptop's Tailscale address (e.g. `100.x.y.z`) and the name to be used on the phone is added to `ALLOWED_HOSTS` (e.g. `ALLOWED_HOSTS=laptop:8787`; case does not matter). On the phone, open `http://laptop:8787`.

The server listens on two addresses: always `127.0.0.1:8787` (the laptop keeps using this address) and `HOST:8787` (if `HOST` is `localhost` or `::1`, no second listener is opened). If Tailscale is off (the address does not exist on the machine), the app still starts and runs on `127.0.0.1`; a warning is written to the console and the Tailscale address is retried at 5 s → 60 s intervals. When the address starts being listened on, it is written to the console.

## Telegram notifications (optional)

Without a token, notifications are off and the app runs normally. The token and chat ID live only in `.env`; they are not written to the database or the log. Do the setup steps **yourself**:

1. In Telegram, write `/newbot` to [@BotFather](https://t.me/BotFather) and create a bot; it gives you a token.
2. Write the token into the `.env` file as `TELEGRAM_BOT_TOKEN=...`.
3. Restart the app (the System page shows "No chat linked").
4. In Telegram, write `/start` to your bot; the bot replies with this chat's ID.
5. Write the ID you received into the `.env` file as `TELEGRAM_CHAT_ID=...`.
6. Restart the app. The Telegram status on the System page becomes "Running".

To try the setup, write `/test` to the bot: the message of the last saved signal (or a fixed example if there is none) arrives with a "TEST" label. The app writes only to the chat in `TELEGRAM_CHAT_ID` and handles commands and buttons only from there. `/start` is answered from any chat while no chat is connected, and only from your own chat once connected; other chats get no reply.

Every signal message sent has "✅ Took it" and "❌ Skipped" buttons; the choice is reflected on the Signals page. When the signal's status changes (TP1, TP2, BE, SL, timeout), a silent follow-up reply is added to the message.

To mute signals and level alerts, write `/mute [min]` (1-1440 min, 60 if omitted): during that time notifications still arrive but make no sound; the reply says "Signals will be silent until HH:MM TRT". `/unmute` turns the sound back on immediately. The mute period is kept in the database and survives a restart. If more than 6 signals arrive in the last 30 min, the flood guard kicks in: the 7th signal and those in the next 30 min arrive silent, and a single warning announcing this is sent (lifted with `/unmute`). Level alerts have a separate counter: 12 per 30 min (see Level touch alerts).

The signal message is checked at send time: a signal that reached an outcome (or hit TP1) while waiting in the queue because Telegram was unreachable is not sent and is written to the log; follow-up messages are not sent either. A signal sent more than 5 min after the candle close gets "⚠️ N min late" as its first line.

Telegram statuses on the System page: "Off — no token", "No chat linked", "Running", "Error" (e.g. invalid token or Telegram unreachable; the app keeps running and retries the connection).

## Level touch alerts

An alert is produced when the [low, high] range of a closed 1m candle touches a zone as it stood at the previous candle's time. The direction is determined relative to the previous 1m close: if it is below the zone it is "touched from below", if above it is "touched from above"; if the close is already inside the zone, there is no alert. The message lists the zone's level labels and the next zone above/below. Duplicate protection: no new alert is raised for a zone whose symbol + direction are the same and whose price range or one of whose levels is shared with an alert in the last 4 hours (level sharing also counts so that single-level zones such as the moving VWAP do not re-alert every minute).

Each alert also records which touch it is of the same zone in the last 24 hours (both directions), and whether it is a **retest** if the previous touch was in the opposite direction (`touch_no`, `retest`; migration 006). The Telegram message gives no confidence score, but it now proposes a fixed-rule trade plan (see the "Trade plan (forward test)" heading below): which zone, from which direction, which touch, whether it is a retest, then the plan line (direction, entry, TP, SL, fee R, or "No trade" and the reason). The plan line does not rest on an edge validated by backtests. The last line shows the last price at send time and its distance to the zone; if the last ticker is older than 1 min, the line is not added.

Telegram has its own flood limit for alerts (12 per 30 min; the excess is sent silent, not dropped); for trade signals 6 per 30 min remains. `/mute` and `/unmute` apply to both. Alerts whose candle is older than 5 min (after sleep/catch-up) are recorded but not sent; minutes filled in via REST during sleep produce no alerts.

### Trade plan (forward test)

A fixed-rule plan is written to every new alert before the message is sent (`plan`, `outcome`, `telegram_msg_id`; migration 007). **This is a forward test and there is no proven edge**: the rules were chosen after seeing results on 100 recorded alerts, and S12 (2020–2025) found no edge under the same direction rule. The only valid evidence is the alerts from now on. The rules, the evaluation criterion and the pass condition are fixed in [docs/alert-forward-test.md](docs/alert-forward-test.md); if they change, the test starts over.

- **Direction:** on a normal touch, from below → Long, from above → Short; a retest flips the direction (retest from below → Short, from above → Long).
- **Entry:** the close of the touching 1m candle.
- **TP:** the mid price of the nearest non-VWAP zone on the direction side, strictly above (Long) or below (Short) the touched zone.
- **SL:** entry ∓ 2 × |TP − entry| (reward:risk = 0.5:1). Gross +0.5R at TP, −1R at SL.
- **Fee cap:** fee R = 2 × fee% × entry / |entry − SL|; fee% is `positionSettings.feePct` in the saved position settings (default 0.05%). If fee R exceeds 0.1, no trade.
- **No-trade reasons:** no non-VWAP zone on the direction side; TP on the wrong side of the entry; fee R > 0.1. No-trade alerts are also sent, but always silent (no notification sound), with a "No trade" line and without entering the flood counter.
- **Outcome tracking:** every 1m candle after the touching candle is checked against the open plan's TP/SL; if both are seen in the same candle it counts as a stop; there is no time limit. Candles filled in via REST after sleep or catch-up also resolve plans (at startup and at the end of every catch-up, open plans are rescanned from the saved candles from the start). Net R = gross R − fee R. When the plan closes, a silent follow-up reply goes to the alert message ("TP hit" / "Stopped out" and the net R).

On the web, the "Alerts" tab shows the last 200 alerts (refreshed every 30 s; amber markers appear on the Panel chart). The list has Direction, Entry, TP, SL, Fee R, Outcome (TP / Stop / Open) and Net R columns; old alerts without a plan show "—", and no-trade rows show the reason. The summary strip above the list computes, from the loaded alerts (with the selected symbol filter), planned trades, closed/open, win %, total and average net R, and the number of no-trade rows; it carries the note "Forward test — no proven edge". Actual fills, slippage and funding are not accounted for. API: `GET /api/alerts?symbol=<instId>&limit=N` (at most 200, newest first).

## Signals page

The Signals page now shows the old, unvalidated signal history read-only (with a warning band at the top). Signals are produced only while the app is awake, at a live candle close. Candles filled in via REST during sleep or time off produce no new signals, but they do resolve open signals.

Which triggers run is determined by the `triggers` list in the signal settings (`reaction` = level reaction, `crt`, `breakout`); the default is empty (`[]`), i.e. no signals are produced. CRT and breakout remain selectable, but are enabled by giving `triggers: ["reaction", "crt", "breakout"]` in `signalSettings`; reaction and breakout run on `timeframes`, CRT on `crtTimeframes`, and the timeframes of a disabled trigger are never evaluated. 1m and 5m can also be selected as timeframes (`timeframes: ["1m", "5m"]`) but the default is 15m/1h/4h; the timeout is measured in candle count (a 1m signal times out in 48 minutes, a 4h signal in 8 days). `triggers` is part of the parameter version: changing it creates a new version.

- List: symbol, trigger, timeframe, family, status and date filters; with "Show unsent candidates", candidates that stayed below the threshold or were filtered are also shown (faded, with their reasons). The "My trades" scope shows only those marked with "Took it".
- Summary strip: the outcome distribution and R values of sent signals only; can be filtered by parameter version.
- Selecting a row opens the chart at the signal's moment, its levels, score components and outcome history; "Took it / Skipped" can also be changed from there. On the Panel chart, signals appear as markers.
- "Position and fee" form: balance, risk percentage and fee per side; position size and net R are computed with them.

## Power and sleep

- Data is collected only while the laptop is awake. After waking from sleep, the streams reconnect and the 1-minute candles are completed; the time off for streams that cannot be retrieved afterwards (liquidations, estimated funding, 1 min OI, taker volume) is listed as gaps on the System page.
- On battery, Windows suspends apps about 5 minutes after the screen turns off; on AC power with the screen on there is no problem.
- If you want it to keep running with the lid closed, the lid-close action can be set to "do nothing" **on AC power only**. If you want, run these commands **yourself, in a PowerShell opened as administrator** (they do not touch battery settings):

  ```powershell
  powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0
  powercfg /setactive SCHEME_CURRENT
  ```

- Set Windows Update active hours to cover the hours you want the tool to run (at most 18 hours).

## Level verification

```sh
npm run verify:levels
```

Compares the daily, weekly, monthly and 4-hour bars built from local 1-minute candles with OKX's UTC bars. If there is no mismatch, the exit code is 0.

## Signal replay

```sh
npm run replay:signals -- --days 30
```

Since triggers are empty by default, regenerating the old signals requires `--set triggers=reaction`.

It runs the saved history of 1-minute candles through the level, signal and outcome engines in order, and lists the signals that would be produced in the last `--days` days, their outcomes and the signal frequency. It opens the database read-only (works in a separate in-memory database) and sends nothing to Telegram. `--warm-days` (default 400) sets the history copied for warm-up; `--all` also lists unsent candidates.

```sh
npm run replay:signals -- --days 30 --end-days-ago 30
```

`--end-days-ago N` (N >= 0, may be fractional, default 0): leaves out the last N days of the source. The window becomes `end = earliest last candle close − N days`, `start = end − --days` (cannot be before the latest common first candle). If the end falls before the first candle, the tool reports an error.

```sh
npm run replay:signals -- --days 30 --set bufferAtr=0.5,minSlAtr=0.4
npm run replay:signals -- --days 30 --set timeframes=1m/5m/15m/1h/4h,triggers=reaction/crt
```

`--set key=value,...` overwrites the signal settings in the source database with values that apply only in the replay (to compare SL variants); the source does not change. Numeric settings (`bufferAtr`, `minSlAtr`, `maxSlPct`, `minR`, `minScore`, `dedupHours`, `timeoutBars`, `breakoutAcceptBars`, `breakoutRetestTo`, `breakoutBufferPct`) take a number; list settings (`timeframes`, `crtTimeframes`: `1m`, `5m`, `15m`, `1h`, `4h`; `triggers`: `reaction`, `crt`, `breakout`) take their items separated by `/` (e.g. `timeframes=1m/5m/15m/1h/4h`; an empty value, e.g. `crtTimeframes=`, means an empty list). An unknown key, a non-numeric value, an unknown/empty/repeated list item and a repeated key give an error; the flag is given once. Overrides appear in the header line and in the trial log (`overrides`), and are reflected in paramHash.

```sh
npm run replay:signals -- --days 30 --control-shift 0.01
```

`--control-shift f` (finite, |f| <= 0.2, default 0) is the control trial: the signal engine multiplies the price of every level (all families: daily/weekly/monthly, VWAP, value area, nPOC, deep, manual) by `(1 + f)` before zones are built; candle data, ATR and tolerances stay the same. If the levels mean anything, results on shifted levels should get clearly worse; if the results do not change with the shift, the advantage does not come from the levels. At 0 the live path is exactly as before. It appears in the header line (`CONTROL`) and in the trial log (`controlShift`); it does not enter paramHash. The shift exists only in the replay (the `SignalEngine` dependency `levelShift` is not provided live).

After the existing "average R" line, the report prints the following over the same set (sent signals with a resolved netR): hit rate, average win/loss, expectancy (= average net R), total net R and the total excluding the best trade, the 95% bootstrap confidence interval for average net R (2000 resamples, fixed seed; "none" if n < 2), and the break-even fee (the one-way fee % per trade at which the average gross R is zeroed; "none" if the gross average is ≤ 0 or any signal has risk 0). Then the "outcomes by rejection reason" table groups all candidates (sent and unsent) by their first rejection reason and gives candidates, resolved, TP1 rate, average gross/net R and the net R 95% interval; this is how you check whether a filter rejects losers or winners (no_target and data_gap candidates are never resolved).

After the rejection table, three more tables are printed:
- **Outcomes by signal timeframe:** for each signal TF (1m → 4h), all resolved candidates (`all`) and only the sent ones (`sent`): n, TP1 %, average gross/net R, net R 95% interval (the same fixed-seed bootstrap).
- **Outcomes by net R planned to TP1:** all resolved candidates, by ranges of planned net R = `netR(rMultiple(entry, SL, TP1), fee)` (the same value as in the engine's minR filter; the fee is `positionSettings.feePct` in the source): `<0.5`, `0.5-1`, `1-1.5`, `1.5-2`, `2-3`, `>=3` (lower bound inclusive, upper exclusive; empty ranges are also shown). The same columns.
- **minR simulation (approximate):** thresholds 0.5 / 1.0 / 1.5. Eligible candidates = resolved and with none of `no_target`, `sl_too_wide`, `data_gap`, `low_score` among their reasons; sent in the simulation = eligible and planned net R >= threshold. n, n per day, TP1 %, average gross/net R and the 95% interval are given. **Approximate:** the conflict (`conflict`) and duplicate (`dedup`) rules are ignored; since these rules depend on sent signals, they would give different results at a different threshold. It is not a real replay; for an exact number run with `--set minR=...`.

Trial log: every run appends a single JSON line to `data/logs/replay-trials.jsonl` (the path can be changed with `REPLAY_TRIALS_PATH`; the folder is created if missing, `data/logs/` is not in git): runAt, fromTs, toTs, days, endDaysAgo, commit, dirty, paramHash (the first 12 hex of the sha256 of the settings-version JSONs used), sent, resolved, avgNet, ci95, breakEvenFeePct, overrides, controlShift. The last line of the output is `trial: run N with these settings, M in the log in total`; that is, how many times it was tried with the same settings and how many times in total. If many settings are tried, the best result can also come out by chance; this number is there to account for that.

Protocol: settings trials are run with `--end-days-ago 30`; the last 30 days are opened only for the final check (without `--end-days-ago` or with 0). The tool does not lock this; the rule is written down. Of the manual levels, only those added before the window end are copied; this way levels added in the held-out period do not leak into the trials. Even in runs that produce no candidates, paramHash reflects the effective settings.

## Volume profile check

```sh
npm run check:profile -- --days 3
```

Builds the volume profile (POC/VAH/VAL) of the last `--days` days from local 1-minute candles and from OKX's 1-second candles and shows the difference in rows. If the POC difference exceeds 2 rows on any day, the exit code is 1. It opens the database read-only. The volume profile of closed days is rebuilt from OKX 1 s candles ~6 min after the day closes (and for days missed at startup); progress is on the System page.

## Deep level check

```sh
npm run check:deep
```

For BTC and ETH, lists the deep levels at the current price (old month/year extremes, old W/M nPOCs, the yearly nPOC, last year's VAH/VAL); for each level, as evidence of being untouched, it writes the time and the price difference of the candle that came closest to the level from the end of the period until today. It recomputes the same list from raw 1H/1m candles without using `DeepTracker` and compares; on a mismatch the exit code is 1. POC is rebuilt only for `source = '1h'` rows. A symbol whose 1H backfill is not finished is written as "not ready". It opens the database read-only.

## Data

All data is in the `data/radar.db` file (not committed to the repository). Keep this file: if it is deleted, the 400-day history is downloaded again from scratch at the next startup, in about 20 minutes.
