# dsh-browser-view · Live Browser View for DeepSeek Harness (DSH)

English | [中文](README.zh.md)

<p align="center">
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.4.1--alpha.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-BSD--3--Clause-blue?style=flat-square" alt="License">
</p>

> A browser the agent drives, watched from a tab beside the chat. The host half owns the devtools connection — either to a dedicated Chromium it launches, or to the browser you started with remote debugging switched on — and the browser half contributes one right-sidebar tab type, so the page stays in view while the agent verifies it.

This package is an external plugin for DeepSeek Harness (DSH), structured as a cordis bundle: `src/index.ts` is the host half (Chrome process, CDP sessions, tab registry, WebSocket fan-out, agent tools) and `src/client/` is the browser half (the sidebar tab body and its chip).

## What it does

- **A live tab, not a screenshot poll**: CDP `Page.startScreencast` frames arrive over one WebSocket and are painted as they come. The tab shows the active page, its URL and title, and what the agent last did.
- **Sixteen agent tools**: `browser_navigate`, `browser_click`, `browser_hover`, `browser_type`, `browser_press`, `browser_scroll`, `browser_snapshot`, `browser_find`, `browser_wait`, `browser_evaluate`, `browser_screenshot`, `browser_console`, `browser_network`, `browser_network_request`, `browser_tabs`, `browser_close`.
- **Cheaper, safer agent loop**: a snapshot carries a revision, accepts `query` and `max_nodes`, and returns a delta when the prior `since_revision` is supplied; `browser_find` returns matching nodes only, `browser_wait` waits for text, selector, URL or a selector state, and `browser_evaluate` runs a bounded expression. Click, type, hover, press and scroll return a compact post-action observation delta. A ref points at the element recorded by its snapshot and fails after replacement instead of clicking another node; actions wait for a visible, enabled and uncovered target before dispatch. When `browser_snapshot` exceeds the inline output character budget (default 120,000) or `browser_evaluate` exceeds `max_chars`, the inline result is cut (`truncated: true`) and `overflowPath` points to the full result file on the DSH host (kept refs stay clickable; `overflowPath` is omitted if the overflow write fails).
- **Deeper diagnostics on demand**: `browser_console` records source position and stack when Chrome supplies them; `browser_network_request` returns request and response headers, request body, a bounded response body, timing and transfer size for an index from `browser_network`.
- **Per-session browser contexts**: in the default isolated mode each DSH session gets its own CDP browser context for cookies and storage, sees only its own tabs, and cannot name another session's tab. Real-browser mode is still explicitly shared across the host.
- **Evidence in the conversation**: every `browser_screenshot` result carries the image, so the transcript keeps the picture the agent acted on instead of only a sentence about it.
- **Visible action feedback**: clicks, hover, targeted typing, scrolling and keypresses light the frame border. Pointer actions glide a virtual pointer from its previous position, outline the resolved element box and add a ripple on click. The geometry is the viewport point and element box actually used for input, projected onto the latest frame; it clears after 2.2 seconds, on navigation, tab or source changes, and on errors. Keyboard-only actions light just the frame. With reduced motion enabled the marks appear in place without travel or pulsing.
- **Isolated by default**: the plugin launches its own Chromium with a throwaway profile, so the browser you are signed into is not touched while the mode below stays off.
- **Your own browser on request**: with `realBrowserEnabled` set, the plugin attaches over CDP to a browser you started with remote debugging. Each DSH session on this host can enumerate, read, navigate, click and type in every tab that browser has — tabs that existed before the attach and tabs opened afterwards — and the sign-ins already in that profile work, because the pages run in it and no cookie is imported.
- **Signs itself in to this host's own GUI**: a fresh isolated profile has no session cookie, so the viewer would only ever see the 401 challenge. When a navigation lands on that challenge over loopback, the plugin asks the host webserver's `webserver/entry-url` event for the same ticketed URL `dsh web` printed, and retries once. The challenge is the exchange page's own sentence, the bare `unauthorized` a Host answers when route admission refuses the site root first, or the "Connect to this Host" sign-in page (token form or device pairing) the official remote-connection plugin renders at the root; the last two only count when the requested URL is the root of this host's own listener origin (same protocol and port). The cookie that mints lives in the throwaway profile and dies with it.
- **Closing is explicit, and idle pages clean themselves up**: `browser_close` without a tab id closes only the tabs the calling session opened; a tab of an attached browser closes only when the call names its id. The panel shows no close control for such a tab. Separately, a page the plugin opened itself closes once no browser tool has touched it for `idleCloseDays` days, so a forgotten page does not outlive the session that opened it.

## How it works

```text
agent tool call ──► host half ──► CDP ──► its own Chromium, or your CDP browser
                        │
                        └─ screencast frames ──► WebSocket ──► sidebar tab body
```

In the default isolated mode the host half starts Chrome lazily on the first tool call, pins a viewport, and keeps a ring of console entries and network requests per tab so a verification can be read back without re-running the page. In CDP mode a tab listing or a panel attach opens the same kind of session against the configured endpoint and starts no process of its own. A top-level document replacement clears both rings; a same-document navigation (hash, query, SPA pushState) keeps them.

## Screenshot fidelity

`browser_screenshot` captures a lossless PNG by default: a screenshot is usually looked at more than once, and annotation, thin borders and small labels stay legible instead of turning into JPEG ringing. `format` switches to `jpeg` when a smaller result matters more than exact pixels.

- **Capture a region, not the page**: `clip` takes `{ x, y, width, height }` in CSS pixels, the same coordinate space as a `browser_snapshot` box and the `x`/`y` of `browser_click`. A clipped capture is rendered at 2x unless `scale` says otherwise.
- **`scale` is 1, 2 or 3**: an explicit value always wins over the clip default.
- **Why the extra pixels**: on the model side one visual token cell covers roughly 42x42 px of the image, so a whole-viewport capture is already coarse. To read detail, take the box from `browser_snapshot` and capture only that region; at 2x the same element occupies several times the tokens it did in the full frame.
- **Out of bounds fails loudly**: a `clip` that leaves the pinned viewport (isolated mode, 1280x800) or the tab's real layout viewport (real-browser mode), or an encoded image over the host's attachment budget, is an error naming the reason. No image comes back for a region that was never rendered.

## Interface seats

| Seat | Kind | What lands there |
| --- | --- | --- |
| `sidebar.right.pane.tab` | keyed, session | the tab body |
| `sidebar.right.pane.tab.title` | keyed, session | the chip text and glyph |

The conversation header carries no entry for this tab: the column's own tab strip and the guide capsule already open it, and a third place to click was only crowding that row.

The tab type is registered with `ctx.sidebarRightTabs.register` and opened with `ctx.sidebarRight.openTabIn`. Its kind is `browser-view`, deliberately **not** `browser`: the shipped `@deepseek-ai/dsh-client-ui-sidebar-browser` owns that kind, and a second registration in the extension band takes a kind over, which would shadow the shipped tab out of existence.

The single-occupant `rightbar` / `rightbar.session` seats are still not touched: they belong to the column itself, not to the tabs inside it.

## Configuration

All four fields are volatile, so the host generates this plugin's settings form from them and a change reaches the running plugin without a restart. They also appear as the **Real browser** card under **Web Extensions -> Web Plugins**, alongside the plugin row's configuration page; both surfaces edit the same values.

| Field | Default | Meaning |
| --- | --- | --- |
| `realBrowserEnabled` | `false` | Attach to a browser started with remote debugging instead of launching the dedicated Chromium |
| `cdpEndpoint` | `http://127.0.0.1:9222` | HTTP endpoint of the browser to attach to; a host that is not loopback is refused |
| `idleCloseDays` | `3` | Days without a browser tool touching a page the plugin opened itself before that page closes; `0` disables the sweep |
| `exposeDebugTools` | `true` | Register `browser_console`, `browser_network`, `browser_network_request`, and `browser_evaluate`; set to `false` to keep only the 12 core visual browsing and screenshot tools |

Idle close counts tool activity and nothing else: any `browser_*` call that resolves to a page restarts that page's clock, while watching it in the panel does not. The host reads the window every ten minutes, so an edit applies to the next sweep without a restart, and a host with no browser running sweeps nothing. The clock lives in memory only, so restarting the host starts every page's window again. A page adopted from your own browser is never closed by the timer.

Turning the mode on, turning it off, and changing the endpoint all detach from the browser the plugin is talking to. An external browser and every tab in it stay exactly as they are; the next tool call connects again with the current setting. A browser the plugin launched itself is shut down as before.

The panel names the active mode and, in CDP mode, the endpoint it attached to. The panel is still only a view: input comes from the agent.

Start the browser yourself first; the endpoint needs something to answer on it.

```bat
"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\chrome-cdp-profile"
"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --remote-debugging-port=9222 --user-data-dir="C:\edge-cdp-profile"
```

Sign in to the sites the agent should see inside that profile once; the plugin drives those pages instead of importing their cookies. The `--user-data-dir` flag is mandatory rather than optional, for the reason under [Known limits](#known-limits).

## Security model

- **Loopback only, in both modes**: the panel socket is fenced to loopback requests, and a CDP endpoint whose host is not loopback is refused before a connection is attempted. Both the panel socket and its status route declare anonymous admission and enforce that fence themselves, so a Host that requires authentication for unspecified routes still serves them to a loopback caller.
- **No authentication on the CDP endpoint**: the devtools protocol has no credentials, so any process on this machine that can reach that port drives the same tabs. The mode is off by default, and a loopback endpoint is what keeps that reach local.
- **Throwaway profile in isolated mode**: Chrome runs on a fresh `--user-data-dir` under the system temp directory with a random debugging port, so no cookie, session or extension of the user's real browser is reachable.
- **Your sign-ins stay in your browser**: the plugin reads pages, not the cookie jar; nothing is copied out of the attached profile into the plugin, the isolated profile or disk.
- **Every DSH session sees every tab**: while CDP mode is on, every session on this host can enumerate, read, navigate, click and type in every tab of the attached browser, including tabs opened after it attached. The mode grants that to the host, not to one session.
- **Headless by default**: in isolated mode nothing pops up on the desktop; the tab is the only view.
- **Idle close never touches an adopted page**: the sweep selects only targets the plugin created itself, so a tab of your own browser closes only when a caller names its id, and disposing the plugin still closes nothing there.
- **Process lifetime**: a Chromium the plugin launched is killed when the plugin disposes; disposing or changing configuration only detaches from an external browser and closes neither the browser nor any of its tabs. A session whose CDP socket has closed is dropped on its next call and detached the same way — it never closes an external browser or its tabs — then reconnected to the configured endpoint; a reconnect that fails is reported as the connection error, and the configured source is never swapped for another one.
- **Windows compatibility layers**: isolated launch preserves the user's compatibility layer tokens but removes Windows' automatically attached `Detectors*` entries from the browser environment. If a launcher hands off by exiting with code 0, startup waits for the real DevTools endpoint; disposing that session closes the relaunched browser and removes its throwaway profile.
- **Failure is an error, not a downgrade**: an endpoint that does not answer fails the tool call with the connection error, and the plugin never falls back to the isolated browser, so the panel cannot show a browser other than the configured one.
- **Token handling**: the launch token is minted per navigation, held in memory, and never written to disk; the retry only happens on a loopback target whose document is DSH's own challenge, so no other local service is ever handed the token. A bare refusal or a sign-in page is attributed to this host by its published listener origin before the token is minted.
- **Truncated tool output overflow is ephemeral and private**: screenshots never use overflow files and still go exclusively through the Host attachment service. Only oversized `browser_snapshot` and `browser_evaluate` tool results spill to private `0700` directories under the OS temp directory (files created exclusively with `0600`, never in the workspace or plugin config directories, contents never logged). Overflow files are indexed by `toolCallId` and pruned in whole tool-call groups outside the newest 3 groups, and are deleted on service disposal and process exit.

## Known limits

- The tab is a **view**. Input comes from the agent through the tools; it does not forward your mouse or keyboard.
- Action feedback is an ephemeral illustration, not proof of an outcome. It marks dispatch-time geometry on the captured frame, so a reflow or single-page update that keeps the URL can briefly leave the target outline offset from the new layout; keyboard-only input has no pointer or target box.
- CDP mode lists every tab the browser has, including tabs that have nothing to do with this workspace; the panel does not filter or hide them.
- Chrome 136 and later ignore `--remote-debugging-port` for the default data directory, so the default Chrome profile cannot be attached this way: use a profile explicitly started with a non-default `--user-data-dir` ([Changes to remote debugging switches](https://developer.chrome.com/blog/remote-debugging-port)).
- A browser that was launched without the debug port, or that has since exited, produces a connection error on the tool call. The retry on the next call reconnects only to the configured endpoint; the plugin never starts a real browser in its place.
- The tab lives inside the right sidebar, so it needs that column; a layout that hides the column hides the tab.
- Frames are produced when the page changes, so a static page holds the last frame instead of streaming duplicates. Each panel sink coalesces frame bursts to the newest pending frame via `coalesceLatest` and pauses frame delivery while its socket's `bufferedAmount` exceeds the high-water mark (default 512 KiB), dropping stale intermediate frames under backpressure while non-frame events are still delivered in order.
- Switching chips keeps the body mounted (`keepMounted`), so the socket survives; the frame still waits for the next change.
- The token top-up only covers the site root, because DSH answers the challenge with a 303 to `./` for `GET /` alone.
- One Chromium process per host; isolated-mode sessions get separate CDP browser contexts, while tabs adopted from a real browser remain shared across the host.
- Chrome must be installed at a standard location (or named by `CHROME_PATH`) for the isolated mode, which is the only mode that launches a browser.
- In the default isolated mode the viewport is pinned at 1280x800, so a `clip` must fall inside it: a region outside it is refused rather than scrolled into place. In real-browser mode the bound is the tab's own layout viewport.

## Install

```sh
dsh plugin --profile web add @linxin666/dsh-client-ui-browser-view@latest
# or from a local checkout:
dsh plugin --profile web add link:<this repo>/packages/dsh-browser-view
```

The plugin row is read at startup, so a DSH restart is required after installing or changing it.

## Development

```sh
pnpm --filter @linxin666/dsh-client-ui-browser-view typecheck
pnpm --filter @linxin666/dsh-client-ui-browser-view test
pnpm --filter @linxin666/dsh-client-ui-browser-view build
```
