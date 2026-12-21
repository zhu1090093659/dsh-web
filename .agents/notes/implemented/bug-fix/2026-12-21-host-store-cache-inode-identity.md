# Agent Note: HostStore cache identity includes inode

Status: implemented

## Problem

HostStore.load() cached the parsed store file by only mtimeMs and size despite the comment claiming file identity. When an external writer atomically replaces dsh-ssh.json via rename (for example an editor atomic-save or another process), the new file gets a new inode. If the external write also preserves size and mtime (byte-padded edit followed by utimesSync, or coarse timestamp resolution with identical-size JSON edit), mtimeMs and size match the cached entry and store.list() returns stale data from before the atomic replacement.

Property-based tests during the PBT wave (K20 store cache consistency root) found this with both a deterministic reproduction (fixed mtime via utimesSync, padded JSON with changed host port, renameSync over the original path, then list()) and an unmodified random operation sequence at step 51.

## Decision

Extend the private HostStore.cache record and its statSync stats type with ino: number, compare stats.ino alongside mtimeMs and size on cache lookup, and store ino: stats.ino when populating the cache. Atomic rename always creates a distinct inode, so any rename-replacement misses the cache and reloads from disk. Internal saves already invalidate cache by setting it to undefined, and that behavior is unchanged.

## Testing

packages/dsh-ssh/tests/pbt-store-and-summarize-wave.spec.ts item 5 (K20) keeps the deterministic same-size same-mtime rename counterexample plus createPrng-driven random external write and local mutation sequences, all with negative-control mutant assertions. Verified locally:

- vitest run tests/store.test.ts tests/pbt-store-and-summarize-wave.spec.ts: 57/57 pass (store.test.ts 42 and wave 15); the wave file alone passed 15/15 in the author's verification after this fix.
- test-standards --check, docs:check, emoji:check and oxlint on store.ts all exit 0.

## Alternatives considered

Dropping the HostStore cache entirely was not needed: keeping the cache with inode+mtimeMs+size preserves the read cache for unchanged files while fixing atomic-rename identity misses.

Using only a stronger wall-clock timestamp or content hash on every list() was rejected: mtime resolution can tie and hashing on every read defeats the cache's purpose.

## Consequences

External atomic replacements of the host store file are reflected on the next list()/find() even when file size and mtime are unchanged, aligning HostStore cache behavior with its documented file-identity contract. Host-side change: takes effect after restarting DSH (no running service on port 8099 was touched).
