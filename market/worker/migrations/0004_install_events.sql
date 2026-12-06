-- Workshop installs dedupe on (kind, asset_id, device_hash, install_id); a fresh
-- install_id counts again.
CREATE TABLE IF NOT EXISTS install_events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS install_counts (
  kind TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  installs INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, asset_id)
);

CREATE INDEX IF NOT EXISTS idx_install_events_kind_asset ON install_events(kind, asset_id);
