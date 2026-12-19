# Agent Note: Persistent SSH remote probe worker

Status: implemented

## Problem

Remote project aggregation spawned a fresh remote `node -` process for every index probe and session read. The probe also decompressed each zstd session log in full to read its first header line, and the active-session watch polled every 1.5 s. On a real `~/.dsh` home with 48 zstd sessions (38 MB), one probe took about 230 ms locally, with remote Node startup as a fixed floor that no script-internal optimization could remove.

## Decision

`RemoteProbeWorker` keeps one resident `node` process per SSH host alive over `SshEngine.openExecChannel` (implemented by `openExecChannelCommand` in `src/engine/stream-exec.ts`), which holds one pooled in-flight slot for the channel lifetime so the idle sweep cannot close the transport. Worker startup creates a private temp file with `mktemp`, uploads `buildRemoteWorkerScript()` over `cat >`, and launches `node <file>`; the remote script removes itself on exit. Requests and responses are newline-delimited JSON envelopes keyed by request id; `decodeWorkerEnvelope` parses raw or gzip payloads.

The remote worker caches session header reads (streaming only the first zstd line), projcache JSON parses, and same-version session projections. For probes it arms recursive `fs.watch` watchers on the remote `sessions`, `storages`, and `profiles` roots plus the DSH home root; a matching previous fingerprint with no change events since the last scan and within a 30-second TTL is answered immediately. `RemoteProjectsManager` uses the worker for `syncDevice` and `readSession`, falls back to the existing one-shot `execStream` script on any worker startup, transport, or request failure, and disposes the per-alias worker in `invalidateAlias`, `dropAlias`, and `dispose`. A cold start without a live worker is covered by a persisted remote snapshot: every full index probe (one-shot or worker) atomically writes `$DSH_HOME/dsh-ssh-index-cache-v1.json` (0600, at most 1 MiB) with the probe result, the cache input key, and a presence mask for the five watched roots (sessions, storages, profiles, settings.yaml, dsh-ssh-host-turn.sock). When no worker is alive, `syncDevice` first runs a POSIX shell stamp check (`find -newer` over the present roots plus the resolved `dsh` binary, then the same mask) and serves the snapshot directly when nothing is newer, the mask matches, and the input key, version, `ok` and `dshPath` all agree; `miss` drops the previous fingerprint so the next full scan rewrites the cache, while `stale`, unreadable envelopes and shell failures fall back to the worker or one-shot path. Forced refreshes and Windows remotes skip the shell check. Built-in preset files that live in the DSH installation outside `$DSH_HOME` are not covered by the stamp and refresh on the next full probe; a crashed host-turn socket self-heals on the first turn attempt because the manager marks the bridge unavailable and falls back to the launcher.

## Alternatives considered

A long-lived remote daemon with a Unix socket was rejected because it would add a listening artifact, its own authentication and lifecycle surface, and compatibility work on every remote host; a worker confined to one SSH exec channel dies with the channel and needs no listening endpoint.

Passing the worker script through `node -e` was rejected because both probe and session-read bodies together approach Linux's per-argument limit, `sh -c` quoting would be fragile, and `node -` reads the whole stdin as source so it cannot also carry requests.

Caching only on the host side was rejected because the expensive parts happen on the remote host (process startup, file scans, zstd decompression, JSONL projection); host-side caching cannot avoid them when the remote state changes or is unknown.

## Consequences

On the benchmark fixture the one-shot index probe measured 95.62 ms before these changes; the resident worker answers a steady-state probe in about 0.04 ms median over local pipes, and a manual run against the real `~/.dsh` measured 0.10-0.22 ms after a 107 ms cold start versus the earlier 230 ms one-shot probe. The first request per host or after an idle close pays three SSH round trips to upload and launch the worker; failures fall back to the one-shot path so older or restricted remotes keep working. The remote temp file is unlinked on normal exit; a forcibly killed worker can leave a small file in the remote temp directory. `tests/remote-worker.spec.ts`, `tests/exec-channel.spec.ts`, and the parser property tests cover short-circuiting, watcher invalidation, fallback, channel lifetime, and parser equivalence.
