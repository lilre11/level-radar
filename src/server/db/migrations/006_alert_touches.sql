-- Touch number and retest: which touch of the same zone in the last 24 hours (from either direction); a retest if the previous touch was from the opposite direction.
ALTER TABLE level_alerts ADD COLUMN touch_no INTEGER NOT NULL DEFAULT 1;
ALTER TABLE level_alerts ADD COLUMN retest INTEGER NOT NULL DEFAULT 0;
