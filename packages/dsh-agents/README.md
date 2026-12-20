# @linxin666/dsh-agents

English | [中文](README.zh.md)

Agent squads for the DSH Web GUI: reusable member definitions (agent preset, permission, model pin, reasoning effort, member brief) launched as real DSH sessions by the Host, with members and the Lead also able to run on external CLI harness profiles that run a local or SSH-hosted CLI agent in a persistent streaming session, and can be woken directly with `@` from the composer. A DSH member's brief joins that member session's system prompt; a harness member's brief opens the task text handed to its CLI.

## What it does

- A **team** is an ordered definition with a name, an optional description, an optional pinned workspace and an optional order, holding a list of members.
- A **member** is a reusable definition: display name, optional DSH agent preset id, permission, model pin, reasoning effort, and a short brief.
- A member binds a preset id rather than a prompt. The desktop profile on this machine already ships `@local/dsh-siji-research-squad`, whose presets `xundong` (寻冬), `michun` (觅春), `zhixia` (知夏) and `luoqiu` (落秋) are the user's existing research-squad presets, so the first squads need no new preset.
- For a DSH member the brief becomes part of **that member session's system prompt**, never the first user message; ordinary sessions are untouched, and every other assembly receives an empty section that the Host drops. A harness member has no DSH session: its brief opens the task text handed to the CLI.
- Running a member resolves its preset through the host agent-preset registry, creates the session through the host gateway, renames it `<team name> / <member name>`, pins the permission and model route, and records a run.
- A **harness profile** names an external CLI agent through an installed adapter (Claude Code, Codex, Kimi Code or Antigravity) and how to run it: command, model, extra arguments, environment variables, working directory, local or `ssh` transport, timeout and `permissions` (`auto` or `manual`, default `auto`).
- A member bound to a harness runs that CLI directly instead of opening a DSH session, and every enabled harness profile also becomes an external subagent provider with its own model-facing tool. The four official adapters drive the CLI in a persistent streaming session — ACP for Kimi Code and Antigravity, Claude Code's native stream-json mode, and Codex's native app-server protocol — whose live transcript, follow-up messages, cancellation and permission requests are served to the native DSH UI.
- **Team delegation**: with Agent Teams enabled on a root session, the main Agent receives a roster of every squad member and enabled harness profile and starts any of them with one `agents_delegate` call; DSH members become continuable Team teammates while harness targets stay external one-shot runs.
- **@ wake-up**: typing `@` in a DSH session composer opens an Agents section listing every squad member and every enabled harness profile; picking one or typing `@name` and a task then pressing Enter wakes it: a DSH member opens its new session, while a harness member or harness profile streams its live transcript in the current session's activity panel.

## Squads on the native Agent Teams runtime

The deployment's own Agent Teams runtime owns collaboration: the `agent-team` and `tool-agent-team` rows of the base bundle serve the `agentTeams` service, the `team_task_*` shared task board, the `team:policy` prompt section and the `agentTeam` session projection, and this package mounts none of them. On top of that runtime it contributes the squad definition ledger, the panel, member runs, whole-squad orchestration, and Team delegation — the `team:squad` roster context, the Team-mode switch that makes the native board reachable from a Lead's first turn, and the `agents_delegate` tool that starts any squad member or harness profile as a teammate from one call.

### Launch order

- Running the whole squad is one action on the squad page: an optional goal and an optional Lead runtime. The goal travels on the run request; the Lead runtime is a field of the squad — a DSH preset (`TeamDefinition.leadPreset`) or a harness profile (`TeamDefinition.leadHarness`) — mutually exclusive and persisted, so that choice survives the request, the page reload and the next device instead of dying with one run.
- The Lead preset picker offers only the ids `GET /state` reports under `presets`, and a preset the registry marks unusable is not offered. A deployment whose preset registry is absent or failing omits the field, and so does a registry with nothing usable left in it; the page then states the squad's own pin rather than an empty list.
- The launch order is the contract for a DSH Lead: the team's pinned workspace is validated, the Lead preset is resolved against the registry before any session exists, the session is renamed `<team name> / Lead`, and the squad run record is written before the first message is queued, so the Lead's own first assembly already knows which squad it leads.
- A harness Lead takes the other branch: the profile is validated as present and enabled, and the squad run record is written before any session exists carrying `harness` and no `sessionId`; the prompt carries the squad name, the goal, the roster (member runtime and full briefs) and a statement that the external CLI has no DSH subagent or task-board tools and should finish the goal with its own tools, followed by `firstMessage` when given. A protocol-capable adapter opens a persistent session tagged with `runId` and runs the first turn asynchronously; otherwise the one-shot runner takes over, and the run record settles to `settled` or `failed` when that first turn settles.

### Team mode for the Lead

- The native service starts every new root session with Team mode off unless a deployment sets its own `defaultEnabled`, and a Lead without it opens with no task board and no team policy. This package makes no assumption about that default.
- The switch happens when the squad run record is durable, before the Lead's first message is queued: this package looks the Lead's live agent up and enables it with `agentTeams.setEnabled(agent, true)`. That timing is the contract, not a preference — the Host announces `agent/created` INSIDE session creation, before this package has a record to match, so an announce-time check can never see the run it just launched.
- The `agent/created` listener stays as the fallback for a Lead announced later (a resumed session, or a host that announces again). Both paths run the same switch, which touches only a ROOT session — one whose header carries no parent session — that the ledger records as a squad Lead. An ordinary session never matches, and a teammate is never a root, so no session the user opened has its own Team mode touched.
- A deployment that serves no `agentTeams` service keeps the ledger, the panel, member runs and the roster context, and loses only this automatic switch; the warning names the Lead that opened without the native board.
- Team mode applies to a DSH Lead only. A harness Lead runs outside DSH, gets no native task board and invokes no DSH members; the squad roster appears as context in its first prompt.

### What the Lead is told

- The roster and the goal reach the Lead as a `team:squad` system-prompt **context**, not a section, so a member preset that declares a `complete` section cannot drop them. This package registers it at order 125, between the subagent delegation context and the harness source, and holds that position itself instead of reading it from the Host's central table.
- One row per member carries the name, the preset, the permission stated as inherited from the Lead, the model and the member's full brief. The whole brief travels, never a summary: the Lead opens that member's spawn prompt with it verbatim.
- A harness member's row carries the harness name, its adapter label and the callable harness tool instead of preset, permission and model, and the same context instructs the Lead to start it by calling that tool with `description` set to the member name and `prompt` opening with the member brief verbatim followed by the concrete task.
- It prefers `agents_delegate` when that tool is visible: `target` is the member handle listed on the row and `prompt` is the concrete task, so the Host applies the preset, model pin and full brief itself. The native `subagent` and per-profile harness tool instructions in this section remain as the fallback.
- The same context states the spawn contract: `description` is the member name exactly as listed and becomes that teammate's label, `agent_preset` is the member preset id (like the model parameters, it appears only when this deployment offers a selectable preset list), `provider`, `model` and `reasoning_effort` carry the model pin, and `prompt` opens with the member brief, because a teammate's system prompt belongs to its preset and the brief can only travel in its first message. A pin this deployment cannot honour is stated in the Lead's reply instead of being dropped silently.
- It also states the board contract: one shared task per work item, `blockedBy` for dependencies, each teammate claims and finishes its own task, `send_message` steers a running teammate and `wait_agent` collects it.

### Permission is inherited

- A teammate's permission is captured from its parent session at the moment of delegation, and the native subagent tool has no permission parameter at all. A member's declared permission is therefore a statement the roster carries for a squad run, not a pin this package can apply to a teammate: the Lead must hold everything its members need.
- A member RUN is the other path — this package creates that session, so it applies the pinned permission through the host command dispatcher before the first message, and a refusal fails the run as `session-pin-failed`.

### Delegating from a Team-enabled session

- Whenever a live ROOT session has Team mode enabled, `team:squad` renders the general Team roster: every squad with its members, plus every enabled harness profile not bound to a squad member. A squad Lead keeps its own run roster and goal; a teammate and a session with Team mode off receive no general roster.
- Every roster row gives one exact `target` string — a unique member name or id, a qualified `<squad> / <member>` handle (the ids qualify a colliding name), or `harness:<id>` — the runtime pins, and a bounded one-line brief summary (160 characters). The full brief is applied by `agents_delegate`, so the main Agent does not copy it.
- `agents_delegate({ target, prompt, name?, description? })` starts the target with the deployment's `spawn` subagent provider and returns `{ kind: 'activation', name }` immediately. For a DSH member the Host resolves the pinned preset against the registry, maps the model pin and reasoning effort to `agentOptions`, opens the prompt with the member brief verbatim followed by the task, and starts a fresh continuable teammate: `list_agents`, `send_message` and Team task ownership all work on its returned name.
- A harness member or standalone harness profile is validated as enabled with its adapter installed; the Host starts the existing harness provider with the member brief opening the CLI prompt and keeps the same tool-context tagging for live progress. That activation is an external one-shot run: it returns a result but never appears in `list_agents`, accepts no `send_message` and cannot own a Team task.
- A refusal throws one named error and starts nothing: unknown or ambiguous target, missing or disabled harness, uninstalled adapter, unusable model pin, unknown or broken preset, or a deployment with no usable `spawn` provider. `agents_delegate` applies no permission pin: a teammate inherits the parent session's permission, like the native subagent surface.
- The tool is registered globally like the other squad tools and also works outside Team mode as an ordinary delegation; only the roster context is gated by Team mode. The general roster is read from the live ledger and harness profiles at each assembly, so edits reach the next turn without a restart and switching Team mode off withdraws it.

### Member briefs

- The `dsh-agents:member-brief` section resolves a member-run session's brief from the ledger at assemble time, so an edited brief reaches the next turn. It applies to member-run sessions only and is empty for every other session, which the Host drops.
- A teammate started through `agents_delegate` gets its brief because the Host reads it from the ledger and prepends it verbatim to the task; a teammate started through the native subagent tool gets it because the Lead copies the full brief from the squad roster. The squad Lead roster keeps every brief in full for that native fallback, while the general Team roster carries bounded summaries. This is a deliberate narrowing of the earlier fork, where a teammate's brief joined its system prompt: the native delegation surface carries no system-prompt seam for a child, so the brief travels as the opening of its first message. Re-deriving it as a section would mean matching every announced child back to a definition by label, which is possible but unproven — the current contract states the trade-off instead of hiding it.

### The live team view

- The page reads the Host's `subagentCatalog` projection out of the shared client session store: every direct child of the Lead session, as `{ id, createdAt, mode, label?, name? }`. The projection belongs to the deployment's subagent runtime, so reading it costs no request and no poll.
- A published catalog that carries no row yet reads as pending — the Lead has not started anyone — and a deployment that serves no session catalog reads as unavailable. Neither case polls.
- The Lead row is rendered from the squad's own `leadPreset` or `leadHarness`, because a catalog describes children only. A member row joins the catalog on the label, which is why the roster tells the Lead to set `description` to the member name; a row that matches no definition keeps its label and states its pins as inherited, and a harness-bound member row names its harness instead of DSH preset, permission and model.
- When the newest squad run is led by a harness, no DSH session or `subagentCatalog` exists; the section states which external harness runs the Lead, and its live transcript expands from run history by `runId`.
- A row's status is the Host's own `running` flag when the session store reports one, and otherwise the mode the child was started under: `one-shot`, `continuable`, `external` or `unknown`. An `external` child runs outside this Host, so its row offers no session action at all; every other row keeps the action, disabled with a reason only when the deployment serves no opener. The `agentTeam` projection is not a member source — it carries the saved Team mode and the task board only, and its wire shape has no member row.

### Session entry points and run history

- The session entry points - a member card, a live roster row, a run-history row - read the GUI's session opener (`uiWorkspace`) and the shared session catalog (`sessions`) as OPTIONAL faces of other plugins, resolved live instead of once while the page mounts. While a deployment serves no opener the action stays visible, disabled, and states the reason; it enables itself the moment the workspace plugin or the session controller mounts, and disables again if that plugin unloads. A member that never ran never gets the action.
- Run history covers both kinds: squad runs with their Lead session and goal, and member runs with their member name and their open-session action, newest first and capped at the 200 records the Host keeps. A harness run (including a harness-led squad run) records its harness profile id and no session id, so its row carries a Harness badge, names the harness, offers no open-session action, and renders the live transcript of its session matched by `runId` while one is live.
- The page turns every failure into one sentence: a transport failure reads as not-mounted, unauthorized, forbidden, timeout, unreachable or unexpected; a Host refusal keeps its own class for unknown-preset, no-workspace, squad-missing, lead-create-failed, lead-prepare-failed and ledger-unavailable; every other code reads as a plain rejection quoting the Host's bounded sentence.
- Run settlement is not observed here for DSH-session runs: a launched session run stays `running` until a later milestone owns its outcome. A harness member run settles to `settled` or `failed` when its first turn settles, while its persistent session stays open for follow-ups, cancel and permission; follow-up turns are not recorded as new ledger runs. On the legacy one-shot fallback the record settles when its CLI exits.

## Model-facing tools

Every session gets twelve squad tools from the host half: a read-only configuration catalog, ten definition-management and standalone-run tools, and `agents_delegate`. They call `AgentsHostService` in process: no route is added, no HTTP request is made, and no business check is copied, so a tool call and the browser page drive one ledger through one set of rules. Every enabled harness profile adds one delegation tool of its own (see CLI harnesses).

| Tool | Input | Success value |
| --- | --- | --- |
| `squads_catalog` | `{}` | `{ ok: true, presets, models, workspaces, harnesses, permissions }` — only currently offered choices; harnesses are enabled profiles only |
| `squads_list` | `{}` | `{ ok: true, squads }` — every squad with its member count and a compact member roster |
| `squads_read` | `{ squadId }` | `{ ok: true, squad }` — the complete definition, member briefs and timestamps included |
| `squads_create` | `{ name, description?, workspaceId?, leadPreset?, leadHarness?, members? }` | `{ ok: true, squad }` |
| `squads_update` | `{ squadId, name?, description?, workspaceId?, leadPreset?, leadHarness? }` | `{ ok: true, squad }` |
| `squads_delete` | `{ squadId, confirm: true }` | `{ ok: true, deleted: { id, name } }` |
| `squad_member_add` | `{ squadId, name, preset?, permission?, model?, reasoningEffort?, brief? }` | `{ ok: true, squad, member }` |
| `squad_member_update` | `{ squadId, memberId, name?, preset?, permission?, model?, reasoningEffort?, brief? }` | `{ ok: true, squad, member }` |
| `squad_member_remove` | `{ squadId, memberId, confirm: true }` | `{ ok: true, deleted: { id, name, squadId } }` |
| `squads_run_member` | `{ squadId, memberId, firstMessage? }` | `{ ok: true, run }` |
| `squads_run_squad` | `{ squadId, goal? }` | `{ ok: true, run }` |
| `agents_delegate` | `{ target, prompt, name?, description? }` | `{ kind: 'activation', name }` — starts a squad member or harness as a teammate of the calling session |

### Designing a squad in chat

The Design in chat button in the squads header calls `POST /dsh-agents/api/squad/design` to create an ordinary chat with a localized title and queue one localized, step-by-step guided opening message. It does not write the squad ledger, create a run record or launch a member. The button only brings requirements clarification into the conversation; the chat assistant saves an approved result through the existing `squads_*` tools. The guidance asks the assistant to read `squads_catalog` and `squads_list` first, then ask about purpose, workspace and division of labor. Uncertain fields inherit Host defaults, research and review roles default to a read-only recommendation while implementation roles may use workspace-write, and fully permissive access or invented options are never suggested unprompted. Before writing, the assistant must present the squad name, purpose, workspace, Lead runtime and each member's role, runtime, constraints and brief, then obtain explicit confirmation. After saving it reports what was stored without launching a trial run or changing Harness profiles.

The two run tools launch through the methods the page uses — `AgentsHostService.run` and `AgentsHostService.runSquad` — so the launch order, the fail-closed pins and the run record are the page's as well. `squads_run_squad` takes a goal and nothing else: a DSH Lead receives the goal through the `team:squad` system-prompt context and is never folded into the first user message, while a harness Lead receives the goal and roster directly in its first prompt. `squads_run_member` on a harness member records and starts a CLI run instead of creating a DSH session. `agents_delegate` resolves a target from the live ledger and harness profiles and starts it through the native subagent runtime: it applies the member brief, preset and model pin itself, so it is the preferred path under Team mode, while `squads_run_member` remains the standalone-session path.

### Gating and announcement

- The tools register globally with `enabled`, the same shape the task board uses: one registration for the whole host, withdrawn when the setting is turned off. They are not installed only into the sessions a squad run opens.
- A separate `plugin:agents` system-prompt section announces them, at order 220 from the family's section table, behind the `announceToAgent` switch on this plugin's settings card (default `false`, volatile, no restart needed). The announced text is rendered through the family's `visibleToolText` helper, so it names only the tools that are actually visible to the session assembling the prompt: withdraw the setting, or restrict a tool in that scope, and the announcement goes with it.

### Destructive calls and partial updates

- `squads_delete` and `squad_member_remove` require `confirm: true`. Any other value answers `{ ok: false, code: 'invalid-request' }` before the ledger is touched, and a success carries the deleted object's name so the caller can report what it removed.
- `squads_update` and `squad_member_update` merge partially: an omitted field keeps its current value, an empty string clears that optional field, and `name` refuses an empty string. Changing one field never restates the rest.

### Tool surface versus the board tools

These eleven are cross-session tools, so every session sees them and none of them needs Team mode. `agents_delegate` also works without Team mode as an ordinary delegation; what appears only for a Team-enabled root or a squad Lead is the `team:squad` roster that names its targets. The board tools — `team_task_create`, `team_task_list`, `team_task_get` and `team_task_update` — belong to the deployment's own Agent Teams row and are scoped by the native Team mode, switched on for a squad Lead by this package or enabled by the user on any root session, which is also where the one shared task board comes from. `send_message`, `wait_agent` and `interrupt_agent` are the Host's own subagent coordination tools. This package mounts none of them itself, replaces no tool and disables no native one: an ordinary session keeps the native subagent surface untouched, and a Team-enabled session keeps the board its Team mode unlocks.

### Failure surface

A domain refusal from the definition-management and standalone-run tools is a value, not an exception: `{ ok: false, code, message }`, with `code` drawn from the package's own error codes — `invalid-request` for a malformed call, `team-not-found`, `member-not-found`, `preset-registry-unavailable`, `preset-unknown`, `preset-unavailable`, `workspace-unavailable`, `workspace-unknown`, `ledger-corrupt`, `harness-not-found`, `harness-disabled`, `harness-adapter-unavailable`, `harness-probe-failed`, `harness-start-failed`, `harness-ssh-unavailable`, `harness-ssh-host-unknown` and the rest. `agents_delegate` follows the native delegation tools instead: a refusal — an unknown or ambiguous target, a missing or disabled harness, an uninstalled adapter, an unusable preset or model pin, or an unavailable `spawn` provider — throws one bounded error and starts nothing. The tool surface adds no code of its own beyond these.

## CLI harnesses

A harness profile delegates work to an external CLI agent installed on this machine or reachable through `dsh-ssh`. The profile, its adapters and the subagent providers built from it belong to this package; each adapter is its own host-only sub-plugin.

### Profiles

- A profile carries an `id` (a lowercase slug of at most 48 characters matching `/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/`), `name`, `adapter`, optional `description`, `enabled`, optional `command`, `model`, optional profile and model-layer fields (`reasoningEffort`, `cliProfile`, `settingsPath`, inline `settings` JSON object, `appDataDir`, `agent`, `sessionMode`, `authMethod`), `args` (string array), `env` (string map), `cwd`, `transport` (`local` or `ssh`), optional `sshHost`, optional `timeoutMs` between 1000 and 86400000, optional `permissions` (`auto` or `manual`, default `auto`), and host-minted `createdAt` and `updatedAt`.
- A draft that names an `id` keeps that id fixed: it creates the profile when the id is unused and updates the existing profile otherwise. A create without an `id` derives one from the name. The model-facing tool name is `subagent_` followed by the id with `-` replaced by `_` (for example `subagent_claude_code`), and an id whose derived name is one of the reserved built-in tools — `subagent`, `subagent_fork`, `list_subagent_models`, `send_message`, `wait_agent` or `interrupt_agent` — is refused.
- An `ssh` profile must name one `dsh-ssh` host alias. When `dsh-ssh` is present, the alias is validated at save and an unknown alias answers `harness-ssh-host-unknown`; without `dsh-ssh`, the profile can be saved and a run answers `harness-ssh-unavailable`.
- The `dsh-agents` row publishes the `agentsHarness` cordis service the adapter sub-plugins register into. An enabled profile whose adapter is installed registers a DSH subagent provider named `agents-harness:<id>` and one model-facing tool; a disabled profile, or one whose adapter package is not mounted, registers neither.
- Providers advertise no agent options, agent preset, output schema or depth limit, and `inheritsParentContext` is false. When the adapter declares a persistent streaming protocol and the transport supports it, a run opens a persistent session: one process per session streams assistant text, thought and tool updates plus status and error entries into a bounded transcript, returns to `idle` after a turn settles and accepts follow-up messages, aborts the current turn on cancel without closing the session, and ends the process on close. The tool takes `description` (required, the short display label), `prompt` (required, the complete task text, at most 32000 characters) and optional `name`, and answers `{ kind: 'activation', name }` immediately while the CLI runs. A DSH `subagent_<id>` activation still delivers ONE final `SubagentResult` to DSH when the first turn settles; the underlying session stays open for follow-ups, cancel and permission from the live UI. An adapter that declares no `protocol`, or an `ssh` profile whose `dsh-ssh` face lacks `openChannel`, falls back to the one-shot runner, which accepts text prompts only, takes no follow-up messages, and delivers its result when the CLI exits.

### Adapters

Four host-only sub-plugin packages register one CLI adapter each through `agentsHarness`; each is an independent cordis bundle with one host row, no browser half and no HTTP route of its own.

- [dsh-agents-claude-code](../dsh-agents-claude-code/README.md): adapter `claude-code` for the Claude Code CLI.
- [dsh-agents-codex](../dsh-agents-codex/README.md): adapter `codex` for the OpenAI Codex CLI.
- [dsh-agents-kimi-code](../dsh-agents-kimi-code/README.md): adapter `kimi-code` for the Kimi Code CLI.
- [dsh-agents-antigravity](../dsh-agents-antigravity/README.md): adapter `antigravity` for the Antigravity headless CLI.

Each adapter package owns its command line, prompt transport, output parsing, version probe and whether it declares a persistent streaming protocol through `protocol: { kind, launch(profile) }`; the probe runs with a 15 s timeout and a failed probe answers `harness-probe-failed`. Kimi Code and Antigravity declare `acp` (`kimi acp` / `agy acp`, JSON-RPC 2.0 over NDJSON stdio); Claude Code declares `claude-stream-json` (`claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages`); Codex declares `codex-app-server` (`codex app-server`). Claude and Codex ACP would require third-party adapters, so the official binaries use their native streaming protocols instead. The adapters' one-shot invocation remains for the fallback path. The adapters follow current vendor documentation. Installing an adapter both standalone and through a fleet bundle is idempotent: an adapter id that is already registered is skipped instead of failing the row.

### Permissions

- `permissions` is optional on a profile (`auto` or `manual`, default `auto`), validated in `protocol.ts`, persisted in `harnesses.json` and editable in the Harness panel form.
- `auto` answers CLI permission requests automatically and preserves the previous unattended full-permission behaviour: ACP prefers the one-off `allow_once` option, then `allow_always`, and parks a chooser (several options of one allow kind) for a human instead of guessing; Claude launches with `--dangerously-skip-permissions`, and Codex launches with `approvalPolicy: 'never'` and `sandbox: 'danger-full-access'`. The one-shot fallback refuses a `manual` profile on the Claude Code, Codex and Antigravity adapters instead of bypassing permissions.
- `manual` parks the request on the session (`status: waiting-permission`) and surfaces it in the live UI: ACP offers the options as the agent sent them; Claude `can_use_tool` offers allow/deny; Codex command and file-change approvals offer `accept`, `acceptForSession`, `decline` and `cancel`. Claude manual launches with `--permission-prompt-tool=stdio --permission-mode default`; Codex manual uses `approvalPolicy: 'on-request'` and `sandbox: 'workspace-write'`.
- Concurrent permission requests are queued and surfaced one at a time; each answer resolves its own request id. A request that arrives with no active turn is rejected, and an unknown request or option id answers `harness-permission-unknown`.

### Persistent sessions

- Each session owns one CLI process. The driver speaks the adapter's streaming protocol over stdio: ACP JSON-RPC 2.0 over NDJSON for Kimi Code and Antigravity, Claude Code's stream-json mode, or Codex's app-server JSON-RPC protocol.
- A turn streams assistant text chunks, thought chunks, tool calls and updates, and status or error entries into a bounded transcript of at most 300 entries with 32000 characters per entry. After a turn settles the session returns to `idle` and accepts follow-up messages; cancel aborts the current turn without closing the session; close ends the process.
- Model, reasoning effort and session-mode pins and live idle configuration: Claude passes `--model`, `--effort` and `--agent` at launch and applies live changes over `set_model` and `apply_flag_settings` (`effortLevel`). Codex passes `model` and `config.model_reasoning_effort` on `thread/start` and `model`/`effort` on each `turn/start`, loading `model/list` lazily. ACP applies `session/new` `configOptions` in `model` -> `thought_level` -> `mode` order, refreshing options after each model change and validating values against advertised options (unlisted values are refused locally). ACP `session/new` answers with `-32000` / `Authentication required` trigger non-interactive `authenticate` attempts (`profile.authMethod`, cached method, `gemini-api-key`, remaining non-terminal methods) within a 30 s budget before failing with an actionable error. `POST /dsh-agents/api/harness/options` discovers models, effort levels, modes, agents, `authMethods`, Codex `cliProfiles` (from `<CODEX_HOME>/*.config.toml`), `settingsFiles`, Antigravity `appDataDirs`, wrapper commands and loopback Magpie `/v1/models` (`magpieModels`, kept separate from native `models`) without sending any model prompt. Live `POST /dsh-agents/api/harness/configure` changes `model`, `reasoningEffort` or ACP `sessionMode` on an idle session. Codex persistent sessions apply `cliProfile` by loading `<CODEX_HOME>/<cliProfile>.config.toml` into `thread/start.config` dotted-key overrides (rejecting missing files or unsafe profile names explicitly rather than sending a nonexistent `profile` parameter). While any configure patch is queued or running, both `turn` and synchronous `send` refuse new messages as busy, so mirror queued prompts stay in the mirror queue and are delivered once when configure settles and notifies session change. Live mirror runtime selects offer concrete advertised values, and when a current value is unpinned they render a disabled `<option value="" disabled>` placeholder instead of an enabled empty option (never falling back to displaying the first catalog item). Keys in a Codex profile file whose segments contain a dot are refused explicitly because Codex override paths split on `.` without quote parsing, and the `cliProfile` dropdown only lists names accepted by the profile gate.

### Live routes and error codes

- `GET /dsh-agents/api/harness/live` accepts optional filters `id`, `callId`, `parentSessionId`, `runId` and `profileId`; an empty query returns all sessions, and the answer is `{ sessions: HarnessLiveSessionView[] }`.
- `POST /dsh-agents/api/harness/run` takes `{ harnessId, firstMessage, parentSessionId? }`, wakes one enabled harness profile whose adapter declares a streaming protocol, and answers `{ id, session? }`; the session opens under `parentSessionId` so its live transcript appears in that DSH session's activity panel, and no squad ledger run record is written. A missing, disabled or non-streaming profile answers `harness-not-found`, `harness-disabled` or `harness-adapter-unavailable`.
- `POST /dsh-agents/api/harness/message` takes `{ id, text }` and answers `{ session }`, starting a follow-up turn and returning the running snapshot immediately. Blank text or text over 32000 characters is `invalid-request`; a session with a running turn or waiting permission answers 409 `harness-session-busy`.
- `POST /dsh-agents/api/harness/cancel` takes `{ id }` and answers `{ session }`; `POST /dsh-agents/api/harness/permission` takes `{ id, requestId, optionId }` and answers `{ session }`, with a mismatched request or option answering 409 `harness-permission-unknown`; `POST /dsh-agents/api/harness/close` takes `{ id }` and answers `{ ok: true }`.
- New error codes: `harness-session-not-found` (404), `harness-session-busy` (409), `harness-session-closed` (409), `harness-session-limit` (503) and `harness-permission-unknown` (409). All routes share the loopback and same-origin fence; the mutating routes are POST-only JSON under the 64 KiB body cap.

### Native DSH UI integration

- A custom `tool.call.toolview` slot registration is keyed by each enabled profile's derived wire tool name `subagent_<snake id>` and renders live streaming progress, permission buttons, a follow-up box, cancel and close inside the DSH conversation tool card, polling `/harness/live?callId=...`.
- The dsh-agents Session panel activity also lists harness sessions for the current DSH session as expandable `harness:<id>` items with status and stop, and registers `conversation.session.panel.activity.item.content` keyed by the `dsh-agents` activity id to render the live transcript there.
- The agents panel run history shows a live transcript for harness member runs matched by `runId`, and the Harness form carries the permissions select; locales are added for zh/en/ru.
- The DSH host's own external-subagent section is unchanged: its external provider seam still only carries the final result, so it shows external leaves as static rows. Streaming appears in the tool card, our Session panel activity and the agents panel.

### Squad member binding

- `MemberDefinition` and `MemberDraft` accept an optional `harness` profile id. It is mutually exclusive with `preset` and `permission` (`invalid-request` if mixed), while `model` and `reasoningEffort` are allowed as per-member overrides of that Harness profile defaults (`withHarnessOverrides`), applying to both persistent sessions and provider-based runs without mutating the saved profile.
- `TeamDefinition` and `TeamDraft` accept an optional `leadHarness` profile id, mutually exclusive with `leadPreset`; a draft carrying both is refused as `invalid-request`. `POST /dsh-agents/api/run` accepts an optional `parentSessionId` so a harness member session opens under that DSH session and appears in its activity panel.
- `squads_run_member` and the member card's run button start a harness member directly: the CLI runs without creating a DSH session, the prompt is the member brief and `firstMessage` separated by a blank line (either alone suffices; neither answers `invalid-request`), and the working directory is the squad's pinned workspace path when one is pinned, otherwise the host process cwd.
- The run record carries `harness` and no `sessionId`; it is written as `running` and settles to `settled` or `failed` with bounded failure text when its first turn settles (or when the CLI exits on the one-shot fallback). A persistent session stays open for follow-up turns, which are not recorded as new ledger runs. A missing profile, a disabled profile or an empty prompt is refused before any run is recorded; a missing adapter or any other start failure marks the recorded run failed and throws `harness-start-failed` or the harness domain code that refused it.
- The Lead's `team:squad` roster lists a harness member with the harness name, adapter label and callable tool, and instructs the Lead to call that tool with `description` set to the member name and `prompt` opening with the member brief verbatim followed by the concrete task. The live team view renders external subagents without a session action.

### Runners

- Persistent local sessions spawn the CLI directly without a shell, merge the profile `env` over the host environment, and resolve a relative `cwd` against the session cwd. On Windows, an npm-generated `.cmd` shim resolves to its JavaScript entry point under the current Node executable, so local probing and execution keep a directly managed process without invoking a command shell. The profile `timeoutMs` bounds each turn and aborts it when it expires.
- Persistent `ssh` sessions require a `dsh-ssh` face with `openChannel`. They resolve the remote `$HOME`, create `$HOME/.dsh/dsh-agents/harness-sessions/<uuid>/` under `umask 077` (0700 directory), upload `session.sh` (a local 0600 temp file containing the cwd, exported env including any secrets, a pid-file write and `exec <argv>`), chmod it 0600 remotely and launch it over the channel with `setsid --wait` when the remote host supports it (so the pid is a process-group leader) and `sh` otherwise. Closing the session kills the process group (SIGTERM then SIGKILL via fallback exec) and deletes the session directory; a failed start deletes it too. Remote `cwd` is the profile `cwd` relative to the remote `$HOME`, or an absolute remote path when given.
- The legacy one-shot runner remains only for custom adapters that declare no `protocol`, or an `ssh` deployment whose `dsh-ssh` face lacks `openChannel`. The local one-shot runner spawns the CLI directly without a shell, merges the profile `env` over the host environment, pipes the prompt on stdin when the adapter asks for it, and resolves a relative `cwd` against the session cwd. An optional timeout cancels the run with SIGTERM and then SIGKILL after 5 s.
- The legacy `ssh` one-shot runner resolves the remote `$HOME`, creates `$HOME/.dsh/dsh-agents/harness-runs/<runId>/` under `umask 077` (0700 directory), uploads `prompt.txt`, `cmd.sh` and `wrapper.sh` from 0600 local temp files through the `dsh-ssh` upload face, launches the wrapper detached with `setsid` when available and `nohup` otherwise, polls status once per second, writes the exit code atomically, reads the last 16 MiB of stdout and 256 KiB of stderr in bounded base64 slices under the transport's 2 MiB per-call cap, deletes the run directory after settlement unless a kill could not be confirmed or the cancel deadline fired, and cancels the process group with SIGTERM then SIGKILL after 5 s. A missing exit record fails the run. Remote `cwd` is the profile `cwd` relative to the remote `$HOME`, and a blank value runs in the remote home.
- The one-shot runners keep the last 16 MiB of stdout and the last 256 KiB of stderr, and failure diagnostics are capped at 4 KiB. A harness prompt is capped at 32000 characters.

### Limits and lifecycle

- One CLI process per persistent session. A transcript keeps at most 300 entries with 32000 characters per entry, and a turn's output is clipped at that per-entry cap.
- An idle or waiting-permission session closes after 30 minutes (idle TTL); closed and failed snapshots stay queryable for 10 minutes. A clean plugin unload cancels or closes every session; after an unclean crash detached local or remote processes and any remote session directory may remain.
- At most 16 live sessions are kept. When the table is full the oldest idle session is evicted; when none is idle a new start is refused as `harness-session-limit` (503).
- Follow-up turns are not recorded as new ledger runs, and there is no protocol session resume after the process exits.

### Harness panel

- The sidebar Agents page has a Squads / Harness tab switch. The Harness tab lists profiles with adapter label, profile id, derived tool name, command, model, optional reasoning effort, Profile layer summary (`cliProfile`, `appDataDir`, `agent`, `settingsPath`), transport, permissions and enabled badge, with Edit, Duplicate (prefills a create form with a fresh id), two-step Delete, Probe, Detect and configure and Add harness actions. The form groups basics, Profile and model, and runtime settings: Profile quick-fill templates (`native` CLI defaults, Claude isolated Magpie route via inline `settings.env` pointing at the loopback Magpie gateway, Antigravity detected `agy-magpie` wrapper command without conflicting `--settings`); model and reasoning effort dropdowns fed by `POST /harness/options` (grouped native and Magpie models, per-model effort filtering, Custom value entry, manual refresh); adapter-specific selectors for Codex `cliProfile`, Antigravity `appDataDir`, Claude/Antigravity `settingsPath` plus inline `settings` JSON (empty `{}` is normalized to unset before persistence; validated as a plain JSON object up to 32 KiB in UTF-8 bytes with recursive `__proto__`/depth rejection, taking precedence over `settingsPath`; custom settings are disabled and refused when the Antigravity command is the `agy-magpie` wrapper, which supplies its own `--settings` and requires `acp` first) and `agent`, and ACP `sessionMode` and `authMethod` (default auto). Detect and configure resolves each registered adapter's local CLI through the read-only `harness/discover` route: it searches PATH and then user-level tool directories, including `~/.gemini/bin`, `~/.local/bin` and npm or pnpm global directories on Windows. Each detected CLI without an existing local profile for its adapter is added as an enabled local profile that records the resolved command path, defaults to local transport and automatic approval, and never overwrites an existing local profile. Discovery results use status tiles with available versions or localized missing-command guidance, while saved profiles use cards with status badges, aligned metadata and an action bar. The panel has no fixed reading-width cap: status tiles fill the available width, while each saved profile occupies one full-width row. Squad and member cards share the same one-card-per-row language: full width, monogram, member-count or run-status badge, member preview chips, aligned metadata and right-aligned actions. Desktop graphical clients are not command-line adapters and are not detected as runnable CLIs.
- The member form has a Run on harness (optional) select defaulting to DSH session; selecting one hides the DSH preset and permission fields and shows Harness model and reasoning effort override pickers bound to that profile options. The squad form and squad-run panel offer a Lead runtime choice (DSH preset or harness profile); choosing Harness selects from configured profiles, marking disabled or unlisted ones. Run history marks harness runs (including harness-led squad runs) with a Harness badge, hides the open-session action when `sessionId` is absent, and renders the live transcript matched by `runId` while the harness session is live.

## Composer @ wake-up

- The client half registers one `@` trigger source through `inputTriggers`: typing `@` adds an Agents section to the candidate menu listing every member of every squad (labelled with its squad and runtime: DSH preset or harness profile) plus every enabled harness profile; candidates filter and rank by name, handle, squad and runtime.
- Picking a leading candidate or typing `@name` and pressing space turns the token into an `@name` command chip; typing a task and pressing Enter then wakes it directly from the plugin: a DSH member opens its new member session and switches to it; a harness member starts its harness session and records the run; a direct harness profile calls `harness/run`. Every harness wake immediately opens a frame-wide live panel (the `shell.overlay` seat) with the live transcript, status, follow-up input, cancel and close controls, and a hide button; the session also stays under the current DSH session so its live transcript appears in that session's activity panel.
- Submitting with no task launches a member from its existing brief (the same as the member card's run action), while a direct harness profile requires task text. Attachments are refused locally before any run route is called; an inline `@` pick inserts plain mention text without claiming the whole draft. A persisted `@name` chip restores in place through the same source's `matchClaim`. When a one-shot fallback run has no live session, or the session ended or expired, the panel states that instead of loading forever.

## Install


```sh
pnpm add @linxin666/dsh-agents
```

Mount the row through a profile patch; the bundle ships one host-half row named exactly after the package.

## Config

- `enabled` (default `true`): mount the ledgers, the harness runtime and its `agentsHarness` service, the routes, the model-facing tools, the member-brief section, the `team:squad` roster context and the Team-mode switch a squad Lead needs. When off, the row registers nothing, keeps no lock and registers no tool.
- `announceToAgent` (default `false`): add the `plugin:agents` announcement of the tool surface to agent system prompts. Volatile, so an edit binds the next prompt; left off, a prompt is untouched and an agent learns the tools from its own tool list alone.
- The ledger directory is `$DSH_HOME/dsh-agents`, holding the squad ledger and the harness ledger, resolved the way every plugin in this family resolves its own storage.
- The `announceToAgent` switch is on this plugin's settings card on the settings page, which writes the running config: toggling it applies without a restart. `enabled` is not on that card but on the bundle's profile row, so turning the plugin off means editing that row and reloading it; the card carries one read-only line saying so, together with what the master switch stops.

## Wire API

```text
GET  /dsh-agents/api/state
POST /dsh-agents/api/team
POST /dsh-agents/api/team/delete
POST /dsh-agents/api/member
POST /dsh-agents/api/member/delete
POST /dsh-agents/api/run
POST /dsh-agents/api/squad/run
POST /dsh-agents/api/squad/design
POST /dsh-agents/api/describe
POST /dsh-agents/api/harness
POST /dsh-agents/api/harness/delete
POST /dsh-agents/api/harness/probe
POST /dsh-agents/api/harness/run
GET  /dsh-agents/api/harness/live
POST /dsh-agents/api/harness/message
POST /dsh-agents/api/harness/cancel
POST /dsh-agents/api/harness/permission
POST /dsh-agents/api/harness/close
```

- The browser half drops the leading slash, exactly like the task board's prefix, and refreshes by polling `state` while the page is mounted.
- `state` also carries the workspaces and agent presets this Host offers (each omitted when it offers none), which is what turns the squad form's workspace and Lead-preset fields into pickers instead of typed ids. It also carries `harnesses`, `harnessAdapters` and optional `sshHosts`: the harness fields are omitted when no harness host service is mounted, and a corrupt harness ledger omits `harnesses` instead of failing the read.
- `harness` takes `{ harness: HarnessProfileDraft }` and answers `{ harness: HarnessProfile }`; `harness/delete` takes `{ harnessId, confirm: true }` and answers `{ ok: true }`; `harness/probe` takes `{ harnessId }` and answers `{ version }` after a version probe; `harness/run` takes `{ harnessId, firstMessage, parentSessionId? }` and answers `{ id, session? }`. All routes keep the loopback and same-origin fence; the mutating routes are POST-only JSON under the 64 KiB body cap.
- `describe` drafts one squad description with this deployment's own model route (the catalog default, else its first route) and answers only the text: a Host with no model service or no route refuses with a stable code, and the form falls back to a typed template rather than storing an empty description.
- Failures are JSON with a stable code and one bounded sentence; no stack trace, no ledger content and no session text crosses the wire.

## Storage

- One JSON ledger at `$DSH_HOME/dsh-agents/ledger.json`, written by an fsynced temporary file plus rename, owned by one pid through `ledger.json.lock`.
- An unreadable, corrupt or foreign-generation ledger is reported and left byte-identical: this plugin never resets, quarantines or overwrites a user's definitions.
- One harness ledger at `$DSH_HOME/dsh-agents/harnesses.json`, schema version 1, written the same way under `harnesses.json.lock`; a missing harness ledger is created empty on first open, and an unreadable or corrupt one answers `ledger-corrupt` and is left byte-identical.
- A clean plugin unload cancels every tracked harness run and cancels or closes every live harness session; after an unclean host crash a detached local or remote CLI process may still be running while the recorded run is reconciled to `failed` on the next open.

## Security model

- The route fence refuses a cross-site marker outright. A request is then admitted when the Host connection accepts it, or, without such an admission, when it carries the browser same-origin signal on a loopback socket.
- Ids and timestamps are minted by the Host; a draft that carries an unknown field is refused rather than merged, so a caller cannot stamp its own row.
- `@` wake-up reuses the two write routes `/run` and `harness/run`: they share the loopback and same-origin fence and the 64 KiB body cap with every other route, and `parentSessionId` is stored only as a bounded opaque filter key used to show the live session in that DSH session's activity panel.
- A member brief is user-authored text: for a DSH member it reaches that member's own run session through the system prompt; for a harness member it opens the task text handed to the CLI; in a whole-squad run it also reaches the Lead session through the `team:squad` roster context, which is where the Lead's spawn prompt takes it from. No other session sees it.
- Harness CLIs run with the profile's permission mode. `auto` (the default) answers CLI permission requests automatically and preserves the previous unattended full-permission behaviour: ACP prefers the one-off `allow_once` option, then `allow_always`, and parks a chooser (several options of one allow kind) for a human instead of guessing; Claude launches with `--dangerously-skip-permissions`, and Codex launches with `approvalPolicy: 'never'` and `sandbox: 'danger-full-access'`. `manual` parks permission requests on the session (`status: waiting-permission`) and surfaces them in the local loopback/same-origin UI: ACP offers the options as sent, Claude `can_use_tool` offers allow/deny, and Codex command and file-change approvals offer `accept`, `acceptForSession`, `decline` and `cancel`; Claude manual launches with `--permission-prompt-tool=stdio --permission-mode default` and Codex manual uses `approvalPolicy: 'on-request'` and `sandbox: 'workspace-write'`. A one-shot fallback that cannot ask for permissions refuses a `manual` profile before a process starts (Claude Code, Codex and Antigravity).
- A harness profile's `command`, `args`, `env` and `cwd` are user-authored configuration executed with the host user's privileges (or the SSH account's for `ssh` transport). This plugin has no credential store of its own — each CLI uses its own login — but `env` entries, including any API key a user places there, are stored in plaintext in the owner-only harness ledger (0600) and returned to the trusted agents panel; for a persistent SSH session they are also written into the remote 0700 session directory's `session.sh`, which is deleted after close or start failure. The legacy SSH runner creates the remote run directory with umask 077 (0700 directory; files written by the launcher are 0600 under the same umask) and deletes it after a confirmed settlement.
- Prompts travel to the CLI over stdio (or through stdin or argv in the one-shot fallback) and are sent to that vendor's model; a harness tool accepts no model or preset selection from the model.

## Known limitations

- A workspace pin is optional: an unpinned team runs in the Host's default session directory, and a pin is never ignored — `workspace-unavailable` when this deployment serves no workspace registry to validate it against, and `workspace-unknown` when that registry does not list the pinned id.
- A pinned preset must be served by the host registry; an unknown or broken preset fails closed before any session exists.
- A preset that registers a `complete` system-prompt section owns the prompt alone, and the member brief is dropped; see [docs/member-prompt.md](docs/member-prompt.md) for that exception and the fallback design.
- The reasoning effort is sent only together with the model pin it belongs to, so a member that pins an effort without a model runs at the session default.
- Run history keeps the newest 200 records; older records are dropped with the definitions they referred to.
- A run started by a tool consumes the same API quota as one started from the page, and a squad run can start with no browser window open.
- The squad-run tool carries a goal but no first message, so a Lead that must begin from a user instruction is launched from the page; `squads_run_member` does take `firstMessage`.
- An agent that creates and runs definitions is spending quota on its own initiative: the tools are model-driven, and each run is a real session.
- `squads_create` with `members` is not one atomic write: every argument is validated first, then the call creates the squad and adds the members one at a time, so a squad holding only some of its members — the intermediate state — can appear only when a ledger write itself fails, a disk error for example. Calling `squad_member_add` again completes the squad.
- A member's declared permission binds a member run only. A teammate inherits its parent session's permission at the moment it is started, so a squad whose members need more than the Lead holds cannot get it from the definition.
- `agents_delegate` starts DSH members on the deployment's `spawn` subagent provider; a deployment that omitted or renamed it fails with `session-create-failed` before any child starts.
- A harness target started through `agents_delegate` remains an external one-shot run: it cannot be messaged, assigned a Team task or listed by `list_agents`, and its completion arrives as a subagent notice.
- The general Team roster carries a bounded 160-character summary per brief; the full brief is read only when `agents_delegate` starts that member.
- The general Team roster appears only for a live root session with Team mode enabled; a teammate and a session with Team mode off receive no general roster.
- The live team view needs the deployment to publish `subagentCatalog` for the Lead session; a deployment that publishes none states the roster as unavailable, and the run history still works.
- Live harness progress renders in the tool card, the dsh-agents Session panel activity and the agents panel, not in DSH's own built-in external-subagent list: that host section's external provider seam still only carries the final result and shows external leaves as static rows.
- ACP for Claude Code and Codex requires third-party adapters, so the official binaries use their native streaming protocols instead (native protocols where the vendor provides them, ACP for agents that speak it); Kimi Code and Antigravity speak ACP.
- Codex server requests other than command and file-change approvals are refused with `-32601`, and ACP update variants other than message and thought chunks and tool calls are ignored. Follow-up turns are not recorded as new ledger runs, and there is no protocol session resume after process exit.
- A legacy one-shot fallback run is one-shot: it accepts text prompts only, takes no follow-up or steer messages and streams no progress; the result arrives when the CLI exits. It keeps the last 16 MiB of stdout, 256 KiB of stderr and 4 KiB of failure diagnostics, while a persistent session keeps the bounded transcript.
- Every harness profile needs its adapter sub-plugin installed and its CLI binary installed and logged in; this package bundles no CLI and has no credential store of its own.
- The `ssh` transport requires `dsh-ssh` mounted and the profile's host alias configured there; persistent SSH sessions require a `dsh-ssh` build with `openChannel`, and without it ssh profiles fall back to the one-shot runner. Remote `cwd` is relative to the remote `$HOME`, or an absolute remote path for a persistent session.
- A harness member cannot pin a DSH preset, permission, model or reasoning effort; it carries only its name, harness and brief.
- A harness member run's cwd falls back to the host process cwd when the squad pins no workspace.
- The harness ledger is separate from the squad ledger: a corrupt harness ledger omits the harness state from the page instead of failing the squad page.
- An enabled harness profile whose adapter sub-plugin is not mounted registers no subagent provider and no model tool.
- A harness Lead runs outside DSH: it gets no native Team mode, task board or DSH subagent tools and cannot invoke the roster members; the roster and goal are prompt context only, and it completes the goal with its own CLI tools.
- Waking a harness profile directly requires an adapter that declares a persistent streaming protocol; a one-shot fallback adapter answers `harness-adapter-unavailable`. A direct wake writes no squad ledger run and only produces a live session, visible in the frame-wide live panel and the current DSH session's activity panel.
- The frame-wide live panel is client-memory state: a page reload does not reopen it, though the session stays in the current DSH session's activity panel while live; a harness member woken by `runId` on the one-shot fallback has no live session and the panel points to Agents run history instead.
- `@` wake-up refuses attachments; an inline (non-leading) `@` pick inserts plain mention text. Claiming a typed `@name` plus space relies on cached local state, and restoring a persisted chip relies on the same name still resolving.
- Harness members and a harness Lead only bind configured harness profiles; command, env, permissions and transport live on the Harness tab, a member's harness binding is mutually exclusive with its DSH pins, and a Lead's `leadHarness` is mutually exclusive with `leadPreset`.

## Tests

```sh
pnpm --filter ./packages/dsh-agents test
pnpm --filter ./packages/dsh-agents typecheck
```

## Run squads and Harnesses directly from the model selector

The model selector root menu (shared by the Hero and in-session composer) adds a "Squads & Harnesses" entry with a searchable list of whole squads, squad members, and enabled Harness profiles. On sessions without a selected catalog model the official selector opens its model list directly; for mirror sessions the model trigger instead shows the live Harness label and clicking that label opens the Harness switcher popover directly.

- DSH squads and DSH members selected from the menu bind to the current session in AgentTargetStore and stay on the current composer (model trigger label shows the target name via conversation.input.model.label; choosing a catalog model clears the binding). On first prompt send, preset, permission, model and reasoning pins and member brief / squad Team ledgers apply on that same session id, then the original remote.session.prompt runs natively with an auto-generated title.
- Harness profiles and harness-bound members or Leads also bind locally on pick and stay on the home input box. When the first prompt is sent, the native mirror attaches to that same live Session (localId = sessionId, no page jump) and runs the CLI turn with agent/assistant-stream frames and append-only native events; composer prompts/cancels for mirror ids route via /native-mirror/*, native bubbles show clean typed text while brief prefixes go only to the harness, and reasoning/markdown stream live into native assistant bubbles with native tool cards and stop button.
- Mirror sessions show profileName · modelLabel · effort on the model trigger and refresh it through invalidateMirrorStatus after every live configure or switch. Clicking the mirror trigger label opens a popover hosting AgentModelMenuPane: live model, reasoning effort and session mode selects for the current Harness session (applied only while idle, with backend error reasons surfaced directly) and the Harness/squad/member target list for in-place Profile switches on the same session id. Non-mirror pending targets still show the target name on the trigger and open the root menu.
- Mirror prompts accept text only; image or file attachments are refused with a composer notice, and cancelling a running mirror retires any still-queued prompt echoes so no ghost bubbles remain. Harness error entries close the turn with a native error `turn/end` reason rendered natively as a chat `turn-error` entry (with `api-session/error` also recorded on session state) instead of model assistant text. If prompt delivery of a launch `firstMessage` fails, the newly opened mirror is discarded from the sidebar and mirror registry. Oversized queued background prompts are dropped once and surfaced as native error turns with dropped echoes retired, and persistent harness session reopen failures pause queued delivery after three consecutive attempts until the next explicit prompt instead of retrying on every sweep, while polled mirror status keeps client running state and the stop button aligned after reload. When the backend CLI session is no longer alive after a host restart, opening the switcher or applying a live setting reopens one deduplicated backend session automatically before reading options or applying pins.
- `@` mentions of a harness or harness-bound member also open this native session directly; the `shell.overlay` wake panel is removed.
