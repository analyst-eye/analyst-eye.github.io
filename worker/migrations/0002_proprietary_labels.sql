-- Analyst Eye proprietary labels: robot-missed pins, tree canopy votes, hurricane answers/pins.
-- Separate product owned by Analyst Eye. These tables are NEVER read by /vote or /stats,
-- are never pushed to MapRoulette (challenge 57670), and never become OpenStreetMap edits.
-- Privacy: no raw IP addresses, names, accounts, or cookies. client_hash is an HMAC-SHA256 of the
-- client IP with a server secret, truncated; it is used only for dedup and per-client limits.

CREATE TABLE IF NOT EXISTS robot_labels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('miss', 'wrong_box')),
  tile_id TEXT NOT NULL,
  pack TEXT NOT NULL CHECK (pack IN ('gulf', 'fl', 'ga', 'sc')),
  label TEXT NOT NULL CHECK (label IN ('building', 'water', 'road', 'tower', 'other')),
  px REAL NOT NULL CHECK (px >= 0 AND px <= 640),
  py REAL NOT NULL CHECK (py >= 0 AND py <= 640),
  lat REAL NOT NULL CHECK (lat >= -90 AND lat <= 90),
  lon REAL NOT NULL CHECK (lon >= -180 AND lon <= 180),
  box_id TEXT,
  model_version TEXT,
  day TEXT NOT NULL,
  client_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((kind = 'miss' AND box_id IS NULL) OR (kind = 'wrong_box' AND box_id IS NOT NULL))
);

-- One client cannot store the same pin (same tile, label, spot) or the same wrong-box mark twice on one day.
CREATE UNIQUE INDEX IF NOT EXISTS uq_robot_miss
  ON robot_labels (client_hash, day, tile_id, label, px, py) WHERE kind = 'miss';
CREATE UNIQUE INDEX IF NOT EXISTS uq_robot_wrong_box
  ON robot_labels (client_hash, day, tile_id, box_id) WHERE kind = 'wrong_box';
CREATE INDEX IF NOT EXISTS idx_robot_labels_tile ON robot_labels (tile_id, kind, label);
CREATE INDEX IF NOT EXISTS idx_robot_labels_created ON robot_labels (created_at);

CREATE TABLE IF NOT EXISTS canopy_votes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pair_id TEXT NOT NULL,
  area TEXT NOT NULL CHECK (area IN ('atlanta', 'ms_coast', 'savannah')),
  choice TEXT NOT NULL CHECK (choice IN ('left', 'right')),
  is_gold INTEGER NOT NULL CHECK (is_gold IN (0, 1)),
  correct INTEGER CHECK (correct IS NULL OR correct IN (0, 1)),
  -- usfs_only: Atlanta pairs (USFS NLCD TCC only). usfs_plus_ccap: coastal MS / Savannah pairs that also used NOAA C-CAP.
  -- Keeps labels whose answer key used C-CAP separable because of NOAA C-CAP's 5-year ML restriction.
  ml_source TEXT NOT NULL CHECK (ml_source IN ('usfs_only', 'usfs_plus_ccap')),
  day TEXT NOT NULL,
  client_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_canopy_vote ON canopy_votes (client_hash, day, pair_id);
CREATE INDEX IF NOT EXISTS idx_canopy_votes_pair ON canopy_votes (pair_id);
CREATE INDEX IF NOT EXISTS idx_canopy_votes_ml_source ON canopy_votes (ml_source);
CREATE INDEX IF NOT EXISTS idx_canopy_votes_created ON canopy_votes (created_at);

-- Schema-ready for hurricane mode (not wired in the client yet).
CREATE TABLE IF NOT EXISTS hurricane_labels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('answer', 'pin')),
  pair_id TEXT NOT NULL,
  storm TEXT NOT NULL,
  value TEXT NOT NULL,
  is_gold INTEGER NOT NULL DEFAULT 0 CHECK (is_gold IN (0, 1)),
  correct INTEGER CHECK (correct IS NULL OR correct IN (0, 1)),
  px REAL CHECK (px IS NULL OR (px >= 0 AND px <= 640)),
  py REAL CHECK (py IS NULL OR (py >= 0 AND py <= 640)),
  lat REAL CHECK (lat IS NULL OR (lat >= -90 AND lat <= 90)),
  lon REAL CHECK (lon IS NULL OR (lon >= -180 AND lon <= 180)),
  day TEXT NOT NULL,
  client_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (
    (kind = 'answer' AND value IN ('damaged', 'not_damaged')) OR
    (kind = 'pin' AND value IN ('damaged_roof', 'flooded_road', 'debris', 'other')
      AND px IS NOT NULL AND py IS NOT NULL AND lat IS NOT NULL AND lon IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_hurricane_answer
  ON hurricane_labels (client_hash, day, pair_id) WHERE kind = 'answer';
CREATE UNIQUE INDEX IF NOT EXISTS uq_hurricane_pin
  ON hurricane_labels (client_hash, day, pair_id, value, px, py) WHERE kind = 'pin';
CREATE INDEX IF NOT EXISTS idx_hurricane_labels_pair ON hurricane_labels (pair_id, kind);
CREATE INDEX IF NOT EXISTS idx_hurricane_labels_created ON hurricane_labels (created_at);

-- Global daily write budget for the three proprietary tables (UTC day).
-- Keeps new-mode writes far below the D1 free-tier limit of 100,000 rows written per day,
-- which is shared with /vote on card_votes.
CREATE TABLE IF NOT EXISTS label_write_budget (
  utc_day TEXT PRIMARY KEY,
  writes INTEGER NOT NULL DEFAULT 0
);
