-- Analyst Eye Swipe Worker — Security Hardening (AE-23)
-- Strictly Cloudflare D1 free-tier compatible ($0).

-- 1. Per-client daily HMAC deduplication for POST /vote (AE-HIGH-1, AE-HIGH-2)
CREATE TABLE IF NOT EXISTS card_vote_dedup (
  card_id TEXT NOT NULL,
  utc_day TEXT NOT NULL,
  client_hash TEXT NOT NULL,
  PRIMARY KEY (card_id, utc_day, client_hash)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_card_vote_dedup_day ON card_vote_dedup (utc_day);

-- 2. Single-row lease lock to serialize MapRoulette full-set PUT uploads (AE-HIGH-3)
CREATE TABLE IF NOT EXISTS push_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  locked_until TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
  holder TEXT NOT NULL DEFAULT ''
);
INSERT OR IGNORE INTO push_lock (id, locked_until, holder)
VALUES (1, '1970-01-01T00:00:00.000Z', '');

-- 3. Timestamp for recovering cards left stuck in 'pushing' after an isolate crash/timeout (AE-HIGH-3)
ALTER TABLE card_votes ADD COLUMN pushing_started_at TEXT;
