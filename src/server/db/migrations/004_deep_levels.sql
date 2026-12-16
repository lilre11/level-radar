-- 1-hour candles (since 2020). synthetic = 1: gap-fill row for an hour the exchange has no data for.
CREATE TABLE candles_1h (
  symbol TEXT NOT NULL,
  ts INTEGER NOT NULL,
  o REAL NOT NULL,
  h REAL NOT NULL,
  l REAL NOT NULL,
  c REAL NOT NULL,
  vol_coin REAL NOT NULL,
  synthetic INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (symbol, ts)
) WITHOUT ROWID;

-- Old month ('M') / year ('Y') extremes; side: 'H' high, 'L' low.
CREATE TABLE deep_extremes (
  symbol TEXT NOT NULL,
  period TEXT NOT NULL,
  period_start INTEGER NOT NULL,
  side TEXT NOT NULL,
  price REAL NOT NULL,
  at_ts INTEGER NOT NULL,
  touched_at INTEGER,
  PRIMARY KEY (symbol, period, period_start, side)
) WITHOUT ROWID;
