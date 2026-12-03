CREATE TABLE candles_1m (
  symbol TEXT NOT NULL,
  ts INTEGER NOT NULL,
  o REAL NOT NULL,
  h REAL NOT NULL,
  l REAL NOT NULL,
  c REAL NOT NULL,
  vol_coin REAL NOT NULL,
  vol_quote REAL NOT NULL,
  taker_buy_coin REAL,
  taker_coverage INTEGER,
  PRIMARY KEY (symbol, ts)
) WITHOUT ROWID;

CREATE TABLE oi (
  symbol TEXT NOT NULL,
  ts INTEGER NOT NULL,
  period TEXT NOT NULL,
  oi_coin REAL NOT NULL,
  PRIMARY KEY (symbol, period, ts)
) WITHOUT ROWID;

CREATE TABLE funding (
  symbol TEXT NOT NULL,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  rate REAL NOT NULL,
  premium REAL,
  interval_h REAL NOT NULL,
  funding_time INTEGER NOT NULL,
  PRIMARY KEY (symbol, kind, ts)
) WITHOUT ROWID;

CREATE TABLE liquidations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  venue TEXT NOT NULL,
  symbol TEXT NOT NULL,
  ts INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  liq_side TEXT NOT NULL,
  qty_coin REAL NOT NULL,
  price REAL NOT NULL,
  notional_usd REAL NOT NULL,
  late INTEGER NOT NULL DEFAULT 0,
  UNIQUE (venue, symbol, ts, liq_side, qty_coin, price)
);
CREATE INDEX liquidations_symbol_ts ON liquidations (symbol, ts);

CREATE TABLE profiles (
  symbol TEXT NOT NULL,
  session TEXT NOT NULL,
  session_start INTEGER NOT NULL,
  row_size REAL NOT NULL,
  poc REAL NOT NULL,
  vah REAL NOT NULL,
  val REAL NOT NULL,
  touched_at INTEGER,
  PRIMARY KEY (symbol, session, session_start)
) WITHOUT ROWID;

CREATE TABLE levels_manual (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  price REAL NOT NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE gaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stream TEXT NOT NULL,
  from_ts INTEGER NOT NULL,
  to_ts INTEGER NOT NULL,
  reason TEXT NOT NULL
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
