-- Alert trade plan (docs/alert-forward-test.md): a fixed plan or a no-trade reason for every alert; open plans are resolved live.
-- Plan columns stay NULL on old rows (no plan). plan_tp/plan_sl are filled only on a plan that can be opened.
ALTER TABLE level_alerts ADD COLUMN plan_dir TEXT;
ALTER TABLE level_alerts ADD COLUMN plan_entry REAL;
ALTER TABLE level_alerts ADD COLUMN plan_tp REAL;
ALTER TABLE level_alerts ADD COLUMN plan_sl REAL;
ALTER TABLE level_alerts ADD COLUMN plan_fee_r REAL;
ALTER TABLE level_alerts ADD COLUMN plan_skip TEXT;
-- Outcome: 'tp' | 'sl'; NULL while open or when there is no plan.
ALTER TABLE level_alerts ADD COLUMN outcome TEXT;
ALTER TABLE level_alerts ADD COLUMN outcome_ts INTEGER;
ALTER TABLE level_alerts ADD COLUMN r_net REAL;
ALTER TABLE level_alerts ADD COLUMN telegram_msg_id INTEGER;
-- Open plans (read per symbol on every 1m candle).
CREATE INDEX idx_level_alerts_open_plan ON level_alerts (symbol, ts) WHERE plan_tp IS NOT NULL AND outcome IS NULL;
