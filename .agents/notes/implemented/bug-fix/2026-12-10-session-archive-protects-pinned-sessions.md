# Agent Note: Automatic archiving protects pinned sessions

Status: implemented

## Problem

The automatic archive janitor selected idle sessions without consulting the workspace pin set. The host treats archiving and pinning as mutually exclusive and removes an archived session from `pinnedSessionIds` in the same persisted write. A restored and pinned idle session could therefore be archived again on the next cycle, silently losing both its restored state and its pin.

## Decision

The workspace registry's current `pinnedSessionIds` set is authoritative for automatic archiving. Preview and cycle candidate selection add pinned IDs to the protected set. Immediately before every automatic `archiveSession` write, the janitor reads the pin set again; a newly pinned target is skipped with reason `pinned`. The public `archive(ids, 'auto')` entry uses the same per-target guard. A missing registry seam, an unreadable getter, or a non-array pin value fails closed: preview returns no automatic candidates and the cycle records a failure without archiving. Manual archive and automatic delete behavior are unchanged.

## Alternatives considered

Changing the host's `archiveSession` behavior to preserve pins would contradict the host invariant that archived sessions cannot stay pinned and would affect every archive caller. The plugin protects the automatic path without changing manual semantics.

Reading pins only once during candidate planning would miss a pin added while the cycle is processing earlier targets. The per-write recheck closes that observable window.

Treating an absent or unreadable pin seam as an empty pin set would preserve automatic archiving on incompatible hosts but could silently clear pins again. Failing closed prefers retaining sessions until the authoritative state is available.

## Consequences

Pinned idle sessions remain restored and pinned across automatic cycles. Unpinned idle sessions still archive normally. A pin committed inside the host after the plugin's final read and before the host's archive persistence remains an unavoidable race because the package has no atomic pin-and-archive transaction; resolving that requires a host-side operation.

Regression tests cover candidate exclusion, a pin added before a later archive write, an unreadable pin getter, and a missing pin seam. The `pinned` reason is localized in zh, en, and the centralized ru dictionary.
