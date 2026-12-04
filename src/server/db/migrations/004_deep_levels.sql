-- 1 saatlik mumlar (2020'den bu yana). synthetic = 1: borsada olmayan saat için boşluk doldurma satırı.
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

-- Eski ay ('M') / yıl ('Y') uçları; side: 'H' yüksek, 'L' düşük.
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
