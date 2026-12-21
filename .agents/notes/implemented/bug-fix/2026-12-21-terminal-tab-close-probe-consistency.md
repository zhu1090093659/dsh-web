# Agent Note: Terminal tab close probes survive view switches and never orphan host sessions

Status: implemented

## Problem

Audit Section 5 found three reproducible terminal close counterexamples (C-18, C-19, C-20) on PanelController and TerminalTab.tsx:

- C-18: switching panels triggers api.attachTerminal while tab.status stays 'connected' with sessionId S1. Closing the tab hits the bound foreground branch where tab.status !== 'connecting' and calls connection.close(). In terminalSocket, close() only sendFrames when socket.readyState === WebSocket.OPEN, so an unopened attach socket closes locally without delivering close to the Host, leaving PTY S1 orphaned while the tab is removed.
- C-19: the in-flight close guard lived in a view-local closingRef (useRef) inside TerminalTab.tsx, violating the package rule that component-local state is lost when switching panels. A background close probe started before unmount was forgotten by a freshly mounted view; closing the tab from the foreground bypassed the in-flight check, removed the tab immediately, and then the old failed probe had no tab record left to mark closeError on, leaving the Host session alive.
- C-20: a late failing close probe called markTerminalCloseFailed unconditionally with no attempt token or sessionId/status check, so a closeError cleared by exitTerminalTab (or belonging to an older sessionId) was written back onto an exited tab.

## Decision

Move close-probe lifecycle state into PanelController and close only on proven delivery:

- PanelController.requestTerminalClose(id, closeHostSession) tracks terminalCloseAttempts: Map<tabId, { token, sessionId, promise }>. Concurrent callers for the same tab join and return the exact same promise without starting a second api.closeTerminalSession call; isClosingTerminalTab exposes whether a probe is pending.
- settleTerminalClose applies state only when terminalCloseAttempts.get(id).token still equals the settling attempt token, and writes closeError only if the tab still exists with status === 'connected' and sessionId unchanged. Close succeeds by removing the tab only when the probe reports gone === true. Exit/ready/fail continue to clear closeError.
- terminalSocket in src/client/api.ts exposes optional isOpen() (true when WebSocket readyState is OPEN; optional so custom fakes and legacy callers keep compiling). In TerminalTab.tsx closeTab, connecting new PTYs keep adoptTerminalLink(..., 'close') plus immediate closeTerminalTab; a connected bound tab whose socket is known not OPEN (or already has an in-flight close probe) closes its local socket and delegates to requestTerminalClose via api.closeTerminalSession; a normal OPEN foreground close without an in-flight probe still closes over its socket and removes the tab synchronously.

## Testing

New tests in packages/dsh-ssh/tests/terminal-close-invariants-pbt.spec.ts (4 its, all with independent oracle/model invariants and two negative-control mutant checks):

- 100-run PRNG concurrent close join property: all callers get reference-identical promises, exactly one probe runs, tab stays present while unresolved, and outcome matches independent reference.
- 80-run PRNG interleaved close/fail/exit/newReady sequence property checked against driver-owned model state: closeError never appears on exited tabs or mismatched sessionIds.
- Real <TerminalTab> jsdom trace for C-18: closing during unopened attach keeps tab pending until probe resolves and calls closeTerminalSession('S1-host') (on pre-fix code pendingCountBeforeProbeSettles would be 0 instead of 1 because old code removed synchronously).
- Real <TerminalTab> jsdom trace for C-19 including full unmount and fresh remount between background probe start and foreground re-close: probe count stays 1, tab is not removed before probe settles, and failed probe leaves closeError 'undelivered' (on pre-fix code foreground close removed the tab immediately).

Verified locally: vitest on terminal-close-invariants-pbt, read-session-abort-refcount-pbt and existing panel-terminal tests: 40/40 pass; package tsgo --noEmit exit 0; test-standards --check and oxlint exit 0.

## Alternatives considered

Keeping closingRef in a React ref but adding an effect cleanup was rejected because React effect timing on unmount races in-flight promises and still does not protect across view remounts; controller ownership matches the package AGENTS rule that panel state lives in panel/controller.ts.

Adding a remote protocol cancel frame for PTY sockets or an HTTP close route was unnecessary because closeTerminalSession already provides a bounded short-attach close frame probe.

## Consequences

Switching panels during attach or during an undelivered close probe can no longer orphan a Host PTY or silently drop a tab whose close was never confirmed. A foreground close click while a probe is in flight now joins that probe instead of issuing a competing socket close; users retry after a failed probe via a subsequent close click. Changes are in the browser client bundle and apply after rebuilding the client bundle and refreshing the page.

