-- Alarm işlem planı (docs/alarm-ileri-test.md): her alarma sabit plan ya da işlem yok nedeni; açık planlar canlı çözülür.
-- Eski satırlarda plan sütunları NULL kalır (plan yok). plan_tp/plan_sl yalnızca açılabilir planda dolu.
ALTER TABLE level_alerts ADD COLUMN plan_dir TEXT;
ALTER TABLE level_alerts ADD COLUMN plan_entry REAL;
ALTER TABLE level_alerts ADD COLUMN plan_tp REAL;
ALTER TABLE level_alerts ADD COLUMN plan_sl REAL;
ALTER TABLE level_alerts ADD COLUMN plan_fee_r REAL;
ALTER TABLE level_alerts ADD COLUMN plan_skip TEXT;
-- Sonuç: 'tp' | 'sl'; açıkken ya da plan yokken NULL.
ALTER TABLE level_alerts ADD COLUMN outcome TEXT;
ALTER TABLE level_alerts ADD COLUMN outcome_ts INTEGER;
ALTER TABLE level_alerts ADD COLUMN r_net REAL;
ALTER TABLE level_alerts ADD COLUMN telegram_msg_id INTEGER;
-- Açık planlar (her 1m mumda sembol başına okunur).
CREATE INDEX idx_level_alerts_open_plan ON level_alerts (symbol, ts) WHERE plan_tp IS NOT NULL AND outcome IS NULL;
