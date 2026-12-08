-- Telemetry read-path scaling: covering indexes keep summary aggregates index-only.
CREATE INDEX IF NOT EXISTS idx_telemetry_kind_day
  ON telemetry_events (kind, day, visitor, subject, version, channel);
CREATE INDEX IF NOT EXISTS idx_telemetry_day
  ON telemetry_events (day);

-- All-time visitors come from the pre-deduped telemetry_visitors table; the cron
-- refreshes the small count.
CREATE TABLE IF NOT EXISTS telemetry_visitors (
  kind TEXT NOT NULL,
  visitor TEXT NOT NULL,
  PRIMARY KEY (kind, visitor)
);
INSERT OR IGNORE INTO telemetry_visitors (kind, visitor)
  SELECT 'hb', visitor FROM telemetry_events WHERE kind = 'hb';

-- Summary cache by exact query window, with live recompute, stale fallback and cron pre-warm.
CREATE TABLE IF NOT EXISTS telemetry_summary_cache (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  computed_at INTEGER NOT NULL
);
