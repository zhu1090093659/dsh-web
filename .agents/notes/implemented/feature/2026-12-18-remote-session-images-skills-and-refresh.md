# Agent Note: Remote session images, host skills, and live sidebar refresh

Status: implemented

## Problem

Remote sessions aggregated from an SSH host showed subagent and side child sessions as untitled sidebar rows because the remote index probe listed every session on disk. The remote composer could not attach pasted images, and its `/` menu only offered local commands instead of the remote host's skills. The sidebar also synced only on first load and after a completed remote turn, so a session started during a long turn or left behind by a lost stream never appeared until a manual refresh.

## Decision

The remote index probe skips sessions whose durable origin is `subagent` or `side`, detected from the header and the projection cache's `subagent.identity`, while keeping ordinary blank or untitled sessions.

`GET /api/dsh-ssh/projects/skills` probes the remote host over the existing SSH pool and scans the project root's `.dsh/skills` and `.agents/skills` before `$DSH_HOME/skills` (skipping `.system`) and `$DSH_AGENTS_HOME/skills`; frontmatter `name`, `description`, `user-invocable`, and `disable-model-invocation` feed the composer's `/` menu alongside built-in commands, and selecting a skill inserts `/name `.

`POST /api/dsh-ssh/projects/prompt-image` accepts a bounded raster body (PNG, JPEG, WebP, GIF; 15 MB per image) and stages it in manager memory under a short receipt id; entries older than 10 minutes are evicted on each staging or lookup and pending storage is capped at 24 images and 60 MB. The composer converts pasted clipboard images into draft thumbnails and uploads them before sending; the WebSocket `send` frame carries up to six receipt ids (30 MB total), and empty text is allowed when images exist. When the owning DSH host is unavailable, image turns fall back to `dsh --profile headless` with a generated temporary plugin patch whose `agent/pre-step` handler admits the staged images through `ctx.attachments.admitPromptContent` and appends the admitted blocks to the user message, stripping the zero-width prompt sentinel for image-only prompts. Normal and image turns prefer the owning-host bridge described in [Remote host turn bridge and composer queue/steer](2026-12-18-remote-host-turn-bridge-and-composer-queue.md) and fall back to `--profile headless` when no host is running.

The client force-syncs a device as soon as a streaming turn reports a newly assigned remote session id, refreshes enabled devices every 60 seconds while the document is visible, and refreshes on the visibility change back to visible.

## Alternatives considered

Relying on the existing turn-completion sync and manual refresh would still hide sessions created outside the turn that reports completion, or whose stream ended before `turn_done`.

Registering remote-created headless sessions in the remote workspace registry is not reachable from the SSH client and the registry only bootstraps on first initialization; the probe's cwd-matched ungrouped fallback already places those sessions under the matching project.

Passing images through remote prompt text (for example as file paths or mentions) would bypass attachment admission and never reach the model as image content, so the pre-step attachment plugin is required.

Filtering unnamed sessions by empty title would hide legitimate untitled user sessions; the durable session origin identifies subagent and side children precisely.

## Consequences

Subagent and side children never become remote sidebar rows, while ordinary untitled sessions stay visible. Pending prompt images live only in bounded manager memory and are consumed when an image turn starts; the new routes inherit the plugin's connection admission.

Remote image turns require the remote host to ship the headless profile and attachment service already covered by the supported host cohort. Sidebar polling costs one fingerprint-checked probe per enabled device per minute while visible.

Unit suites cover probe filtering, the skill probe, image staging, the launcher and plugin, routes, and the composer and controller refresh behavior. A scratch-host GUI run verified the remote skills menu and pasted image preview on a real DSH web instance.
