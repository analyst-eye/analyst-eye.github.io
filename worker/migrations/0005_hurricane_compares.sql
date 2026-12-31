-- Pairwise hurricane comparisons: "which is more damaged?".
-- Proprietary to Analyst Eye. Never read by /vote, /stats, or the MapRoulette push, and never sent to OSM.
-- Privacy: client_hash is the same daily-rotating truncated HMAC used by the other label tables. No raw IP, no PII.
CREATE TABLE IF NOT EXISTS hurricane_compares (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  left_id TEXT NOT NULL,
  right_id TEXT NOT NULL,
  winner TEXT NOT NULL CHECK (winner IN ('left', 'right', 'same')),
  is_gold INTEGER NOT NULL DEFAULT 0 CHECK (is_gold IN (0, 1)),
  correct INTEGER CHECK (correct IS NULL OR correct IN (0, 1)),
  ml_source TEXT NOT NULL DEFAULT 'fema_noaa_naip' CHECK (ml_source IN ('fema_noaa_naip')),
  day TEXT NOT NULL,
  client_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (left_id <> right_id)
);
CREATE INDEX IF NOT EXISTS idx_hurricane_compares_left ON hurricane_compares (left_id);
CREATE INDEX IF NOT EXISTS idx_hurricane_compares_right ON hurricane_compares (right_id);
CREATE INDEX IF NOT EXISTS idx_hurricane_compares_client ON hurricane_compares (client_hash, day);
