# Deep Levels Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Generate the old key levels above and below the price from 1H candles since 2020 and add them to the existing families (monthly, nPOC, value area). That way they enter zones, the signal score and touch events under the same rules.

**Architecture:**
- **Store:** new `candles_1h` table. Backfilled with OKX `history-candles` back to 2020-01-01, kept up to date hourly.
- **Computation:** `DeepTracker` (per symbol) writes the old month/year extremes to the `deep_extremes` table, and the old W/M and yearly profiles to the existing `profiles` table (`source = '1h'`). It computes the touch time from the union of the 1H and 1m stores. It returns the deep levels "as of that moment".
- **Wiring:** `LevelEngine` and `snapshotAt` put the deep levels next to the nPOC list. The `HourlySync` service keeps the store current and refreshes the engine.

**Tech Stack:** Node 24 (type stripping: no enum or parameter property, `.ts` extension in imports, `import type`), `node:sqlite` DatabaseSync, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-04-deep-levels-design.md` (main design: `docs/superpowers/specs/2026-12-03-level-radar-design.md` §9, §10.5)

**Branch:** new branch `feat/deep-levels` from the HEAD of `feat/phase-2-signals`.

## Global Constraints

- **OKX free REST only:**
  - endpoint `/api/v5/market/history-candles`, `bar: '1H'`, `limit: 300`;
  - confirmed candles only (`confirm`);
  - the single `OkxRest` instance in startApp is shared, no new instance.
- **Start:** `DEEP_START = Date.UTC(2020, 0, 1)`. No candle older than this is written, no period starting before this is built.
- **Distance:** `LevelSettings.deep.maxDistancePct` defaults to `15`; deep levels are listed if `|price − level| / price ≤ 15/100`. The existing nPOC settings (`maxDistancePct 8`, `maxAgeDays { D: 30, W: 182, M: 365 }`) do not change.
- **Kinds, families, labels (UTC date):**

  | Kind | Family | Label |
  |---|---|---|
  | `NMH` | `monthly` | `Month H YYYY-MM` |
  | `NML` | `monthly` | `Month L YYYY-MM` |
  | `NYH` | `monthly` | `Year H YYYY` |
  | `NYL` | `monthly` | `Year L YYYY` |
  | `NPOC_W` | `npoc` | `nPOC-W YYYY-MM-DD` |
  | `NPOC_M` | `npoc` | `nPOC-M YYYY-MM` |
  | `NPOC_Y` | `npoc` | `nPOC-Y YYYY` |
  | `VAH_Y` | `va` | `VAH-Y YYYY` |
  | `VAL_Y` | `va` | `VAL-Y YYYY` |

- **ID:** `${kind}:${period start ms}`.
- **Ready flag:** kv key `deep1h:ready:${symbol}` = `true`. Without it there are no deep levels for that symbol.
- **Touch time:**
  - for a 1H candle `ts + HOUR` (candle close; no lookahead);
  - for a 1m candle `ts`;
  - the smaller of the two.
- **Touch conditions:** `h ≥ price` for a high extreme, `l ≤ price` for a low extreme, `l ≤ POC ≤ h` for the POC. Synthetic (gap) 1H candles are included.
- **"As of that moment" rule** (snapshot, replay, check; in the live load every touched deep level is hidden):
  - period end ≤ asOf;
  - `touched_at` is null or `touched_at ≥ asOf` (same as the existing `npocLevelsAt`).
  - Exception: VAH_Y/VAL_Y are shown even when touched.
- **Parameter version:** a `deep: '1h-v1'` field and `levels.deep` are added to the `currentParamVersion` JSON.
- **Safety:**
  - Tests and sub-agents do not write to `data/radar.db`; `scripts/check-deep.ts` opens it read-only.
  - Port 8787 is not used.
  - `.env` and `hdr.txt` are not committed.
- **Commit:** every commit message ends with this line: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push/merge.
- **Code and language:** comments and log messages in English. No new dependencies.

## Review Focus

1. **Missing hour in the OKX 1H history:** there must be a synthetic candle in between; an unknown interval must not leave a level untouched. Tests in Task 1 and Task 2.
2. **Restart interrupted mid-backfill:** must resume where it left off; no ready flag and no deep levels until it completes. Test in Task 4.
3. **Signal moment in the middle of an hour:** a touch arriving with the 1H candle must not retire the level before the candle closes. Test in Task 2.
4. **January:** a year extreme formed in December must not appear in January, and the year level must be there in February; the extreme of the December month must not repeat under any name. Test in Task 2.
5. **When a W/M session built from 1m passes the age limit:** it must not be rebuilt (the POC does not jump) and its touch must keep being processed live. Tests in Task 2 and Task 3.

---

### Task 1: 1H store and schema

**Files:**
- Create: `src/server/db/migrations/004_deep_levels.sql`
- Create: `src/server/db/candles1h.ts`
- Create: `src/server/db/deep.ts`
- Modify: `src/server/db/levels.ts` (session type, `upsertProfile` source parameter)
- Modify: `test/helpers/candles.ts` (`makeHourlyCandles`)
- Test: `test/server/db/candles1h.test.ts`, `test/server/db/deep.test.ts`

**Interfaces:**
- Produces:
  - **Schema:**
    - `candles_1h(symbol TEXT, ts INTEGER, o REAL, h REAL, l REAL, c REAL, vol_coin REAL, synthetic INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(symbol, ts)) WITHOUT ROWID`
    - `deep_extremes(symbol TEXT, period TEXT /* 'M'|'Y' */, period_start INTEGER, side TEXT /* 'H'|'L' */, price REAL, at_ts INTEGER, touched_at INTEGER, PRIMARY KEY(symbol, period, period_start, side)) WITHOUT ROWID`
  - **`candles1h.ts`:**
    - `upsertCandles1h(db, symbol, candles: Candle[]): void`. A real candle overwrites a synthetic one, and `synthetic = 0` results.
    - `getCandles1h(db, symbol, fromTs, toTs): Candle[]`, `[from, to)` ordered by ts. `volQuote: 0`, `takerBuyCoin: null`, `takerCoverage: null`; for synthetic ones `volCoin: 0`.
    - `oldestCandle1hTs(db, symbol): number | null`
    - `newestCandle1hTs(db, symbol): number | null`
    - `fillHourlyGaps(db, symbol): number` — **across the whole store** (between the oldest and the newest real candle), writes a synthetic row for every missing hour between two real candles: `o = c = previous.c`, `h = max(previous.c, next.o)`, `l = min(previous.c, next.o)`, `vol_coin = 0`, `synthetic = 1`. Returns the number of rows written; a repeat call returns 0.
    - `firstTouch(db, symbol, fromTs, test: { kind: 'H' | 'L' | 'POC'; price: number }): number | null` — the touch-time rule from Global Constraints; only candles with `ts ≥ fromTs`. **1H query first** (`MIN(ts)` + `HOUR`). If the 1H hit is at `X`, the 1m search covers only `[max(fromTs, X), X + HOUR)` (a 1m touch means the 1H candle containing it touched as well). If there is no 1H hit, the 1m search covers only `ts ≥ max(fromTs, newest1h + HOUR)` (from `fromTs` if there is no 1H). That way the whole 1m table (~580k rows/symbol) is never scanned.
  - **`deep.ts`:**
    - `interface DeepExtreme { symbol: string; period: 'M' | 'Y'; periodStart: number; side: 'H' | 'L'; price: number; atTs: number; touchedAt: number | null }`
    - `upsertExtreme(db, e: DeepExtreme): void`
    - `listExtremes(db, symbol): DeepExtreme[]`
    - `markExtremeTouched(db, symbol, period, periodStart, side, ts): void` — like `markTouched`, only decreases.
  - **`levels.ts`:**
    - `export type ProfileSession = 'D' | 'W' | 'M' | 'Y'`
    - `ProfileRow.session: ProfileSession`
    - `listProfiles` and `markTouched` accept `ProfileSession`.
    - `upsertProfile(db, r, source: '1m' | '1h' = '1m')` — writes to the `source` column.
  - **Test helper:** `makeHourlyCandles(startTs, n, f?)` — like `makeCandles`, with `HOUR` spacing.

- [ ] **Step 1: Open the new branch.** `git switch -c feat/deep-levels`. Expected: branch is at the HEAD of `feat/phase-2-signals`.
- [ ] **Step 2: Write the failing tests.** `test/server/db/candles1h.test.ts`:
  - `upsertCandles1h + getCandles1h`: 3 candles are written and read back. When a synthetic one is then overwritten by a real one, `volCoin` becomes the real value.
  - `fillHourlyGaps`: candles `t0` (c=100), `t0+3h` (o=90). Result: 2 rows are written; for `t0+1h` and `t0+2h`, `h=100, l=90, volCoin=0`. A repeat call returns 0.
  - `fillHourlyGaps across the whole store`: a gap at the boundary of a chunk written later (its real neighbor was in the earlier write). A single call fills that too.
  - `firstTouch 1H close time`: the `t0+5h` candle has `l=95`, price 95, `kind 'L'`, `fromTs = t0` → `t0 + 6h`.
  - `firstTouch union`: the 1H touch closes at `t0+6h`, in the 1m table the `t0+5h+10min` candle has `l ≤ 95` → `t0 + 5h + 10min`.
  - `firstTouch 1m after 1H`: the 1H store ends at `t0+10h`, the touch is only in the `t0+12h+3min` 1m candle → that ts.
  - `firstTouch POC only via a synthetic candle`: previous candle c=100 and l=97, 2-hour gap, next candle o=90 and h=93, POC 95.
    - after `fillHourlyGaps` → `t0+2h` (close of the first synthetic hour).
    - without `fillHourlyGaps` → null.

  `test/server/db/deep.test.ts`:
  - `upsertExtreme/listExtremes` round trip.
  - `markExtremeTouched` only decreases (first 200, then 300 → 200; then 100 → 100).
  - After `upsertProfile(..., '1h')`, `SELECT source` = `'1h'`; the `session: 'Y'` row comes back from `listProfiles(db, SYM, 'Y', 0)`.
- [ ] **Step 3: See the tests fail.** `npx vitest run test/server/db/candles1h.test.ts test/server/db/deep.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 4: Write the migration, the two modules and the `levels.ts` change.** Synthetic rows are included in `firstTouch`.
- [ ] **Step 5: Verify.** `npx vitest run test/server/db` and `npm run typecheck`. Expected: PASS, no type errors. If `NPOC_KIND[p.session]` in `engine.ts` breaks because `ProfileRow.session` was widened, fix it by narrowing the `NpocTracker.onForming` return type to D/W/M rows; behavior does not change.
- [ ] **Step 6: Commit.** `feat: 1H candle store and deep level schema`. This commit also includes the design document (`docs/superpowers/specs/2026-12-04-deep-levels-design.md`) and this plan.

### Task 2: DeepTracker — computing the deep levels

**Files:**
- Create: `src/server/levels/deep.ts`
- Create: `test/helpers/deep.ts` (shared seed; the tests of Task 3 and Task 6 use it too)
- Modify: `src/shared/types.ts` (add `'NMH' | 'NML' | 'NYH' | 'NYL' | 'NPOC_Y' | 'VAH_Y' | 'VAL_Y'` to `LevelKind`)
- Modify: `src/server/levels/engine.ts` (only add `deep: { maxDistancePct: 15 }` to `LevelSettings` and `DEFAULT_LEVEL_SETTINGS`)
- Test: `test/server/levels/deep.test.ts`

**Interfaces:**
- Consumes: everything Task 1 produces; `buildProfile`, `rowSizeFor` (`src/server/market/profile.ts`); `tfStart` and `tfEnd` (`'1w' | '1M'`); `kvGet` and `kvSet`.
- Produces:
  - `export const DEEP_START = Date.UTC(2020, 0, 1)`
  - `export const deepReadyKey = (symbol: string) => \`deep1h:ready:${symbol}\``
  - `export const deepCheckedKey = (symbol: string) => \`deep1h:checked:${symbol}\`` — up to which time (ms) the untouched rows have been checked.
  - `class DeepTracker`, `constructor(db: DatabaseSync, inst: InstrumentInfo)` — **does not write**.
    - `ensure(now: number, limits: NpocLimits): void` — the only writing entry point.
    - `onCandle(h: number, l: number, ts: number): void`
    - `levelsAt(price: number, asOf: number, s: LevelSettings, live = false): Level[]` — **does not write**, works on a read-only DB.
  - `test/helpers/deep.ts`: `seedDeep(db: DatabaseSync, symbol: string): { asOf: number; price: number }` — the common part of the Task 2 test setup (1H candles + ready flag).

**Behavior** (the tests pin these down):

**`ensure(now, limits)`** — does nothing if there is no ready flag. Let the coverage end be `cov = newestCandle1hTs + HOUR`.

1. **Missing W and M profiles:**
   - Which sessions: start ≥ `DEEP_START`, start < `now − limits.maxAgeDays[W|M] · DAY`, end ≤ `cov`.
   - How they are built: `getCandles1h` + `buildProfile(…, rowSizeFor(first candle.o, tickSz))`, `upsertProfile(…, '1h')`.
   - An existing row (from any source) is not rebuilt. A session without candles, or one for which `buildProfile` returns null, is skipped.
2. **Missing Y profiles:** years whose end ≤ min(`cov`, `now`), built the same way.
3. **Missing month and year extremes:**
   - Which periods: all months and years whose end ≤ min(`cov`, `now`). A period with no `synthetic = 0` candle at all is skipped.
   - Value: the max `h` / min `l` of the `synthetic = 0` candles. `at_ts` = the ts of the first candle where that value was seen.
4. **`touched_at` of every newly written row:** `firstTouch(period end, …)`.
5. **Check of every existing untouched deep row:**
   - Scope: extremes, Y profiles, W/M profiles beyond the age limit (from any source).
   - Method: `firstTouch(max(period end, checked − HOUR), …)`; if found, it is written as `touched_at`. `checked = kvGet(deepCheckedKey)`, `DEEP_START` if absent.
   - This catches touches that arrive while the app is closed or during catch-up (catch-up does not emit `candle1m:stored`). The period-end lower bound keeps a candle within its own period from retiring the level.
6. **Marker:** `kvSet(deepCheckedKey, max(cov, last 1m candle ts + MIN))`.
7. Refresh the cache.

**`onCandle(h, l, ts)`** — marks with `ts` those in-memory untouched extreme and Y rows whose period end ≤ `ts` and which intersect `h`/`l`. This is only the live path; W/M rows are handled by the existing `NpocTracker.onForming`. The cache is loaded lazily on the first `onCandle`; the DB is not scanned on every forming update.

**`levelsAt(price, asOf, s, live)`** — `[]` if not ready.
- **Read:** reads from the DB on every call (`listExtremes` + `listProfiles` W/M/Y; at most a few hundred rows per symbol), not from the cache. That way the W/M touches marked by `NpocTracker` and a read-only DB are seen immediately.
- **Touch filter** (all except VA_Y):
  - `live = true` (live load): those with `touched_at !== null` are hidden, like the existing `npocLevels`.
  - `live = false` (snapshot, replay, check): the "as of that moment" rule from Global Constraints.
- **Distance filter:** `s.deep.maxDistancePct`.
- `prevMonthStart = tfStart(tfStart(asOf, '1M') − 1, '1M')`.
- **NYH/NYL:**
  - Year end ≤ `asOf`.
  - **January rule:** hidden if the extreme of the previous month (`prevMonthStart`) in the same direction equals this price; that price is already PMH/PML.
- **NMH/NML:**
  - Month start < `prevMonthStart`.
  - Skipped if the same year's NYH/NYL in the same direction is eligible to be listed at this `asOf` (touch filter included) and **its price is equal**. Merging is by price, not by `at_ts`; a double top merges too.
- **NPOC_W/NPOC_M:** start < `asOf − maxAgeDays · DAY`, end ≤ `asOf`.
- **NPOC_Y:** end ≤ `asOf`.
- **VAH_Y/VAL_Y:** only the Y profile of the previous calendar year; no touch filter.

- [ ] **Step 1: Write the failing tests** (`test/server/levels/deep.test.ts`). `:memory:` DB, seed with `makeHourlyCandles`, ready flag `kvSet(db, deepReadyKey(SYM), true)`.
  - **`empty and writes nothing when not ready`:** no flag → after `ensure`, `listExtremes` is empty, `levelsAt` is `[]`.
  - **`untouched month low is listed, a revisited one is not`:**
    - The seed is in the current (unclosed) year, so the year level does not come into play.
    - The 2026-08 low is 49,000 and is never reached again.
    - The 2026-09 low is 52,000, and 51,500 is seen in 2026-10.
    - `asOf` 2026-12-04, price 50,000.
    - Expected: `NML:${Date.UTC(2026,7,1)}` exists, label `Month L 2026-08`, family `monthly`, price 49000. `NML:${Date.UTC(2026,8,1)}` does not exist.
  - **`previous month is not in the deep cluster`:** at `asOf` 2026-12-04 `NML:${Date.UTC(2026,10,1)}` does not exist; 2026-10 exists if eligible.
  - **`January rule`:**
    - The 2025 low is in 2025-12, never revisited.
    - `asOf` 2026-01-15: `NYL:${Date.UTC(2025,0,1)}` does not exist and `NML:${Date.UTC(2025,11,1)}` does not exist.
    - `asOf` 2026-02-10: `NYL:${Date.UTC(2025,0,1)}` exists (label `Year L 2025`), `NML:${Date.UTC(2025,11,1)}` does not exist.
  - **`January rule, price seen earlier in November`:** the 2025 low was first in November, the same price again in December. At `asOf` 2026-01-15 NYL:2025 does not exist.
  - **`year extreme suppresses the month extreme at the same price`:**
    - The 2024 high is in March, untouched → `NYH:${Date.UTC(2024,0,1)}` exists, `NMH:${Date.UTC(2024,2,1)}` does not.
    - Another untouched month's NMH exists.
  - **`double top is a single level`:** the 2024 high X is in March and exactly X again in July. Only NYH:2024 is listed; no NMH March and no NMH July.
  - **`1H touch counts at close`:**
    - The 1H candle at hour T crosses the level.
    - `levelsAt(…, T + 30·MIN)` includes the level.
    - `levelsAt(…, T + HOUR + 1)` does not include it.
  - **`synthetic gap retires the POC`:**
    - An untouched NPOC_Y (POC 95); in the following year the previous candle has c=100 and l=97, a 2-hour gap, the next candle has o=90 and h=93.
    - After `fillHourlyGaps` + `ensure` it is not listed, `touched_at` = close of the first hour of the gap.
  - **`an extreme in the last hour of the month does not retire itself`:**
    - The November low is in the 30 November 23:00 candle. `deepCheckedKey` is set to 30 November 23:00.
    - After `ensure`, NML November is untouched and is listed at `asOf` = 1 February.
  - **`a caught-up 1m touch is processed in ensure`:**
    - There is a listed NML, `ensure` has run once.
    - A 1m candle crossing it is added with `upsertCandles` (no event).
    - `ensure` again → `touched_at` is that 1m ts, the level is not listed.
  - **`an aged 1m W session is not rebuilt`:**
    - A W session aged past 182 days via `upsertProfile(…, '1m')`, poc 100.05, untouched. After `ensure` the poc and source `'1m'` are the same.
    - An older W session with no row is built with `source = '1h'`.
    - With the price near, both are listed as `NPOC_W`; label example `nPOC-W 2025-05-05`.
  - **`W session within the age limit is not in the deep list`** (the area of the existing tracker).
  - **`yearly POC and last year's VA`:**
    - `NPOC_Y:${Date.UTC(2024,0,1)}` exists while untouched, and is gone once touched.
    - At `asOf` in 2026, `VAH_Y:${Date.UTC(2025,0,1)}` and `VAL_Y:${Date.UTC(2025,0,1)}` exist even if touched.
    - The 2024 VA does not exist at all.
  - **`±15% limit`:** price 50,000; 42,500 (exactly 15%) included, 42,400 excluded.
  - **`onCandle and live`:** `onCandle` at `ts` crosses a listed NML. Then:
    - `levelsAt(…, ts, s, true)` does not include it;
    - `levelsAt(…, ts)` includes it (as-of rule);
    - `levelsAt(…, ts + 1)` does not include it.
  - **`levelsAt works on a read-only DB`:** the seeded DB file is written to a temp directory (after `ensure`); a new `DeepTracker` on `new DatabaseSync(path, { readOnly: true })` returns the same list.
- [ ] **Step 2: See the tests fail.** `npx vitest run test/server/levels/deep.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `deep.ts`, `test/helpers/deep.ts` and the `LevelKind` / `LevelSettings` additions.** Produce period starts with `tfStart` and `tfEnd`, and the year with `Date.UTC(y, 0, 1)`. Label dates with a `new Date(start).toISOString()` slice.
- [ ] **Step 4: Verify.** `npx vitest run test/server/levels` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.** `feat: DeepTracker — old month/year extremes, old and yearly nPOC, last year's VA`.

### Task 3: Level engine, signal snapshot, settings and parameter version

**Files:**
- Modify: `src/server/levels/engine.ts` (DeepTracker instances, `settings()` merge, `init`, `stored`/`forming` listeners, `compute`, `deepFor`, `refreshDeep`)
- Modify: `src/server/levels/npoc.ts` + `src/server/db/levels.ts` — `onForming` reads only untouched rows via SQL. New `listUntouchedProfiles(db, symbol, session, ts)`: `touched_at IS NULL OR touched_at > ?`. Behavior is the same; so that ~400 old W/M rows are not scanned on every forming update.
- Modify: `src/server/signals/snapshot.ts`, `src/server/signals/engine.ts:140` (`deep` into the snapshot)
- Modify: `src/server/signals/settings.ts:76-83` (`currentParamVersion`)
- Modify: `docs/superpowers/specs/2026-12-03-level-radar-design.md` §9.1 (a deep levels row in the table + a link to this design, a single paragraph)
- Test: `test/server/levels/engine.test.ts`, `test/server/levels/npoc.test.ts` (must pass unchanged), `test/server/signals/snapshot.test.ts`, `test/server/signals/settings.test.ts`

**Interfaces:**
- Consumes: `DeepTracker`, `deepReadyKey`, `seedDeep` (Task 2).
- Produces:
  - `LevelEngine.deepFor(symbol: string): DeepTracker` (throws for an unknown symbol, like `trackerFor`).
  - `LevelEngine.refreshDeep(symbol: string): void` — `deep.ensure(now, settings().npoc)`, then `recompute(symbol)`.
  - `deep: DeepTracker` is added to the `snapshotAt` dependency object.
  - `LevelEngine.settings()` merges the saved setting with the default: `{ ...DEFAULT, ...saved, deep: { ...DEFAULT.deep, ...saved.deep } }`.

**Wiring:**
- **`compute`:** the third argument becomes `[...tracker.npocLevels(price, now, s.npoc), ...deep.levelsAt(price, now, s, true)]`. The `composeLevels` signature does not change, the family filter covers deep levels too.
- **`snapshotAt`:** `[...npocLevelsAt(open, openTs, npoc), ...d.deep.levelsAt(open, openTs, d.settings)]`.
- **`init`:** `deep.ensure(now, npoc)` for every symbol. Since `init` is called after every catch-up, touches that arrived while closed are processed here.
- **`candle1m:stored` and `candle1m:forming`:** `deep.onCandle(h, l, ts)`. In `onForming` it is called before the existing `tracker.onForming`.

- [ ] **Step 1: Write the failing tests.** The engine tests seed at least one 1m candle for the price (or emit a `ticker`).
  - **`engine.test.ts`:**
    - **`deep level in the load and in a zone`:** after `seedDeep` + `init`, `get(SYM).levels` contains the NML from the seed and it is a member of a zone.
    - **`touching a deep level emits level:touch once`:** two forming updates in the same minute → one event. In the next recompute (even if `now` stays the same, `live`) the level is not in the list.
    - **`an aged 1m W session retires when touched live`:** the row is `'1m'` sourced, beyond the age limit. A forming touch → absent from the next load, the event once.
    - **`a touch that arrived while closed is processed in init`:** a 1m candle crossing the NML is added with `upsertCandles` (no event), `init` → the level is not in the load.
    - **`a saved setting without deep merges with the default`:** after `kvSet(db, 'levelSettings', { ...DEFAULT_LEVEL_SETTINGS, deep: undefined })`, `settings().deep.maxDistancePct === 15`.
    - **`no NML when sources.monthly is off`.**
  - **`snapshot.test.ts`:**
    - Add `deep: new DeepTracker(db, inst)` to the existing `deps()` helper; the existing 10 tests must pass unchanged.
    - New test: the touch arrives via the `stored` path (`deep.onCandle`) at `openTs + 5·MIN`. `snapshotAt(openTs, closeTs)` includes the level. A level whose touch is before `openTs` is not visible.
  - **`settings.test.ts`:** `currentParamVersion` returns the same version in two calls with the same settings. The stored JSON contains `"deep":"1h-v1"` and `levels.deep`.
- [ ] **Step 2: See the tests fail.** `npx vitest run test/server/levels/engine.test.ts test/server/signals/snapshot.test.ts test/server/signals/settings.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Write the code. Add the row to main design §9.1.**
- [ ] **Step 4: Verify.** `npm test` and `npm run typecheck`. Expected: all tests PASS (the previous 744 + the new ones), no type errors.
- [ ] **Step 5: Commit.** `feat: deep levels in composition, the signal snapshot and the parameter version`.

### Task 4: OKX 1H sync and the hourly service

**Files:**
- Modify: `src/server/feeds/okx/backfill.ts` — extract the paging loop as `pageHistoryCandles`; `backfillCandles` uses it, behavior is the same.
- Create: `src/server/feeds/okx/hourly.ts`
- Create: `src/server/levels/hourlySync.ts`
- Modify: `src/server/startup.ts` (create it, start it next to `profiles.start()` inside `follow`, stop it next to `profiles.stop()` on shutdown)
- Modify: `README.md` (that the 1H backfill takes a few minutes on first start and the deep levels arrive after it; a single paragraph)
- Test: `test/server/feeds/okx/backfill.test.ts` (must pass unchanged), `test/server/feeds/okx/hourly.test.ts`, `test/server/levels/hourlySync.test.ts`

**Interfaces:**
- Consumes:
  - Task 1: `upsertCandles1h`, `fillHourlyGaps`, `oldestCandle1hTs`, `newestCandle1hTs`.
  - Task 2: `DEEP_START`, `deepReadyKey`.
  - Task 3: `LevelEngine.refreshDeep`.
- Produces:
  - **`pageHistoryCandles`:** `pageHistoryCandles(rest, instId, bar: '1m' | '1H', limit: number, fromTs, toTs, onPage: (confirmed: Candle[]) => void, o?: { onProgress?: (doneMs: number, totalMs: number) => void; shouldStop?: () => boolean }): Promise<'reachedFrom' | 'emptyPage' | 'stalled' | 'stopped'>`.
    - Goes backward from `after = toTs`; drops anything outside `[fromTs, toTs)` and anything unconfirmed.
    - Return: cursor reached `fromTs` → `'reachedFrom'`; empty page → `'emptyPage'`; cursor did not advance → `'stalled'`; `shouldStop()` true before any page → `'stopped'`.
  - **`syncHourly`:** `syncHourly(rest, db, instId, now, shouldStop?: () => boolean): Promise<{ added: number; complete: boolean }>`:
    1. **Forward:** from `newest + HOUR` to `tfStart(now, '1h')`, if the store is not empty. Pages are **collected in memory and written in one go only when it ends with `'reachedFrom'`**. A forward step that is cut short writes nothing; no gap in between arises.
    2. **Backward:** if there is no ready flag, from `oldest` (from `tfStart(now, '1h')` if empty) to `DEEP_START`, written page by page.
    3. **Gaps:** `fillHourlyGaps(db, instId)` (the whole store).
    4. **Flag:** if the backward step ended with `'reachedFrom'` or `'emptyPage'`, `kvSet(db, deepReadyKey(instId), true)`. `'stalled'` or `'stopped'` do not set the flag. The flag is set **after** step 3.
    5. `complete` = the flag exists.
  - **`HourlySync`:** `class HourlySync`, `constructor(d: { db; bus; rest; engine: LevelEngine; instruments: InstrumentInfo[]; now?: () => number })`, methods `start(): void` and `stop(): void`.
    - **When it runs:** on **every** `catchup:done` and 2 min after every top of the hour. A new round does not start while a round is running; it is left to the next trigger.
    - **Round:** syncs the symbols in order with `syncHourly`, then calls `engine.refreshDeep(symbol)`.
    - **Error:** English log (`[deep] …`), retried at the next trigger.
    - **`stop`:** no timer remains; the paging in progress is cut at the next page with `shouldStop`, no flag is set.

- [ ] **Step 1: Write the failing tests.** Fake `rest.get`: returns fixed 1H rows by `after` and `bar`; row format `[ts, o, h, l, c, vol, volCcy, volQuote, confirm]`. In the tests `now = DEEP_START + 1000·HOUR` is fixed.
  - **`hourly.test.ts`:**
    - **`backfills from an empty store to DEEP_START and marks ready`:** fake history is 1000 hours from `DEEP_START`. Result: 1000 rows, flag `true`, `complete: true`. All requests have `bar: '1H'` and `limit: 300`.
    - **`no flag when interrupted, the second call resumes where it left off`:** the fake `rest` throws on the 2nd page. The first call rejects, no flag. The `after` of the second call's first backward request = the oldest ts written by the first call; it sets the flag.
    - **`a missing hour at the boundary becomes synthetic`:** at OKX the hour right below the oldest of the first call is missing. After the second call that hour is `synthetic = 1`.
    - **`shouldStop does not set the flag`:** `shouldStop` true after the first page → no flag.
    - **`a forward step cut short writes nothing`:** in a multi-page forward sync the 2nd page throws → the store does not change. The next call fills the whole range.
    - **`forward sync adds only closed and confirmed hours`:** the last row has `confirm '0'` → not written.
  - **`hourlySync.test.ts`** (vitest fake timers):
    - `catchup:done` → `syncHourly` and `refreshDeep` once for each symbol.
    - A second `catchup:done` opens a new round.
    - Again after the top of the hour + 2 min.
    - A trigger arriving while a round is running does not open a second concurrent round.
    - No calls after `stop`.
    - A `rest` error does not block the next round.
- [ ] **Step 2: See the tests fail.** `npx vitest run test/server/feeds/okx test/server/levels/hourlySync.test.ts`. Expected: new tests FAIL, `backfill.test.ts` PASS.
- [ ] **Step 3: Write the code.** The `pageHistoryCandles` extraction, `hourly.ts`, `hourlySync.ts`, the startup wiring, the README.
- [ ] **Step 4: Verify.** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.** `feat: OKX 1H sync and the hourly deep level service`.

### Task 5: Deep levels in replay

**Files:**
- Modify: `scripts/replay-signals.ts`
- Test: `test/scripts/replay.test.ts`

**Interfaces:**
- Consumes: the `candles_1h` schema, `deepReadyKey`, `deepCheckedKey`, `LevelEngine.refreshDeep` (Task 3).
- Produces: `copyHourlyCandles(src: DatabaseSync, dst: DatabaseSync, fromTs: number, beforeTs: number): number` — copies rows with `ts ≥ fromTs` and `ts + HOUR ≤ beforeTs`, returns the count. 0 if the source has no `candles_1h` table.

**Rules:**
- **Copying:** `replaySignals` calls `copyHourlyCandles(src, db, 0, o.fromTs)` before `levels.init()`. After copying `settings`, it deletes the `deepCheckedKey` rows from the temp DB; the source's marker knows about times after the replay clock.
- **Hour boundaries:** whenever the replay clock passes an hour boundary (`H`), before feeding that candle, it calls `copyHourlyCandles(src, db, H − HOUR, H)` and `levels.refreshDeep(symbol)` for every symbol. This is the same as the live `HourlySync`, uses only closed hours, no lookahead. That way months/years that close inside the window are built too.
- **Building:** deep profiles and extremes are not copied; they are built in the temp DB from the 1H candles. Touches come from the 1H and 1m candles in the temp DB.

- [ ] **Step 1: Write the failing tests.**
  - **`copyHourlyCandles copies only hours closed before beforeTs`:** `beforeTs` is the top of an hour; `ts = beforeTs − HOUR` is copied, `ts = beforeTs` is not.
  - **`0 when the source has no table`.**
  - **`at the start of replay a deep level survives, despite a later touch in the source`:**
    - The source DB has an NML, and a 1H candle after `fromTs` touches it. The ready flag exists.
    - In the snapshot at the first trigger moment of the replay (`levelsSnapshot`) this NML is present.
    - Reuse the signal setup of the existing replay tests.
  - **`a month that closes inside the window is built in replay`:** the window crosses a month boundary. At a trigger one month after the boundary, the NML of the month before the closed month is in the snapshot.
- [ ] **Step 2: See the tests fail.** `npx vitest run test/scripts/replay.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Write the code.** Add one sentence about deep levels to the "No lookahead" comment in the replay documentation.
- [ ] **Step 4: Verify.** `npx vitest run test/scripts` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.** `feat: replay builds deep levels without lookahead`.

### Task 6: Check script `check:deep`

**Files:**
- Create: `scripts/check-deep.ts`
- Modify: `package.json` (`"check:deep": "node --env-file-if-exists=.env scripts/check-deep.ts"`)
- Test: `test/scripts/checkDeep.test.ts`

**Interfaces:**
- Consumes: `DeepTracker.levelsAt`, `seedDeep`, `getCandles1h`, `getCandles`, `buildProfile`, `rowSizeFor`, `listExtremes`, `listProfiles`.
- Produces:
  - `export function independentDeepLevels(db, inst, price, asOf, s: LevelSettings): Array<{ id: string; price: number; nearestTs: number | null; nearestGap: number | null }>` — computed from raw candles without using `DeepTracker`:
    - month/year extremes and their untouchedness, including the January rule and the year/month merge by price;
    - the POC of `source = '1h'` W/M and Y rows is rebuilt from 1H, for `'1m'` rows only untouchedness is checked;
    - VA_Y;
    - proof of untouchedness for every level: the time and price difference of the candle that came closest to the level from the period end to `asOf` (`nearestTs`, `nearestGap`).
  - `export function compareDeep(a, b): { missing: string[]; extra: string[]; priceDiff: string[] }`.

**Rules:**
- `main()`: `DB_PATH` (default `data/radar.db`) is opened **read-only**: `new DatabaseSync(path, { readOnly: true })`.
- Takes the last 1m close per symbol as the price, compares with `levelsAt(price, now, s)`.
- Table columns: label, price, distance to price %, below/above, nearest crossing time and its difference.
- Exits with code 1 on a mismatch. If not ready, writes the symbol as "not ready", code 0.

- [ ] **Step 1: Write the failing tests.**
  - **`no difference on a consistent seed`:** `seedDeep` + `ensure`.
  - **`a difference is caught when a row is tampered with by hand`:** when a `deep_extremes.touched_at` is set to null (with a new `DeepTracker`), `extra` is non-empty; when an extreme price is changed, `priceDiff` is non-empty.
  - **`nearestGap is positive`:** for an untouched level `nearestGap > 0` and `nearestTs` is after the period end.
- [ ] **Step 2: See the tests fail.** `npx vitest run test/scripts/checkDeep.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write the script and the npm command.**
- [ ] **Step 4: Verify.** `npx vitest run test/scripts`, `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.** `feat: check:deep — compares deep levels against an independent computation`.

---

## After implementation (controller, with user approval)

1. Restart the user's app. This is the running process on 8787; the user is asked.
2. See in the log that the `[deep]` backfill has finished.
3. `npm run check:deep` → no mismatch; at least one deep level below the price for BTC and ETH.
4. Eyeball the levels and zones in the panel.
5. Re-run the 30-day replay, compare the signal count and the average R with before (informational; not an acceptance criterion).
