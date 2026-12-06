-- Remote relay registry: each instance keeps one stable <id>.t.dsh-market.com
-- hostname for its current quick tunnel.
CREATE TABLE IF NOT EXISTS relay_registrations (
  id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  target TEXT NOT NULL,
  registered_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

-- Fixed-window rate-limit rows, pruned by the cron trigger.
CREATE TABLE IF NOT EXISTS relay_rate_limit (
  bucket TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (bucket, window_start)
);
