# Closure note (2026-12-15)

**Status: the project was closed cleanly.** This repository and the research/learning outputs in it are preserved; the
live service is stopped, new research/development is stopped, and the project must not be run with the aim of earning
income.

## Why it was closed

- The frozen live plan was negative in the early forward test: 19 resolved, 5 TP / 14 SL, total −12.57R, average −0.66R.
- The earlier research lines (S11, S12, S14) found no edge after costs; all current signal families are disabled.
- None of the 11 pre-registered S15 variants met the candidate condition. The base plan H0 gave an average of
  −0.0347R over 3,257 trades in validation (CI95 −0.0660 / −0.0029): gross +0.0161R, fee −0.0511R. The small
  directional advantage does not cover real trading costs.
- H8's small positive sample (validation 69 trades, +0.0213R, CI −0.2190 / +0.2235) is not enough for a candidate.
- Conclusion: no real trading income is expected from this mechanism; instead of trying more variants, the project was
  closed.

Details: [S15 pre-registration](research/2026-12-15-s15-preregistration.md), [S15 results](research/2026-12-15-s15-results.md),
[live forward-test rules](alert-forward-test.md). The live plan/forward-test files were not changed during closure.

## Closure actions taken

- The running server was stopped (PID 7740, `node --env-file-if-exists=.env src/server/main.ts`); there is no listener on port 8787.
- No scheduled task or Startup shortcut belonging to this project was found for automatic start.
- The SQLite WAL/checkpoint was completed (`PRAGMA wal_checkpoint(TRUNCATE)`: busy 0), `PRAGMA integrity_check`: `ok`.
- The local `.env` was deleted. The only secret in it was the Telegram bot token; there was no OKX API key (the app
  used only OKX's public endpoints).
- The database (`data/radar.db`, 173 MB), the research outputs (`data/research/s15/`) and the documents were kept in
  place. The repository is left as a portfolio/learning record; the large `data/research/` outputs are kept out of the
  repository by `.gitignore`, and the summary results JSON is open to inspection under
  `docs/research/2026-12-15-s15-results.json`. English case study: [PORTFOLIO.md](../PORTFOLIO.md).

## The only external action the user needs to take

- Delete the Telegram bot via BotFather (`/deletebot`) or have the old token revoked (`/revoke`). Since the local `.env`
  is deleted, the app can no longer use the bot; however, this step is needed for the old token to be invalid on
  Telegram's side. Removing the bot/chat from Telegram is optional.

## Re-running

Not recommended. If necessary, a new `.env` must be created from `.env.example`, the bot reconfigured, and
`npm ci && npm run build && npm start` run. The deleted bot token cannot be reused. Reopening the project first requires
a new and independent economic hypothesis, a new pre-registration and positive post-cost forward validation.
