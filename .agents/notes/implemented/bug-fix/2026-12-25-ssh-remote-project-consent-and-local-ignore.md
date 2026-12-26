# Agent Note: Consent-first SSH remote-project sync and local-only hiding

Status: implemented

## Problem

The browser controller stored the last viewed device in localStorage and treated that selection as permission to read the host over SSH. A disabled device, and a Hero device selection, therefore triggered remote workspace and session discovery even though the operator never enabled sidebar aggregation. Once discovered, automatic project rows had no remove control, enabled devices polled every 60 seconds without an opt-out, and active syncs had no cancellation path. The sidebar device selector was also always injected.

## Decision

Remote-project sync is authorized only by explicitly enabling a device's sidebar aggregation or by an explicit refresh action. Device scope selection and persistence, Hero selection, opening the app, and visibility changes never sync an unaggregated device. The initial stale sync and the background timer target only enabled devices. `remoteProjectsAutoRefresh` is a live, off-by-default plugin setting for the 60-second visible-tab timer. `showSidebarDeviceSelector` is a live, on-by-default plugin setting; turning it off unregisters only the `sidebar.session.action` injection, while the Hero selector, SSH panel, and remote-project tree remain available.

Each device config carries an optional local `ignoredProjects` list of sanitized `{ path, title? }` entries in `~/.dsh/dsh-ssh-projects.json`. The Host projection pipeline filters ignored project paths and matching ungrouped session directories from list/sync results, while retaining the unfiltered warm snapshot so restoring an entry makes cached metadata visible immediately without another SSH round trip. The SSH panel exposes a remove control on every project chip and a Hidden projects section with Restore controls. Removing a discovered project only updates this local list; removing a manually pinned project only removes that local pin, and explicitly pinning a hidden path removes it from the ignore list. Remote DSH files and workspaces are never changed.

A browser-side AbortController owns each sync request. Its signal travels through fetch, is attached to the sync route's response-close abort controller, and reaches `syncDevice`, `syncAll`, and the remote probe transport. Cancel controls in the SSH panel and sidebar device menu clear the visible progress state; aborted work is not recorded as a device failure or circuit-breaker backoff.

## Alternatives considered

Asking for confirmation before each connection was rejected because per-device aggregation enablement and explicit refresh already express consent; an extra prompt would add friction to an allowed operation without protecting disabled devices.

Filtering ignored projects only in the SSH panel was rejected because the sidebar projection and other device consumers would still show hidden projects and their sessions.

Deleting or archiving the remote workspace was rejected because removal is a local visibility preference and must not mutate remote DSH data.

Removing periodic refresh entirely was rejected so operators who want automatic convergence can explicitly opt in.

## Consequences

Selecting a remote device or restoring its saved scope no longer fetches missing projects. Operators use Refresh or enable sidebar aggregation first, and enabling an already-synced device re-reads it immediately. Existing config files remain valid because the ignored list is optional and omitted when empty. Hidden projects remain in the local warm cache but never appear in projections until restored. Cancelling a batched sync stops that whole in-flight request, including other devices batched with the cancelled alias.

## Testing

`packages/dsh-ssh/tests/remote-projects-ui.spec.tsx` covers remembered disabled-device scope without sync, opt-in polling plus live setting toggles, selector unregistration/re-registration, transport abort without an error, and hide/reload/restore through the SSH panel. `packages/dsh-ssh/tests/remote-projects-manager.spec.ts` covers Host-side filtering across cache reload, restore from cached metadata, and transport abort without failure/backoff. `packages/dsh-ssh/tests/remote-projects-routes.spec.ts` covers browser abort propagating through the sync HTTP route to the manager. `packages/dsh-ssh/tests/remote-project-privacy-store.spec.ts` covers local-only persistence, sanitization, preservation across unrelated patches, and pin precedence. `packages/dsh-ssh/tests/announce-default.spec.ts` and `packages/dsh-ssh/tests/settings-surfaces.spec.ts` pin the new setting defaults and live volatility.
