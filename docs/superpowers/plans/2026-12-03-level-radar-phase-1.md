# Level Radar — Phase 1 (Data and levels) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A working application that continuously collects and stores BTC and ETH data from OKX, computes key levels, nPOCs, VWAPs and confluence zones, and shows them in a chart panel and a system page.

**Architecture:** A single Node 24 process. OKX WebSocket feeds emit normalized events onto an in-process event bus. 1m candles are written to SQLite and are the single source of truth; higher timeframes, profiles, VWAP and levels are derived from them. Hono serves the JSON API and the SSE stream. The React + Lightweight Charts UI is built with Vite and served from the same process.

**Tech Stack:** Node 24 (`.ts` via type stripping), `node:sqlite`, global `WebSocket`/`fetch`, hono + @hono/node-server, React 19, Vite 8, Tailwind 4, lightweight-charts 5, Vitest, TypeScript 6.0 (type checking only).

**Spec:** [docs/superpowers/specs/2026-12-03-level-radar-design.md](../specs/2026-12-03-level-radar-design.md) (hereafter "the spec"). This plan implements spec §18 Phase 1. Separate plans will be written for Phases 2–4.

## Global Constraints

- Node 24 LTS. Server `.ts` files run directly: no `enum`, no runtime `namespace`, no parameter properties; imports carry the `.ts` extension; type-only imports use `import type`; no `paths` alias.
- `tsconfig.json`: `target esnext`, `module nodenext`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `noEmit`, `strict`.
- Dependencies are limited to the approved list in spec §15; at install time each is checked with `npm view <package> version` and pinned with `--save-exact`. grammy is not installed in Phase 1. If a package that is not on the list is needed, stop and ask the user.
- OKX REST host `https://openapi.okx.com`; WS `wss://ws.okx.com/ws/v5/public` and `wss://ws.okx.com/ws/v5/business`; port 8443 is not used. No API key.
- Symbols: `BTC-USDT-SWAP`, `ETH-USDT-SWAP`. ctVal/tickSz/lotSz are read from `/api/v5/public/instruments` on every startup, never hard-coded.
- All calculations are in UTC. The day starts at 00:00 UTC; the week starts **Monday** 00:00 UTC; the month starts on the 1st; 6h buckets are 00/06/12/18 UTC. Times shown to the user are Turkey time (UTC+3).
- OI comparisons are in coin terms; coin = contracts × ctVal.
- The server binds to `127.0.0.1` by default; `0.0.0.0` / `::` are rejected.
- `.env` is never committed; no secrets in code or in the database.
- UI text is English. The Chart Beyond name, code or look is not used. The Lightweight Charts attribution logo stays visible; the NOTICE text is on the System page.
- No paid services.
- Commit messages end with this line: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
- Verification commands: `npm run typecheck`, `npm test`, `npm run build`.

## Review Focus

1. **Rate limit or network error in the middle of a backfill** (OKX 50011, HTTP 429, timeout): remaining pages are retried, a re-run continues where it left off, no holes are left in the 1m candles. → Task 4 and Task 7 tests.
2. **Duplicate and out-of-order candle messages** (OKX can send `confirm=1` twice; a "forming candle" update for an older minute can arrive after the close): the candle is stored once, the older-minute update is ignored. → Task 6 test.
3. **Laptop sleep/wake** (wall-clock jump): WSs reconnect, the 1m candles from the sleep period are filled in, and a gap is written for streams that cannot be recovered. → Task 7 test.
4. **Period boundaries:** Monday during the day (no Monday H/L yet), Tuesday 00:00, first day of the month/year, February of a leap year, the 00:00 UTC crossing: levels change exactly at the boundary, and a missing period skips the level instead of crashing. → Task 1 and Task 9 tests.
5. **Sparse data:** 1m candles with volume 0, ATR not computable on first startup, empty profile: no crash, a defined fallback (no ATR → tol = 0.15% × price, empty profile → `null`). → Task 8 and Task 10 tests.

---

## File structure

```
package.json · tsconfig.json · tsconfig.web.json · vitest.config.ts · vite.config.ts
.gitignore · .env.example · README.md · data/.gitkeep
src/shared/types.ts        shared types
src/shared/time.ts         UTC bucket helpers (server + UI)
src/shared/format.ts       number/time formats (English)
src/server/bus.ts          typed event bus
src/server/config.ts       environment variables
src/server/db/             db.ts, migrations/001_init.sql, candles.ts, tf.ts, series.ts, gaps.ts, kv.ts, levels.ts
src/server/util/tokenBucket.ts
src/server/feeds/socket.ts             reconnecting WebSocket
src/server/feeds/okx/                  rest.ts, normalize.ts, backfill.ts, history.ts, feed.ts
src/server/market/                     aggregate.ts, indicators.ts, recorder.ts, ingest.ts, profile.ts, vwap.ts
src/server/levels/                     sources.ts, npoc.ts, confluence.ts, engine.ts
src/server/system/                     wake.ts, catchup.ts, health.ts
src/server/verify/compareBars.ts
src/server/api/                        app.ts, sse.ts
src/server/startup.ts · src/server/main.ts
src/web/                               index.html, main.tsx, App.tsx, styles.css, api.ts, useStream.ts,
                                       components/TopBar.tsx, components/Chart.tsx, components/NearbyLevels.tsx,
                                       chart/levelsToLines.ts, pages/Panel.tsx, pages/System.tsx
scripts/record-okx.ts · scripts/verify-levels.ts
test/                                  mirrors the src structure; test/helpers/candles.ts, test/fixtures/okx/*.jsonl
docs/design/ui-draft.html · docs/design/ui-direction.md
```

---

### Task 1: Project skeleton, shared types, time helpers, event bus

**Files:**
- Create: `package.json`, `tsconfig.json`, `tsconfig.web.json`, `vitest.config.ts`, `.gitignore`, `.env.example`, `data/.gitkeep`
- Create: `src/shared/types.ts`, `src/shared/time.ts`, `src/shared/format.ts`, `src/server/bus.ts`
- Test: `test/shared/time.test.ts`, `test/shared/format.test.ts`, `test/server/bus.test.ts`, `test/helpers/candles.ts`

**Interfaces:**
- Produces (`src/shared/types.ts`):
  ```ts
  export type Tf = '1m' | '15m' | '1h' | '4h' | '6h' | '1d' | '1w' | '1M'
  export interface Candle { ts: number; o: number; h: number; l: number; c: number; volCoin: number; volQuote: number; takerBuyCoin: number | null; takerCoverage: 0 | 1 | null } // ts = open, UTC ms
  export interface Ohlc { o: number; h: number; l: number; c: number; volCoin: number }
  export interface InstrumentInfo { instId: string; ctVal: number; tickSz: number; lotSz: number }
  export interface OiSample { symbol: string; ts: number; period: '1m' | '5m' | '1h'; oiCoin: number }
  export interface FundingSample { symbol: string; ts: number; kind: 'predicted' | 'settled'; rate: number; premium: number | null; intervalH: number; fundingTime: number }
  export interface TradeTick { symbol: string; ts: number; side: 'buy' | 'sell'; qtyCoin: number; price: number }
  export interface Ticker { symbol: string; last: number; open24h: number; ts: number }
  export interface Liquidation { venue: 'okx' | 'bybit'; symbol: string; ts: number; receivedAt: number; liqSide: 'long' | 'short'; qtyCoin: number; price: number; notionalUsd: number; late: boolean }
  export type LevelFamily = 'daily' | 'weekly' | 'monthly' | 'npoc' | 'vwap' | 'va' | 'manual'
  export type LevelKind = 'PDH' | 'PDL' | 'DO' | 'PWH' | 'PWL' | 'WO' | 'MONH' | 'MONL' | 'PMH' | 'PML' | 'MO' | 'YO' | 'NPOC_D' | 'NPOC_W' | 'NPOC_M' | 'VWAP_D' | 'VWAP_W' | 'VAH' | 'VAL' | 'MANUAL'
  export interface Level { id: string; symbol: string; kind: LevelKind; family: LevelFamily; price: number; label: string }
  export interface Zone { low: number; high: number; mid: number; score: number; members: Level[] }
  export interface LevelsPayload { symbol: string; levels: Level[]; zones: Zone[]; tol: number; price: number | null }
  export interface StreamStatus { name: string; connected: boolean; connectedSince: number | null; lastMessageAt: number | null; reconnects: number }
  export interface GapRow { stream: string; fromTs: number; toTs: number; reason: string }
  ```
- Produces (`src/shared/time.ts`): `MIN = 60_000`, `HOUR`, `DAY`; `tfStart(ts: number, tf: Tf): number`; `tfEnd(start: number, tf: Tf): number` (start of the next bucket, exclusive).
- Produces (`src/shared/format.ts`): `formatTR(ts: number): string` → `'dd.MM HH:mm'` UTC+3; `formatPct(x: number): string` → `'+0.84%'` / `'−1.20%'` (2 decimals, point, U+2212 minus); `formatPrice(p: number, tickSz: number): string` → with tickSz's decimals, comma as thousands separator (`94,312.5`).
- Produces (`src/server/bus.ts`):
  ```ts
  export interface BusEvents {
    'candle1m:forming': { symbol: string; candle: Candle }
    'candle1m:closed': { symbol: string; candle: Candle; receivedAt: number }
    'candle1m:stored': { symbol: string; candle: Candle; live: boolean }
    'ticker': Ticker
    'oi': OiSample
    'funding': FundingSample
    'trade': TradeTick
    'liquidation': Liquidation
    'stream:status': StreamStatus
    'levels:update': LevelsPayload
    'level:touch': { symbol: string; level: Level; ts: number; price: number }
    'system:wake': { from: number; to: number }
    'backfill:progress': { symbol: string; doneMs: number; totalMs: number }
  }
  export class Bus { on<K extends keyof BusEvents>(k: K, fn: (p: BusEvents[K]) => void): () => void; emit<K extends keyof BusEvents>(k: K, p: BusEvents[K]): void }
  ```
- Produces (`test/helpers/candles.ts`): `makeCandles(startTs: number, n: number, f?: (i: number) => Partial<Candle>): Candle[]` — 1m spacing, default o=h=l=c=100, volCoin=1; `seededCandles(startTs: number, n: number, seed: number): Candle[]` — deterministic random walk (valid OHLC: h ≥ max(o,c), l ≤ min(o,c)).

- [ ] **Step 1: Initialize the repo.** `git init`; `.gitignore`: `node_modules/`, `dist/`, `data/*.db*`, `data/logs/`, `.env`. `.env.example`: `PORT=8787`, `HOST=127.0.0.1`, `DB_PATH=data/radar.db`.
- [ ] **Step 2: `package.json`.** `"type": "module"`, `"engines": {"node": ">=24"}`, scripts:
  `start`: `node --env-file-if-exists=.env src/server/main.ts` · `dev`: the same with `--watch` · `dev:web`: `vite` · `build`: `vite build` · `typecheck`: `tsc -p tsconfig.json && tsc -p tsconfig.web.json` · `test`: `vitest run` · `verify:levels`: `node --env-file-if-exists=.env scripts/verify-levels.ts` · `record:okx`: `node scripts/record-okx.ts`.
  Verify with `node --help` that the `--env-file-if-exists` flag exists in Node 24; if not, use `--env-file` and note in the README that it will not run without a `.env`.
- [ ] **Step 3: Install dependencies.** For each one, first `npm view <p> version`, then:
  `npm i -E hono @hono/node-server react react-dom lightweight-charts`
  `npm i -D -E typescript@6.0 @types/node@24 @types/react @types/react-dom vite @vitejs/plugin-react tailwindcss @tailwindcss/vite vitest`
  Expected: no `npm ls` peer warnings (if vitest is incompatible with vite 8, pick the newest compatible vitest version and tell the user).
- [ ] **Step 4: tsconfig files.** `tsconfig.json`: the options from Global Constraints, `include: ["src/server", "src/shared", "scripts", "test"]`, `types: ["node"]`. `tsconfig.web.json`: `jsx: "react-jsx"`, `moduleResolution: "bundler"`, `module: "esnext"`, `allowImportingTsExtensions`, `noEmit`, `strict`, `lib: ["dom","esnext"]`, `include: ["src/web", "src/shared"]`. `vitest.config.ts`: `environment: 'node'`, `include: ['test/**/*.test.ts']`.
- [ ] **Step 5: Write the failing tests.**
  ```ts
  // test/shared/time.test.ts — 2026-12-03 is a Thursday
  expect(tfStart(Date.UTC(2026,11,3,15,7), '1w')).toBe(Date.UTC(2026,10,30))
  expect(tfStart(Date.UTC(2026,10,30,0,0), '1w')).toBe(Date.UTC(2026,10,30))
  expect(tfStart(Date.UTC(2026,10,29,23,59), '1w')).toBe(Date.UTC(2026,10,23))
  expect(tfStart(Date.UTC(2026,11,3,5), '1M')).toBe(Date.UTC(2026,11,1))
  expect(tfEnd(Date.UTC(2026,11,1), '1M')).toBe(Date.UTC(2027,0,1))
  expect(tfEnd(Date.UTC(2028,1,1), '1M')).toBe(Date.UTC(2028,2,1))
  expect(tfStart(Date.UTC(2026,11,3,13,59), '6h')).toBe(Date.UTC(2026,11,3,12))
  expect(tfStart(Date.UTC(2026,11,3,7,30), '4h')).toBe(Date.UTC(2026,11,3,4))
  expect(tfStart(Date.UTC(2026,11,3,7,44,59), '15m')).toBe(Date.UTC(2026,11,3,7,30))
  expect(tfEnd(Date.UTC(2026,10,30), '1w')).toBe(Date.UTC(2026,11,7))
  // test/shared/format.test.ts
  expect(formatTR(Date.UTC(2026,11,3,13,30))).toBe('03.12 16:30')
  expect(formatTR(Date.UTC(2026,11,31,22,15))).toBe('01.01 01:15')
  expect(formatPct(0.0084)).toBe('+0.84%'); expect(formatPct(-0.012)).toBe('−1.20%')
  expect(formatPrice(94312.5, 0.1)).toBe('94,312.5'); expect(formatPrice(3512.07, 0.01)).toBe('3,512.07')
  // test/server/bus.test.ts: on → emit calls it; the returned function removes the subscription; another key does not trigger the listener
  ```
- [ ] **Step 6:** `npm test` → FAIL (modules missing).
- [ ] **Step 7:** Write `types.ts`, `time.ts`, `format.ts`, `bus.ts`, `test/helpers/candles.ts`. Everything except `1M` and `1w` uses epoch arithmetic (`ts - ts % size`); for `1w`, count back to Monday; for `1M`, `Date.UTC(y, m, 1)`.
- [ ] **Step 8:** Create `src/web/vite-env.d.ts` containing `/// <reference types="vite/client" />` (so the web tsconfig has an input). `npm test` and `npm run typecheck` → PASS.
- [ ] **Step 9: Commit** — `chore: project skeleton, shared types and time helpers`

---

### Task 2: Database and repository functions

**Files:**
- Create: `src/server/db/db.ts`, `src/server/db/migrations/001_init.sql`, `src/server/db/candles.ts`, `src/server/db/series.ts`, `src/server/db/gaps.ts`, `src/server/db/kv.ts`
- Test: `test/server/db/db.test.ts`, `test/server/db/candles.test.ts`, `test/server/db/series.test.ts`

**Interfaces:**
- Consumes: Task 1 types, `MIN`.
- Produces:
  - `openDb(path: string): DatabaseSync` — unless `:memory:`, `PRAGMA journal_mode=WAL`; applies the `NNN_*.sql` files in `migrations/` in order, tracked by a `schema_version` table, each inside `BEGIN/COMMIT`; does not re-apply on a second call.
  - `upsertCandles(db, symbol: string, candles: Candle[]): void` — single transaction; on a `(symbol, ts)` conflict OHLC/volume are updated, `taker_buy_coin = COALESCE(excluded.taker_buy_coin, candles_1m.taker_buy_coin)` and the same for `taker_coverage` (a REST backfill does not erase live taker data).
  - `getCandles(db, symbol, fromTs, toTs): Candle[]` — `[from, to)`, ascending.
  - `lastCandleTs(db, symbol): number | null`
  - `findMissingMinutes(db, symbol, fromTs, toTs): Array<{ from: number; to: number }>` — missing minute ranges, `[from, to)`.
  - `insertOi(db, s: OiSample): void` (update on conflict), `getOi(db, symbol, period, fromTs, toTs): OiSample[]`
  - `insertFunding(db, f: FundingSample): void`, `getFunding(db, symbol, kind, fromTs, toTs): FundingSample[]`
  - `insertLiquidation(db, l: Liquidation): boolean` — `false` if it is a duplicate.
  - `addGap(db, g: GapRow): void`, `listGaps(db, limit: number): GapRow[]` (newest to oldest)
  - `kvGet<T>(db, key: string): T | undefined`, `kvSet(db, key: string, value: unknown): void` (`settings` table, JSON)
- Schema (`001_init.sql`): the Phase 1 tables from spec §7.1 — `candles_1m` (PK symbol, ts; `WITHOUT ROWID`), `oi` (PK symbol, period, ts), `funding` (PK symbol, kind, ts), `liquidations` (UNIQUE venue, symbol, ts, liq_side, qty_coin, price), `profiles` (PK symbol, session, session_start; touched_at NULL), `levels_manual` (id AUTOINCREMENT), `gaps`, `settings`. `events`, `signals` etc. are migrations of later phases.

- [ ] **Step 1: Write the failing tests.**
  ```ts
  // candles.test.ts (db = openDb(':memory:'), t0 = Date.UTC(2026,11,1))
  upsertCandles(db, 'BTC-USDT-SWAP', makeCandles(t0, 3, i => ({ c: 100 + i })))
  expect(getCandles(db, 'BTC-USDT-SWAP', t0, t0 + 3*MIN).map(c => c.c)).toEqual([100, 101, 102])
  expect(lastCandleTs(db, 'BTC-USDT-SWAP')).toBe(t0 + 2*MIN)
  // live taker data is preserved
  upsertCandles(db, 'X', [{ ...makeCandles(t0,1)[0], takerBuyCoin: 5, takerCoverage: 1 }])
  upsertCandles(db, 'X', [{ ...makeCandles(t0,1)[0], c: 101, takerBuyCoin: null, takerCoverage: null }])
  expect(getCandles(db,'X',t0,t0+MIN)[0]).toMatchObject({ c: 101, takerBuyCoin: 5, takerCoverage: 1 })
  // missing minutes
  upsertCandles(db, 'Y', [t0, t0+MIN, t0+3*MIN].map(ts => ({ ...makeCandles(ts,1)[0] })))
  expect(findMissingMinutes(db, 'Y', t0, t0 + 5*MIN)).toEqual([{ from: t0+2*MIN, to: t0+3*MIN }, { from: t0+4*MIN, to: t0+5*MIN }])
  // series.test.ts: the same liquidation twice → true, false; kvSet/kvGet object round trip
  // db.test.ts: openDb twice on the same file (temp dir) → schema_version 1, no error
  ```
- [ ] **Step 2:** `npx vitest run test/server/db` → FAIL.
- [ ] **Step 3:** Write the files. For `findMissingMinutes`, fetch the `ts` list in a single query and check consecutiveness in JS (rows per range are reasonable; ~576k rows is acceptable for a full 400-day scan).
- [ ] **Step 4:** `npx vitest run test/server/db` → PASS; `npm run typecheck` → PASS.
- [ ] **Step 5: Commit** — `feat(db): SQLite schema and repository functions`

---

### Task 3: Timeframe derivation and ATR

**Files:**
- Create: `src/server/market/aggregate.ts`, `src/server/market/indicators.ts`, `src/server/db/tf.ts`
- Test: `test/server/market/aggregate.test.ts`, `test/server/market/indicators.test.ts`, `test/server/db/tf.test.ts`

**Interfaces:**
- Consumes: `tfStart`, `tfEnd`, `getCandles`, `upsertCandles`, `seededCandles`.
- Produces:
  - `aggregate(candles1m: Candle[], tf: Tf): Candle[]` — buckets via `tfStart`; o is the first, c the last, h the max, l the min, volumes are summed; `takerBuyCoin` is the sum only if no member is null, otherwise `null`; `takerCoverage` is 1 if all members are 1, otherwise 0 (null if all are null). Partial buckets included, ascending.
  - `isBucketComplete(start: number, tf: Tf, lastClosed1mTs: number): boolean` — `tfEnd(start, tf) <= lastClosed1mTs + MIN`.
  - `queryTfCandles(db, symbol, tf: Tf, fromTs, toTs): Candle[]` — the result must be exactly identical to `aggregate(getCandles(db, symbol, fromTs, toTs), tf)` (SQL or JS, the implementer chooses; a 1D × 500-day query must stay under 1 s).
  - `ohlcRange(db, symbol, fromTs, toTs): Ohlc | null` — the single OHLC of the `[from,to)` range, `null` if there is no data.
  - `atrWilder(candles: Candle[], period = 14): number | null` — TR = max(h−l, |h−prevC|, |l−prevC|); first ATR = the mean of the first `period` TRs (TRs start from the 2nd candle); then `ATR = (ATR·(period−1) + TR)/period`; fewer than `period+1` candles → `null`.
  - `sma(values: number[], n: number): number | null`

- [ ] **Step 1: Write the failing tests.**
  ```ts
  // aggregate: 15 1m candles (o=100+i, h=101+i, l=99+i, c=100.5+i, vol=1) → a single 15m candle
  expect(aggregate(cs, '15m')).toEqual([{ ts: t0, o: 100, h: 115, l: 99, c: 114.5, volCoin: 15, volQuote: 15, takerBuyCoin: null, takerCoverage: null }])
  // week boundary: Sunday 23:59 and Monday 00:00 are two separate 1w buckets
  // tf.test: seededCandles(Date.UTC(2026,9,28), 60*24*40, 7) written; for each tf
  for (const tf of ['15m','1h','4h','6h','1d','1w','1M'] as const)
    expect(queryTfCandles(db, S, tf, from, to)).toEqual(aggregate(getCandles(db, S, from, to), tf))
  expect(ohlcRange(db, S, t0, t0 + 3*MIN)).toEqual({ o: ..., h: ..., l: ..., c: ..., volCoin: ... }) // 3 hand-built candles
  // indicators: 15 candles h=110,l=100,c=105 → ATR 10; 16th candle h=130,l=120 → (10*13+25)/14
  expect(atrWilder(fifteen)).toBe(10)
  expect(atrWilder(sixteen)).toBeCloseTo(11.0714, 3)
  expect(atrWilder(fifteen.slice(0, 14))).toBeNull()
  ```
- [ ] **Step 2:** the relevant tests → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** tests → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(market): timeframe derivation, OHLC range and Wilder ATR`

---

### Task 4: OKX REST client and 1m candle backfill

**Files:**
- Create: `src/server/util/tokenBucket.ts`, `src/server/feeds/okx/rest.ts`, `src/server/feeds/okx/normalize.ts`, `src/server/feeds/okx/backfill.ts`
- Test: `test/server/feeds/okx/rest.test.ts`, `test/server/feeds/okx/backfill.test.ts`, `test/helpers/fakeOkx.ts`

**Interfaces:**
- Consumes: `upsertCandles`, `findMissingMinutes`, `MIN`, `tfStart`.
- Produces:
  - `class TokenBucket { constructor(capacity: number, windowMs: number, deps?: { now?: () => number; sleep?: (ms: number) => Promise<void> }); take(): Promise<void> }`
  - `class OkxError extends Error { code: string }`
  - `class OkxRest { constructor(opts?: { baseUrl?: string; fetchFn?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number }); get<T>(path: string, params: Record<string, string | number>): Promise<T[]> }` — default `baseUrl = 'https://openapi.okx.com'`. A bucket per path (2 s window): `history-candles` 16, `candles` 32, `funding-rate-history` 8, `rubik/stat/contracts/open-interest-history` 8, `instruments` 16, others 8 (80% of OKX's limits). `code !== '0'` → `OkxError`. On `50011`, HTTP 429 and network errors, wait 1, 2, 4, 8, 16 s for at most 5 retries; no retry on other codes.
  - `fetchInstrument(rest: OkxRest, instId: string): Promise<InstrumentInfo>`
  - `parseCandleRow(row: string[]): { candle: Candle; confirm: boolean }` — OKX row `[ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]`; `volCoin = volCcy`, `volQuote = volCcyQuote`, taker fields `null`.
  - `backfillCandles(rest, db, instId: string, fromTs: number, toTs: number, onProgress?: (doneMs: number, totalMs: number) => void): Promise<number>` — `/api/v5/market/history-candles`, `bar=1m`, `limit=300`, pages backwards from `toTs` with the `after` cursor; writes page by page only the rows with `confirm=1` and inside `[fromTs, toTs)`; returns the number of rows written. If an error occurs after a page is written, the earlier pages stay.
  - `fillMissing(rest, db, instId, fromTs, toTs): Promise<number>` — `backfillCandles` for each `findMissingMinutes` range; if the range is within the last 1440 minutes, `/api/v5/market/candles` may be used.
  - Verify the meanings of `after`/`before`/`limit` against the OKX docs (R2 §3.4); if they differ, build the cursor logic accordingly, do not change the test.
- `test/helpers/fakeOkx.ts`: `fakeOkxFetch(store: Map<string, Candle[]>, opts?: { failOnce?: { path: string; page: number; code: string } }): typeof fetch` — answers `history-candles`/`candles` requests in the OKX format (newest to oldest, with the `confirm` field) and records the incoming requests.

- [ ] **Step 1: Write the failing tests.**
  ```ts
  // backfill: 1000 minutes on the fake server
  const n = await backfillCandles(rest, db, I, t0, t0 + 1000*MIN)
  expect(n).toBe(1000); expect(findMissingMinutes(db, I, t0, t0 + 1000*MIN)).toEqual([])
  // error: one 50011 on the 2nd page → retries, result is complete
  // the last row with confirm=0 is not written
  // OkxError: '51000' → thrown without retry (request count 1)
  // tokenBucket: capacity 2/2000ms; 3 take() calls → the 3rd waits 1000 ms on the fake clock
  // re-run: the first run dies on page 3 with a permanent error → the second run completes the missing parts (fillMissing) → findMissingMinutes is empty
  ```
  `sleep` is injected in the tests, no real waiting.
- [ ] **Step 2:** tests → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** tests → PASS; typecheck → PASS.
- [ ] **Step 5: Live smoke check.** With a small script or `node -e`, `fetchInstrument(new OkxRest(), 'BTC-USDT-SWAP')` → expect `ctVal 0.01`, `tickSz 0.1`.
- [ ] **Step 6: Commit** — `feat(okx): REST client, rate limiting and 1m backfill`

---

### Task 5: Reconnecting WebSocket and OKX normalization

**Files:**
- Create: `src/server/feeds/socket.ts`, `scripts/record-okx.ts`, `test/fixtures/okx/*.jsonl`
- Modify: `src/server/feeds/okx/normalize.ts`
- Test: `test/server/feeds/socket.test.ts`, `test/server/feeds/okx/normalize.test.ts`

**Interfaces:**
- Consumes: Task 1 types, `parseCandleRow`.
- Produces:
  ```ts
  export interface SocketOptions {
    name: string; url: string; idlePingMs: number; pingText: string; isPong: (text: string) => boolean
    onOpen: (sock: ReconnectingSocket) => void
    onMessage: (text: string, receivedAt: number) => void
    onStatus?: (s: StreamStatus) => void
    WebSocketImpl?: typeof WebSocket; now?: () => number
    setTimeoutFn?: typeof setTimeout; clearTimeoutFn?: typeof clearTimeout
  }
  export class ReconnectingSocket { constructor(o: SocketOptions); start(): void; stop(): void; reconnect(): void; send(text: string): void; readonly status: StreamStatus }
  ```
  Behavior: if there is no message for `idlePingMs`, send `pingText`; if there is still no message within the next `idlePingMs`, close and reconnect. The reconnect wait starts at 1 s and doubles, capped at 60 s; it resets if a connection stays open for 60 s. `onOpen` runs on every connection (subscriptions go here). `reconnects` increases on every reconnect.
- Produces (`normalize.ts`, all pure):
  - `routeOkxMessage(text: string): { kind: 'pong' } | { kind: 'event'; event: string; code?: string; msg?: string } | { kind: 'data'; channel: string; instId?: string; data: unknown[] }`
  - `parseTicker(d): Ticker` (`last`, `open24h`, `ts`)
  - `parseOi(d, ctVal: number): OiSample` — `oiCcy` if present, otherwise `oi × ctVal`; `period: '1m'`
  - `parseFunding(d): FundingSample` — `kind: 'predicted'`, `rate = fundingRate`, `premium` (`null` if absent), `fundingTime`, `intervalH = (nextFundingTime − fundingTime) / 3.6e6` (if both are present; otherwise 8), `ts` = message time.
  - `parseTrade(d, ctVal: number): TradeTick` — `qtyCoin = sz × ctVal`
  - `parseLiquidations(data: unknown[], ctVals: Record<string, number>, receivedAt: number): Liquidation[]` — only exact `instId`s that are keys of `ctVals`; for each `details` row `liqSide` = `posSide` if it is long/short, otherwise `side === 'sell' ? 'long' : 'short'`; `qtyCoin = sz × ctVal`; `price = bkPx`; `notionalUsd = qtyCoin × price`; `late = receivedAt − ts > 120_000`; `venue: 'okx'`.
- `scripts/record-okx.ts`: connects to both endpoints, opens the `candle1m` (business), `tickers`, `open-interest`, `funding-rate`, `trades` and `liquidation-orders` (`instType: SWAP`) subscriptions for both symbols; for `--seconds N` (default 180) writes the raw messages, at most 50 lines per channel, to `test/fixtures/okx/<channel>.jsonl` files.

- [ ] **Step 1: Record fixtures.** `npm run record:okx -- --seconds 180` → each channel file has at least 1 line. If the liquidation file stays empty, save the example message from the OKX docs by hand as `test/fixtures/okx/liquidation-orders.doc.jsonl`.
- [ ] **Step 2: Write the failing tests.**
  ```ts
  // socket.test.ts — fake WebSocket class + fake timers
  // no message for 20 s → send('ping') was called; no message for another 20 s → closed and a new connection after 1000 ms
  // consecutive connection errors: waits [1000, 2000, 4000]; status.reconnects === 3
  // normalize.test.ts — from the fixtures:
  // every candle row: candle.ts % 60000 === 0, h >= Math.max(o,c), l <= Math.min(o,c)
  // trades: qtyCoin === Number(sz) * ctVal
  // by hand: parseLiquidations([{ instId:'BTC-USDT-SWAP', details:[{ side:'sell', posSide:'net', sz:'10', bkPx:'90000', ts:'1000' }] }], { 'BTC-USDT-SWAP': 0.01 }, 1000 + 121_000)
  //   → [{ liqSide:'long', qtyCoin:0.1, notionalUsd:9000, late:true }]
  // posSide 'short' → 'short'; instId 'BTC-USDT-250327' → filtered out
  // routeOkxMessage('pong') → {kind:'pong'}; '{"event":"notice","code":"64008","msg":"..."}' → event notice 64008
  ```
- [ ] **Step 3:** tests → FAIL.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** tests → PASS; typecheck → PASS.
- [ ] **Step 6: Commit** — `feat(feeds): reconnecting WebSocket and OKX normalization`

---

### Task 6: OKX feed and recorder

**Files:**
- Create: `src/server/feeds/okx/feed.ts`, `src/server/market/recorder.ts`
- Test: `test/server/feeds/okx/feed.test.ts`, `test/server/market/recorder.test.ts`

**Interfaces:**
- Consumes: `ReconnectingSocket`, `SocketOptions`, normalization functions, `Bus`, `insertOi`, `insertFunding`, `insertLiquidation`.
- Produces:
  - `class OkxFeed { constructor(d: { bus: Bus; instruments: InstrumentInfo[]; socketFactory?: (o: SocketOptions) => ReconnectingSocket; now?: () => number }); start(): void; stop(): void; reconnect(): void; statuses(): StreamStatus[] }`
    - `okx:public` socket: for each `instId`, `tickers`, `open-interest`, `funding-rate`, `trades`; `liquidation-orders` once (`instType: SWAP`). `okx:business` socket: `candle1m` for each `instId`. `idlePingMs: 20_000`, `pingText: 'ping'`, `isPong: t => t === 'pong'`.
    - Candle updates: `confirm=0` → `candle1m:forming` (only if h/l/c/vol changed; ignored if it is for a minute older than that symbol's last closed minute). `confirm=1` → `candle1m:closed`, once per `(instId, ts)`.
    - `event: notice` + `code: '64008'` → `reconnect()` on the relevant socket. `event: error` → reflect it in `stream:status` and write it to the console.
    - Emits `stream:status` on every status change.
  - `class Recorder { constructor(d: { bus: Bus; db: DatabaseSync; now?: () => number }); start(): void; takerFor(symbol: string, minuteTs: number): { takerBuyCoin: number | null; takerCoverage: 0 | 1 | null } }`
    - `oi`: keeps the latest value per symbol × minute; when the minute changes, writes the previous one as `period '1m'`.
    - `funding`: writes as `predicted` if ≥ 5 min have passed since the last write for that symbol.
    - `trade`: the `side === 'buy'` total per symbol × minute. `takerFor`: if `okx:public` has been connected without interruption since the start of that minute, `takerCoverage 1`, otherwise `0`; if there are no trade records at all in the minute and it is connected, `takerBuyCoin 0`. Minute buckets older than 10 minutes are deleted.
    - `liquidation`: `insertLiquidation`.

- [ ] **Step 1: Write the failing tests.**
  ```ts
  // feed.test.ts — fake socketFactory, triggers onMessage from the test
  // the same confirm=1 candle twice → 'candle1m:closed' once
  // confirm=0 arriving for minute T after minute T has closed → 'candle1m:forming' is not emitted
  // notice 64008 → reconnect of the relevant fake socket was called
  // onOpen: 2 candle1m subscriptions sent to the business socket, 8 + 1 subscriptions sent to the public socket
  // recorder.test.ts
  // 3 'oi' in the same minute + 1 in the next minute → getOi(..., '1m') is a single row, with the last value
  // 'funding' at t, t+2min, t+6min → 2 rows
  // trades: buy 0.5, sell 0.2, buy 0.1 in the same minute; connection was open before the minute → takerFor = {0.6, 1}
  // connection opened mid-minute → takerCoverage 0
  ```
- [ ] **Step 2:** tests → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** tests → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(okx): feed management and OI/funding/trade/liquidation recording`

---

### Task 7: Candle ingestion, catch-up and wake detection

**Files:**
- Create: `src/server/market/ingest.ts`, `src/server/feeds/okx/history.ts`, `src/server/system/catchup.ts`, `src/server/system/wake.ts`
- Test: `test/server/market/ingest.test.ts`, `test/server/system/catchup.test.ts`, `test/server/system/wake.test.ts`

**Interfaces:**
- Consumes: `Bus`, `Recorder.takerFor`, `upsertCandles`, `lastCandleTs`, `backfillCandles`, `fillMissing`, `OkxRest`, `insertOi`, `insertFunding`, `addGap`, `kvGet/kvSet`, `tfStart`, `tfEnd`.
- Produces:
  - `class CandleIngest { constructor(d: { bus: Bus; db: DatabaseSync; recorder: Recorder; now?: () => number }); start(): void; hold(): void; release(): void }` — on `candle1m:closed`: if held, buffers it; otherwise merges it with `takerFor`, calls `upsertCandles` and emits `candle1m:stored`. `live = !heldAtArrival && now − tfEnd(ts,'1m') <= 60_000`. `release()` writes the buffer in order (all `live: false`).
  - `backfillOiHistory(rest, db, inst: InstrumentInfo, now: number): Promise<void>` — `/api/v5/rubik/stat/contracts/open-interest-history`: `1H` for the last 60 days → `period '1h'`; `5m` for the last 5 days → `period '5m'`; coin = the coin field in the response or contracts × ctVal (verify the fields against the docs).
  - `backfillFundingHistory(rest, db, inst, now): Promise<void>` — `/api/v5/public/funding-rate-history` for the last 3 months → `kind 'settled'`, `ts = fundingTime`, `intervalH` from consecutive differences (8 for the first row).
  - `catchUp(d: { rest: OkxRest; db: DatabaseSync; bus: Bus; ingest: CandleIngest; instruments: InstrumentInfo[]; now: () => number; initialDays?: number /* 400 */; candlesOnly?: boolean /* true → steps 1–4 only */ }): Promise<void>`:
    1. `ingest.hold()`.
    2. For each symbol, `from = lastCandleTs + MIN`, or if there is none `tfStart(now − initialDays·DAY, '1d')`; `to = tfStart(now(), '1m')`; `backfillCandles` (progress is emitted as `backfill:progress`).
    3. `fillMissing(from, to)`.
    4. `ingest.release()`; then `fillMissing(to − 10·MIN, tfStart(now(), '1m'))` (closes the race window).
    5. `backfillOiHistory`, `backfillFundingHistory`.
    6. `lastAlive = kvGet('lastAlive')`; if `now − lastAlive >= 60_000`, `addGap({ from: lastAlive, to: now, reason: 'offline' })` for these streams: `okx:liquidations`, `okx:funding-predicted`, `okx:oi-1m`, `okx:trades-taker`.
  - `startHeartbeat(db, now, setIntervalFn = setInterval): () => void` — `kvSet('lastAlive', now())` once a minute.
  - `class WakeDetector { constructor(o: { checkMs?: number /* 5000 */; jumpMs?: number /* 30000 */; now?: () => number; setIntervalFn?: typeof setInterval }); start(onWake: (from: number, to: number) => void): void; stop(): void }`

- [ ] **Step 1: Write the failing tests.**
  ```ts
  // ingest: hold → 3 closed → no stored; release → 3 stored (live:false), 3 rows in the DB
  // when not held, a close processed 61 s after its end → live:false; 5 s after → live:true
  // catchup (fakeOkxFetch, initialDays: 2, empty DB) → findMissingMinutes(now−2d, current minute) is empty
  // existing data up to t−3h → only ~180 minutes were requested (from the request log)
  // a 'candle1m:closed' arriving on the bus during the backfill → ends up in the DB, no hole
  // a catchUp that dies with a permanent REST error completes on the second call → no hole
  // lastAlive 10 min ago → 4 gap rows; 30 s ago → 0
  // wake: the fake clock jumps 40 s → onWake(from, to) once; none for 4 s advances
  ```
- [ ] **Step 2:** tests → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** tests → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(system): candle ingestion, catch-up flow and wake detection`

---

### Task 8: Volume profile and VWAP

**Files:**
- Create: `src/server/market/profile.ts`, `src/server/market/vwap.ts`
- Test: `test/server/market/profile.test.ts`, `test/server/market/vwap.test.ts`

**Interfaces:**
- Consumes: `Candle`, `getCandles` (a direct query for the SQL VWAP).
- Produces:
  - `rowSizeFor(sessionOpen: number, tickSz: number, pct = 0.0002): number` — `max(tickSz, round(sessionOpen·pct / tickSz)·tickSz)`, decimal noise is cleaned by rounding to tickSz's decimals.
  - `interface Profile { rowSize: number; poc: number; vah: number; val: number; totalVol: number }`
  - `buildProfile(candles: Candle[], rowSize: number): Profile | null` — algorithm:
    ```
    row index = floor(price / rowSize); each candle's volCoin is split equally across rows floor(l/rs)..floor(h/rs); candles with volCoin = 0 are skipped
    total 0 → null
    POC row = highest volume; on a tie, the row closest to the session's (maxH+minL)/2 midpoint
    poc = the midpoint of the POC row
    value area: target = 0.7·total; [lo, hi] = [POC, POC]; while total < target:
      up pair = rows hi+1, hi+2 (those inside the profile range); down pair = rows lo−1, lo−2 (those inside the range)
      whichever has the larger volume is added (up on a tie); if neither remains, stop
    vah = (hi+1)·rowSize (the upper edge of the top row); val = lo·rowSize
    ```
  - `vwap(candles: Candle[]): number | null` — `Σ((h+l+c)/3 · volCoin) / Σ volCoin`; Σvol = 0 → `null`.
  - `vwapSince(db, symbol, anchorTs: number, toTs: number): number | null` — the same formula in SQL.

- [ ] **Step 1: Write the failing tests.**
  ```ts
  // rowSize 0.5; A: h=100.9 l=100.0 vol=10 (rows 200, 201 → 5+5); B: h=100.4 l=100.1 vol=6 (row 200 → +6)
  expect(buildProfile([A, B], 0.5)).toEqual({ rowSize: 0.5, poc: 100.25, vah: 101.0, val: 100.0, totalVol: 16 })
  expect(buildProfile([{ ...A, volCoin: 0 }], 0.5)).toBeNull()
  expect(rowSizeFor(95000, 0.1)).toBe(19); expect(rowSizeFor(3500, 0.01)).toBe(0.7)
  expect(vwap([{ h:100,l:100,c:100, volCoin:1 }, { h:110,l:110,c:110, volCoin:3 }] as Candle[])).toBe(107.5)
  // vwapSince: the same two candles in the DB → 107.5; a range with no volume → null
  ```
- [ ] **Step 2:** tests → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** tests → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(market): volume profile, value area and VWAP`

---

### Task 9: Static levels and nPOC tracking

**Files:**
- Create: `src/server/levels/sources.ts`, `src/server/levels/npoc.ts`, `src/server/db/levels.ts`
- Test: `test/server/levels/sources.test.ts`, `test/server/levels/npoc.test.ts`

**Interfaces:**
- Consumes: `tfStart`, `tfEnd`, `ohlcRange`, `buildProfile`, `rowSizeFor`, `getCandles`.
- Produces:
  - `computeStaticLevels(symbol: string, now: number, q: (from: number, to: number) => Ohlc | null): Level[]`
    - `dayStart = tfStart(now,'1d')`, `weekStart = tfStart(now,'1w')`, `monthStart = tfStart(now,'1M')`, `yearStart = Date.UTC(year,0,1)`.
    - PDH/PDL = `q(dayStart − DAY, dayStart)`; DO = `q(dayStart, now + MIN).o`; PWH/PWL = previous week; WO; MONH/MONL = `q(weekStart, weekStart + DAY)` only if `now >= weekStart + DAY`; PMH/PML = previous month; MO; YO.
    - `id = \`${kind}:${start of the base period}\`` (e.g. for PDH, the start of the previous day). Labels: `PDH`, `PDL`, `DO`, `PWH`, `PWL`, `WO`, `Mon H`, `Mon L`, `PMH`, `PML`, `MO`, `YO`. Families: PDH/PDL/DO → `daily`; PWH/PWL/WO/MONH/MONL → `weekly`; PMH/PML/MO/YO → `monthly`.
    - If `q` returns `null`, the corresponding level(s) are skipped.
  - Repository (`db/levels.ts`): `interface ProfileRow { symbol: string; session: 'D' | 'W' | 'M'; sessionStart: number; rowSize: number; poc: number; vah: number; val: number; touchedAt: number | null }`; `upsertProfile(db, r)`, `listProfiles(db, symbol, session, sinceTs): ProfileRow[]`, `markTouched(db, symbol, session, sessionStart, ts)`; `addManualLevel(db, symbol, price, label): number`, `deleteManualLevel(db, id): boolean`, `listManualLevels(db, symbol): Array<{ id: number; price: number; label: string }>`.
  - `interface NpocLimits { maxDistancePct: number /* 8 */; maxAgeDays: { D: number /* 30 */; W: number /* 182 */; M: number /* 365 */ } }`
  - `class NpocTracker { constructor(db: DatabaseSync, inst: InstrumentInfo); ensureProfiles(now: number, limits: NpocLimits): void; onForming(h: number, l: number, ts: number): ProfileRow[]; npocLevels(price: number, now: number, limits: NpocLimits): Level[]; prevDayValueArea(now: number): Level[] }`
    - `ensureProfiles`: builds the profile for completed daily/weekly/monthly sessions within the age limit that have no profile, using `buildProfile(getCandles(...), rowSizeFor(session open, tickSz))`; for every untouched profile, `touchedAt` = the ts of the first 1m candle after the session end with `l ≤ poc ≤ h` (a single SQL `MIN(ts)`), otherwise `null`.
    - `onForming`: among untouched profiles, marks those with `l ≤ poc ≤ h` using `markTouched` and returns them.
    - `npocLevels`: those that are untouched, have `|poc − price|/price ≤ maxDistancePct/100` and are within the age limit; `kind` `NPOC_D/W/M`, `family 'npoc'`, `id \`NPOC_D:${sessionStart}\``, label `nPOC-D`, `nPOC-W`, `nPOC-M`.
    - `prevDayValueArea`: `VAH`/`VAL` from the previous day's profile, `family 'va'`, `id \`VAH:${start of the previous day}\``.

- [ ] **Step 1: Write the failing tests.**
  ```ts
  // sources: fake q → known OHLCs
  // Thursday 2026-12-03 10:00 → PDH = the high of 2 December, id 'PDH:' + Date.UTC(2026,11,2)
  // Monday 2026-11-30 10:00 → no MONH/MONL; Tuesday 2026-12-01 00:00 → present and equal to 30 November's H/L
  // 2027-01-01 00:05 → YO = that day's first open; PMH = the December 2026 high
  // q returns null everywhere → [] (no crash)
  // npoc: 3 days of synthetic 1m data; day 1's POC is p; day 2 never touches p
  //   day 3: ensureProfiles → npocLevels(a price near p) contains 'NPOC_D:'+day1
  //   onForming(h ≥ p ≥ l) → [day 1 profile]; afterwards npocLevels does not contain it; DB touched_at is set
  //   price 9% away from p → not listed; profile from 31 days ago → not listed
  //   a profile already touched in history → touchedAt is set after ensureProfiles
  ```
- [ ] **Step 2:** tests → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** tests → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(levels): static levels, profiles and nPOC tracking`

---

### Task 10: Confluence zones and level engine

**Files:**
- Create: `src/server/levels/confluence.ts`, `src/server/levels/engine.ts`
- Test: `test/server/levels/confluence.test.ts`, `test/server/levels/engine.test.ts`

**Interfaces:**
- Consumes: `computeStaticLevels`, `NpocTracker`, `vwapSince`, `queryTfCandles`, `atrWilder`, `ohlcRange`, `listManualLevels`, `kvGet`, `Bus`.
- Produces:
  - `zoneTolerance(price: number, atr1h: number | null, pct = 0.0015, atrMult = 0.25): number` — `max(pct·price, atrMult·atr1h)`; if atr is `null`, `pct·price`.
  - `buildZones(levels: Level[], tol: number): Zone[]` — sorted by price; the next level joins the zone if `price − previous ≤ tol` **and** `price − zone.low ≤ 2·tol`, otherwise it starts a new zone. `mid` = the mean of the member prices; `score` = the number of distinct families.
  - `interface LevelSettings { sources: Record<LevelFamily, boolean>; npoc: NpocLimits; confluencePct: number; atrMult: number }`; `DEFAULT_LEVEL_SETTINGS` = all families on, `npoc` the §Task 9 values, `confluencePct 0.0015`, `atrMult 0.25`. Settings are read with `kvGet('levelSettings')`.
  - `class LevelEngine { constructor(d: { db: DatabaseSync; bus: Bus; instruments: InstrumentInfo[]; now?: () => number }); init(): void; start(): void; recompute(symbol: string): void; get(symbol: string): LevelsPayload }`
    - `init`: `ensureProfiles` + `recompute` for each symbol.
    - Levels = static + nPOC + previous-day VA + `VWAP_D` (since `dayStart`; id `VWAP_D:${dayStart}`) + `VWAP_W` (since `weekStart`) + manual (`MANUAL:${id}`, `family 'manual'`), with disabled families filtered out.
    - `tol = zoneTolerance(price, ATR14(last 100 completed 1h candles))`; `price` = the last ticker, or the last 1m close if there is none.
    - `candle1m:stored` → `recompute`; if the candle's end is a day/week/month boundary, `ensureProfiles` first. `levels:update` at the end of every `recompute`.
    - `candle1m:forming` → the `onForming` result, and `level:touch` for all levels with `l ≤ price ≤ h` for the first time in that minute (once per level × minute).
    - `ticker` → the price is updated (no recompute).

- [ ] **Step 1: Write the failing tests.**
  ```ts
  // families: a=daily, b=weekly, c=npoc, d=daily
  const zs = buildZones([L(100,'daily'), L(100.1,'weekly'), L(100.25,'npoc'), L(101,'daily')], 0.15)
  expect(zs.map(z => [z.low, z.high, z.score])).toEqual([[100, 100.25, 3], [101, 101, 1]])
  // width limit: 100, 100.14, 100.28, 100.42 (tol 0.15) → [[100,100.28],[100.42,100.42]]
  expect(zoneTolerance(95000, 400)).toBe(142.5); expect(zoneTolerance(95000, 800)).toBe(200); expect(zoneTolerance(95000, null)).toBe(142.5)
  // engine: 3 days of synthetic data + ticker → get().levels contains PDH, PDL, DO, VWAP_D, VWAP_W; zones is not empty
  // emit 'candle1m:stored' → 'levels:update' once
  // kvSet('levelSettings', {...DEFAULT, sources: {...all, vwap:false}}) + recompute → no VWAP level
  // a forming candle crossing PDH twice (same minute) → 'level:touch' once for PDH
  // with no 1h candles (ATR null), tol = 0.0015·price, no crash
  ```
- [ ] **Step 2:** tests → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** tests → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(levels): confluence zones and level engine`

---

### Task 11: Level verification script

**Files:**
- Create: `src/server/verify/compareBars.ts`, `scripts/verify-levels.ts`
- Test: `test/server/verify/compareBars.test.ts`

**Interfaces:**
- Consumes: `openDb`, `OkxRest`, `fetchInstrument`, `parseCandleRow`, `catchUp` (with `initialDays`, for the candle steps only), `queryTfCandles`, `isBucketComplete`.
- Produces: `compareBars(local: Candle[], remote: Candle[], tickSz: number): { matched: number; mismatches: Array<{ ts: number; field: 'o' | 'h' | 'l' | 'c' | 'missing'; local: number | null; remote: number | null }> }` — matches by ts; `|a − b| < tickSz/2` counts as equal; a remote bucket that is absent locally is `missing`.
- `scripts/verify-levels.ts`: opens the `DB_PATH` database, updates the candles with `catchUp({ ..., candlesOnly: true })` (no WS; usable without holding `CandleIngest`), then for each symbol and `[['1Dutc','1d',30], ['1Wutc','1w',12], ['1Mutc','1M',6], ['4H','4h',60]]`: compares the `confirm=1` bars from OKX `history-candles` with the local `queryTfCandles`, only for completed buckets fully covered by local data. Prints a table; exit code 1 if there is a mismatch.

- [ ] **Step 1: Write the failing test.** Identical bars → `matched` = n, `mismatches` empty; a 1 tick difference in h → `{ field: 'h' }`; a half tick difference → matches; present remotely but absent locally → `missing`.
- [ ] **Step 2:** test → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** test → PASS; `npm test` → PASS.
- [ ] **Step 5: Run live.** `npm run verify:levels` (on the first run the 400-day backfill takes a few minutes). Expected: `mismatches: 0` for both symbols and all four bar types, exit code 0. If there is a mismatch: the week/month alignment or the meaning of OKX `after` may be wrong — find the root cause, do not loosen the tolerance.
- [ ] **Step 6: Commit** — `feat(verify): compare local bars against OKX UTC bars`

---

### Task 12: API server and SSE

**Files:**
- Create: `src/server/api/app.ts`, `src/server/api/sse.ts`, `src/server/system/health.ts`, `src/server/config.ts`
- Test: `test/server/api/app.test.ts`, `test/server/config.test.ts`

**Interfaces:**
- Consumes: `LevelEngine`, `queryTfCandles`, `addManualLevel`, `deleteManualLevel`, `listGaps`, `findMissingMinutes`, `Bus`, `OkxFeed.statuses`.
- Produces:
  - `loadConfig(env: Record<string, string | undefined>): { host: string; port: number; dbPath: string; symbols: string[] }` — defaults `127.0.0.1`, `8787`, `data/radar.db`, `['BTC-USDT-SWAP','ETH-USDT-SWAP']`; if `host` is `0.0.0.0` or `::`, `Error('HOST cannot be 0.0.0.0: the interface has no login screen')`.
  - `interface SystemStatus { streams: StreamStatus[]; gaps: GapRow[]; backfill: Array<{ symbol: string; doneMs: number; totalMs: number }>; missingMinutes7d: Record<string, number>; dbSizeBytes: number; licenceNotice: string }`
  - `class Health { constructor(d: { bus: Bus; db: DatabaseSync; dbPath: string; feedStatuses: () => StreamStatus[]; symbols: string[]; licenceNotice: string; now?: () => number }); start(): void; snapshot(): SystemStatus }` — listens to `backfill:progress`; `missingMinutes7d` = the number of missing minutes in the last 7 days (counted from the start of the data); `licenceNotice` = the contents of the `node_modules/lightweight-charts/NOTICE` file (if absent, the license section of the package README), read once at startup.
  - `createApi(d: { db: DatabaseSync; bus: Bus; engine: LevelEngine; health: Health; instruments: InstrumentInfo[]; staticDir?: string }): Hono` — routes:
    - `GET /api/instruments` → `InstrumentInfo[]`
    - `GET /api/candles?symbol&tf&limit` → `Candle[]` ascending; `tf ∈ {15m,1h,4h,1d}` (`1w`, `1M` are also accepted); `limit` defaults to 500, at most 1500; the last bucket may be partial.
    - `GET /api/levels?symbol` → `LevelsPayload`
    - `POST /api/levels/manual` `{ symbol, price, label }` → `201 { id }`; unknown symbol, non-finite or ≤ 0 price, label longer than 40 characters → `400 { error }`; on success `engine.recompute(symbol)`.
    - `DELETE /api/levels/manual/:id` → `204`, or `404` if absent; recompute on success.
    - `GET /api/system` → `SystemStatus`
    - `GET /api/stream` (SSE, `streamSSE`) — events: `price` (at most 4/s per symbol; `Ticker`), `candle` (`{ symbol, candle, closed: boolean }`), `levels` (`LevelsPayload`), `system` (`StreamStatus`); a comment line (heartbeat) every 15 s; subscriptions are released when the client closes.
    - If `staticDir` is given, `serveStatic` + `index.html` for unknown `GET`s (SPA).

- [ ] **Step 1: Write the failing tests.** With `app.request()`: `/api/candles?symbol=BTC-USDT-SWAP&tf=1h&limit=3` → 3 ascending candles; `POST` with price `-1` → 400; a valid `POST` → 201 and `MANUAL:<id>` in the next `/api/levels` response; `DELETE` with an unknown id → 404; `/api/stream` → `content-type: text/event-stream`. `loadConfig({ HOST: '0.0.0.0' })` throws; `loadConfig({})` returns the defaults.
- [ ] **Step 2:** tests → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** tests → PASS; typecheck → PASS.
- [ ] **Step 5: Commit** — `feat(api): JSON API, manual levels, system status and SSE`

---

### Task 13: UI visual draft — **user approval gate**

**Files:**
- Create: `docs/design/ui-draft.html`, `docs/design/ui-direction.md`

- [ ] **Step 1:** Load the `impeccable` (or `frontend-design`) skill; prepare a static, dark-themed HTML draft with English text that follows the spec §13 layout (top bar, Panel: chart + nearby levels, System page). Fake data with realistic BTC prices; 7 colors for the level families that are distinguishable and take color blindness into account. Do not imitate Chart Beyond.
- [ ] **Step 2:** Show the draft to the user (`SendUserFile`, `display: 'render'`) and explicitly ask for approval or changes. **Do not move on to Task 14 without approval.**
- [ ] **Step 3:** Write the approved direction to `docs/design/ui-direction.md`: color tokens (background, surface, border, text, positive/negative, 7 family colors), typography (typeface, size scale, `tabular-nums` for digits), spacing scale, corner radius, focus ring.
- [ ] **Step 4: Commit** — `docs(design): approved UI direction`

---

### Task 14: UI shell

**Files:**
- Create: `vite.config.ts`, `src/web/index.html`, `src/web/main.tsx`, `src/web/App.tsx`, `src/web/styles.css`, `src/web/api.ts`, `src/web/useStream.ts`, `src/web/components/TopBar.tsx`
- Test: none (an extra dependency for component testing is not on the approved list); verification is typecheck, build and a manual check

**Interfaces:**
- Consumes: Task 12 routes, `src/shared/*`, `ui-direction.md` tokens.
- Produces:
  - `vite.config.ts`: `root: 'src/web'`, `build.outDir: '../../dist/web'`, `emptyOutDir: true`, plugins React + Tailwind, `/api` → `http://127.0.0.1:8787` proxy in development.
  - `api.ts`: `getInstruments()`, `getCandles(symbol, tf, limit)`, `getLevels(symbol)`, `addManualLevel(symbol, price, label)`, `deleteManualLevel(id)`, `getSystem()` — on error, `Error(server message)`.
  - `useStream(): { prices: Record<string, Ticker>; lastCandle: Record<string, { candle: Candle; closed: boolean }>; levels: Record<string, LevelsPayload>; streams: Record<string, StreamStatus>; connected: boolean }` — `EventSource('/api/stream')`, relies on the browser to reconnect when it drops.
  - `App`: only the **Panel** and **System** tabs (tabs for later phases are added in those phases; no empty placeholders). The selected symbol is in the URL (`?s=BTC`).
  - `TopBar`: symbol selector (BTC / ETH), live price and `formatPct((last − open24h)/open24h)`, `okx:public` and `okx:business` connection dots (green/red, with a text label — not color alone), a warning strip if SSE is down.
- [ ] **Step 1:** Write the files; the styles define the `ui-direction.md` tokens as CSS variables.
- [ ] **Step 2:** `npm run typecheck` and `npm run build` → PASS (`dist/web/index.html` is created).
- [ ] **Step 3: Verify manually.** `npm run dev` + `npm run dev:web`; in the browser the BTC price streams in the top bar, switching the symbol moves to ETH, and the warning strip appears when the server is stopped.
- [ ] **Step 4: Commit** — `feat(web): UI shell, API client and live stream`

---

### Task 15: Panel — chart and levels

**Files:**
- Create: `src/web/pages/Panel.tsx`, `src/web/components/Chart.tsx`, `src/web/components/NearbyLevels.tsx`, `src/web/chart/levelsToLines.ts`
- Test: `test/web/levelsToLines.test.ts`

**Interfaces:**
- Consumes: `api.ts`, `useStream`, `tfStart` (to fold the live 1m into the selected bucket), `formatPrice`, `formatPct`, `ui-direction.md` family colors.
- Produces:
  - `levelsToLines(p: LevelsPayload, enabled: Record<LevelFamily, boolean>, colors: Record<LevelFamily, string>): Array<{ price: number; title: string; color: string; style: 'solid' | 'dashed'; key: string }>` — the levels of enabled families as solid lines (`title` = label); for zones with score ≥ 2, two dashed lines at `low` and `high`, `title` = `zone · N families` (on the upper line), color = the most important family in the zone (order: monthly > weekly > npoc > daily > va > vwap > manual); `key` is stable (the level id or `zone:low:high`).
  - `Chart`: Lightweight Charts v5 — `createChart`, `chart.addSeries(CandlestickSeries)`; timeframe buttons 15m / 1h / 4h / 1D (`'1d'`); draws the `levelsToLines` output with `series.createPriceLine`, applies only the diff when it changes (does not needlessly delete and redraw); folds live 1m candles into the selected bucket to update the last bar; times are shown in Turkey time; the attribution logo stays visible; an "Add level" mini form at the clicked price via `subscribeClick`.
  - `NearbyLevels`: the nearest 5 zones above and below the current price — price, member labels, family count, `formatPct` distance; a delete button on manual levels; at the bottom an "Add level" form with price + label inputs.
  - Under the Panel, family toggles (they only filter the view; they do not change the server setting).
- [ ] **Step 1: Write the failing test.** `levelsToLines`: no line for a disabled family; no dashed line for a score-1 zone; two dashed lines at `low` and `high` for a score-3 zone; `key`s are unique and identical across two calls.
- [ ] **Step 2:** test → FAIL. **Step 3:** Implement. **Step 4:** test → PASS; typecheck and build → PASS.
- [ ] **Step 5: Verify manually** (with the `run` skill or the browser pane): PDH/PDL/DO/VWAP lines are visible on the BTC 1h chart; changing the TF and the symbol works; a manual level is added by clicking, deleted, and survives a page refresh; the family toggle hides VWAP. Take a screenshot.
- [ ] **Step 6: Commit** — `feat(web): chart panel with levels`

---

### Task 16: System page

**Files:**
- Create: `src/web/pages/System.tsx`

**Interfaces:**
- Consumes: `api.getSystem()` (refreshed every 10 s), `useStream().streams`, `formatTR`.
- Produces: A stream table (name, status, "last message x s ago", reconnect count); a backfill progress bar per symbol; "Missing minutes in the last 7 days" (highlighted if not zero); a gap log (stream, start–end in Turkey time, duration, reason); database size; a **Licenses** section: the `licenceNotice` text and a link to `https://www.tradingview.com/`.
- [ ] **Step 1:** Implement. **Step 2:** typecheck and build → PASS.
- [ ] **Step 3: Verify manually:** with the page open, briefly cut the server's network (or close the `okx:public` socket for testing) → the status turns red and then green again; the reconnect count increases.
- [ ] **Step 4: Commit** — `feat(web): system and data health page`

---

### Task 17: Wiring, README and Phase 1 acceptance

**Files:**
- Create: `src/server/startup.ts`, `src/server/main.ts`, `README.md`
- Test: `test/server/startup.test.ts`

**Interfaces:**
- Consumes: all previous tasks.
- Produces:
  - `startApp(cfg: ReturnType<typeof loadConfig>, deps?: { fetchFn?: typeof fetch; WebSocketImpl?: typeof WebSocket; now?: () => number; initialDays?: number }): Promise<{ api: Hono; stop: () => Promise<void> }>` — order (spec §8): `openDb` → `OkxRest` → `fetchInstrument` (each symbol) → `Bus` → `Recorder.start` → `CandleIngest.start` + `hold` → `OkxFeed.start` → subscription confirmations or 10 s → `catchUp` → `LevelEngine.init/start` → `Health.start` → `startHeartbeat` → `WakeDetector.start(onWake)`. `onWake`: `feed.reconnect()` and then `catchUp` (re-entrant calls are queued; two `catchUp`s never run at the same time). `stop` shuts everything down.
  - `main.ts`: `loadConfig(process.env)` → `startApp` → `serve({ fetch: api.fetch, hostname, port })` → prints `Level Radar: http://127.0.0.1:8787` to the console. Serves `dist/web` statically if it exists.
  - `README.md` (short, English): installation (`npm ci`), running (`npm start`, development commands), that the first startup will take a while for the 400-day backfill, the `.env` fields, optional Tailscale and the `HOST` setting for access from a phone, power notes (the spec §14 text and the `powercfg` commands — stating that the user will run them themselves), `npm run verify:levels`.
- [ ] **Step 1: Write the failing test.** `startApp` with a fake fetch (extend `fakeOkxFetch` with instruments, funding and OI history responses) and a fake WebSocket, `initialDays: 2`: it starts, `/api/levels?symbol=BTC-USDT-SWAP` returns levels; when the fake clock jumps 40 s the fake sockets reconnect and a second `catchUp` runs; `stop()` has no errors.
- [ ] **Step 2:** test → FAIL. **Step 3:** Implement. **Step 4:** `npm run typecheck && npm test && npm run build` → all PASS.
- [ ] **Step 5: Live acceptance.**
  1. `npm start` (with an empty database): on the System page the backfill progresses and finishes; both streams are green.
  2. `npm run verify:levels` → exit code 0.
  3. Run for 30 minutes: "Missing minutes in the last 7 days" is 0 for both symbols; no uncaught errors in the console.
  4. Sleep test (with the user): put the laptop to sleep for at least 6 minutes, wake it → new gap rows on the System page for `okx:liquidations`, `okx:funding-predicted`, `okx:oi-1m`, `okx:trades-taker`; missing minutes are still 0; the streams are reconnected.
  5. Send the user screenshots of the Panel and System pages.
- [ ] **Step 6: Commit** — `feat: application wiring, README and Phase 1 acceptance`

---

## Spec coverage (Phase 1)

| Spec | Task |
|---|---|
| §6.1 OKX REST/WS, units, liquidation filter | 4, 5, 6 |
| §7.1 Phase 1 tables, §7.2 timeframes | 2, 3 |
| §8 startup order, buffer, backfill, wake, gaps, 60 s late close (`live`) | 7, 17 |
| §9.1–9.4 levels, profile, nPOC, VWAP, confluence, 2×tol | 8, 9, 10 |
| §9.5 touch (from the 1m forming candle) | 10 (event emission; notification is Phase 3) |
| §13.1 Panel (chart, levels, zones, add by clicking, attribution) | 15 |
| §13.4 System + license notice | 12, 16 |
| §14 running, `HOST`, power notes | 12, 17 |
| §15 Phase 1 dependencies | 1 |
| §17 unit tests, automatic level verification, sleep test | all tasks, 11, 17 |
| §18 Phase 1 "done" criterion | 11, 17 |

**Not** in Phase 1 (later plans): Bybit and Hyperliquid feeds, macro calendar, event detectors and the live feed list, signal engine, Telegram, startup summary, Signals and Alerts pages, session shading and macro vertical lines, autostart script.
