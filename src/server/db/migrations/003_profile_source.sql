-- Data the profile was built from: '1m' (1m candles) | '1s' (closed daily session, rebuilt from OKX 1 s candles).
ALTER TABLE profiles ADD COLUMN source TEXT NOT NULL DEFAULT '1m';
