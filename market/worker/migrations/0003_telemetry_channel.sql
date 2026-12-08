-- Install channel: market, npm, or unknown/''.
ALTER TABLE telemetry_events ADD COLUMN channel TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_telemetry_channel ON telemetry_events(kind, subject, channel);
