-- Per-day telemetry rollups. Window queries scan days x catalog instead of the
-- multi-million-row event table, which hit D1's memory limit.
-- telemetry_rollup_days marks complete days; telemetry_rollup_daily/items/dims
-- carry the bounded per-day aggregates.
-- Interval item/dimension totals sum per-day distinct counts (按日去重求和).
CREATE TABLE IF NOT EXISTS telemetry_rollup_days (
  day TEXT PRIMARY KEY,
  computed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS telemetry_rollup_daily (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  events INTEGER NOT NULL,
  uv INTEGER NOT NULL,
  PRIMARY KEY (day, kind)
);

CREATE TABLE IF NOT EXISTS telemetry_rollup_items (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  events INTEGER NOT NULL,
  uv INTEGER NOT NULL,
  PRIMARY KEY (day, kind, subject)
);

CREATE TABLE IF NOT EXISTS telemetry_rollup_dims (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  dim TEXT NOT NULL,
  value TEXT NOT NULL,
  uv INTEGER NOT NULL,
  PRIMARY KEY (day, kind, subject, dim, value)
);
