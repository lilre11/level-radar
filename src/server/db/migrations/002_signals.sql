CREATE TABLE signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  tf TEXT NOT NULL,
  trigger TEXT NOT NULL,
  direction TEXT NOT NULL,
  entry REAL NOT NULL,
  sl REAL NOT NULL,
  tp1 REAL NOT NULL,
  tp2 REAL,
  score REAL NOT NULL,
  score_parts TEXT NOT NULL,
  zone_members TEXT NOT NULL,
  families TEXT NOT NULL,
  levels_snapshot TEXT NOT NULL,
  notes TEXT NOT NULL,
  param_version INTEGER NOT NULL,
  sent INTEGER NOT NULL,
  reasons TEXT NOT NULL,
  primary_state TEXT,
  state TEXT NOT NULL DEFAULT 'open',
  tp1_hit INTEGER NOT NULL DEFAULT 0,
  r_gross REAL,
  r_net REAL,
  mfe_r REAL NOT NULL DEFAULT 0,
  mae_r REAL NOT NULL DEFAULT 0,
  resolved_at INTEGER,
  last_checked_ts INTEGER NOT NULL,
  user_action TEXT,
  telegram_msg_id INTEGER
);
CREATE INDEX idx_signals_symbol_ts ON signals (symbol, ts);
CREATE INDEX idx_signals_state ON signals (state);
CREATE INDEX idx_signals_param_version ON signals (param_version);

CREATE TABLE signal_updates (
  signal_id INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  state TEXT NOT NULL,
  price REAL NOT NULL,
  r_gross REAL,
  r_net REAL
);
CREATE INDEX idx_signal_updates_signal ON signal_updates (signal_id, ts);

CREATE TABLE param_versions (
  version INTEGER PRIMARY KEY,
  created_at INTEGER NOT NULL,
  settings TEXT NOT NULL
);
