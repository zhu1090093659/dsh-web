-- Precomputed badge counts: the live visitor scan exceeds shields.io's fetch
-- timeout, so a cron refreshes this row.
CREATE TABLE IF NOT EXISTS badge_cache (
  id TEXT PRIMARY KEY,
  value INTEGER NOT NULL,
  computed_at INTEGER NOT NULL
);
