-- Analyst Eye Swipe Mode: anonymous per-card vote counts only.
-- No player IDs, no names, no cookies, no IP addresses, no device IDs.

CREATE TABLE IF NOT EXISTS card_votes (
  card_id TEXT PRIMARY KEY,
  yes INTEGER NOT NULL DEFAULT 0,
  no INTEGER NOT NULL DEFAULT 0,
  unsure INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  pushed_at TEXT,
  maproulette_task_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_card_votes_pushed_at ON card_votes(pushed_at);
CREATE INDEX IF NOT EXISTS idx_card_votes_status ON card_votes(status);
