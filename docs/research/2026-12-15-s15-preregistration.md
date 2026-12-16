# Pre-registration: S15, alert trade plan structure rules (2026-12-15)

*English translation of the original Turkish document; the rules and numbers are unchanged.*

This document fixes the candidates that change the structure rules (entry, stop, target, time, filter) of the current
alert trade plan **before any code is written and before any new historical results are computed**. The rules and the
decision criterion below are not changed after the results are seen. The frozen live forward test
(`docs/alert-forward-test.md`) is not affected by this; this work is research only.

## Data and scope

- Source: `data/radar.db` (read-only). `candles_1m` is complete for both symbols from 2025-10-29 00:00 UTC to
  2026-12-15 12:44 UTC; `candles_1h` runs from 2020-01-01, with no synthetic rows.
- Alert generation: the app's own engines (`LevelEngine`, `AlertEngine`, `snapshotAt`) are fed by a single-symbol
  replay in an in-memory DB (the path of the S12 generator). The 1m feed starts at 2025-10-29 00:00; the alert engine
  opens at 2025-11-29 00:00 (31 days of warm-up). 1H candles are copied from `radar.db` at the start of every hour, and
  deep levels are built with `refreshDeep`. Settings: `deep1h:ready = true`, `DEFAULT_LEVEL_SETTINGS`, no manual
  levels, `feePct` default 0.05%. Because the engines are independent per symbol, a single-symbol replay produces the
  same alerts as feeding both symbols together (except for ids).
- Speed: the replay cache that preserves the behaviour of S12 is adapted; full-run results are not used until the
  cached and uncached alert lists have been verified to be identical on a short window.
- Evaluation window: alert ts in `[2025-11-29 00:00 UTC, 2026-12-15 12:44 UTC]`. Split (chronological):
  - **Development:** `ts < 2026-07-16 00:00 UTC` (about 7 months)
  - **Validation (holdout):** `ts >= 2026-07-16 00:00 UTC` (about 5 months)
- Known leakage: the 19 resolved trades of the live forward test after 2026-12-12 were seen beforehand; they fall in
  the last days of the validation window. The results of the rules on this historical data have not been computed
  before.

## Realistic execution and cost model (common to all variants)

- Trigger: the alert is generated at the close of the touching 1m candle. The earliest entry is **the open of the next
  1m candle** (`ts + 1 min`). The entry is assumed to be a market order; **1 tick** of adverse slippage is applied
  (BTC 0.1; ETH 0.01).
- Fee: 0.05% taker per side (round trip `0.0005 × (entry + exit)` in price units).
- Exit slippage: 1 tick adverse on TP/SL and time-stop exits as well.
- Funding: only **settled** (`kind='settled'`) rows in `radar.db` are applied, if `funding_time` falls within the
  entry-exit interval (including the open of the entry candle, including the close of the exit candle); long pays a
  positive rate, short does the opposite. Settled rows start on 2026-09-05; before that funding is taken as 0 and this
  is reported as a limitation. A sensitivity without funding is also reported.
- If both TP and SL are seen in the same 1m candle, **SL** is counted first (conservative). The scan starts including
  the entry candle.
- If the entry price (after slippage) is already beyond the TP, or at or beyond the SL, the trade is skipped.
- Definition of R: the risk unit per trade is `|entry fill − SL level|` (price). Net R = `[direction × (exit fill −
  entry fill) − fee − funding] / risk`. Slippage is included in the fill prices; fee and funding are deducted
  separately.
- Trades that are not closed at the end of the window do not enter the primary statistic; they are counted as "open".
- Time stop: the entry bar counts as the 1st minute; the H-minute limit is the close of the H-th 1m candle counted from
  the entry bar. If TP/SL was seen up to and including that candle, it takes precedence; if not, the exit is at the
  close of that candle with 1 tick adverse.

## Variants

In all variants the direction and level fields are read from the live `plan` field of the generated alert record.
Alerts with `plan.skip !== null` have no production target; all variants (H0–H10) skip these alerts.

- **H0 — Frozen plan (baseline):** The live plan as is: direction `plan.dir`; TP `plan.tp`; SL `plan.sl`; entry at the
  next candle's open; no time limit. To show the difference from the live close entry, an informational "entry at
  close" measurement is also reported (not used for the decision).
- **H1 — Zone invalidation stop:** Direction `plan.dir`, TP `plan.tp` (the production target). The SL is placed beyond
  the opposite edge of the touched zone by an overshoot: long `zoneLow − buffer`, short `zoneHigh + buffer`;
  `buffer = max(1 tick, 0.0005 × plan.entry)`. There is no extra RR filter or fee cap (the cost of small stops is
  already visible in net R). Entry at the next open.
- **H2 — H1 + far target (≥1.5R):** The stop and direction of H1. The decision is made with the raw next open (before
  slippage): for long, `plan.tp − open ≥ 1.5 × (open − SL)` and `open > SL`; for short, `open − plan.tp ≥ 1.5 × (SL −
  open)` and `open < SL`. If the condition is not met, no trade. Slippage is applied afterwards.
- **H3 — H0 + 240 min time stop:** The H0 rule, but if neither TP nor SL is seen within 240 minutes (4 hours), the exit
  is at the close of the 240th candle.
- **H4 — H0 + confirmed entry (rejection close):** The 30 candles after the alert candle are scanned. For long, if a
  candle closes back above `zoneHigh` (for short, below `zoneLow`), there is confirmation; the entry is made at **the
  open of the candle after the confirmation candle**. If the raw SL condition (`long: l ≤ plan.sl`, `short: h ≥
  plan.sl`) is seen first in the same candle, it is cancelled even if there is confirmation. If there is no
  confirmation within 30 candles, no trade. TP/SL are the levels of the production plan; if the entry after
  confirmation is already beyond TP/SL, it is skipped. If the confirmation is on the 30th candle, the entry is at the
  open of the next candle.
- **H5 — H0 + no re-entry into the same zone after a stop:** On top of the H0 results, alerts are processed
  chronologically within a symbol (by id order at the same ts). If an earlier alert that matches the alert's zone
  (ranges intersect, ends included, or there is a common member id) and the same symbol, and that **closed with SL** in
  H0, has an exit candle close `exitTs ≤ alert.ts` and `alert.ts − exitTs ≤ 24 hours`, the new alert is skipped. Even
  if the earlier alert was itself skipped by H5, its H0 stop exit is used in the matching.
- **H6 — H0 + single position (BTC + ETH together):** The H0 rule; at most one open trade at a time across the two
  symbols. A position is occupied from the open of its entry candle to the close of its exit candle; a new trade whose
  entry open is before the `occupied end` is skipped. At the same ts the order is BTC then ETH (id order). A trade left
  open at the end of the window is counted as occupied forever.
- **H7 — H0 + touched zone without VWAP:** The trade is taken if none of the members in the alert's zone has
  `family='vwap'`; otherwise it is skipped.
- **H8 — H0 + zone containing only HTF/deep levels:** The trade is taken if at least one of the zone members is of
  these types: `NPOC_W, NPOC_M, NPOC_Y, NMH, NML, NYH, NYL, VAH_Y, VAL_Y`.
- **H9 — Reverse direction (control):** The direction is the opposite of `plan.dir`; TP is the original `plan.sl`, SL
  is the original `plan.tp` (that is, target and stop swap places). Entry at the next open; the cost model is common.
- **H10 — H0 + 1h trend filter:** Closed UTC hourly closes are built from the 1m candles; EMA20 and EMA50 are computed
  starting from the first close with `α = 2/(n+1)`. At the alert ts, the last completed 1h candle whose close is `≤ ts`
  is used (skipped if there are fewer than 50 completed hours). For long EMA20 > EMA50, for short EMA20 < EMA50;
  equality is skipped.

## Metrics and decision

- For each variant, each window (development, validation, all) and each symbol/direction: number of resolved trades,
  number of open trades, skip reasons, hit rate, mean net R, sum of net R, median, mean holding time, mean fee R, mean
  funding R, mean gross R (after slippage, before fee/funding), maximum R drawdown.
- Main uncertainty measure: the 95% confidence interval of mean net R from a bootstrap clustered by trading day (UTC);
  B = 2000 resamples, fixed seed 20261215. The sample size is the number of trades.
- **Candidate condition (cannot be changed):** The number of resolved trades in the validation window ≥ 100, mean net
  R > 0, and the lower end of the day-clustered bootstrap 95% confidence interval > 0. A variant that meets this
  condition is, because of multiple testing across the 10 candidates, still only a **candidate**; before going live it
  must pass a separate forward test with new forward alerts (compared against real fills/slippage).
- The rules are not changed according to the results; the results are reported as they are, even if negative. The live
  frozen plan and the forward test rules are not changed for the duration of this work.
