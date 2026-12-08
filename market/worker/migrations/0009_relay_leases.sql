-- Named-tunnel leases: the tunnel, its proxied CNAME and local origin port per relay identity.
CREATE TABLE IF NOT EXISTS relay_leases (
  id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  -- The account-owned tunnel; NULL when never converged.
  tunnel_id TEXT,
  hostname TEXT NOT NULL,
  origin_port INTEGER NOT NULL,
  plugin_version TEXT,
  -- 'active' while claimed, 'released' after the offline action; unseen rows are
  -- GC'd after 90 days.
  state TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  released_at INTEGER
);

CREATE INDEX IF NOT EXISTS relay_leases_last_seen ON relay_leases (last_seen_at);
