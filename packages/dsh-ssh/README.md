# dsh-ssh · Web SSH Terminal, SFTP Transfer & Remote Operations for DeepSeek Harness (DSH)

English | [中文](README.zh.md)

<p align="center">
  <img src="https://img.shields.io/npm/v/@linxin666/dsh-ssh?style=flat-square" alt="Version">
  &nbsp;
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.3.0--rc.3-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>Remote Linux Server Operations & Web SSH Suite for DeepSeek Harness (DSH)</strong><br>
  <em>Multi-Device Remote Project Aggregation · xterm.js Web Terminal · Visual SFTP Transfer · Port Forwarding Tunnels · Cluster Execution · 6 Agent Tools</em>
</p>

A dedicated remote Linux server operations and cluster management plugin for DeepSeek Harness (DSH) Web GUI and official desktop client: in-process persistent connection pool, Web GUI host inventory management, xterm.js terminal, visual SFTP file transfer, port forwarding tunnels, and 6 dedicated agent tools implemented on top of official NPM SDKs without modifying DSH core source code.

## Capabilities

| Capability | Description |
| --- | --- |
| Remote project aggregation | Aggregate remote DSH workspaces and sessions from multiple SSH devices into the local left sidebar; injects device selector dropdowns into the sidebar New Session row (`sidebar.session.action`) and New Session hero (`conversation.hero.options`); streams remote session history with remote projection, gzip compression, `beforeSeq` pagination, `afterSeq` incremental sync, local LRU caching, and live remote turns over WebSocket through the owning-host bridge or the `sdk-preset` runtime fallback |
| Host management | CRUD, search, connection test; collapsible grouping by environment / tags with per-group batch test; config stored in `~/.dsh/dsh-ssh.json` with credentials encrypted at rest; supports key / password / ssh-agent auth (OpenSSH agent, with Pageant still selectable on Windows), passphrase keys, imported private keys, ProxyJump jump hosts (multi-level) and OpenSSH `ProxyCommand` transports (bastion clients) |
| Managed keys | The Keys tab registers a name, an absolute local private-key path or an imported private-key body, an optional passphrase and a note. Rows show the source, readiness and referencing hosts. The host form offers managed keys plus a custom-path option, auto-matches legacy hand-written paths, and resolves an explicitly selected key's material Host-side without returning the passphrase or key body to the browser. Path-backed keys are statted only; imported bodies are encrypted at rest |
| Config import | One-click parse of a standard `~/.ssh/config` (Host/HostName/User/Port/IdentityFile/IdentityAgent/ForwardAgent/ProxyJump/ProxyCommand, `Include` files, blocks without HostName); `ForwardAgent yes|true|on` imports as enabled and `no|false|off` (or no directive) as disabled; skipped blocks are listed with their reason (wildcard pattern, existing alias, Match block, invalid fields) |
| Persistent connection pool | Reuses a long-lived connection per host (opposite of the ssh-skill daemon), automatically disconnects after 30 minutes idle, auto-reconnects on disconnect (up to 3 times) |
| Agent forwarding | Opt-in per host through the `forwardAgent` flag (`ssh -A`); the form has an "Enable agent forwarding" checkbox, the host list shows an agent-forwarding badge for enabled hosts, and `ssh_list` reports `forwardAgent` with a forward column in its table. The endpoint is the host's configured agent path, otherwise `SSH_AUTH_SOCK`, otherwise the native OpenSSH named pipe (`\\.\pipe\openssh-ssh-agent`) on Windows; a host with no local endpoint fails with an explicit error instead of connecting without forwarding. A server that refuses the request (`AllowAgentForwarding no`) surfaces its own error and is never downgraded to a silent non-forwarded session. The flag never touches the stored profile when it is off |
| Command execution | exec with a timeout (default 60s), stdout/stderr separated, output truncation guard (2MB) |
| Web terminal | xterm.js + WebSocket PTY terminal, auto-sizing, real-time output; the panel holds several terminal tabs, each with its own host PTY — switch, close one at a time, run several tabs against the same host, and the "+" control opens another tab on the host the toolbar shows |
| File transfer | SFTP upload (browser file picker, NDJSON progress stream), download (progress bar + browser save); remote directory browsing |
| Port forwarding | Local port-forward tunnel (listens on 127.0.0.1 only) to reach a remote database / intranet service; list / stop supported |
| Cluster execution | One command run concurrently across many hosts (filter by alias / environment / tag, default concurrency 8) |
| Agent tools | `ssh_list` / `ssh_exec` / `ssh_upload` / `ssh_download` / `ssh_tunnel` / `ssh_cluster`; GUI and Agent share the same host config |

The panel loads its contents on first open. Closing and reopening it preserves the selected tab, form drafts and every terminal tab. A terminal tab that is not on screen keeps its remote shell in the Host: the view detaches, and returning to the tab reattaches by session id and replays the host's scrollback into the single xterm. A remote shell that exits keeps its tab and its last screen instead of vanishing, and a tab closed in the background is only removed once the Host confirms the close — a close that cannot be delivered keeps the tab and says so. The tunnel list refreshes every five seconds while its tab, panel and browser page are visible; automatic reads pause when hidden, resume immediately on return, and do not overlap slow reads. Port forwarding itself continues in the Host.

## Sibling-plugin service

The host half publishes one cordis service, `dshSsh` (`DSH_SSH_API_VERSION = 1`), so another plugin running in the same DSH host reuses this plugin's host inventory and connection pool instead of keeping a second one: `hosts.list()`, `hosts.find(alias)`, `exec(alias, command, { timeoutMs, signal })`, `openChannel(alias, command, { signal })`, `upload(alias, localPath, remotePath)` and `download(alias, remotePath, localPath)`. A consumer injects it with `ctx.inject(['dshSsh'], ...)` and restates the types from `src/service.ts`; it never imports this package.

The face is a thin forwarder over the engine that serves the panel, the web terminal and the `ssh_*` tools, so a consumer shares the pooled connection, the connection ceiling and the host store with them. It keeps no PTY, no state and no gate of its own: `openChannel` returns one long-lived remote stdio command on the shared pool for interactive line protocols (ACP, Claude stream-json, Codex app-server), and the caller owns its line protocol, timeout and process teardown. No terminal (PTY), tunnel, cluster or directory-listing member is exposed: a log a consumer has to replay is a remote file it reads by offset through `exec`.

The service is published only while the master switch is on, and it is withdrawn with the plugin: turning the switch off or unloading the plugin unloads every dependent's inject scope, so no consumer keeps operating hosts on behalf of a plugin the user turned off.

## Security model

- `/api/dsh-ssh/*` and the terminal upgrade admit requests accepted by the Host `connection` service (authenticated/trusted-host reverse proxy) or by strict loopback + same-origin checks. Remote access requires the Host's own `--trusted-host` configuration; forwarding headers alone never grant access, and a rejected or unavailable connection decision leaves the loopback fence unchanged.
- The remote session host bridge only creates a mode-0600 Unix socket at `$DSH_HOME/dsh-ssh-host-turn.sock`, reachable only by local processes of the same system user; it forwards prompts to the host's own SessionController, binds no network port, and exposes nothing to the network. Windows hosts skip the socket and fall back to `sdk-preset` turns.
- Remote project file reads and writes (`GET/POST /api/dsh-ssh/projects/file`) resolve the target with `realpath` and refuse anything outside the session working directory, with a 1 MB text bound; `GET /api/dsh-ssh/projects/git` only runs read-only git status/diff against the session directory; `POST /api/dsh-ssh/projects/side` only asks the owning remote host bridge to fork a side session and returns its id. All three routes share the same connection/loopback fence as the other remote project routes.
- Passwords, key passphrases and imported private-key bodies are encrypted with AES-256-GCM before they reach `~/.dsh/dsh-ssh.json`. The 32-byte master key lives in the operating system keychain (Windows Credential Manager, macOS Keychain, or the Linux Secret Service), never in the config file or logs. The file keeps mode 0600 and directory 0700. An older plaintext store is migrated atomically on the first credential-bearing read; a migration or decryption failure stops that operation instead of serving or rewriting plaintext.
- Secret-free inventory reads (`ssh_list`, the host panel, `dshSsh.hosts.*`, the managed-key list, and cluster target selection) parse only public stored fields. They never open the keychain, decrypt credentials, or migrate a legacy store, so host metadata remains available on a headless host without Secret Service. The Linux build still requires Secret Service for credentials rather than the kernel keyutils fallback, because keyutils does not survive a reboot. If the keychain is unavailable or locked, credential-bearing reads and writes fail loudly; the plugin never creates a replacement master key over an existing encrypted file.
- ssh-agent auth stores only the agent socket path (or the special value `pageant`); it never reads or stores private-key material. An empty agent path is not a secret and is always saved: it means auto-detect (`SSH_AUTH_SOCK`, then the native OpenSSH named pipe on Windows), so switching a host to SSH Agent takes effect even with the field left blank.
- Agent forwarding is opt-in per host and off by default. With `forwardAgent` enabled, every exec and PTY session on that host asks the server for `auth-agent-req@openssh.com`, which means the remote host can authenticate as this machine with your local keys. Enable it only for hosts you trust, and remember every session on such a host can use the forwarded agent. When no agent endpoint resolves (the configured agent path, `SSH_AUTH_SOCK`, the native OpenSSH named pipe on Windows) the connection fails instead of forwarding nothing, and a server that refuses the request surfaces its error exactly as it comes back.
- Tunnels only listen on `127.0.0.1`.
- Deleting a host or changing its connection fields (host / port / user / auth / proxyJump / proxyCommand / forwardAgent) immediately closes that alias's pooled connection and tunnels; later operations reconnect with the new configuration and never reuse a connection authenticated with the old credentials.
- When the SSH connection behind a tunnel drops, the tunnel retires itself: the local port stops accepting, the tunnel leaves the list, and the connection that arrives during the drop is closed without traffic instead of interrupting the host process.
- A `proxyCommand` value is a shell command executed by the DSH host process with its privileges — exactly the trust `ssh(1)` gives the same line in `~/.ssh/config`. It can only come from the user's own 0600 store file: the Agent cannot create or edit hosts, and `ssh_list` reports only whether a host has one, never the command text.
- Before the Agent uses a tool, the host must first be configured in the GUI (or imported from ~/.ssh/config).
- `ssh_upload` / `ssh_download` read/write arbitrary local paths on this machine with host-process privileges (not through the bash sandbox) — same host-local-path semantics as ssh-skill, be aware of that permission surface.
- Agent transfer tools move files only between this machine and a remote SSH host; local-file reads and writes must use the local file tools (read / write / edit / bash), never the `ssh_*` tools.
- Remote execution-host declarations (DSH 0.3.0-rc.2+): `ssh_list` declares `host: 'independent'`, `ssh_exec` and `ssh_cluster` declare `host: 'explicit'` (always routed to the caller-named SSH alias), while `ssh_upload`, `ssh_download`, and `ssh_tunnel` intentionally omit `host` (local-only) so a session bound to a remote execution host cannot confuse host `localPath` or `127.0.0.1` bindings with the remote machine.
- The remote output of exec / cluster is returned verbatim (not sanitized); a command like `env` may bring secrets from the remote environment back into the conversation log.
- `dshSsh` is a host-process service, not a network surface: any plugin loaded into this host can execute commands and transfer files on the configured hosts through it, with the same reach as the `ssh_*` tools and no per-consumer permission. What it never hands out is credential material — `hosts.list()` and `hosts.find()` return the public host fields only, with no password, passphrase, private-key path, agent path or `proxyCommand` text.

## Install

Install the family aggregate package `@linxin666/dsh-web-all` (all plugins and skins in one) or this plugin alone:

```sh
### From npm (recommended)
dsh plugin --profile web add @linxin666/dsh-ssh@latest

### From the repository (development)
git clone https://github.com/zhu1090093659/dsh-web.git
cd dsh-web
pnpm install && pnpm -r build
dsh plugin --profile web add link:$(pwd)/packages/dsh-ssh

```

After installing, **restart `dsh web`**: a "SSH" entry appears in the sidebar; the plugin description is injected into the Agent prompt automatically.

## Configuration

The settings panel (plugin config) toggles `announceToAgent` (whether to announce the plugin to the Agent; off by default so system prompts stay clean) and `enabled` (master switch), sets `terminalFontFamily` (the web terminal font; empty defers to the CSS chain: `--dsh-ssh-terminal-font` → the official `--ds-font-family-code` token → the built-in monospace stack), sets `showLocalDeviceName` (whether local session rows also show the local device name; off by default, and toggling it updates already rendered local rows live without a reload), selects `sessionRowMeta` (`both`, `branch`, `device`, or `none`; default `both`) to choose which metadata kinds may render on local and remote session rows (the local device label also requires `showLocalDeviceName` enabled; `none` hides all metadata, and changes update already rendered local and remote rows live without a reload), and sets `connectTimeoutMs` (the shared ceiling for TCP connect, SSH key exchange and user authentication, default 30000 ms, allowed 1000-600000). Raise `connectTimeoutMs` on hosts whose authentication is slow (for example PAM or LDAP behind a distant directory service): every connection entry point — `ssh_exec`, the web terminal, SFTP transfers, tunnels and cluster runs — reads it, while the `timeoutMs` argument of `ssh_exec` / `ssh_cluster` only bounds the remote command once the connection is ready. The terminal font is fixed in the xterm constructor, so a plain stylesheet cannot override it; to render powerline / Nerd Font glyphs, enter a Nerd Font stack here (e.g. `"SauceCodePro Nerd Font", monospace`). Changes re-apply to open terminals live, no reconnect needed; a new `connectTimeoutMs` applies to connections opened afterwards, and pooled connections are unaffected until they reconnect.

## Data

- Host and managed-key config: `~/.dsh/dsh-ssh.json` (versioned JSON, atomic write; incremental `keys` collection appears only after the first managed key is added)
- Transfer staging: `os.tmpdir()/dsh-ssh-uploads/` (0700 directory, 0600 in-flight files)

## Development

```sh
pnpm install --filter @linxin666/dsh-ssh...
pnpm --filter @linxin666/dsh-ssh test    # unit tests: store + engine (embedded ssh2 Server + real sshd)
pnpm --filter @linxin666/dsh-ssh build   # tsc types + tsdown dual-half artifacts
```

## Multi-Device Remote Project Aggregation

Aggregate DSH workspaces and sessions from multiple SSH devices directly into the local left sidebar:

- **Device selector dropdowns**: injected into the sidebar New Session row (`sidebar.session.action`) as a labeled scope button aligned with New Session, and into the New Session hero (`conversation.hero.options`) as a device-only selector. The sidebar menu aligns with the New Session row inside the sidebar and offers All Devices (local plus pinned remote devices), Local, or a specific SSH host: the current scope uses a row highlight, remote rows show a status dot with host address (or syncing/offline/error text), the right-hand pin column controls which remotes join the All Devices aggregation, and Refresh, Add Remote Project, and Manage SSH Devices stay pinned in the footer while long device lists scroll above. The selected device drives the hero workspace picker to list that device's remote projects (with search and add remote project) instead of local workspaces; picking a project keeps the home hero with that pending remote workspace, and submitting the hero composer (Enter or the send button) clears the local draft and starts the remote draft session with that prompt on the selected project.
- **Unified Workspaces list**: renders discovered remote DSH workspaces (`workspace.json` + `session_projcache`) and manually pinned remote directories directly inside the sidebar's Workspaces list with the same workspace rows, session rows, expansion and selection styles as local workspaces, and no separate remote section; remote rows follow the official grouping (WorkSpace / Workspace Tree / In one list), ordering (Manual / Recent), and archived filter (Hide archived / All / Archived only), and in the single-list view with Recent ordering local and remote sessions interleave in one global updated-time order across all visible devices; subagent and side sessions never become sidebar rows, and the list refreshes automatically while visible and syncs immediately once the remote assigns a new session id.
- **Session row metadata**: the available kinds are the current Git branch and the SSH host alias; `sessionRowMeta` filters which kinds appear on local and remote rows. Defaults show the branch locally and both kinds on remote rows; local rows include their matched local alias or hostname only when the mode permits device and `showLocalDeviceName` is enabled. `none` omits the metadata line entirely. Metadata stays on the title line in every theme for both local and remote rows: it is a shrinkable, ellipsized trailing item capped at 38% of local rows and 40% of remote rows, with no absolute positioning or fixed row height. Remote rows use the same single-line 28px density. Branches are read from `.git/HEAD` without running git or a shell (local Host walk and remote node script), device labels use the SSH host alias, and metadata is batched per device via `POST /api/dsh-ssh/projects/session-meta`.
- **Native session mirror and fallback view**: opening or starting a remote session mirrors the remote parent and subagent logs into local live Sessions through the official `sessionData`/`sessions` services, so the native conversation, session panel (environment, subagents, jobs, usage), and subagent threads render the session; mirror rows are hidden from the sidebar, native composer send/stop and subagent continuation are routed to the remote host (new sessions create the remote session with the same id), and running state follows through `api-session/status`. When mirror routes are unavailable, the prompt carries images, or the right-sidebar side chat is used, the view falls back to the native-style bespoke view: header title/device chip and session panel, collapsible turn process groups, per-turn footers with copy, usage breakdown, and time, context rows, subagent and team trigger notice rows, retry/command/turn-error notices, and deduplicated optimistic prompts during live turns.
- **Remote right sidebar**: a native-style guide (Files, Side chat, Git, Clues, Tasks, More) backed by remote project data: directory tree browse and remote file preview/edit, side conversations forked on the owning remote host, read-only git status/diff, context-injection clues and referenced files, and the session's todo plan.
- **High-efficiency session content streaming**: projects and filters conversation events on the remote host with gzip wire compression, windowed tail pagination (`beforeSeq`), incremental cursor sync (`afterSeq` + `mtime:size` version checks), bounded local LRU caching, single-flight request coalescing, bounded multi-host fan-out concurrency, and per-host exponential backoff circuit breaking.
- **Resident remote worker**: each host keeps one SSH exec channel open to a small resident Node worker (uploaded to a private temp file and removed on exit) that caches session headers, project-cache JSON, and same-version session projections and short-circuits unchanged project probes using recursive `fs.watch` change generations plus a 30-second TTL; worker startup or request failure falls back to the one-shot stdin script path, and deleting or changing a host or unloading the plugin closes the worker channel.
- **Cold-start probe cache**: after every full index probe, the remote host keeps a bounded snapshot of the non-secret probe result in `$DSH_HOME/dsh-ssh-index-cache-v1.json` (0600, atomic rename, at most 1 MiB). When no resident worker is alive, the plugin first runs a POSIX shell stamp check (`find -newer` over the sessions, storages, profiles, settings file, host-turn socket, and the resolved `dsh` binary) and serves the snapshot directly when nothing changed; a stale or missing snapshot falls back to the worker or the one-shot node probe, which rewrites the cache. Forced refreshes and Windows remotes skip the shell check, and changes to the DSH installation's own bundled preset files outside `$DSH_HOME` are picked up on the next full probe rather than by the stamp.
- **Live remote turns**: when the remote DSH host is running, the authenticated WebSocket channel (`/api/dsh-ssh/projects/stream`) hands prompts to that host's own session controller through the `$DSH_HOME/dsh-ssh-host-turn.sock` Unix socket, keeping the remote host UI state consistent and supporting typing while busy, queueing, and steering (Cmd/Ctrl+Enter); when no host is running it falls back to `dsh --profile sdk-preset` driven over official SDK stdio JSON-RPC, which resumes sessions under their recorded presets (inserting the installed `dsh-liangshen` declaration when present and choosing a `dsh` binary that satisfies its `engines.dsh` range, such as the Desktop app's bundled CLI on macOS), inherits host model and MCP patches from `profiles/headless/cordis.patch.yml`, and sends attached images as native image content blocks with clean abort/cancellation; if a turn fails before producing output, the draft and images are restored for retry and the error stays visible in a dismissible notice above the composer rather than being cleared by background snapshots; the composer accepts pasted PNG / JPEG / WebP / GIF images along with the message (up to 15 MB each, 6 images and 30 MB total), and the `/` menu also lists the remote host's user-invocable skills from its project and user skill roots; injected system context collapses into a context row, and tool summaries/expanded inputs show file paths or actual commands instead of raw JSON.
- **Configuration & warm cache**: non-secret aggregation preferences live in `~/.dsh/dsh-ssh-projects.json` (0600) and warm-start metadata snapshots in `~/.dsh/dsh-ssh-projects-cache.json` (0600); no credentials or message bodies are cached on disk.

## Known limitations

- Editing or deleting a managed key changes only its managed record. Existing host key material, imported bodies and private-key files are never rewritten or deleted; confirmations name every referencing host, and a host whose path no longer matches remains a custom-path entry.
- The remote target path of an upload must be an absolute path (relative paths are rejected).
- Download does not support a whole directory yet (download files individually); upload supports recursive directories (walks the local directory and transfers file by file).
- exec auto-reconnect on disconnect (up to 3 times) may re-execute non-idempotent commands — watch out for side effects on long commands.
- A ProxyJump hop is either a host alias configured in this plugin or an OpenSSH `[user@]host[:port]` address; an address hop has no stored credentials, so it reuses the target host's authentication (configure a host entry when the hop needs its own).
- `proxyCommand` and `proxyJump` cannot be combined on one host (OpenSSH resolves them by "whichever appears first in the config"; a stored entry has no order, so the plugin rejects the pair), and only the first hop of a chain may declare a ProxyCommand.
- A ProxyCommand is executed through the user's shell, so it inherits the DSH process's `PATH` and environment. On Windows the shell is killed without its process group, so a client it spawned may outlive the transport.
- The ssh_config import expands `Include` (globs, `~`, several pathnames, relative to the config directory) but not environment variables or `%` tokens, and a multi-pattern `Host a b` line still imports only its first pattern.
- Resume (broken-transfer continuation) is not implemented yet.
- The transfer of Agent tools is a host-machine local path (same semantics as ssh-skill).
- Multi-device remote project aggregation targets POSIX-compatible remote hosts with `/bin/sh` and `node` in `PATH` (or nvm/fnm/volta/Homebrew standard locations) and reads JSONL session logs (`session.v*.jsonl` / `.jsonl.zstd`); remote hosts using SQLite-only session storage (`sessions.sqlite`) or Windows OpenSSH targets are not yet supported.
- On a host without a usable system keychain, inventory reads remain available. Writes that must preserve or encrypt credential material still require the keychain; secret-free writes can succeed, but the plugin does not rewrite a legacy plaintext store in that state.

## Telemetry

The browser half sends one anonymous install heartbeat per UTC day to dsh-market.com: a random localStorage id plus this package's name, nothing else. The server stores only a salted hash of that id, never IP addresses, and exposes aggregate counts only. See [docs/telemetry.md](../../docs/telemetry.md) for the full contract.
