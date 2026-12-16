# Deep levels — Design Document

Date: 2026-12-04 · Status: **approved by the user (2026-12-04); passed the independent build check** · Main design: [2026-12-03-level-radar-design.md](2026-12-03-level-radar-design.md) (§9 levels, §10.5 score and parameter version)

Everything marked "(my decision)" is mine, not the user's; §9 has the full list.

---

## 1. Purpose and why

On 4 December 2026 BTC fell to a 13-month low (49,321.9). Because the recorded 1m history starts on 2025-10-29, no levels were left below the price: previous day/week/month lows, nPOCs and value areas are all above the price. The signal engine works from zones, so **the strategy is missing the levels below the price**: there is no zone to react off in the downward direction.

The user does not want a new "Historical" family. What they want: existing families filled from older history, so that old key levels enter zones and signals under the same rules. This applies to the levels above the price too (symmetric).

## 2. Goals, non-goals, what counts as failure

**Goals**
- The levels below are produced from history going back to 2020-01-01, **in the existing families** (§4).
- Those within **±15%** of the price enter the level list, zones, signal score, and touch/approach events. Same rules as the existing levels.
- Both below and above the price.
- The signal snapshot and replay contain no look-ahead.

**Non-goals**
- New family, new score rule, strategy tuning (separate work, proposal open).
- Existing nPOC rules (±8%; D 30 days, W 182 days, M 365 days) and the 1m/1 s profile method do not change.
- Spot or index data (the period before the swap was listed). Swap 1H history starts on 2020-01-01.
- UI redesign. The new levels appear with their labels in the existing level list and chart.

**What counts as failure (even if it works)**
- A touched level looking "untouched" (resurrection caused by a data gap).
- A level computed with data after that moment in a signal snapshot or in replay.
- The same period being a level twice (e.g. both as PML and as an old month low).
- The backfill blocking startup, the feeds, or the signal engine.
- A paid data source.

## 3. Constraints

- OKX free REST only: `/api/v5/market/history-candles`, `bar=1H`, 300 candles per page (same as the existing 1m backfill). The rate bucket (16 / 2 s) is **shared** with catch-up and `ProfileRebuilder`; the existing `OkxRest` instance is used.
- Measurement (2026-12-04): BTC-USDT-SWAP and ETH-USDT-SWAP 1H history starts at 2020-01-01 21:00 UTC.
- Node 24 type stripping rules, `node:sqlite`, new migration `004_*.sql`.
- Tests and subagents do not write to `data/radar.db`.
- The user's app runs on 8787; the build work does not use that port.

## 4. Level set (user decision 2026-12-04)

| Level | Family | Source periods | "Alive" condition |
|---|---|---|---|
| Old month high / low | Monthly/Yearly (`monthly`) | Closed months, **excluding the previous month** (that one is already PMH/PML) | After the month ended, no candle high ≥ level (for a high) / low ≤ level (for a low) |
| Year high / low | Monthly/Yearly (`monthly`) | Closed years (2020…last year) | Same "not revisited" condition |
| Old weekly / monthly nPOC | nPOC (`npoc`) | Sessions **beyond** the current age limit (W: older than 182 days, M: older than 365 days), back to 2020 | After the session ended, no candle had `L ≤ POC ≤ H` |
| Yearly nPOC | nPOC (`npoc`) | Closed years | Same nPOC condition |
| Last year's VAH / VAL | Value area (`va`) | Only the previous calendar year | Stays even if touched (like the previous day's VA) |

- **Distance:** all are shown and counted within ±15% of the price. The existing nPOCs' ±8% does not change.
- **No duplicates:**
  - Previous month → PMH/PML (existing), does not enter the old month set.
  - A year's high/low is the same as the high/low of one month of that year; if both are alive, only the year level remains.
  - In January, if last year's high/low was made in December, that price is already PMH/PML: the year level is not produced during January, and from February (when December moves to the old month set) it appears as the year level (my decision). In short: the extreme belonging to the previous month is always PMH/PML and never enters the deep set under any name.
  - W/M sessions within the age limit stay in the existing tracker (±8%); only those beyond the limit enter this set. The limit slides with `now`; when a session crosses the limit it is handed over to this set, and it never appears in both places at once.
- **Source on/off:** the existing family switches (`settings.sources`) also turn these levels on/off.

## 5. Approaches considered

1. **A separate 1H candle store (chosen — user: "okay build 1").** 1H candles from 2020-01-01 to today in a separate table. Highs/lows and profiles of old periods are built from here; recent periods stay on 1m. About 61 thousand candles and ~205 requests per symbol; both together take a few minutes, ~10–15 MB.
2. **Download the entire 1m history from 2020.** Everything is built with a single method, but ~3.6 million rows per symbol, ~36 thousand requests (hours), hundreds of MB. Gain: a slightly sharper POC for old monthly/yearly profiles compared with 1H. At this scale the difference is small, the cost is large.
3. **1D candles only.** The cheapest, enough for highs/lows; but a volume profile (POC/VA) cannot be built meaningfully from daily candles. It would not give the old POCs the user wants.

The user had said "daily from 2019" for highs/lows. The swap's 1D history starts on 2019-12-29 and its 1H history on 2020-01-01; apart from the 3 days in between, it covers the same period. So **a single store: 1H**; there is no separate 1D store, and the revisit check is also done at finer resolution with 1H (my decision).

## 6. Design

### 6.1 1H store

- New table (e.g. `candles_1h`: symbol, ts, o, h, l, c, vol), same layout as `candles_1m`.
- **Backfill:** in the background at startup, paging per symbol from newest to oldest (`after`), confirmed candles only (`confirm = '1'`), until 2020-01-01 or an empty page. If interrupted, it resumes where it left off. It does not block startup or the feeds.
- **Keeping it current:** once the backfill is done, after each hour close it fetches everything after the last recorded candle (1 request per hour per symbol). Hours missed while the app was off are completed the same way on the next startup.
- **Readiness:** a symbol's deep levels are produced only after its backfill has reached 2020. A period is built only if the 1H store covers that period through its end (last recorded 1H candle ≥ period end − 1 hour). No level from half data.

### 6.2 Periods and profiles

- Calendar is UTC: week Monday 00:00, month the 1st at 00:00, year 1 January 00:00 (existing `tfStart`/`tfEnd`).
- **Profile:** the existing `buildProfile` is used as is with 1H candles (volume is spread evenly over the candle's low–high range, 70% value area, row size `rowSizeFor(session open, tickSz)`) (my decision: same row rule; see §10 risks).
- **Storage:** W/M profiles are written to the existing `profiles` table with `source = '1h'` (my decision). A new `session = 'Y'` for the yearly session. If a row already built from 1m exists beyond the age limit, it is **kept and not rebuilt**; only missing rows are built from 1H. This way the POC of a session crossing the limit does not jump.
- Since the existing `onForming` scans all `profiles` rows, touch tracking and nPOC touch events for old W/M rows work through the existing path; `Y` sessions must be tracked through the same path.
- **Month/year extremes:** stored together with the touch time (a new table, e.g. period type, period start, direction, price, `touched_at`). The schema is left to the builder.

### 6.3 Touch / revisit

- A deep level's touch time = the first intersecting candle after the period end in the **union of the 1H store and the 1m store**. Since both are read together, no gap remains between them (1m is continuous since 2025-10-29; 1H since 2020).
  - nPOC: `L ≤ POC ≤ H`.
  - Month/year high: candle high ≥ level. Month/year low: candle low ≤ level.
- **1H gaps:** if an hour is missing in the OKX history, the price is assumed to have passed through every value between the previous candle's close and the next candle's open during the missing interval (my decision). An unknown interval never leaves a level "untouched"; the error direction is retirement.
- A live 1m candle (`candle1m:forming`) processes a touch the moment it happens, same as the existing nPOCs (§9.5): the level is retired and the event fires once.

### 6.4 Levels entering the composition

- `composeLevels` adds the deep levels by passing them through the existing family filter; the `levels:update` payload, zones and event detectors see them unchanged.
- For the signal snapshot, an "as of then" query similar to `npocLevelsAt`: only periods that ended before `ts`, with no touch or a touch at or after `ts`, distance measured against the open at time `ts`.
- The signal score does not change: since old month/year extremes are in the `monthly` family, they get the existing +10 (weekly/monthly level) bonus.

### 6.5 Identity and labels (my decision)

- New kinds: `NMH`, `NML` (old month high/low), `NYH`, `NYL` (year high/low), `NPOC_Y`, `VAH_Y`, `VAL_Y`. Old W/M nPOCs use the existing `NPOC_W`/`NPOC_M` kinds.
- Identity: `${kind}:${period start}` (existing rule). They do not collide because the period starts differ.
- Labels carry the period, so it is visible that they are old: `Month H 2024-08`, `Month L 2024-08`, `Year H 2024`, `Year L 2024`, `nPOC-W 2024-08-05`, `nPOC-M 2024-08`, `nPOC-Y 2024`, `VAH-Y 2025`, `VAL-Y 2025`.

### 6.6 Settings and parameter version

- `deep: { maxDistancePct: 15 }` is added to `LevelSettings`; settings validation uses the same bounds as `npoc.maxDistancePct`. If `deep` is missing from saved settings, it is merged with the default. Adding a field to the settings page is up to the builder (next to the nPOC distance field).
- The `currentParamVersion` JSON contains the new setting and a deep source marker (e.g. `deep: '1h-v1'`). This way signals after this change are collected under the new parameter version.

### 6.7 Replay

- Replay copies into the temporary DB only the candles from the 1H store that closed before `fromTs`; it copies the `source = '1h'` and `Y` profiles with `touched_at` cleared (same approach as the 1 s profiles), or rebuilds them from 1H candles in the temporary DB. The builder's choice, with this condition: the touch state of every deep level in replay comes only from candles before the replay clock.
- 1H keep-current does not run in replay (no REST); touches in the replay window come from the 1m feed.
- Known, existing limit (outside the scope of this work): in replay's temporary DB, 1m exists only from the warm-up start; W/M sessions that are within the age limit but before the warm-up are not built in replay.

### 6.8 Validation tool

- A check script (like `npm run check:deep`): for each symbol it lists the deep levels at the current price (below/above the price, label, last closest crossing time as proof of being untouched) and compares them with a second computation independent of the raw 1H data. The POC comparison is done only for `source = '1h'` rows; the POC of kept rows built from 1m will not match when recomputed from 1H (untouchedness is still checked). Read-only; it does not write to `data/radar.db`.

## 7. Acceptance criteria

- After the backfill is done, at least one deep level below the price is visible for BTC and ETH (today BTC is at a 13-month bottom, so 2024-period levels are expected) and they enter zones.
- The whole list matches the check script's independent computation.
- No two levels from the same period; the previous month stays as PMH/PML.
- When the price touches a deep level, the level is retired and the event arrives once.
- Replay tests: no look-ahead (a period closing after ts and a touch after ts are not seen).
- App startup and the feeds work normally while the backfill is running.
- All tests pass; new tests are written through the real data path (temporary DB).

## 8. Cost and limits

- Requests: backfill ~410 requests (two symbols; `history-candles` returns 300 candles per page for 1H, measured 2026-12-04), then 2 requests per hour. While the 1 s rebuild runs, the two share the bucket; both slow down, neither stops.
- Storage: ~122 thousand rows, ~10–15 MB.
- Compute: the number of deep candidates is limited to the hundreds (months ~80, weeks ~360, years 6); the per-1m filter is cheap.

## 9. Decisions I made (check)

1. A single 1H store; no separate 1D store (§5).
2. Old profiles are built from 1H with the existing row rule (`rowSizeFor`, ~0.02%).
3. W/M profiles go in the `profiles` table with `source = '1h'`; new `session = 'Y'`; existing 1m rows are not rebuilt.
4. Year extremes merge with month extremes at the same price (the year label stays).
5. Last year's VAH/VAL stays even if touched.
6. Labels carry the period (§6.5).
7. The 1H store is kept current at startup and with hourly REST.
8. ±15% is adjustable (`deep.maxDistancePct`).
9. In January, a year extreme made in December stays PMH/PML throughout January; the year level starts from February (§4).
10. Missing hours in the 1H history are handled by assuming the price passed through that interval (§6.3).

## 10. Risks and known limits

- **More zones, more candidates.** The price zone may get crowded; the existing strategy already has no edge (30-day replay: average net −0.71 R). This work does not fix the strategy; after the change the same 30-day replay should be run again and the signal count and R compared (information, not acceptance).
- **Alert noise.** Deep levels also enter touch/approach events; more events may land in Telegram.
- **POC from 1H is coarse.** The volume of a 1H candle is spread over a wide range; the monthly/yearly POC may shift by a few rows. For weekly, the difference from 1m may be more visible.
- **OKX history gaps.** In 2020–2021 there may have been exchange maintenance hours; the completeness check looks at the last candle time, not the candle count, so a missing hour is silently skipped.

## 11. Left to the builder

- Table and module names, schemas, migration content.
- Keeping touch state efficient (precomputed `touched_at` + live update).
- Where backfill progress is shown (at least a log; the System page is optional).
- Copying vs rebuilding for replay (with the §6.7 condition).
- The field on the settings page.
