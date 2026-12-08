-- Transport serving this lease: 'quick' (default), 'named', or 'bridge'.
-- Additive; flip one row to roll forward or back.
-- A missing row means never claimed, which the proxy path also reads as 'quick'.
ALTER TABLE relay_leases ADD COLUMN mode TEXT NOT NULL DEFAULT 'quick';
