# Seviye Radar — market-structure terminal and a disciplined negative result

**Status:** archived and cleanly shut down on 2026-12-15. The code, research harness, tests and documentation are
preserved as an engineering case study; the live service is stopped and the project is not presented as a profitable
trading system.

**One-line summary:** A personal, local-first OKX BTC/ETH perpetuals terminal built in TypeScript — live market-data
ingestion, multi-timeframe level and confluence engine, real-time chart UI, deterministic alert plans, Telegram bot,
and a replay/research lab — followed by a pre-registered test of 11 trading-plan variants that found no net edge after
costs, so I shut it down instead of shipping it.

---

## At a glance

| | |
|---|---|
| **Role** | Product design, architecture, backend, frontend, research, testing |
| **Stack** | TypeScript, Node.js 24, SQLite (`node:sqlite`), Hono, React 19, Vite, Tailwind CSS, lightweight-charts, grammY, OKX public WebSocket/REST |
| **Build window** | December 2026 (design → implementation → frozen forward test → research → closure) |
| **Scale** | 106 source files, 68 test files, **1,005 passing tests**, ~173 MB local market database |
| **Outcome** | Engineering system works end-to-end; the trading edge did **not** survive realistic costs; project deliberately killed |
| **Repo state** | No live secrets, no API keys committed; local `.env` removed; generated data and local agent/tool state are git-ignored |

![Seviye Radar UI design draft showing the chart, level families and nearby levels](docs/design/ui-draft-panel.png)

*UI design draft from the approved design pass (`docs/design/ui-draft.html`); the shipped UI follows the same
information architecture.*

---

## The problem

Retail crypto charts show prices; they rarely put **context** around a price touch. I wanted a single local tool that:

- records 1m/1h candles, open interest, funding and liquidations from OKX public endpoints, without needing API keys;
- derives the levels that actually bracket price: daily/weekly/monthly opens and extremes, prior-session value areas,
  VPOC/nPOC, VWAP, and deep historical levels (yearly/monthly extremes and untouched nPOCs);
- merges nearby levels into confluence zones and alerts when a completed 1m candle touches one;
- attaches a fixed, rule-based trade plan and tracks its outcome honestly; and
- never hides the uncomfortable part: whether the plan makes money after fees, slippage and funding.

The engineering was deliberately built to answer that last question rather than to produce more alerts.

---

## What I built

### 1. Market data and self-healing ingestion

- Public OKX WebSocket and REST adapters for 1m candles, 1h candles, OI, funding and liquidations.
- On first launch the server backfills ~400 days of 1m candles and hourly history from 2020; after sleep or downtime it
  fills the gap automatically and reports streams that cannot be recovered.
- SQLite is the single local source of truth. Persisted data survives restarts and supports offline inspection.
- Instrument metadata (tick size, contract value, lot size) is normalized so prices and sizing are consistent.

### 2. Level and confluence engine

- Multi-timeframe levels: PDH/PDL/day open, week/month/year extrema and opens, nPOC, VWAP, value areas and deep levels.
- Touch detection uses the completed 1m candle range against zones formed at the previous candle; direction, touch
  count and retest are recorded.
- Repeat protection prevents the same zone (or shared level) from re-alerting within four hours.
- Confluence zones group levels that cluster within tolerance, with source families exposed to the UI.

### 3. Alert plans and outcome tracking

- Each new alert receives a deterministic plan: direction, entry, take-profit at the next opposite VWAP-excluded zone
  midpoint, stop at `entry ∓ 2 × |TP − entry|` (0.5:1 reward:risk), fee-R cap and explicit “no trade” reasons.
- Outcomes are evaluated on subsequent 1m bars; when both TP and SL are touched in one bar, SL wins (conservative).
- The live outcome tracker intentionally shows gross result and fee-R; it states that real fills, slippage and funding
  are not included. A later research harness models those costs properly.
- A frozen forward-test rule was written down **before** promotion (`docs/alarm-ileri-test.md`) and left unchanged.

### 4. Product UI and Telegram integration

- React/Vite/Tailwind UI with a lightweight-charts price panel, level-family toggles, nearby-levels list, alerts table
  and system/status page; Hono API with server-sent events for updates.
- Telegram bot (grammY) with alert buttons (“Girdim / Geçtim”), follow-up replies on TP/SL, `/sessiz` mute windows and
  separate overflow protection for signals and level alerts.
- No external auth or cloud account is required; the app is bound to `127.0.0.1` and optionally a private Tailscale
  address with an allow-list.

### 5. Replay and research lab

- Replays the production `LevelEngine` and `AlertEngine` against the local SQLite history inside an in-memory database,
  feeding bars through the same `upsertCandles` path as production.
- A behavior-preserving cache speeds up the 594k-bar replay; cache equivalence is verified by comparing cached and
  uncached alert lists byte-for-byte (`scripts/research/replay-cache.ts`, `s15-alerts.ts cache-check`).
- Pure evaluation functions implement the pre-registered variants, realistic cost model, UTC-day cluster bootstrap and
  holdout split (`scripts/research/s15-eval.ts`).

---

## Research: testing whether the alert plan had an edge

The key lesson of the project is that **an idea can look good in a win-rate table and still have no edge after costs**.

Earlier research lines (S11 funding carry, S12/S14 variants of the alert idea) were negative and all legacy signal
families were disabled. For the final study (S15), I wrote and sealed a pre-registration before computing any new
outcomes: [Turkish pre-registration](docs/research/2026-12-15-s15-on-kayit.md).

### Design

- **Data:** BTC-USDT-SWAP and ETH-USDT-SWAP, 2025-10-29 → 2026-12-15 12:44 UTC; 13,420 in-window alerts.
- **Split:** development until 2026-07-16; holdout from 2026-07-16 onward.
- **Execution model:** entry at the next 1m open, adverse 1 tick on entry and exit, 0.05% taker fee per side, settled
  funding where available, conservative SL-first rule for same-bar TP+SL, open trades excluded.
- **Variants:** H0 frozen baseline; H1 zone-invalidation stop; H2 H1 + wider target; H3 time stop; H4 confirmed entry;
  H5 no re-entry after stopped zone; H6 single position across BTC+ETH; H7 VWAP-excluded zones; H8 HTF/deep-member
  zones; H9 inverse-direction control; H10 hourly EMA20/50 trend filter.
- **Candidate rule (pre-registered):** holdout resolved ≥ 100, mean net R > 0, and day-clustered bootstrap 95% CI
  lower bound > 0. Ten variants were tested; results were not used to change the rules mid-flight.

### Results

There were **no candidates** (`meta.candidates = []` in the committed
[results JSON](docs/research/2026-12-15-s15-results.json)).

| Variant (holdout) | Resolved | Win rate | Mean net R | 95% CI | Gross R | Fee R |
|---|---:|---:|---:|---|---:|---:|
| **H0 frozen plan** | 3,257 | 67.8% | **−0.0347** | −0.0660 / −0.0029 | +0.0161 | +0.0511 |
| H1 zone-invalidation stop | 2,516 | 9.1% | −3.4538 | −5.0655 / −1.6308 | +0.9755 | +4.4291 |
| H2 H1 + wider target | 2,505 | 9.0% | −2.9013 | −4.1681 / −1.1393 | +0.9846 | +3.8857 |
| H3 time stop | 3,280 | 48.1% | −0.0351 | −0.0518 / −0.0186 | +0.0156 | +0.0508 |
| H4 confirmed entry | 2,537 | 70.6% | −0.0341 | −0.0693 / +0.0021 | +0.0139 | +0.0484 |
| H5 re-entry ban | 2,744 | 67.6% | −0.0365 | −0.0690 / −0.0058 | +0.0137 | +0.0506 |
| H6 single position | 10 | 40.0% | −0.4497 | −0.8314 / −0.1681 | −0.4002 | +0.0495 |
| H7 VWAP-excluded zones | 1,973 | 67.8% | −0.0322 | −0.0709 / +0.0084 | +0.0161 | +0.0484 |
| H8 HTF/deep zones | 69 | 69.6% | +0.0213 | −0.2190 / +0.2235 | +0.0431 | +0.0222 |
| H9 inverse direction | 3,257 | 32.2% | −0.1364 | −0.2003 / −0.0745 | −0.0335 | +0.1023 |
| H10 hourly trend filter | 1,599 | 67.4% | −0.0362 | −0.1045 / +0.0323 | +0.0109 | +0.0472 |

### Interpretation

- H0 had a small positive gross edge (+0.016 R) and a 67.8% win rate, yet lost money on average: **fees alone
  consumed 0.051 R per trade**. The positive median (+0.428 R) vs. negative mean is the 0.5:1 payoff tail doing its
  work; the average is what matters for survival.
- Tightening stops (H1/H2) made fee-R explode to 4–5 R because fees are fixed in price terms while risk collapsed.
  A plausible-sounding “better stop” can be catastrophic after costs.
- H8 was positive in the holdout (+0.021 R) but had only 69 trades, a wide CI crossing zero, and opposite signs across
  BTC and ETH. One variant out of eleven looking positive is expected under multiple testing; it is not a candidate.
- The live early forward sample (5 TP / 14 SL, −12.57 R) is tiny, but it is directionally consistent with the larger
  research result and was disclosed as an overlap limitation in the pre-registration.

### Why I killed it

Once the pre-registered candidate rule produced nothing and the cost model explained why, continuing would have meant
searching for another variation on the same mechanism with more researcher degrees of freedom. I chose a clean kill:

- stopped the server and confirmed port 8787 had no listener;
- checked that no scheduled task or startup shortcut relaunched it;
- checkpointed and integrity-checked the SQLite database;
- deleted the local `.env` (which contained only a Telegram bot token, no OKX key — the app uses public endpoints);
- preserved the data, code, tests, research scripts and closure notes;
- wrote this case study and a closure note, with a single external follow-up (revoke/delete the Telegram bot in
  BotFather) documented in [docs/kapanis.md](docs/kapanis.md).

The result is a truthful portfolio piece: a working system with real production concerns (gaps, reconnects, ordering,
state recovery, rate limits, deterministic tests), plus a research process that was willing to say “no” with evidence.

---

## Architecture

```text
OKX public WS / REST
        │
        ▼
Ingestion + backfill + gap recovery ──────► SQLite (1m/1h candles, OI, funding, liquidations, alerts, plans)
        │                                                    │
        ▼                                                    ▼
Level engine (timeframes, nPOC, VWAP, deep)          Replay + research harness (in-memory DB)
        │                                                    │
        ▼                                                    ▼
Confluence zones ──► Alert engine ──► Telegram bot     S15 evaluator (11 variants, costs, bootstrap)
        │                    │
        ▼                    ▼
Hono API + SSE ──────► React/Vite chart UI
```

### Engineering details worth reviewing

- **Production-path replay:** research runs through the real engines and `upsertCandles`/`candle1m:stored` events rather
  than a parallel reimplementation; single-symbol replay is used because the engines are symbol-independent.
- **Cache with a correctness check:** statement/result/mirror/range caches are only accepted after cached and uncached
  outputs match exactly on a window; `mirrorMisses` was zero in both full runs.
- **Determinism:** fixed bootstrap seed and timezone-aware UTC day clusters; tests cover simulator edge cases such as
  same-bar TP+SL, entry beyond SL/TP, funding intervals, open trade counts and H5/H6 cross-alert rules.
- **Operational honesty:** the README and UI distinguish the live gross tracker from the realistic-cost research model,
  rather than blending them into a single flattering number.
- **Secrets hygiene:** no API keys are required for public market data; `.env` is ignored, `.env.example` has placeholders
  only, and the local token file was removed at shutdown.

---

## Reproduce checks

```sh
npm ci
npm run typecheck
npm test          # 68 test files, 1,005 tests
npm run build
```

The full historical database and generated replay outputs are intentionally not committed (large exchange-derived
data and local research artifacts). `data/research/` is git-ignored; the summary results JSON is preserved under
`docs/research/`. With a local `data/radar.db` and generated alert files, the evaluation can be re-run with:

```sh
node scripts/research/s15-eval.ts --to 2026-12-15T12:45:00Z
```

Do **not** run the live server expecting a trading edge; the project is archived for engineering and research review.

---

## Documentation map

- [Closure note (Turkish)](docs/kapanis.md) — why and how the project was shut down.
- [S15 pre-registration (Turkish)](docs/research/2026-12-15-s15-on-kayit.md) — sealed hypotheses, data scope, cost model,
  candidate criterion.
- [S15 results (Turkish)](docs/research/2026-12-15-s15-sonuclari.md) — full H0–H10 tables, per-symbol breakdown,
  limitations.
- [S15 results JSON](docs/research/2026-12-15-s15-results.json) — machine-readable metrics and `meta.candidates`.
- [Frozen forward-test rules (Turkish)](docs/alarm-ileri-test.md) — rules fixed before promotion; unchanged at closure.
- [Design direction (Turkish)](docs/design/ui-direction.md) and [UI draft](docs/design/ui-draft.html) — visual system
  and screen composition.
- [Signals draft](docs/design/signals-draft.png) — second UI exploration.
- Source entry points: `src/server/main.ts`, `src/server/levels/engine.ts`, `src/server/alerts/engine.ts`,
  `scripts/replay-signals.ts`, `scripts/research/s15-eval.ts`.
- Tests: `test/` (68 files, 1,005 tests), including `test/scripts/s15.test.ts`.

---

## Honest limitations

- The result is a **negative result**: the alert-trading thesis did not survive costs. The repo demonstrates the
  engineering and research process, not a profitable strategy.
- The database is exchange-derived and local; third parties must backfill their own data to rerun the full study.
- Funding history in the local DB began only in September 2026 and was treated as zero earlier; slippage is modeled as
  one tick and no partial fills or queue position are modeled.
- The live forward test had already observed some late-holdout outcomes; this overlap is disclosed in the pre-registration
  and results.
- The project is archived as personal work; no license file has been added yet, so default copyright applies unless the
  author chooses otherwise.
