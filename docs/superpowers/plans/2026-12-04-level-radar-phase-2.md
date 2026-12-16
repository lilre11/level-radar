# Level Radar — Phase 2 (Signals) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A layer that produces signals with entry/SL/TP1/TP2 at key levels using three triggers (level reaction, CRT sweep, breakout acceptance), stores every candidate and resolves its outcome automatically with 1m candles, forwards the sent signals to Telegram, and shows them with their statistics on the Signals page. The two prerequisites left over from Phase 1 are also closed.

**Architecture:** The existing single Node process. The new `signals/` module detects 15m/1h/4h closes on 1m candle closes (live only); it runs the pure trigger functions with the level snapshot at the **open** of the trigger candle (no lookahead); applies target, filter, conflict and score; writes every candidate to SQLite. `OutcomeTracker` resolves open candidates with 1m candles (with OKX 1s candles in an ambiguous minute). `notify/` writes to Telegram with grammY through a priority, rate-limited queue. The API + SSE expose new endpoints and events; a Signals tab is added to the UI.

**Tech Stack:** Same as Phase 1 (Node 24, node:sqlite, Hono, React 19, Vite 8, Lightweight Charts 5, Vitest, TS 6) + **grammy** (approved in spec §15, not installed in Phase 1).

**Spec:** [docs/superpowers/specs/2026-12-03-level-radar-design.md](../specs/2026-12-03-level-radar-design.md) — this plan implements §10 (all), §12.1–12.3, §13.1 (signal markers), §13.2 and §18.2. Phase 1 decisions and deferred items: [2026-12-03-level-radar-phase-1-notes.md](2026-12-03-level-radar-phase-1-notes.md).

## Global Constraints

- The Global Constraints section of the Phase 1 plan applies as is (Node 24 + type stripping rules, tsconfig, approved dependencies `--save-exact`, OKX host/WS addresses, UTC computation / Turkey time (TRT) display, OI in coins, 127.0.0.1 + HOST second listener, `.env` does not go into the repo, English UI, no Chart Beyond imitation, no paid services, commit line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, verification `npm run typecheck`, `npm test`, `npm run build`).
- The only new dependency in this phase is `grammy` (version `npm view grammy version`, `-E`).
- **Telegram secrets:** `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are read only from `.env`/the environment; no real value appears in code, the database, the log, an API response or a test. Without a token the notification layer is silently disabled and the app keeps running. Implementers and the controller never see or write the token; the user writes it into `.env` themselves.
- **No lookahead:** signal decisions are made only with closed candles and the fixed levels at the **open** of the trigger candle (spec §10.1); VWAP with its value at the close.
- **Liveness:** a signal is produced only while the `candle1m:stored` event has `live: true` and the trigger timeframe close is processed within 60 s of the candle end. Minutes filled via REST do not produce signals but do resolve open candidates.
- Signal numbers with the values in spec §10: timeframes 15m/1h/4h; CRT only 1h/4h; ATR buffer `0.25 × ATR14(trigger TF)`; `tol_tf = max(0.0015 × close, 0.25 × ATR14(trigger TF))`; minimum R 1.5 (TP1, gross); SL at least `0.3 × ATR14`, at most 3%; dedup window 4 h; send threshold 50; timeout 48 candles; default fee 0.05% per side.

## Controller decisions (for this plan; submitted for user approval)

- **P2-K1 Telegram chat binding:** instead of a "bind this chat" button in the UI, the bot replies to anyone who writes `/start` with its own chat ID and says "write this into the `.env` file as `TELEGRAM_CHAT_ID` and restart the app". The ID is not written to the database (spec §12.1 "not stored" rule). The app writes only to the chat in `.env` and processes button presses only from there.
- **P2-K2 Score components:** in this phase the liquidation component uses only OKX liquidations that arrived on time (the Bybit feed is added in Phase 4); the macro component (−15) is stored as "unknown" and does not enter the score, because the macro calendar arrives in Phase 3.
- **P2-K3 Buttons:** only "✅ Took it" and "❌ Skipped" on the signal message. "Mute for 1 h" arrives with the event notifications in Phase 3 (there is no event notification to mute in this phase).
- **P2-K4 Breakout setups** are kept in memory; if the app restarts, half-finished setups are lost (they last at most 14 candles).
- **P2-K5 Settings:** signal settings run with defaults in this phase (kv `signalSettings` is read; the UI that writes it is on the Alerts page in Phase 3). There is a small "Position and fee" form on the Signals page for balance, risk % and fee.
- **P2-K6 Replay for acceptance:** `scripts/replay-signals.ts` runs past 1m data through the engine in order (without sending to Telegram, in a separate temporary database) and lists the signals it would produce and their outcomes. The spec §18.2 criterion "the fixture day produces the expected signals" is met by this and by unit tests; it also shows you the signal frequency in advance.
- **P2-K7 Breakout acceptance event notification** (#33) comes with the event infrastructure in Phase 3; in this phase there is setup tracking and the signal.
- **P2-K8 `/test` command:** a `/test` coming only from the configured chat sends the message format of the last stored signal (a fixed example if there is none) with a "TEST" label. To verify the Telegram setup and the message look without waiting for a real signal.

## Review Focus

1. **Lookahead:** 15m/1h/4h candles closing at 00:00 UTC, Monday 00:00 and the 1st of the month 00:00 must not appear to have "swept" the PDH/PWH/PMH that include themselves; an nPOC touched inside the trigger candle must still appear untouched in the snapshot at that candle's open. → Task 3 and Task 7 tests.
2. **After sleep/restart:** no signal must be sent for hours filled via REST; but signals that were open in the meantime must resolve correctly (order: SL first or TP first) and the follow-up message must go out on wake. → Task 7, Task 8, Task 17 tests.
3. **Ambiguous minute:** both TP and SL in the same 1m candle; if 1 s data cannot be fetched (older than 3 months, network error) it must stay "ambiguous", not be counted as a win, and the app must not crash. → Task 8 tests.
4. **Telegram failures:** no token, no network, 429 `retry_after`, a button press from a foreign chat, bot blocked (403): the app must keep running, the signal record must not be affected, messages must go in order and signals first. → Task 10, Task 11 tests.
5. **Numeric edge cases:** entry = SL (zero risk), balance not entered, position smaller than lotSz, no TP2, ATR cannot be computed, a 1m gap in the trigger candle: no division error/NaN, the candidate drops for a defined reason or the field is shown empty. → Task 5, Task 6, Task 7 tests.

---

## File structure (new and changed)

```
src/shared/signals.ts                 signal types (server + UI)
src/server/db/migrations/002_signals.sql
src/server/db/signals.ts              stores for signals, state transitions and parameter versions
src/server/signals/settings.ts        default signal/position settings, parameter version
src/server/signals/snapshot.ts        level snapshot at the open of the trigger candle
src/server/signals/triggers.ts        reaction and CRT (pure)
src/server/signals/breakout.ts        breakout acceptance setup state (pure)
src/server/signals/plan.ts            targets, filters, conflict, R, position size (pure)
src/server/signals/score.ts           score components (reads the DB)
src/server/signals/engine.ts          SignalEngine: TF close → candidates → record → event
src/server/signals/outcome.ts         OutcomeTracker: 1m scan, 1 s ambiguity resolution, MFE/MAE
src/server/signals/stats.ts           statistics computation (pure)
src/server/notify/format.ts           Telegram HTML texts (pure)
src/server/notify/queue.ts            priority, rate-limited send queue
src/server/notify/telegram.ts         grammY bot, notifier (event path ↔ Telegram)
src/server/market/recorder.ts         (changed) OKX outage gap rows while awake
src/server/levels/npoc.ts, engine.ts  (changed) nPOC touch on a stored candle, snapshot helpers
src/server/api/app.ts, sse.ts         (changed) signal and settings endpoints, SSE events
src/server/startup.ts, bus.ts         (changed) wiring, new events
src/web/route.ts, App.tsx             (changed) Signals tab
src/web/pages/Signals.tsx, components/SignalTable.tsx, SignalStats.tsx, SignalDrawer.tsx, PositionForm.tsx
src/web/signalFormat.ts               UI format helpers (pure)
src/web/components/Chart.tsx          (changed) signal markers and selected signal lines
scripts/replay-signals.ts · scripts/check-profile-1s.ts
docs/design/signals-draft.html        Signals page draft (approval gate)
```

---

### Task 1: Signal types, schema migration and stores

**Files:**
- Create: `src/shared/signals.ts`, `src/server/db/migrations/002_signals.sql`, `src/server/db/signals.ts`
- Test: `test/server/db/signals.test.ts`

**Interfaces:**
- Consumes: `openDb` (applies the migrations in order), `Level`, `Zone`.
- Produces (`src/shared/signals.ts`):
  ```ts
  export type SignalTf = '15m' | '1h' | '4h'
  export type Trigger = 'reaction' | 'crt' | 'breakout'
  export type Direction = 'long' | 'short'
  export type Reason = 'no_target' | 'sl_too_wide' | 'conflict' | 'filtered' | 'dedup' | 'low_score' | 'data_gap'
  export type SignalState = 'open' | 'tp1' | 'tp2' | 'be' | 'sl' | 'timeout' | 'ambiguous'
  export type ScorePart = { key: string; points: number | null } // null = unknown (does not enter the score)
  export interface Signal {
    id: number; ts: number /* close of the trigger candle */; symbol: string; tf: SignalTf; trigger: Trigger; direction: Direction
    entry: number; sl: number; tp1: number; tp2: number | null; score: number; scoreParts: ScorePart[]
    zoneMembers: string[] /* level ids */; families: LevelFamily[]; levelsSnapshot: Level[]
    notes: string[] /* rationale extras: "also on 15m", other eligible zones (spec §10.2(a), §10.4) */
    paramVersion: number; sent: boolean; reasons: Reason[]; primaryState: Reason | null
    state: SignalState; tp1Hit: boolean; rGross: number | null; rNet: number | null; mfeR: number; maeR: number
    resolvedAt: number | null; lastCheckedTs: number; userAction: 'taken' | 'skipped' | null; telegramMsgId: number | null
  }
  export interface SignalUpdate { signalId: number; ts: number; state: SignalState; price: number; rGross: number | null; rNet: number | null }
  ```
- Produces (`db/signals.ts`): `insertSignal(db, s: Omit<Signal, 'id'>): number`; `getSignal(db, id): Signal | null`; `listSignals(db, q: { symbol?: string; tf?: SignalTf; trigger?: Trigger; sent?: boolean; taken?: boolean; paramVersion?: number; fromTs?: number; toTs?: number; limit: number; beforeId?: number }): Signal[]` (newest first); `listOpenSignals(db): Signal[]` (`state = 'open' OR (state = 'tp1' AND resolved_at IS NULL)`); `updateSignalOutcome(db, id, patch: Partial<Pick<Signal, 'state' | 'tp1Hit' | 'rGross' | 'rNet' | 'mfeR' | 'maeR' | 'resolvedAt' | 'lastCheckedTs'>>): void`; `insertSignalUpdate(db, u: SignalUpdate): void`; `listSignalUpdates(db, signalId): SignalUpdate[]`; `setUserAction(db, id, a: 'taken' | 'skipped' | null): boolean`; `setTelegramMsgId(db, id, msgId): void`; `findSentByMember(db, symbol, direction, memberIds: string[], sinceTs): Signal[]` (for the dedup rule); `upsertParamVersion(db, settingsJson: string, now): number` (the existing version if the same JSON exists, otherwise a new incrementing version); `getParamVersion(db, v): string | null`.
- Schema (`002_signals.sql`): the spec §7.1 `signals`, `signal_updates`, `param_versions` tables; the `signals` columns cover every field of `Signal` (including `notes`, `families`, `primary_state`, `tp1_hit`, `mfe_r`, `mae_r`, `resolved_at`, `last_checked_ts`); JSON fields are TEXT; `sent`, `tp1_hit` INTEGER 0/1; indexes `(symbol, ts)`, `(state)`, `(param_version)`.

- [ ] **Step 1: Write the failing tests.** Insert-read round trip (including JSON fields); `listSignals` filters and `beforeId` pagination; `listOpenSignals` returns only the open ones; `findSentByMember` returns only `sent=1`, same direction, common member and within the window; `upsertParamVersion` gives the same version for the same JSON and `previous+1` for a different one; when `openDb` is opened twice `schema_version` is 2.
- [ ] **Step 2:** `npx vitest run test/server/db/signals.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** tests → PASS; `npm run typecheck` → PASS.
- [ ] **Step 5: Commit** — `feat(db): signal schema and stores`

---

### Task 2: OKX outage gap rows while awake (Phase 1 prerequisite a)

**Files:**
- Modify: `src/server/market/recorder.ts`, `src/web/systemFormat.ts`
- Test: `test/server/market/recorder.test.ts`, `test/web/systemFormat.test.ts`

**Interfaces:**
- Consumes: `Bus` events `stream:status`, `system:wake`; `addGap`.
- Produces: when the `okx:public` connection stays down for at least 60 s and comes back, with no `system:wake` in between, rows `{ fromTs: moment of disconnect, toTs: moment of reconnect, reason: 'outage' }` are written for the 4 streams (`okx:liquidations`, `okx:funding-predicted`, `okx:oi-1m`, `okx:trades-taker`). If a wake happened they are not written (the wake path already writes the `offline` rows). In the UI `outage` → "OKX connection lost".

- [ ] **Step 1: Write the failing tests.** 90 s disconnect → 4 `outage` rows, correct interval; 30 s disconnect → 0; `system:wake` during the disconnect → 0; two consecutive disconnects → two separate clusters; `gapReasonLabel('outage')` → `'OKX connection lost'`.
- [ ] **Step 2:** tests → FAIL. **Step 3:** Implement. **Step 4:** tests → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(recorder): OKX outage gap rows while awake`

---

### Task 3: Level snapshot and nPOC touch on a stored candle

**Files:**
- Create: `src/server/signals/snapshot.ts`
- Modify: `src/server/levels/npoc.ts`, `src/server/levels/engine.ts`
- Test: `test/server/signals/snapshot.test.ts`, `test/server/levels/npoc.test.ts`, `test/server/levels/engine.test.ts`

**Interfaces:**
- Consumes: `computeStaticLevels(symbol, now, q)`, `ohlcRange`, `vwapSince`, `listManualLevels`, `buildZones`, `zoneTolerance`, `atrWilder`, `queryTfCandles`, `isBucketComplete`, `NpocTracker`, `DEFAULT_LEVEL_SETTINGS`/kv `levelSettings`.
- Produces:
  - `NpocTracker.npocLevelsAt(price: number, ts: number, limits: NpocLimits): Level[]` — those untouched at moment `ts`: session ended before `ts` and `touchedAt === null || touchedAt >= ts`; age and distance filters relative to `ts`.
  - `NpocTracker.prevDayValueArea(now)` exists; verify it can be called with `ts`.
  - `NpocTracker.onStored(h: number, l: number, ts: number): ProfileRow[]` — also marks a touch with the H/L of a stored 1m candle (the Phase 1 deferred item: a touch was detected only from the forming candle). `LevelEngine` calls it on `candle1m:stored`.
  - `snapshotAt(d: { db; symbol; inst: InstrumentInfo; tracker: NpocTracker; settings: LevelSettings }, openTs: number, closeTs: number): { levels: Level[]; zones: Zone[]; staticZones: Zone[]; tol1h: number }` — static levels `computeStaticLevels(symbol, openTs, q)`, nPOC `npocLevelsAt(open price, openTs)`, VA `prevDayValueArea(openTs)`, manual levels, VWAP_D/VWAP_W the value **at `closeTs`** (anchor relative to `openTs`: start of day/week); `zones` = all, `staticZones` = excluding VWAP (for breakout); `tol1h = zoneTolerance(open price, ATR14(1h, the last 100 candles completed before openTs))`.
  - `LevelEngine.trackerFor(symbol): NpocTracker` and `LevelEngine.settings()` (made public).

- [ ] **Step 1: Write the failing tests.**
  ```ts
  // day boundary lookahead: the 15m candle opening at 23:45 on 2 December and closing at 00:00 (its high is the day's highest)
  // snapshotAt(openTs=Date.UTC(2026,11,2,23,45), closeTs=Date.UTC(2026,11,3,0,0)).levels
  //   PDH inside = the high of 1 December (NOT that of 2 December)
  // likewise the Monday 00:00 and 1st-of-month 00:00 boundaries (PWH, PMH)
  // nPOC: an nPOC touched inside the trigger candle (after the open) → PRESENT in npocLevelsAt(..., openTs)
  // VWAP_D value = vwapSince(start of day, closeTs)
  // no member from the VWAP family in staticZones
  // onStored: in forming updates an nPOC not touched, but touched by the H/L of the stored candle, is marked (touchedAt = candle ts)
  ```
- [ ] **Step 2:** tests → FAIL. **Step 3:** Implement. **Step 4:** tests → PASS (including the Phase 1 tests); typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(levels): trigger-moment level snapshot and nPOC touch on a stored candle`

---

### Task 4: Triggers — level reaction, CRT and breakout acceptance (pure)

**Files:**
- Create: `src/server/signals/triggers.ts`, `src/server/signals/breakout.ts`
- Test: `test/server/signals/triggers.test.ts`, `test/server/signals/breakout.test.ts`

**Interfaces:**
- Consumes: `Candle`, `Zone`, `Direction`.
- Produces:
  ```ts
  export interface TriggerHit { trigger: Trigger; direction: Direction; zone: Zone; entry: number; slBase: number /* extreme before the buffer */; targetsOverride?: { tp1: number; tp2: number | null } ; note?: string }
  // (a) spec §10.2(a): resistance Z (bar.o < Z.low): h ≥ Z.low && h ≤ Z.high + tolTf && c < Z.low → short (slBase = h).
  //     support Z (bar.o > Z.high): l ≤ Z.high && l ≥ Z.low − tolTf && c > Z.high → long (slBase = l).
  //     if several zones qualify, the one closest to the wick tip; the others go into note.
  export function detectReaction(bar: Candle, zones: Zone[], tolTf: number): TriggerHit[]
  // (b) spec §10.2(b): mother candle state; the sweep is evaluated FIRST against the previous mother, the update comes AFTER.
  export interface CrtState { mother: Candle | null }
  export function crtStep(state: CrtState, bar: Candle): { state: CrtState; sweep: { direction: Direction; mother: Candle; bothEnds: boolean } | null }
  //     short sweep: bar.h ≥ m.h && m.l ≤ bar.c ≤ m.h; long: bar.l ≤ m.l && m.l ≤ bar.c ≤ m.h; both at once → bothEnds (no signal).
  //     update: bar.h ≥ m.h || bar.l ≤ m.l → mother = bar.
  export function crtHit(sweep: NonNullable<ReturnType<typeof crtStep>['sweep']>, bar: Candle, zones: Zone[], tolTf: number): TriggerHit | null
  //     the swept end (short: m.h, long: m.l) must be within tolTf of a zone (inside it or ≤ tolTf from its edge);
  //     targetsOverride: tp1 = (m.h+m.l)/2, tp2 = the opposite end; if the entry has already passed 50%, { tp1: opposite end, tp2: null }.
  // (c) spec §10.2(c), breakout.ts:
  export interface BreakoutSetup { key: string /* zone member ids */; direction: Direction; low: number; high: number /* frozen on the breakout candle */; breakIdx: number; members: string[] }
  export interface BreakoutBook { setups: BreakoutSetup[]; barIdx: number }
  export function breakoutStep(book: BreakoutBook, bar: Candle, staticZones: Zone[], tolTf: number): { book: BreakoutBook; hits: TriggerHit[] }
  //     breakout: c ≥ Z.high × 1.001 → long setup (c ≤ Z.low × 0.999 → short); while there is an open setup for the same key, a new one is not opened.
  //     acceptance: the 2 candles after the breakout do not close on the other side of Z.high (short: Z.low); after that, any close back cancels.
  //     retest: candles 3–14 after the breakout: l ≤ Z.high + tolTf && c > Z.high → signal (slBase = min(Z.low, bar.l)); short is the mirror.
  //     one signal per setup; it drops after the 14th candle.
  ```

- [ ] **Step 1: Write the failing tests.** At least one "triggers" and one "does not trigger" example for every rule; reaction: a candle not opened from below, a wick exceeding `tolTf`, choosing the closer of two eligible zones; CRT: sweep-first-then-update order (even if the sweep candle becomes the new mother, the signal is against the previous mother), both ends at once → `bothEnds`, inside candles do not change the mother, a single target if 50% was passed, a sweep far from a zone → `crtHit` null; breakout: a close under 0.1% is not a breakout, 2 candles of acceptance, retest on the 3rd candle → signal, a close back on the 2nd candle → cancel, 15th candle → drops, no second signal from the same setup, short mirror.
- [ ] **Step 2:** tests → FAIL. **Step 3:** Implement. **Step 4:** tests → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(signals): reaction, CRT and breakout acceptance triggers`

---

### Task 5: Targets, filters, conflict, R and position size (pure)

**Files:**
- Create: `src/server/signals/plan.ts`
- Test: `test/server/signals/plan.test.ts`

**Interfaces:**
- Consumes: `TriggerHit`, `Zone`, `Reason`, `InstrumentInfo`.
- Produces:
  - `selectTargets(hit: TriggerHit, zones: Zone[], tolTf: number): { tp1: number; tp2: number | null } | null` — spec §10.3: the zones in the direction, excluding the trigger zone and those whose near edge is closer to the entry than `tolTf`; price = near edge; if `targetsOverride` exists, that; if there is no target, `null` (→ `no_target`).
  - `applyStops(hit, atr: number, bufferMult = 0.25, minAtr = 0.3, maxPct = 0.03): { sl: number } | { reason: 'sl_too_wide' }` — SL = slBase ± buffer; widened if `|entry−SL| < minAtr·atr`; dropped if `> maxPct·entry`.
  - `rMultiple(direction, entry, sl, price): number`; `netR(rGross: number, entry: number, sl: number, feePct: number): number` = `rGross − 2·feePct/100·entry/|entry−sl|`.
  - `resolveConflicts(cands: Array<{ tf: SignalTf; trigger: Trigger; direction: Direction }>): { keep: number[]; conflict: number[]; superseded: number[] }` — per symbol × close; in the same direction the highest TF, then CRT > reaction = breakout; opposite directions → all `conflict`. `superseded` = the losers in the same direction; they are not recorded as separate candidates, the engine adds "also on <tf>" to the winner's `notes`.
  - `primaryState(reasons: Reason[]): Reason | null` — priority `data_gap` > `no_target` > `sl_too_wide` > `conflict` > `filtered` > `dedup` > `low_score`.
  - `positionSize(entry, sl, inst: InstrumentInfo, pos: { balance: number | null; riskPct: number }): { contracts: number; coin: number; notional: number; minLeverage: number } | null` — spec §10.6; `null` if there is no balance or the result is < lotSz; `entry === sl` → `null`.

- [ ] **Step 1: Write the failing tests.** Target: the trigger zone is skipped, a very near zone is skipped, `tp2: null` if there is no TP2, no target at all → `null`; SL widening and dropping at 3%; `rMultiple` long/short; `netR` example (`entry 100000, SL 99500, fee 0.05 → cost 0.4R`); conflict examples (15m long + 4h long → 4h stays; same-TF CRT + reaction → CRT; long + short → both conflict); `primaryState` priority; `positionSize` example (`balance 10000, 1%, entry 94310, SL 93880, ctVal 0.01, lotSz 0.01` → contracts and leverage values) and the `null` cases.
- [ ] **Step 2:** tests → FAIL. **Step 3:** Implement. **Step 4:** tests → PASS.
- [ ] **Step 5: Commit** — `feat(signals): target, filter, conflict and position computation`

---

### Task 6: Confidence score components

**Files:**
- Create: `src/server/signals/score.ts`
- Test: `test/server/signals/score.test.ts`

**Interfaces:**
- Consumes: `getOi`, `getFunding`, the liquidations table (those on time: `late = 0`), `queryTfCandles`/`getCandles`, `sma`.
- Produces: `scoreParts(d: { db; symbol; tf: SignalTf; trigger: Trigger; direction: Direction; zone: Zone; bar: Candle; prevBars: Candle[] /* ≥20 TF candles before the trigger */; closeTs: number }): ScorePart[]` and `totalScore(parts: ScorePart[]): number` (only `points !== null` is summed). Component keys and points (spec §10.5):
  - `trigger`: CRT 30, reaction 25, breakout 25.
  - `families`: each extra family in the zone +8 (at most 3 extra → +24).
  - `htf`: +10 if the zone has a `weekly` or `monthly` family.
  - `tf4h`: +5 if the TF is 4h.
  - `liq`: OKX liquidations that arrived on time in the last 60 min (up to closeTs); for reaction/CRT, LONG → `liqSide='long'`, SHORT → `'short'`; for breakout the opposite; total notional ≥ 1,000,000 → +10, otherwise 0; `null` if a `gaps` row (`okx:liquidations`) cuts through that 60 min.
  - `oi`: 30-min coin OI change (from 1m records); for reaction/CRT ≤ −0.5%, for breakout ≥ +0.5% → +10; `null` if there are not enough samples.
  - `funding`: the last predicted rate normalized to 8 hours; LONG and `r8 ≤ −0.0002` or SHORT and `r8 ≥ 0.0005` → +10; `null` if there is no sample in the last 10 min.
  - `volume`: trigger candle volume ≥ 2 × the average of the previous 20 candles → +5; `null` if there are not 20 candles.
  - `taker`: breakout only; if `takerCoverage = 1` in all 1m candles of the trigger candle, the buyer share (LONG ≥ 0.55; SHORT ≤ 0.45) → +5, otherwise 0; `null` if coverage is incomplete; no component for reaction/CRT.
  - `macro`: always `null` in this phase (P2-K2).

- [ ] **Step 1: Write the failing tests.** For every component a scored / unscored / `null` example (with OI, funding, liquidation and candle data written by hand into a temporary DB); `totalScore` skips the `null`s; example total: CRT + 2 families + weekly + 4h + liquidation = 30+8+10+5+10 = 63.
- [ ] **Step 2:** tests → FAIL. **Step 3:** Implement. **Step 4:** tests → PASS.
- [ ] **Step 5: Commit** — `feat(signals): confidence score components`

---

### Task 7: Signal settings, parameter version and SignalEngine

**Files:**
- Create: `src/server/signals/settings.ts`, `src/server/signals/engine.ts`
- Modify: `src/server/bus.ts`
- Test: `test/server/signals/settings.test.ts`, `test/server/signals/engine.test.ts`

**Interfaces:**
- Consumes: outputs of Tasks 1–6, `LevelEngine.trackerFor/settings`, `Bus`, `findMissingMinutes`, `atrWilder`, `queryTfCandles`, `tfStart`, `kvGet`.
- Produces:
  - `settings.ts`: `interface SignalSettings { timeframes: SignalTf[]; crtTimeframes: SignalTf[]; bufferAtr: number; minSlAtr: number; maxSlPct: number; minR: number; minScore: number; dedupHours: number; timeoutBars: number; breakoutAcceptBars: number; breakoutRetestTo: number; breakoutBufferPct: number }` and `DEFAULT_SIGNAL_SETTINGS` = `{ ['15m','1h','4h'], ['1h','4h'], 0.25, 0.3, 0.03, 1.5, 50, 4, 48, 2, 14, 0.001 }`; `interface PositionSettings { balance: number | null; riskPct: number; feePct: number }`, `DEFAULT_POSITION_SETTINGS = { balance: null, riskPct: 1, feePct: 0.05 }`; `loadSignalSettings(db)`, `loadPositionSettings(db)`, `savePositionSettings(db, p)` (validation: balance null or > 0; risk 0.05–10; fee 0–0.5), `currentParamVersion(db, levelSettings, signalSettings, now): number` (the fields of the signal settings + level settings that affect the version — spec §10.5 — as a single JSON via `upsertParamVersion`).
  - `bus.ts`: new events `'signal:new': Signal` (every candidate, sent or not) and `'signal:update': { signal: Signal; update: SignalUpdate }`.
  - `class SignalEngine { constructor(d: { db; bus; instruments; levels: LevelEngine; now?: () => number }); start(): void; stop(): void; warmUp(): void }`
    - `warmUp()`: for every symbol × CRT TF, builds the `crtStep` state from the last 200 closed candles (without producing signals); breakout books start empty (P2-K4). Called before `start()`.
    - When `candle1m:stored` has `live: true` and `now − (candle.ts + MIN) ≤ 60_000`: `end = candle.ts + MIN`; for every configured TF, if `tfStart(end, tf) === end` the TF candle has closed → if `findMissingMinutes` finds a gap in the trigger candle's interval, the candidate is recorded with `data_gap` and processing does not continue; otherwise: ATR14(TF) (last 100 candles including the trigger), `tolTf`, `snapshotAt(openTs, end)`, reaction + (if a CRT TF) CRT + the breakout step → `TriggerHit`s → target, stop, R(TP1) ≥ minR, score → once the candidates of all TFs at the same close are collected, `resolveConflicts`, then the dedup rule (`findSentByMember`, 4 h) → `primaryState` → `sent = (reasons empty)` → `insertSignal` + `'signal:new'`.
    - `live: false` candles advance the CRT/breakout state but do not produce signals (for consistency after a reconnect).
    - For every candidate `levelsSnapshot` = the members of the trigger zone and the members of the target zones (not the full list).

- [ ] **Step 1: Write the failing tests.**
  - settings: defaults; `savePositionSettings` rejects invalid values; `currentParamVersion` is the same with the same settings, a new version with a different `minR`.
  - engine (temporary DB + synthetic 1m series + real `LevelEngine`): (1) a 1h candle that wicks into the PDL and closes above it → a `sent: true` LONG reaction signal, entry = close, SL = wick − 0.25·ATR, TP1 = the nearest zone edge above; (2) the same scenario with `live: false` → no candidate; (3) a close processed 61 s late → no candidate; (4) a 1m gap in the trigger candle → `data_gap`; (5) R(TP1) < 1.5 → `sent: false`, `reasons: ['filtered']`; (6) a second signal with the same member within 4 h → `dedup`; (7) 15m long + 1h long at the same close → only 1h is recorded and "also on 15m" appears in `notes` (spec §10.4: the others are added to the rationale; no separate candidate record); (8) **lookahead:** a 1h candle closing at 00:00 UTC does not count as a PDH sweep with its own high; (9) after `warmUp` a CRT sweep produces a signal with the correct mother.
- [ ] **Step 2:** tests → FAIL. **Step 3:** Implement. **Step 4:** tests → PASS (whole suite); typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(signals): signal engine, settings and parameter version`

---

### Task 8: Outcome tracking (OutcomeTracker)

**Files:**
- Create: `src/server/signals/outcome.ts`
- Test: `test/server/signals/outcome.test.ts`, `test/helpers/fakeOkx.ts` (extend for 1 s candles)

**Interfaces:**
- Consumes: `listOpenSignals`, `updateSignalOutcome`, `insertSignalUpdate`, `getCandles`, `OkxRest` (`/api/v5/market/history-candles`, `bar=1s`), `rMultiple`, `netR`, `loadPositionSettings` (fee), `Bus`.
- Produces: `class OutcomeTracker { constructor(d: { db; bus; rest: OkxRest; now?: () => number }); start(): void; stop(): void; resolveAll(): Promise<void> }` — on `candle1m:stored` (live or not) and `catchup:done` events, with only one run at a time (`resolveAll` queues), for every open signal it scans from `lastCheckedTs` up to the last stored candle. Rules (spec §10.7):
  - The scan starts from the first 1m candle after the trigger close.
  - Before TP1: touching SL → `sl` (−1R); touching TP1 → `tp1` (`tp1Hit = true`), then the SL is considered moved to entry and the BE check starts at the **next** candle; for a single-target signal, TP1 → resolved, R = R1.
  - After TP1: TP2 → `tp2` (`0.5·R1 + 0.5·R2`); return to entry → `be` (`0.5·R1`); TP2 and entry in the same candle → `be`.
  - Both TP1 and SL in the same 1m candle before TP1 → the 1 s candles of that minute are requested (a single request) and the decision goes to whichever touched first; if there is no 1 s data/an error → `ambiguous` (not counted as a win, `rGross = −1` is stored, statistics treat it as undecided).
  - When `timeoutBars` (48) × the TF duration is up: before TP1 `timeout` (R = R at the close), after it `0.5·R1 + 0.5·R(close)`.
  - MFE/MAE (in R) is updated on every candle; on every state change `insertSignalUpdate` + `'signal:update'`; `rNet` = `netR(rGross, …, feePct)`.
  - Candidates that were not sent are resolved the same way.

- [ ] **Step 1: Write the failing tests.** LONG: SL → −1; TP1 then TP2 → `0.5·R1+0.5·R2`; TP1 then BE; touching entry in the TP1 candle does not count as BE (starts from the next candle); single target → R1; ambiguous minute + fake 1 s data (SL first) → `sl`; no 1 s data → `ambiguous`; timeout before/after TP1; SHORT mirrors; candles filled in later via REST (`catchup:done`) trigger the resolution; two simultaneous `resolveAll` calls perform a single scan; `netR` values.
- [ ] **Step 2:** tests → FAIL. **Step 3:** Implement. **Step 4:** tests → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(signals): outcome tracking, ambiguous minute resolution, MFE/MAE`

---

### Task 9: Replay script (acceptance tool)

**Files:**
- Create: `scripts/replay-signals.ts`
- Modify: `package.json` (`replay:signals` script)
- Test: `test/scripts/replay.test.ts` (end to end with small synthetic data)

**Interfaces:**
- Consumes: `openDb`, `getCandles`, `upsertCandles`, `LevelEngine`, `SignalEngine`, `OutcomeTracker`, `Bus`.
- Produces: `replaySignals(o: { sourceDb: DatabaseSync; symbols: InstrumentInfo[]; fromTs: number; toTs: number; warmDays: number; rest?: OkxRest }): Promise<{ signals: Signal[] }>` — copies the history `warmDays` before into a temporary in-memory DB, then writes the `[fromTs, toTs)` 1m candles into the temporary DB in order and emits `candle1m:stored` (`live: true`); for the engine's "processed within 60 s" check, `now` is set to the candle end. No Telegram. The script: `npm run replay:signals -- --days 14` → opens the `DB_PATH` source **read-only**, prints the table and its summary (sent/unsent counts, state distribution, average R).

- [ ] **Step 1: Write a failing test.** A known reaction scenario on synthetic data: `replaySignals` returns exactly one signal and its outcome is resolved; the source DB does not change.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Run live:** the implementer runs `DB_PATH=<copy> npm run replay:signals -- --days 14` with a temporary **copy** of `data/radar.db` → puts the output in the report (signal count, examples, outcomes); deletes the copy. Nothing is written to `data/radar.db`.
- [ ] **Step 6: Commit** — `feat(scripts): signal replay`

---

### Task 10: Telegram formatting and send queue (pure)

**Files:**
- Create: `src/server/notify/format.ts`, `src/server/notify/queue.ts`
- Test: `test/server/notify/format.test.ts`, `test/server/notify/queue.test.ts`

**Interfaces:**
- Consumes: `Signal`, `SignalUpdate`, `formatPrice`, `formatPct`, `formatTR`, `positionSize`.
- Produces:
  - `escapeHtml(s)`; `signalMessage(s: Signal, o: { inst: InstrumentInfo; pos: PositionSettings; test?: boolean }): { text: string; buttons: Array<{ text: string; data: string }> }` (`test: true` → a "🧪 TEST" line at the top, no buttons; P2-K8) — the spec §12.3 layout (direction emoji, short symbol name BTC/ETH, TF, confidence; trigger + zone members; entry/SL/%; TP1/TP2 and R; a "Support" line from the known score components; the position line only if `positionSize` is filled); buttons `✅ Took it` → `t:<id>`, `❌ Skipped` → `k:<id>`; text ≤ 4096 characters.
  - `updateMessage(s: Signal, u: SignalUpdate): string` — `🎯 TP1 hit · BTC LONG #128 · +1.8R — consider moving the stop to entry` and the counterparts for TP2/SL/BE/timeout/ambiguous.
  - `startReply(chatId: number, configured: boolean): string` — the P2-K1 text.
  - `class SendQueue { constructor(o: { send: (job: SendJob) => Promise<void>; now?: () => number; sleep?: (ms: number) => Promise<void>; minGapMs?: number /* 1000 */ }); push(job: SendJob): void; drain(): Promise<void>; stop(): void }` — `SendJob = { priority: 0 | 1 | 2 /* 0 = signal */; ... }`; priority order, ≥ 1 s gap per chat; if a send error carries `retry_after` (s) it waits that long and retries the same job; 403 (bot blocked) and 400 errors are logged and the job is dropped; on a network error retry after 5 s → 60 s.

- [ ] **Step 1: Write the failing tests.** HTML escaping (a label containing `<`, `>`, `&`); the lines of the example signal text (English numbers); the position line is absent when there is no balance; the 4096 limit; queue: a signal job goes ahead of silent jobs; 1 s gap (fake clock); 429 + `retry_after: 3` → waits 3 s and resends; 403 → drops it and moves on to the next job.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** — `feat(notify): Telegram message formats and priority queue`

---

### Task 11: Telegram bot and notification wiring

**Files:**
- Create: `src/server/notify/telegram.ts`
- Modify: `package.json` (grammy), `src/server/config.ts`
- Test: `test/server/notify/telegram.test.ts`

**Interfaces:**
- Consumes: `grammy` (`Bot`, `InlineKeyboard`; in tests the bot API through a fake `transformer` or an injected `api` interface), `SendQueue`, `signalMessage`, `updateMessage`, `startReply`, `setUserAction`, `setTelegramMsgId`, `getSignal`, `Bus` (`signal:new`, `signal:update`), `loadPositionSettings`.
- Produces:
  - new `loadConfig` fields: `telegramToken: string | null`, `telegramChatId: number | null` (`null` + a warning if it is not a number).
  - `class TelegramNotifier { constructor(d: { db; bus; instruments; token: string | null; chatId: number | null; botFactory?: (token) => BotLike; now? }); start(): Promise<void>; stop(): Promise<void>; readonly status: 'disabled' | 'unbound' | 'running' | 'error' }`
    - no token → `disabled` (no network calls at all).
    - token present, no chat → `unbound`: only the `/start` reply (P2-K1), no signal is sent.
    - `running`: long polling (`bot.start()`); `signal:new` and `sent: true` → priority 0, audible; the message ID goes to `setTelegramMsgId`; `signal:update` → only for `sent: true` signals, priority 2, silent, `reply_to_message_id` = the signal message.
    - Callback: only from the configured chat; `t:<id>`/`k:<id>` → `setUserAction`; `answerCallbackQuery` on every press; the message buttons are updated to show the choice (`✅ Took it` / `❌ Skipped`); for late-processed presses (waiting in the queue at startup) an `answerCallbackQuery` error is not swallowed but the operation continues (written to the log).
    - A network/token error does not stop the app; `status = 'error'` and it is restarted after 60 s.
    - `/test` (P2-K8): only from the configured chat; the `signalMessage(..., { test: true })` text of the last stored signal (or a fixed example signal if there is none) is sent.
  - `telegramStatus?: () => string` is added to the `Health` dependencies; `snapshot()` returns a `telegram` field (for the System page).

- [ ] **Step 1: Write the failing tests** (with a fake bot, no real network). No token → `disabled`, no calls; no chat → the `/start` reply contains the ID, no signal goes out; `running`: a sent signal → 1 message + 2 buttons, `telegram_msg_id` is recorded; a `sent: false` candidate → no message; an update → a silent message as a reply; a callback and `/test` from a foreign chat → ignored; a `t:` press → `user_action = 'taken'`, `answerCallbackQuery` was called; `/test` → a message labeled "TEST", without buttons; bot API 401 → `error`, the process stays up.
- [ ] **Step 2:** FAIL. **Step 3:** `npm view grammy version` → `npm i -E grammy@<version>`; implement. **Step 4:** PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(notify): Telegram bot and signal notifications`

---

### Task 12: API endpoints, statistics and SSE events

**Files:**
- Create: `src/server/signals/stats.ts`
- Modify: `src/server/api/app.ts`, `src/server/api/sse.ts`
- Test: `test/server/signals/stats.test.ts`, `test/server/api/app.test.ts`

**Interfaces:**
- Consumes: Task 1 and 7 stores and settings, `Bus`.
- Produces:
  - `computeStats(rows: Signal[]): { totals: { n: number; decided: number; tp1Pct: number | null; tp2Pct: number | null; slPct: number | null; avgRGross: number | null; avgRNet: number | null; ambiguous: number; timeout: number; open: number }; breakdown: Array<{ trigger: Trigger; tf: SignalTf; family: LevelFamily; n: number; decided: number; hitRate: number | null; avgRGross: number | null; avgRNet: number | null; lowSample: boolean; familyCountAvg: number }> }` — decided = `sl | tp1 (resolved) | tp2 | be`; `hitRate` = those that reached TP1 ÷ decided; `ambiguous` enters the average R as −1 but not the decided count; a multi-family signal is counted in the row of each of its families; `lowSample = decided < 100`.
  - Endpoints (all behind the existing security middleware):
    - `GET /api/signals?symbol&tf&trigger&sent=all|sent|unsent&taken=all|taken&version&from&to&limit&beforeId` → `Signal[]` (default `sent`, limit 50, at most 200).
    - `GET /api/signals/:id` → `{ signal: Signal; updates: SignalUpdate[] }` or 404.
    - `GET /api/signals/stats?symbol&version&sent&taken` → the `computeStats` output.
    - `POST /api/signals/:id/action` `{ action: 'taken' | 'skipped' | null }` → 200 / 400 / 404.
    - `GET /api/settings/position` → `PositionSettings`; `PUT /api/settings/position` (JSON) → 400 on a validation error.
    - `GET /api/settings/signal` → `{ settings: SignalSettings; paramVersion: number }` (read-only, P2-K5).
  - SSE: `signal:new` → event `signal`; `signal:update` → event `signalUpdate`.

- [ ] **Step 1: Write the failing tests.** `computeStats` with example data (percentages, excluding ambiguous/timeout, multi-family counting, `lowSample`); endpoints: filters and pagination, 404s, an invalid action 400, settings validation, the SSE `signal` event is read.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(api): signal, statistics and settings endpoints; SSE signal events`

---

### Task 13: Signals page visual draft — **user approval gate**

**Files:**
- Create: `docs/design/signals-draft.html`, `docs/design/signals-draft.png`

- [ ] **Step 1:** With the `impeccable` skill, using the approved `docs/design/ui-direction.md` tokens and the layout of the Phase 1 screens, prepare a static draft of the Signals page in spec §13.2: top cards (total, TP1 %, TP2 %, SL %, average gross/net R, ambiguous/timeout), an "All / My trades" toggle, a parameter version selector, a "show unsent" toggle, the breakdown table (faded "low sample" rows, n column), the list and filters, the detail drawer (chart of the signal moment, score components, reasons for not being sent, state timeline, MFE/MAE, took it/skipped correction), the "Position and fee" form. Data: real signals from the Task 9 replay output (if none, realistic examples labeled "sample").
- [ ] **Step 2:** Show it to the user and ask for approval/changes. **Do not move on to Task 14 without approval.**
- [ ] **Step 3:** Add the approved decisions to `docs/design/ui-direction.md` as a "Signals page" section.
- [ ] **Step 4: Commit** — `docs(design): approved Signals page draft`

---

### Task 14: Signals page — list, statistics and position form

**Files:**
- Create: `src/web/pages/Signals.tsx`, `src/web/components/SignalStats.tsx`, `src/web/components/SignalTable.tsx`, `src/web/components/PositionForm.tsx`, `src/web/signalFormat.ts`
- Modify: `src/web/route.ts` (`TabId` + `'signals'`), `src/web/App.tsx`, `src/web/api.ts`, `src/web/useStream.ts` (`signal`, `signalUpdate` events), `src/web/styles.css`
- Test: `test/web/signalFormat.test.ts`, `test/web/route.test.ts`

**Interfaces:**
- Consumes: Task 12 endpoints and SSE events, the approved draft.
- Produces: the Signals tab (`?t=signals`); statistics cards and the breakdown table (`lowSample` faded + "low sample"); a filtered, paginated list (new signals are prepended via SSE, state updates change in place); the "Position and fee" form (PUT, error inline); `signalFormat.ts` pure helpers: state labels (`open` → "Open", `tp1` → "TP1", `tp2` → "TP2", `be` → "Breakeven", `sl` → "Stopped out", `timeout` → "Timeout", `ambiguous` → "Ambiguous"), trigger labels ("Level reaction", "CRT sweep", "Breakout"), reason labels, R format (`+1.8R`, `−1.0R`).

- [ ] **Step 1: Write the failing tests.** `signalFormat` labels and R format; `parseRoute('?t=signals')`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS; typecheck and build → PASS.
- [ ] **Step 5: Verify while running** (a temporary DB copy + signals populated by replay, or real ones): list, filters, cards, table, form; 390 px single column; the screenshot is compared with the draft.
- [ ] **Step 6: Commit** — `feat(web): Signals page`

---

### Task 15: Signal detail drawer and Panel markers

**Files:**
- Create: `src/web/components/SignalDrawer.tsx`
- Modify: `src/web/components/Chart.tsx`, `src/web/pages/Panel.tsx`, `src/web/pages/Signals.tsx`, `src/web/chart/levelsToLines.ts` (if needed)
- Test: `test/web/signalMarkers.test.ts`

**Interfaces:**
- Consumes: `GET /api/signals/:id`, `POST /api/signals/:id/action`, Lightweight Charts `createSeriesMarkers`, `createPriceLine`.
- Produces:
  - Drawer: a chart of the signal moment (TF candles around the trigger close, `levelsSnapshot` lines, entry/SL/TP lines), score components ("unknown" ones shown separately), the reasons if it was not sent, a state timeline (Turkey time (TRT)), MFE/MAE, took it/skipped correction.
  - Panel: arrow markers for the sent signals in the visible range (LONG ↑ below, SHORT ↓ above); clicking a marker or a row in the Signals list shows the selected signal's entry/SL/TP1/TP2 lines on the Panel chart (`?sig=<id>`), cleared with "Clear selection".
  - Pure `signalMarkers(signals: Signal[], tf: Tf, shiftMs: number): SeriesMarker[]` and `signalLines(s: Signal): Array<{ price; title; color; style }>`.

- [ ] **Step 1: Write a failing test.** `signalMarkers`: marker time = the open of the trigger candle + the TRT shift, direction/shape/position; `signalLines`: 3 lines if there is no TP2.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS; typecheck and build → PASS.
- [ ] **Step 5: Verify while running:** the drawer opens, took it/skipped changes and persists, markers and lines on the Panel are at the correct prices.
- [ ] **Step 6: Commit** — `feat(web): signal detail and chart markers`

---

### Task 16: Volume profile 1 s comparison (Phase 1 prerequisite b)

**Files:**
- Create: `scripts/check-profile-1s.ts`
- Modify: `package.json` (`check:profile` script)

**Interfaces:**
- Consumes: `OkxRest` (`history-candles`, `bar=1s`, 300/request), `buildProfile`, `rowSizeFor`, `getCandles`, `openDb` (read-only).
- Produces: for each day of the last N days (default 3) and each symbol: a comparison of the profile from 1m candles (the existing method) with the profile from 1 s candles (each second's volume at its `volCcyQuote/volCcy` price); a table of POC/VAH/VAL difference in rows; if the POC difference on any day is > 2 rows, exit code 1 and the message "method should be reviewed".

- [ ] **Step 1:** Implement (a small unit test for the pure comparison function: same profiles → 0 rows difference).
- [ ] **Step 2: Run live:** `npm run check:profile -- --days 3` (~288 requests per day, a few minutes per symbol) → put the table in the report. If the POC difference comes out > 2 rows, **stop and tell the controller** (the decision goes to the user).
- [ ] **Step 3: Commit** — `feat(scripts): volume profile 1 s comparison`

---

### Task 17: Wiring, README and Phase 2 acceptance

**Files:**
- Modify: `src/server/startup.ts`, `src/server/main.ts` (if needed), `README.md`, `.env.example`, `src/web/pages/System.tsx` (Telegram status)
- Test: `test/server/startup.test.ts`

**Interfaces:**
- Consumes: all tasks.
- Produces:
  - `startApp`: `SignalEngine` (`warmUp` after the first successful catch-up and `engine.init()`, then `start`), `OutcomeTracker` (`start` + `resolveAll` after every `catchup:done`), `TelegramNotifier` (`start`; an error does not stop the app), `stop()` shuts all of them down.
  - The System page shows the Telegram status ("Off — no token", "Chat not linked", "Running", "Error").
  - README: Telegram setup (BotFather → token → `.env` `TELEGRAM_BOT_TOKEN` → `/start` to the bot → the received ID into `.env` `TELEGRAM_CHAT_ID` → restart), the Signals page, the `replay:signals` and `check:profile` scripts; two commented lines in `.env.example`.
- [ ] **Step 1: Write a failing test.** With a fake fetch/WS/bot: a signal record and a `signal` SSE event on a live close; no signal for hours filled via REST after a wake but the open signal resolves; with no token the app runs normally; `stop()` leaves no timers.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `npm run typecheck && npm test && npm run build` → PASS.
- [ ] **Step 5: Acceptance** (controller):
  1. The output of `npm run replay:signals -- --days 30` is shown to the user (frequency, examples, outcomes).
  2. The app runs with the real database; the Signals page and the Panel markers are checked with real/replayed data.
  3. The user creates the bot from BotFather and writes the token and the chat ID into `.env` **themselves**; the app is restarted; the System page shows "Running"; the user writes `/test` to the bot and sees the example signal message labeled "TEST" (P2-K8); when the first real signal arrives, the "Took it" button is reflected on the Signals page.
  4. Sleep test: with an open signal the laptop is put to sleep; on wake the outcome is correct and the follow-up message goes out once.
- [ ] **Step 6: Commit** — `feat: Phase 2 wiring, README and acceptance`

---

## Spec coverage (Phase 2)

| Spec | Task |
|---|---|
| §10.1 basic rules, snapshot, `tol_tf`, ATR buffer | 3, 7 |
| §10.2 triggers (a)(b)(c) | 4 |
| §10.3 targets | 5 |
| §10.4 filters, conflict, dedup, priority, storing all candidates | 5, 7 |
| §10.5 score and parameter version | 6, 7 |
| §10.6 position size | 5, 10, 12, 14 |
| §10.7 outcome tracking | 8 |
| §12.1–12.3 Telegram setup, queue, messages, buttons, follow-up replies | 10, 11, 17 |
| §13.1 signal markers and selected signal lines | 15 |
| §13.2 Signals page | 12–15 |
| §18.2 "done" criterion | 9, 17 |
| Phase 1 prerequisites: outage rows while awake, 1 s profile check, nPOC touch on a stored candle | 2, 16, 3 |

**Not** in Phase 2 (following plans): the 33 event detectors and the Alerts page, channels/cooldown/quiet hours, "mute for 1 h", the startup summary, the macro calendar (the macro component in the score), the Bybit and Hyperliquid feeds, the auto-start script.
