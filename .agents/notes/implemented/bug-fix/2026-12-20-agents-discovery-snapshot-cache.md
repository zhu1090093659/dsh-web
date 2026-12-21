# Agent Note: dsh-agents Discovery Snapshot Cache (#2149)

Status: implemented

## Problem

`GET /dsh-agents/api/state` calls `AgentsHostService.stateView()` whenever the squad panel reads its initial data. Every call awaited `listOfferedPresets` and `listOfferedModelCatalog`; the catalog read invokes the Host `models.catalog` route, which rebuilds the catalog by listing every provider and resolving every model. On the reported deployment with 9 providers and 81 models, one state read took 8.5 s and kept one host core at 100%, while four concurrent reads queued for 8.5 s, 17.3 s, 25.8 s and 30.0 s. The 15 s client limit for state therefore turned a healthy but expensive rebuild into the repeated "backend did not respond within 15 seconds" error, and `POST /describe` could rebuild the same catalog before its model call. The read rules are correct; only the repeated work is the defect.

## Decision

`packages/dsh-agents/src/host/discovery-cache.ts` adds `DiscoveryCache<T>`, a per-service memo for successful discovery reads:

- One cached value lives for `AGENTS_DISCOVERY_CACHE_TTL_MS` (30 s). Concurrent cold reads of the same kind share one in-flight promise, so N panels trigger one Host catalog rebuild instead of N.
- Only `{ ok: true }` results are stored. Missing or failed reads are still omitted from state, but a failed read is retried by the next caller instead of pinning an absent picker for the whole TTL.
- `invalidateDiscovery()` clears both snapshots and advances a generation token. A read that started before invalidation may still answer its original caller, but its late result cannot populate the cache for the newer generation.

`AgentsHostService` owns one cache for offered presets and one for the model catalog. `stateView()` reads both through them in parallel; `describe()` and the squad designer use the same cached offers. Launch-time `resolvePinnedPreset` remains a live registry read, so a cached state offer can never authorize a removed preset. When the plugin applies, its host effect subscribes to `llm/models-updated` and `llm/adapters-updated` and calls `invalidateDiscovery()`; those subscriptions are disposed with the other host resources.

The client state call uses `STATE_TIMEOUT_MS = 30_000` instead of the shared 15 s default. This only protects the first cold read, which still has to build the Host catalog once; other request classes keep their existing limits.

## Alternatives considered

**Raise the client timeout only.** A longer wait hides the error but leaves every poll and every concurrent request rebuilding the catalog, so CPU saturation and queued latency remain. The dedicated state window is only a cold-read safeguard beside the snapshot.

**Cache only within one state response.** Sharing a catalog between the state fields and a description drafted from that same response removes no cost across panel opens, polls or retries, which are the repeated callers in the report.

**Rely on Host events alone, without a TTL.** A missed event, a provider whose refresh is not announced, or a change landing before the subscription exists would keep the stale snapshot indefinitely. The 30 s window bounds that staleness while events still make announced changes immediate.

**Cache failures or an empty catalog as a valid answer.** Startup ordering can make provider registries answer late; remembering that absence would leave the picker unavailable for a full window after the Host became usable. Only successful reads enter the snapshot, including a successful read that reports no offered routes, and invalidation still removes it.

**Move the cache into the Host SDK catalog builder.** A Host-level cache would benefit every consumer, but that code lives outside this repository's plugin boundary and cannot be changed here. The per-service snapshot solves the reported `dsh-agents` path using the official event contract alone.

## Consequences

- A warm state read serves presets, models and efforts without calling `agentPresets.list` or `models.catalog`; repeated polls and descriptions share one rebuild. The first cold read still pays one rebuild, but concurrent callers join it instead of queueing duplicate work.
- An announced model or adapter change is visible on the next read. A change no event announces can trail by at most 30 s; launch-time preset validation stays live, while a description may select a model route from a snapshot up to 30 s old.
- State can wait up to 30 s for a cold catalog, while other request timeouts stay unchanged. Failed discovery still omits the affected fields instead of claiming that no presets or models exist.
- The caches live on one `AgentsHostService` instance and own no timers. Disposal and plugin reload discard them, and a fresh mount starts with empty snapshots.

## Testing

- `packages/dsh-agents/tests/service.spec.ts` covers reuse across state and description, concurrent coalescing, TTL refresh, failed-read retry, explicit invalidation and protection from a stale in-flight result.
- `packages/dsh-agents/tests/apply-inject.spec.ts` asserts both LLM event subscriptions, and `packages/dsh-agents/tests/client-failure-classes.spec.ts` proves state is still alive at 15 s and times out with the 30 s window.
- On this Windows host, `pnpm typecheck` passes and `pnpm test` in `packages/dsh-agents` reports 50 passing files and 602 passing tests; the 3 failing files and 16 failing tests are existing SSH/harness cases that spawn `/bin/sh`, which is absent here (`spawn /bin/sh ENOENT`).
