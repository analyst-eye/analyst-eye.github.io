-- Hurricane labels: server-assigned provenance tag (ml_source), mirroring canopy_votes.ml_source.
-- The Worker always writes 'fema_noaa_naip' (FEMA gold labels, NOAA NGS after imagery, USDA NAIP before imagery).
-- Proprietary to Analyst Eye: hurricane_labels is never read by /vote, /stats, or the MapRoulette push.
ALTER TABLE hurricane_labels ADD COLUMN ml_source TEXT NOT NULL DEFAULT 'fema_noaa_naip'
  CHECK (ml_source IN ('fema_noaa_naip'));
CREATE INDEX IF NOT EXISTS idx_hurricane_labels_ml_source ON hurricane_labels (ml_source);
