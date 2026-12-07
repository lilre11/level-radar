-- Dokunma numarası ve retest: aynı bölgeye son 24 saatte (her iki yönden) kaçıncı dokunuş; önceki dokunuş zıt yöndeyse retest.
ALTER TABLE level_alerts ADD COLUMN touch_no INTEGER NOT NULL DEFAULT 1;
ALTER TABLE level_alerts ADD COLUMN retest INTEGER NOT NULL DEFAULT 0;
