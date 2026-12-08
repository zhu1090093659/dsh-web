-- Lease convergence cache: a row that already describes the Cloudflare account
-- answers claims without account calls.
--
-- converged_at records when the tunnel, ingress and CNAME were written; bridged
-- leases leave it NULL.
-- token_cache/token_at cache the connector token on its own longer clock; NULL
-- means never converged.
ALTER TABLE relay_leases ADD COLUMN converged_at INTEGER;
ALTER TABLE relay_leases ADD COLUMN token_cache TEXT;
ALTER TABLE relay_leases ADD COLUMN token_at INTEGER;

-- The deployment default is bridge. Claims write the resolved mode in INSERT and
-- never update it, so an operator's per-row flip survives.
