# Merged reviewer questions: Level Radar design (2026-12-03)

Totals: 12 corrections, 1 user question, 13 author decisions, 7 minor decisions, 10 already answered. Some corrections fix places where the design contradicts itself, using a fix the research supports. Figures the reviewers estimated, and the research does not confirm, are marked as estimates where they appear.

## Corrections

### C1. Late OKX liquidation entries can fire live alerts (high)
- **Question:** How are OKX `liquidation-orders` entries with an old `ts` kept out of live alerts, the score and the composite events?
- **Why:** R1 §1 #17 and its raw data show that in the first 180–300 s after subscribing, about half the entries were stale: 25 of 57 were over 60 min old, and the oldest was about 318 min. The docs say the feed is "not necessarily in chronological order". Whether this continues in steady state is unknown. The design filters old records only on reconnect (§8). So #14/#15 (sound), the §10.4 liquidation component and #31 could count events hours old, which is the §2 failure of presenting missed data as live.
- **Fix:**
  - Store each entry by event `ts`, deduplicated on (instId, ts, side, sz, bkPx).
  - Only entries with arrival − ts ≤ 2 min feed #14/#15, §10.4 and #31. Older ones are stored and shown in the panel only.
  - Mark #17's OKX row as provisional, since entries can arrive about 5 h late. Optionally recompute it after a delay as well.
  - Filter on the exact instId (`BTC-USDT-SWAP`, `ETH-USDT-SWAP`).
  - Side: use `posSide` when it is long or short. In net mode, `side=sell` means a long was liquidated (R1 §5.6, an inference; confirm it with recorded fixtures).
- **Section:** §6.1, §8 Rules, §10.4, §11 #14/#15/#17/#31

### C2. The wake path skips the startup summary (high)
- **Question:** Does waking from sleep run step 8, and how short can a gap be and still count as online?
- **Why:** The §8 wake path repeats steps 3–7 only. But §10.6 and §12.4 report offline outcomes and the offline duration only through the step 8 summary. On Windows, closing the lid means sleep, and the §14 autostart runs only at logon, so a user who sleeps the laptop never sees them. R2 §1.3 asks for one "offline from X to Y" message after each gap.
- **Fix:**
  - A wake after a gap of 5 min or more runs steps 3–8.
  - Shorter gaps (WS reconnects, brief sleeps) count as online. Outcomes found in the backfill are sent as normal follow-up replies.
  - A TF close processed within 60 s of the bar end can still produce a signal; a later one produces none.
  - The "day turnover" summary goes out at 00:00 UTC if the app is running. Otherwise it is folded into the first summary after that time.
- **Section:** §8, §10.6, §12.4, §14

### C3. Hole between the REST backfill and the first WS candle (high)
- **Question:** How are the 1m candles between the end of the backfill and the first WS candle filled, at startup and after every wake?
- **Why:** §8 runs the backfill (step 3), recomputes (steps 4–6), and only then connects the WebSockets (step 7). R2 §1.4 says WS channels replay nothing, while 1m candles can always be fetched again over REST. The first run takes minutes (history-candles: 20 req/2 s per IP, shared by both symbols). `candles_1m` is the single source of truth, so a permanent hole corrupts the higher TFs, the profiles and VWAP, and it repeats on every wake.
- **Fix:**
  - Connect the WebSockets first and buffer `confirm=1` candles.
  - Backfill with history-candles (or `candles` for short gaps) up to the first buffered ts, then drain the buffer.
  - Write to `gaps` only the streams that cannot be recovered: liquidations, predicted funding, OI finer than 5m, and taker volume derived from trades.
- **Section:** §8 steps 3–7 and the wake path

### C4. Hyperliquid snapshots on (re)subscribe (medium)
- **Question:** How do Hyperliquid snapshot messages avoid firing #18 on every startup and wake?
- **Why:** R1's raw data, from the Hyperliquid subscription docs and confirmed, shows two things. The first `userFills` message is `isSnapshot:true` and holds recent fills. On reconnect, missed data comes back in the snapshot acknowledgement. §8 re-subscribes on every startup and wake. Also confirmed: an agent-wallet address returns empty results, so an address the user types may silently watch nothing.
- **Fix:**
  - Treat snapshot and acknowledgement payloads as state sync only: update the stored per-address snapshot and send no alert.
  - Alert only on incremental messages after the subscription.
  - Classify open, increase, reduce and close by diffing against the stored `clearinghouseState`.
  - When an address is added, call `clearinghouseState` once and warn in the UI if the result is empty (possibly an agent wallet).
- **Section:** §6.3, §8, §11 #18

### C5. Touch detection differs from the research and from §9.2 (medium)
- **Question:** Should level touches come from ticker crossings (§9.5) or from candle high and low?
- **Why:** R1 §5.1 defines a touch as Low ≤ L ≤ High on the live candle, and §9.2 uses that rule for nPOCs. §9.5 and #20/#21 instead use ticker crossings. `tickers` pushes at most every 100 ms, and only on a trade or a best bid/ask change (R2 §3.3). A wick between two pushes is therefore missed, and #19 can fire where #20/#21 do not.
- **Fix:** Use one rule for #19–#22: the forming 1m candle's cumulative high or low (from the `candle1m` pushes) reaches or contains the level. Keep `tickers` for #3 and the UI price.
- **Section:** §9.5, §11 #19–#22 (compare §9.2)

### C6. Laptop power settings are missing (medium)
- **Question:** Which power settings does §14 need for 10–12 h a day of running?
- **Why:** R2 §1.3 measured this laptop:
  - Closing the lid puts it to sleep, on AC and on battery.
  - On battery, idle standby starts after 240 s.
  - In Modern Standby, desktop apps are suspended, and on battery nothing keeps the machine awake beyond 5 min.

  So "open" hours on battery with the screen off, or with the lid closed, produce no alerts and no warning.
- **Fix:**
  - State in §14 that alerts flow only while the laptop is awake, and best on AC.
  - Optional, run by the user if the lid will be closed on AC: `powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0`, then `powercfg /setactive SCHEME_CURRENT`.
  - Leave the battery settings unchanged.
  - Set Windows Update active hours (18 h maximum).
  - Add R2's lid-closed-on-AC run to the §17 sleep test.
  - Builder note, not from the research: Task Scheduler tasks default to "start only on AC", "stop if on battery" and a 3-day limit. `install-autostart.ps1` should turn these off.
- **Section:** §14, §17, §2

### C7. The level check uses the wrong reference (medium)
- **Question:** What are the computed levels checked against in the smoke test and the Phase 1 "done" gate?
- **Why:** R2 §3.4 says OKX's non-utc 1D/1W/1M bars follow UTC+8 (1D opens at 16:00 UTC); only `1Dutc/1Wutc/1Mutc` match the design's UTC boundaries. The research does not say which alignment OKX's web chart uses, so a visual check can pass or fail wrongly.
- **Fix:** Add an automated check. Compare the locally built D/W/M and 4h OHLC with REST `history-candles` for `1Dutc/1Wutc/1Mutc` and `4H` over the last N periods. Both come from the same source, so they must match exactly. Make the chart check optional.
- **Section:** §17 Live smoke test, §18 Phase 1

### C8. The "small sample" threshold is 30, but the research says 100 (medium)
- **Question:** How many decided signals does a stats row need before it is shown as meaningful?
- **Why:** R1 §5.7 (MQL5) says to judge a trigger only after ≥100 decided signals, and §21 also says about 100. Yet §13.2 dims only rows below 30. Most trigger × TF × family cells will stay under 100 for months, which invites early conclusions on the tool's core question (§1).
- **Fix:** Mark rows with fewer than 100 decided signals "small sample". Timeouts and ambiguous outcomes do not count as decided. Show n on each row; a Wilson interval for the hit rate is optional.
- **Section:** §13.2

### C9. #31 needs mark vs index, which is never collected (low)
- **Question:** Where does #31's "mark < index" test get its data?
- **Why:** §6.1 subscribes to neither `mark-price` nor `index-tickers`, though R2 §3.3 lists both. According to R2 §3.5 and its raw data, the funding-rate data already includes `premium`.
- **Fix:** Use `premium < 0` from the `funding-rate` channel, which is already subscribed, as the mark < index test. Add `mark-price` or `index-tickers` only if that field proves unusable.
- **Section:** §6.1, §11 #31

### C10. #12 funding change: the rule is not chosen and can cross a settlement (low)
- **Question:** Which funding-change rule does #12 use, and can its lookback cross a funding settlement?
- **Why:** R1 §1 #12 and §7 Q10 note that CB's UI fires on a sign flip while its code fires on |Δ| ≥ 0.02 pp between 5 min polls, so one has to be picked. The design uses both with a 1 h lookback, and §19 does not list it. OKX's predicted rate is `method=current_period` (R2 raw data) and restarts at each 00/08/16 UTC settlement. A 1 h lookback across that boundary can fire on the rollover alone.
- **Fix:** Never compare values across a `fundingTime` boundary. Keep both conditions, since the event is panel-only and cheap, and add this choice to §19.
- **Section:** §11 #12, §19

### C11. #30/#24 leave out half days, and the US500 index source is unverified (low)
- **Question:** How are NYSE half days handled, and is OKX US500-USDT-SWAP a valid S&P 500 reference during NYSE hours?
- **Why:** R1 §5.6 says NYSE regular hours end at 13:00 ET on half days, and #30/#24 leave this out. R2 §3.6 only confirms that OKX `US500-USDT-SWAP` exists; its index source was not researched. R1 §1 #30 did verify that Hyperliquid `xyz:SP500` uses the spot index during the cash session.
- **Fix:** Gate the hours with a holiday and half-day list, or with Binance `/fapi/v1/tradingSchedule` (R1 §1 #24). At build time, check what OKX US500's index is made of. If it does not follow the cash index during NYSE hours, use Hyperliquid `xyz:SP500`, which is already connected.
- **Section:** §6.1, §11 #24/#30, §20

### C12. Lightweight Charts attribution and the zone bands (low)
- **Question:** How are the attribution requirement and the semi-transparent zone bands implemented?
- **Why:** R1 §4 says attribution needs both the NOTICE text and a link to tradingview.com; `attributionLogo` covers only the link. No packaged rectangle or band plugin exists, yet §13.1 cites "official plugins" for the bands.
- **Fix:** Show the NOTICE text on the System page and keep the logo. In v1, draw zones as two price lines, or adapt the official `bands-indicator` or `rectangle-drawing-tool` example as a series primitive.
- **Section:** §13.1

## User questions

### U1. Approval of the stack (§15) and the decision list (§19) (high)
- **Question:** Do you approve the §15 packages and the §19 decisions as written? If not, which ones should change? (Your message already confirms hosting on the laptop.)
- **Why:**
  - The header says "draft, awaiting approval", and §15 says "approval required".
  - The project rules require sign-off on stack decisions, and R2 §5 #4 left TS 6 vs 7, Node 24 vs 26, Hono and WinSW to the user.
  - The scaffold depends on these choices: Hono, grammy, React + Vite + Tailwind, TS 6.0, node:sqlite and no ESLint.
  - Phase 2 depends on the score weights, the 1.5R filter and the 2+12 breakout rule.
- **Recommended:**
  - Approve as written. The plan then adds an explicit check before installing dependencies, with exact versions pinned via `npm view`.
  - §19 #11 reads #10 as a z-score rather than CB's ratio. Keep the z-score. The claim that "a ratio of 4.00 never fires" is unverified, and R1 §1 #10 reads 4.00 as CB's ratio. In Phase 3, run both versions on the 60-day 1H OI backfill and show how often each would have fired.
- **Section:** Header, §15, §19

## Author decisions

### A1. Which level snapshot a trigger uses (lookahead, nPOC retirement) (high)
- **Question:** Is a trigger candle checked against the levels at its open, or as recomputed at its close? The same question applies to TP selection and `levels_snapshot`.
- **Why:** If levels are recomputed at the close, a 15m/1h/4h candle ending at 00:00 UTC (and on Mondays and the 1st) sees PDH, PDL, DO, VAH, VAL, POC, PWH and PMH built from a period that includes itself. Its own high becomes the PDH, and it "sweeps" that level. That is lookahead (§2). Separately, an nPOC retires on its first 1m touch (§9.2). By the time a candle that touched it closes, the nPOC is gone, so nPOC reactions can never fire.
- **Decision:** Freeze the static levels, nPOC untouched status and zone membership as of the trigger candle's open; every TF boundary lines up with the D/W/M boundaries. Use VWAP's value at the close. Use this one snapshot for triggers, TP selection and `levels_snapshot`. Add a §17 test at the 00:00 UTC boundary.
- **Section:** §9.2, §9.4, §10.1, §10.2, §2, §17

### A2. Triggers on zones or single levels, what "L" is, and dedup identity (high)
- **Question:**
  - Do triggers run on zones or on single levels?
  - For a zone, is L the near edge, the far edge or the centre?
  - When several qualify, which one owns the signal?
  - Zones are rebuilt every minute. What makes two signals "the same level" for the 4 h rule?
- **Why:**
  - Every §9.1 level qualifies on its own, so the §10.1 clause "zone with score ≥ 2" adds nothing as written, and checking both gives duplicates.
  - The choice of L moves entry, SL and TP.
  - Greedy merging of neighbours (§9.4) can chain zones far wider than tol.
  - Assigning multi-family signals to families is the tool's core output (§1, §13.2).
  - Moving VWAP breaks zone identity, so the 4 h dedup cannot match.
- **Decision:**
  - Run triggers per zone only; a standalone level is a one-family zone.
  - Reaction at resistance: high ≥ zone_low, close < zone_low, and high ≤ zone_high + tol. Mirror this for support.
  - Breakout: a close at least 0.1% beyond the far edge.
  - If several zones qualify, take the one nearest the wick extreme and list the others in the rationale.
  - Cap zone width at 2×tol; past that, start a new zone.
  - Store every member level and family. In the stats, count the signal under each member family and add an "family count" column.
  - Dedup key: any shared member level ID plus the same direction within 4 h.
- **Section:** §9.4, §10.1, §10.2(a)/(c), §10.3, §13.2

### A3. CRT mechanics (high)
- **Question:**
  - (i) Are the mother and the sweep on the same TF, or can a 15m candle sweep a 1h/4h mother?
  - (ii) Is the sweep checked before the mother-update rule?
  - (iii) What if the close is already past the mother's 50%, or one candle sweeps both ends?
  - (iv) Is the "CRT sweep" event sent for a 1h sweep when #23's chips leave out 1h?
- **Why:**
  - The sweep candle itself meets the update rule ("high ≥ mother high → new mother"). If the update runs first, no sweep is ever detected.
  - The TF choice changes how often CRT fires (by roughly 10×, a reviewer estimate), and it sets which ATR, 48-bar timeout and recorded tf apply.
  - An entry past 50% puts TP1 behind the entry, which gives negative R.
  - CRT carries the most score points (30).
- **Decision:**
  - CRT signals run on 1h and 4h only, with mother and sweep on the same TF; 15m produces no CRT signal. Signal TFs are separate from #23's chips.
  - Test the sweep against the mother as it stood before the current candle and take TP1/TP2 from that mother. Only then apply the update rule.
  - If both ends are swept, send the event only.
  - If the entry is already past 50%, TP1 = the mother's opposite end, as the only target.
  - The fallback event fires only for TFs enabled in #23.
  - Invalidation (a close beyond the swept end) only stops further CRT signals from that mother. Open signals resolve by SL/TP alone, so no new state is needed.
- **Section:** §10.1, §10.2(b), §10.6, §11 #23

### A4. TP targets (high)
- **Question:** Which levels or zones can be TP targets, at what price, and what happens when there is no TP1 or TP2?
- **Why:** None of this is defined today. A moving VWAP, or a level within tol of the entry, as TP1 gives R near zero. At an all-time high, or with nothing inside the ±8% window, there is no target at all. With about 8–12 active levels near price, many 1h/4h candidates may fail the 1.5R filter. That is the reviewer's rough estimate, and tracking filtered candidates (A5) will show whether it holds.
- **Decision:**
  - Targets are zones from the frozen snapshot (A1), excluding the trigger zone and any zone whose near edge is within tol of the entry.
  - The TP price is the near edge of the target zone.
  - Keep "nearest target, then the 1.5R filter" as written.
  - No TP1: record the candidate as dropped (`no_target`).
  - No TP2: the whole position exits at TP1 (R = R1).
- **Section:** §10.2(a)/(c), §10.3, §9.1

### A5. Unsent candidates: outcomes, precedence and dedup (high)
- **Question:**
  - Are unsent candidates tracked for outcomes like sent signals? These include filtered (R<1.5), dropped (SL>3%), low_score, dedup-suppressed and lower-TF losers.
  - Which state wins when several reasons apply?
  - Does an unsent candidate open the 4 h dedup window?
- **Why:**
  - §10.3 and §10.4 store filtered and low_score candidates but never say they get outcomes.
  - §10.4 promises to calibrate weights from results. That needs outcomes below 50 too, because results above 50 alone are a biased sample.
  - If a filtered candidate opens the 4 h window, a later valid signal at the same level is blocked without notice.
- **Decision:**
  - Store every candidate with sent=false and the full list of reasons, and track its outcome the same way.
  - Primary state precedence: dropped (no target or SL > 3%), then filtered (R), then dedup, then low_score.
  - Only sent signals open the 4 h window.
  - Stats show sent signals by default, with a toggle for the rest.
- **Section:** §10.3, §10.4, §10.6, §13.2

### A6. Outcome edge cases and ambiguous bars (medium)
- **Question:** How are these cases resolved?
  - After TP1, one 1m bar touches both TP2 and the entry.
  - The bar that hits TP1 also touches the entry.
  - What R and hit-rate treatment does "ambiguous" get?
  - A timeout after TP1.
  - Should ambiguous bars be resolved with finer data?
- **Why:**
  - "Never a win" conflicts with cases where TP1 is already banked, and each choice moves average R and TP1%.
  - R1 §5.7 suggests settling ambiguous bars with finer data; it labels this an inference.
  - R2 §1.4/§3.4 says OKX 1s history-candles are kept for about 3 months.
  - Every ambiguous outcome reduces the decided count that C8 depends on.
- **Decision:**
  - Scan from the first 1m bar after the trigger close.
  - For an ambiguous bar, fetch that minute's 1s candles (one request) and resolve by first touch. Keep "ambiguous" only if both are hit in the same second.
  - An ambiguous outcome before TP1 never counts as a win. It is left out of the decided count and the hit-rate denominator (consistent with C8), but counts as −1R in average R.
  - After TP1, a bar that touches both TP2 and entry counts as BE (0.5·R1).
  - BE checks start on the bar after TP1.
  - A timeout after TP1 = 0.5·R1 + 0.5·R(close).
  - TP1% counts every signal that reached TP1, whatever its final state.
- **Section:** §10.6, §12.3

### A7. Several triggers on one symbol and close (medium)
- **Question:** What happens in these cases?
  - Same direction: a PDH sweep that is both (a) and (b).
  - Opposite directions: an outside bar that sweeps both support and resistance, or an (a) SHORT alongside a (c) LONG.
  - Opposite directions on different TFs that close together.
- **Why:** Without a rule, the engine sends duplicate or contradictory signals. Which trigger owns the signal changes the per-trigger stats. Read literally, "highest TF wins" suppresses a 15m LONG because a 4h SHORT fired at another level.
- **Decision:**
  - Keep one candidate per direction per symbol × close.
  - Within one direction, the highest TF wins, then CRT ranks above reaction and breakout (which rank equal). The others are noted in the rationale.
  - Opposite directions on the same close timestamp: record both with reason "conflict" and send neither.
  - "Highest TF wins" applies only within one direction.
- **Section:** §10.2, §10.3

### A8. Breakout acceptance details (medium)
- **Question:**
  - (i) Does the 12-bar retest window start after the 2 acceptance bars?
  - (ii) Does a close back across the level after acceptance cancel the setup?
  - (iii) Is there one signal per setup, or one per retest?
  - (iv) Can VWAP and nPOCs be breakout levels?
  - (v) May the SL sit inside the retest candle's wick?
- **Why:** Each choice changes how often (c) fires and its R distribution. VWAP moves, and an nPOC retires when the breakout touches it, so the retest would target a level that has moved or no longer exists. An SL inside a wick that has already traded is too tight.
- **Decision:**
  - The retest window is bars 3–14 after the breakout.
  - Any close back across the level cancels the setup.
  - One signal per setup.
  - Freeze the level price at the breakout candle (A1), and exclude VWAP from (c).
  - Place the SL beyond whichever is farther, the level or the retest candle's extreme, plus 0.25·ATR14.
- **Section:** §10.2(c), §11 #33

### A9. Which settings bump param_version (medium)
- **Question:** Does only the "Signal settings" block bump the version, or do level settings, manual levels and balance/risk too?
- **Why:** §10.4 and §13.3 bump the version on signal settings only, yet level settings change which signals fire. Bumping on every manual-level edit would split the stats into tiny buckets, when reaching about 100 per trigger already takes months (§21).
- **Decision:**
  - Bump for anything that changes signal generation or scoring: signal settings, level sources on/off, nPOC limits, confluence tolerance and profile row size.
  - Do not bump for manual-level edits (they are captured in `levels_snapshot`), balance/risk, or event and notification settings.
  - Store each version's full settings JSON.
- **Section:** §2, §7.1, §10.4, §13.2, §13.3

### A10. Macro guard: does the signal always go out? (medium)
- **Question:** Inside a macro window, is the signal always sent, or can the −15 penalty push it below 50?
- **Why:** §10.3 says the signal "is sent anyway", while §10.4 subtracts 15 points against a send threshold of 50. The two contradict each other.
- **Decision:** Apply the −15 and let the threshold decide. Reword §10.3 to mean "no hard block". Add the macro warning line whenever the signal is sent.
- **Section:** §10.3, §10.4

### A11. Gross or net R (fees) (medium)
- **Question:** Should R and the 1.5R filter be gross or net of trading costs?
- **Why:** Fees take a much larger share of a 15m stop than of a 4h stop. The reviewer estimates about 0.10% round trip at OKX's regular taker rate; the research does not cover fees. Gross R makes 15m look comparable to 4h, which distorts the TF comparison that is the tool's purpose (§1).
- **Decision:** Add a per-side fee setting (default 0.05% taker, no slippage), which the user can set to their own tier. Show net R next to gross R in the stats. Keep the 1.5R filter on gross R as written.
- **Section:** §10.6, §10.3, §13.2

### A12. Trigger distance tolerance should depend on the TF (low)
- **Question:** Should the check that the wick extreme is within tol of the level scale with the trigger TF?
- **Why:** tol uses ATR14(1h) for every TF. On 4h candles it rejects many real sweeps whose wicks pass the level by more than 0.15%. On 15m it can be wider than the whole candle. So the number of 4h signals ends up set by a constant that has nothing to do with 4h.
- **Decision:** Keep the 1h-based tol for building zones. For the trigger proximity check, use max(0.15% × price, 0.25 × ATR14(trigger TF)).
- **Section:** §10.1, §9.4

### A13. #30 thresholds (low)
- **Question:** Should #30's thresholds change?
- **Why:** The reviewer estimates that a 5-min move of ≥0.8% in crypto together with ≥0.5% in US500, in opposite directions, will almost never happen; this estimate is unverified. The values are CB's defaults (R1 §1 #30, §5.6), the reference that the user's list mirrors.
- **Decision:** Keep CB's values; they are adjustable. In Phase 4, count how often they would have fired on the last 3–6 months of OKX 1m history. If it is less than about once a month, propose looser values to the user (for example 15 min, BTC ≥ 0.6%, US500 ≥ 0.3%).
- **Section:** §11 #30

## Minor decisions

### M1. Missing taker-buy coverage (medium)
- **Question:** How is the taker-share score component handled when the trigger candle's taker data is missing or partial?
- **Why:** Taker volume exists only from the live `trades` channel. OKX candles do not carry it, and backfilling it from history-trades is impractical (R2 §3.4). After a startup or wake, trigger candles have partial or null coverage. Scoring that as 0 biases the score and its calibration.
- **Decision:** Aggregate `trades` into 1m `taker_buy_coin`, with a coverage flag for each minute. If coverage of the trigger candle is incomplete, store the component as "unknown" in `score_parts` and leave it out of the score rather than scoring it 0. Use a rubik `taker-volume-contract` backfill only after checking how far back it goes.
- **Section:** §6.1, §7.1, §10.4

### M2. Signals jump the Telegram queue (low)
- **Question:** How does a signal meet the ~3 s target when many messages land on the same bar boundary and Telegram allows about 1 message/s?
- **Why:** Telegram allows about 1 message per second per chat (R1 §4). At 1h and 4h closes, #1/#2/#4–#7, #25, OI events and the signals for both symbols all land together. A FIFO queue can delay a signal by 5–10 s, past the ~3 s target. The `confirm=1` push itself already arrives about 1 s after the close (R2 §3.3).
- **Decision:** Use a priority queue: signals first, then sound alerts, then silent alerts. Merge events from the same boundary into one message per symbol. Never batch signals or queue them behind other messages.
- **Section:** §12.2, §2

### M3. Threshold-state detectors fire on the transition (low)
- **Question:** Do threshold-state detectors fire once when the condition turns true, or again every cooldown while it stays true?
- **Why:** #32, #10, #5, #13, #16 and #8 can stay true for hours. With a 30-min cooldown, they would re-post every 30 min for each symbol.
- **Decision:** Fire when the condition goes from false to true. Re-arm after one full evaluation where it is false. Ratio and z-score detectors use #9-style hysteresis instead (re-arm below 75% of the threshold). "×N" counts re-triggers within the cooldown only.
- **Section:** §11 common rules, #5, #8, #10, #13, #16, #32

### M4. What counts as one liquidation for #14/#15 (low)
- **Question:** For #14/#15, is a "single liquidation" one raw feed item, or a burst grouped by venue, symbol and side?
- **Why:** One large liquidation can arrive as several fills, and the venues differ in granularity: Bybit batches every 500 ms (R1 §1 #14). The reviewer says OKX shows at most one order per contract per second; the research does not confirm this, so check the docs. If raw items are used, #15 (sound) may rarely fire.
- **Decision:** For #14/#15, group items with the same venue, symbol and side within 1 s into one liquidation. Use raw items for the sums (#16, #17, score).
- **Section:** §11 #14/#15, §6.2, §10.4

### M5. Button presses while the laptop is off (low)
- **Question:** What happens to Took it/Skipped presses made while the laptop is off?
- **Why:** getUpdates keeps updates for at most 24 h (R1 §4), and an unanswered button shows a spinner. An overnight gap fits inside 24 h, but over a weekend or a trip presses are lost, which leaves "My trades" incomplete.
- **Decision:** At startup, process queued callback queries and record them; carry on if a late `answerCallbackQuery` fails. Add a Took it/Skipped toggle to the signal detail drawer so presses can be corrected.
- **Section:** §12.1–12.3, §10.6, §13.2

### M6. tsconfig enforces the type-stripping rules (low)
- **Question:** Will tsconfig enforce Node's type-stripping rules at type-check time?
- **Why:** There is no ESLint, so `tsc --noEmit` is the only static check. Without the right flags, an `enum` or a parameter property passes type checking and fails only at runtime.
- **Decision:** Use R2 §4.1's tsconfig: target esnext, module nodenext, erasableSyntaxOnly, verbatimModuleSyntax, allowImportingTsExtensions, noEmit.
- **Section:** §15

### M7. Keeping macro calendar times current (low)
- **Question:** How are tentative FOMC dates and shifting release times kept current after the one-time seed?
- **Why:** R1's raw data says FOMC dates stay tentative until the meeting before, and recommends storing entries in America/New_York time and re-checking them every few weeks. §6.4 converts them to UTC once, at seed time.
- **Decision:** Store the ET local datetime and the time zone in the seed file, and convert to UTC on load. Show a "last checked" date in the Macro calendar UI, with a reminder after about 4 weeks.
- **Section:** §6.4

## Already answered

- **Missed timed closes while offline (#25, #23 on 1d/1w, the day turnover): drop them or report them later?** §8 Rules says no event notifications are produced for the offline period, so they are dropped. §11 #29 and §12.4 deliver the weekly summary at the next start, and the startup summary includes yesterday's range (#28). The open part, the wake path skipping step 8, is C2.
- **Which hours is the laptop on?** The user's message says 10–12 h a day, with no need for 24/7. §3 and §21 accept the offline gaps, and nothing in the design depends on which hours.
- **Should hosting on the laptop be treated as confirmed?** Yes: the user's message, plus §3 and §4.
- **Where does taker-buy volume come from?** §6.1 (`trades`, "buyer/seller volume") and §7.1 (`taker_buy_coin`, nullable). Handling missing values is M1.
- **Are filtered and low-score candidates stored?** Yes: §10.3 (`state=filtered`, shown separately) and §10.4 (`state=low_score`). Outcome tracking and precedence are A5.
- **Does a change to signal settings bump param_version?** Yes: §10.4 and §13.3. Level settings are A9.
- **Are coinciding timed events merged, and is sending paced?** Yes: the §11 common rules merge same-second events, and §12.2 sets 1 msg/s and honours `retry_after`. Signal priority is M2.
- **Does #30 handle holidays?** Yes: §11 #30 ("holidays from the list") and §20 (NYSE holiday list). Half days are C11.
- **Are the signal CRT TFs separate from #23's chips?** Yes: §10.2(b) sets the mother to 1h or 4h, and §11 #23 has its own chip list (default 4h/1d/1w). The rest of the CRT mechanics is A3.
- **What happens to a CRT sweep with no level nearby?** §10.2(b): only the "CRT sweep" event is sent. Which TFs it applies to is A3.