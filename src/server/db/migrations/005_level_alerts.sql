-- Seviye dokunma alarmları: bölgeye dokunan her 1m mum için (dedup sonrası) bir satır; işlem planı yoktur.
CREATE TABLE level_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  price REAL NOT NULL,
  zone_low REAL NOT NULL,
  zone_high REAL NOT NULL,
  members TEXT NOT NULL,
  next_above REAL,
  next_below REAL,
  sent INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_level_alerts_symbol_ts ON level_alerts (symbol, ts);
