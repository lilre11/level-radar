-- Profilin kurulduğu veri: '1m' (1m mumlar) | '1s' (kapanmış günlük oturum, OKX 1 sn mumlarından yeniden kuruldu).
ALTER TABLE profiles ADD COLUMN source TEXT NOT NULL DEFAULT '1m';
