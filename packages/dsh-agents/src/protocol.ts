
/** Host routes are root-absolute; the browser drops the leading slash for sub-path deployments. */
export const DSH_AGENTS_API_PREFIX = '/dsh-agents/api'

export const DSH_AGENTS_SCHEMA_VERSION = 1 as const

export const AGENTS_PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access'] as const

export type AgentsPermission = (typeof AGENTS_PERMISSIONS)[number]

export const NAME_MAX_LENGTH = 120

export const DESCRIPTION_MAX_LENGTH = 2_000

export const BRIEF_MAX_LENGTH = 4_000

export const PIN_MAX_LENGTH = 200

/** Pet ids come from the optional Pet plugin catalog; they are appearance references, never executable values. */
export const PET_ID_MAX_LENGTH = 80

export const ID_MAX_LENGTH = 128

export const FIRST_MESSAGE_MAX_LENGTH = 32_000

export const SQUAD_GOAL_MAX_LENGTH = 4_000

/** The guided opening prompt is Host-to-Host UI copy, bounded like a first chat message. */
export const SQUAD_DESIGN_PROMPT_MAX_LENGTH = 12_000

export const DESCRIBE_INTENT_MAX_LENGTH = 1_000

export const HARNESS_ID_MAX_LENGTH = 48

export const HARNESS_NAME_MAX_LENGTH = 120

export const HARNESS_ADAPTER_MAX_LENGTH = 64

export const HARNESS_COMMAND_MAX_LENGTH = 512

export const HARNESS_MODEL_MAX_LENGTH = 200

export const HARNESS_ARG_MAX_LENGTH = 2_000

export const HARNESS_ARGS_MAX = 64

export const HARNESS_ENV_MAX = 64

export const HARNESS_ENV_VALUE_MAX_LENGTH = 4_000

export const HARNESS_CWD_MAX_LENGTH = 1_024
export const HARNESS_SETTINGS_MAX_BYTES = 32_768
export const HARNESS_OPTIONS_MAX_ITEMS = 200

export const HARNESS_TIMEOUT_MIN_MS = 1_000

export const HARNESS_TIMEOUT_MAX_MS = 86_400_000

export const HARNESS_PROMPT_MAX_LENGTH = 32_000

export const HARNESS_TRANSPORTS = ['local', 'ssh'] as const

export type HarnessTransport = (typeof HARNESS_TRANSPORTS)[number]

export const HARNESS_PERMISSION_MODES = ['auto', 'manual'] as const

export type HarnessPermissionMode = (typeof HARNESS_PERMISSION_MODES)[number]

export const HARNESS_PROTOCOL_KINDS = ['acp', 'claude-stream-json', 'codex-app-server'] as const

export type HarnessProtocolKind = (typeof HARNESS_PROTOCOL_KINDS)[number]

export const HARNESS_SESSION_FILTER_MAX_LENGTH = 256

/** Profile ids become model-facing tool names, so they stay a lowercase slug. */
export function isHarnessId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(value)
}

/** Never let a profile shadow a built-in delegation or control tool. */
export const RESERVED_HARNESS_TOOL_NAMES = [
  'subagent',
  'subagent_fork',
  'list_subagent_models',
  'send_message',
  'wait_agent',
  'interrupt_agent',
] as const

export function derivedHarnessToolName(id: string): string {
  return 'subagent_' + id.replace(/-/g, '_')
}

export function isReservedHarnessToolName(name: string): boolean {
  return (RESERVED_HARNESS_TOOL_NAMES as readonly string[]).includes(name)
}

/** Stable machine codes; human text is not a contract and never includes a stack. */
export const AGENTS_ERROR_CODES = [
  'invalid-request',
  'body-too-large',
  'json-required',
  'method-not-allowed',
  'forbidden',
  'team-not-found',
  'member-not-found',
  'preset-registry-unavailable',
  'preset-unknown',
  'preset-unavailable',
  'workspace-unavailable',
  'workspace-unknown',
  'model-pin-invalid',
  'session-create-failed',
  'session-rename-failed',
  'session-pin-failed',
  'session-prompt-failed',
  'permission-dispatcher-unavailable',
  'ledger-corrupt',
  'ledger-owned',
  'ledger-write-failed',
  'describe-unavailable',
  'describe-failed',
  'harness-not-found',
  'harness-disabled',
  'harness-adapter-unavailable',
  'harness-probe-failed',
  'harness-start-failed',
  'harness-ssh-unavailable',
  'harness-ssh-host-unknown',
  'harness-session-not-found',
  'harness-session-busy',
  'harness-session-closed',
  'harness-session-limit',
  'harness-permission-unknown',
  'ask-stale',
  'ask-version-mismatch',
  'ask-already-answered',
  'ask-not-pending',
  'ask-invalid-answer',
  'ask-unavailable',
  'formation-unavailable',
  'formation-not-found',
  'formation-paused',
  'formation-gate',
  'objective-outside-workspace',
  'internal-error',
] as const

export type AgentsErrorCode = (typeof AGENTS_ERROR_CODES)[number]

export interface MemberDefinition {
  id: string
  teamId: string
  name: string
  preset?: string
  /** A harness profile makes this member an external CLI agent instead of a DSH session. */
  harness?: string
  permission?: 'read-only' | 'workspace-write' | 'danger-full-access'
  model?: string
  reasoningEffort?: string
  brief?: string
  /** Optional Pet plugin appearance used by the squad roster and member detail. */
  petId?: string
  createdAt: number
  updatedAt: number
}

export interface HarnessProfile {
  id: string
  name: string
  adapter: string
  description?: string
  enabled: boolean
  command?: string
  model?: string
  reasoningEffort?: string
  /** Vendor CLI profile layer, such as Codex --profile (~/.codex/<name>.config.toml). */
  cliProfile?: string
  /** --settings file path for CLIs that support it (Claude Code, Antigravity root). */
  settingsPath?: string
  /** Inline --settings JSON object; takes precedence over settingsPath. */
  settings?: Record<string, unknown>
  /** Antigravity --app-data-dir isolating login, settings and state directories. */
  appDataDir?: string
  /** CLI sub-agent or agent preset (--agent) for CLIs that support it. */
  agent?: string
  /** Initial ACP session mode (category "mode"), such as default, accept-edits or plan. */
  sessionMode?: string
  /** Explicit ACP authenticate methodId; omitted means automatic selection. */
  authMethod?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  transport: HarnessTransport
  sshHost?: string
  timeoutMs?: number
  /** How permission requests from the CLI are answered: auto allows them, manual asks in the UI. Absent means auto. */
  permissions?: HarnessPermissionMode
  createdAt: number
  updatedAt: number
}

export type HarnessProfileDraft = Omit<HarnessProfile, 'id' | 'createdAt' | 'updatedAt' | 'enabled' | 'transport'> & { id?: string; enabled?: boolean; transport?: HarnessTransport }

export interface HarnessOptionItem {
  value: string
  label: string
  description?: string
  /** Reasoning levels declared for this model; absence means unknown, [] means none. */
  efforts?: readonly string[]
}

/** One bounded snapshot of choices offered by a profile, probe or live session. */
export interface HarnessOptionSet {
  models: HarnessOptionItem[]
  efforts: string[]
  modes: HarnessOptionItem[]
  agents: HarnessOptionItem[]
  authMethods: HarnessOptionItem[]
  cliProfiles: HarnessOptionItem[]
  currentModel?: string
  currentEffort?: string
  currentMode?: string
  /** Magpie gateway models offered separately from native CLI models so routes never mix silently. */
  magpieModels?: HarnessOptionItem[]
  magpieBaseUrl?: string
  commands?: string[]
  settingsFiles?: HarnessOptionItem[]
  appDataDirs?: HarnessOptionItem[]
  warnings?: string[]
}

export interface HarnessRuntimePatch {
  model?: string
  reasoningEffort?: string
  sessionMode?: string
}

/** Serializable adapter facts the agents panel renders without loading the harness plugin. */
export interface HarnessAdapterInfo {
  id: string
  label: string
  description: string
  defaultCommand: string
  defaultArgs: readonly string[]
  docsUrl?: string
  /** Present when the adapter can drive its CLI through a persistent streaming protocol. */
  protocol?: HarnessProtocolKind
}

/** One registered adapter's local CLI availability, discovered without saving a profile. */
export interface HarnessDiscoveryResult {
  adapter: string
  label: string
  command: string
  available: boolean
  version?: string
  error?: string
}

export type HarnessSessionStatus = 'starting' | 'idle' | 'running' | 'waiting-permission' | 'closed' | 'failed'

export type HarnessEntryKind = 'user' | 'assistant' | 'thought' | 'tool' | 'status' | 'error'

export type HarnessToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'unknown'

export interface HarnessToolView {
  id: string
  title: string
  kind?: string
  status: HarnessToolStatus
  summary?: string
  content?: string
}

export interface HarnessTranscriptEntry {
  seq: number
  kind: HarnessEntryKind
  text: string
  tool?: HarnessToolView
  createdAt: number
}

export type HarnessPermissionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'

export interface HarnessPermissionOption {
  optionId: string
  name: string
  kind: HarnessPermissionKind
}

export interface HarnessPermissionView {
  requestId: string
  title: string
  summary?: string
  options: readonly HarnessPermissionOption[]
}

/** One live or recently closed CLI harness session as the native UI and the agents panel read it. */
export interface HarnessLiveSessionView {
  id: string
  profileId: string
  profileName: string
  adapter: string
  transport: HarnessTransport
  cwd: string
  status: HarnessSessionStatus
  permissions: HarnessPermissionMode
  protocol?: HarnessProtocolKind
  model?: string
  reasoningEffort?: string
  sessionMode?: string
  options?: HarnessOptionSet
  parentSessionId?: string
  callId?: string
  runId?: string
  activationName?: string
  nativeSessionId?: string
  createdAt: number
  updatedAt: number
  transcript: readonly HarnessTranscriptEntry[]
  nextSeq: number
  activeTurn?: { id: number; startedAt: number }
  permission?: HarnessPermissionView
  canFollowUp: boolean
  lastError?: string
}

export interface HarnessLiveQuery {
  id?: string
  callId?: string
  parentSessionId?: string
  runId?: string
  profileId?: string
}

export interface HarnessMessageBody {
  id: string
  text: string
}

export interface HarnessSessionActionBody {
  id: string
}

export interface HarnessPermissionBody {
  id: string
  requestId: string
  optionId: string
}

export interface TeamDefinition {
  id: string
  name: string
  description?: string
  workspaceId?: string
  /** Absence leaves Lead composition to the deployment or deployment preset. */
  leadPreset?: string
  /** A harness profile makes the squad Lead an external CLI agent instead of a DSH session. */
  leadHarness?: string
  /** Optional Pet plugin appearance for the Lead; members carry their own petId. */
  leadPetId?: string
  order?: number
  createdAt: number
  updatedAt: number
  members: MemberDefinition[]
}

export type RunKind = 'member' | 'squad'

export interface RunRecord {
  id: string
  teamId: string
  memberId?: string
  /** Absent on a harness run, which owns a CLI process instead of a DSH session. */
  sessionId?: string
  /** Harness profile id of a harness run (member or squad Lead). */
  harness?: string
  createdAt: number
  status: 'running' | 'settled' | 'failed'
  failure?: string
  /** Records without kind predate squad runs and are member runs. */
  kind?: RunKind
  goal?: string
}

export type MemberDraft = Omit<MemberDefinition, 'id' | 'teamId' | 'createdAt' | 'updatedAt'> & { id?: string }

export type TeamDraft = Omit<TeamDefinition, 'id' | 'createdAt' | 'updatedAt' | 'members'> & { id?: string }

export interface AgentsModelOption {
  provider: string
  model: string
  label?: string
  /** Absence means no reasoning metadata; an empty list means the model declares no level. */
  efforts?: readonly string[]
}

export interface AgentsWorkspaceOption {
  id: string
  title: string
  path?: string
}

export interface AgentsStateView {
  teams: TeamDefinition[]
  runs: RunRecord[]
  host: { ownerPid: number }
  /** Omitted when the Host has no usable preset registry; never publish an empty list. */
  presets?: readonly string[]
  /** Omitted when no workspace registry is usable; the form then accepts a typed id. */
  workspaces?: readonly AgentsWorkspaceOption[]
  /** Omitted when no model catalog is usable; the form then renders no model picker. */
  models?: readonly AgentsModelOption[]
  /** Omitted with models and when no offered model declares a level. */
  efforts?: readonly string[]
  /** Omitted when the harness ledger is unusable; otherwise the configured profiles. */
  harnesses?: readonly HarnessProfile[]
  /** Omitted when no harness adapter package is mounted. */
  harnessAdapters?: readonly HarnessAdapterInfo[]
  /** dsh-ssh host aliases offered for remote harness profiles; omitted when dsh-ssh is absent. */
  sshHosts?: readonly string[]
}

export interface TeamRequestBody {
  team: TeamDraft
}

export interface TeamDeleteRequestBody {
  teamId: string
}

export interface MemberRequestBody {
  teamId: string
  member: MemberDraft
}

export interface MemberDeleteRequestBody {
  teamId: string
  memberId: string
}

export interface RunRequestBody {
  teamId: string
  memberId: string
  firstMessage?: string
  /** DSH session that initiated the wake, so a harness session shows in its activity panel. */
  parentSessionId?: string
  /** Fallback project directory when the squad pins no workspace; in-process launches only. */
  cwd?: string
  /** Leave session title to the official title generator instead of pinning "squad / member". */
  autoTitle?: boolean
}

/** The goal travels through team:squad, never through the reserved first user message. */
export interface SquadRunRequestBody {
  teamId: string
  goal?: string
  firstMessage?: string
  cwd?: string
  autoTitle?: boolean
}

export type NativeLaunchTarget =
  | { kind: 'squad'; teamId: string }
  | { kind: 'member'; teamId: string; memberId: string }
  | { kind: 'harness'; harnessId: string }

export interface NativeLaunchRequestBody {
  target: NativeLaunchTarget
  cwd?: string
  firstMessage?: string
  sessionId?: string
  requestId?: string
}

export interface NativeLaunchResponseBody {
  sessionId: string
  mirror: boolean
}

export interface NativeMirrorPromptBody {
  localSessionId: string
  text: string
  requestId?: string
  mode?: 'queue' | 'steer'
}

export interface NativeMirrorCancelBody {
  localSessionId: string
}

export interface NativeMirrorPermissionBody {
  localSessionId: string
  requestId: string
  optionId: string
}

export interface NativeMirrorConfigureBody {
  localSessionId: string
  model?: string
  reasoningEffort?: string
  sessionMode?: string
}

export interface NativeMirrorSwitchBody {
  localSessionId: string
  target: NativeLaunchTarget
  model?: string
  reasoningEffort?: string
}

export interface NativeMirrorStatusBody {
  localSessionId: string
  refresh?: boolean
}

export interface NativeMirrorStatusView {
  localSessionId: string
  title: string
  profileName: string
  profileId?: string
  status: HarnessSessionStatus
  running: boolean
  model?: string
  reasoningEffort?: string
  sessionMode?: string
  options?: HarnessOptionSet
  permission?: HarnessPermissionView
  lastError?: string
  droppedRequestIds?: readonly string[]
}

/** Bound name and intent so a caller cannot turn the model call into a data pump. */
export interface SquadDesignRequestBody {
  prompt: string
  title?: string
}

export interface SquadDesignResponseBody {
  sessionId: string
}

export interface DescribeRequestBody {
  name: string
  intent?: string
}

export interface DescribeResponseBody {
  description: string
}

export interface HarnessRequestBody {
  harness: HarnessProfileDraft
}

export interface HarnessDeleteRequestBody {
  harnessId: string
  confirm: true
}

export interface HarnessProbeRequestBody {
  harnessId: string
}

export interface HarnessProbeResponseBody {
  version: string
}

export interface HarnessDiscoverResponseBody {
  candidates: HarnessDiscoveryResult[]
}

export interface HarnessOptionsRequestBody {
  harness: HarnessProfileDraft
  /** Probe a specific model's reasoning levels without persisting anything. */
  model?: string
  refresh?: boolean
}

export interface HarnessConfigureRequestBody {
  id: string
  model?: string
  reasoningEffort?: string
  sessionMode?: string
}

export interface HarnessRunRequestBody {
  harnessId: string
  firstMessage: string
  parentSessionId?: string
}

export interface HarnessRunResponseBody {
  id: string
  session?: HarnessLiveSessionView
}

export interface AgentsErrorBody {
  ok: false
  code: AgentsErrorCode
  error: string
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key))
}

export function isAgentsPermission(value: unknown): value is AgentsPermission {
  return typeof value === 'string' && (AGENTS_PERMISSIONS as readonly string[]).includes(value)
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max
}

/** Trim text and collapse blank to absent; null marks an invalid value for the caller. */
function optionalText(value: unknown, max: number): string | undefined | null {
  if (value === undefined) return undefined
  if (!boundedString(value, max)) return null
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function definitionId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' && value.trim().length <= ID_MAX_LENGTH ? value.trim() : undefined
}

export type Gate<T> = { value: T } | { reason: string }

/** Name unexpected fields so a renamed or added client field is diagnosable. */
function unknownFieldReason(value: Record<string, unknown>, allowed: readonly string[], subject: string): string | undefined {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key))
  if (unknown.length === 0) return undefined
  const names = unknown.slice(0, 3).map(key => key.length > 24 ? key.slice(0, 24) + '...' : key)
  return 'the ' + subject + ' carries a field this Host does not accept: ' + names.join(', ')
}

/** Name the field and measured length when refusing invalid text. */
function textField(value: unknown, field: string, max: number): Gate<string | undefined> {
  if (value === undefined) return { value: undefined }
  if (typeof value !== 'string') return { reason: 'the ' + field + ' must be text' }
  if (value.length > max) return { reason: 'the ' + field + ' is ' + value.length + ' characters and the cap is ' + max }
  const trimmed = value.trim()
  return { value: trimmed === '' ? undefined : trimmed }
}

const MEMBER_DRAFT_FIELDS = ['id', 'name', 'preset', 'harness', 'permission', 'model', 'reasoningEffort', 'brief', 'petId'] as const

const PET_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

const HARNESS_DRAFT_FIELDS = ['id', 'name', 'adapter', 'description', 'enabled', 'command', 'model', 'reasoningEffort', 'cliProfile', 'settingsPath', 'settings', 'appDataDir', 'agent', 'sessionMode', 'authMethod', 'args', 'env', 'cwd', 'transport', 'sshHost', 'timeoutMs', 'permissions'] as const

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

const TEAM_DRAFT_FIELDS = ['id', 'name', 'description', 'workspaceId', 'leadPreset', 'leadHarness', 'leadPetId', 'order'] as const

/** Refuse unknown fields so callers cannot smuggle ids or timestamps into a definition. */
export function gateMemberDraft(value: unknown): Gate<MemberDraft> {
  const draft = record(value)
  if (draft === undefined) return { reason: 'the member draft must be an object' }
  const unknown = unknownFieldReason(draft, MEMBER_DRAFT_FIELDS, 'member draft')
  if (unknown !== undefined) return { reason: unknown }
  if (typeof draft.name !== 'string') return { reason: 'the name must be text' }
  const name = draft.name.trim()
  if (name === '') return { reason: 'the name must not be blank' }
  if (name.length > NAME_MAX_LENGTH) return { reason: 'the name is ' + name.length + ' characters and the cap is ' + NAME_MAX_LENGTH }
  const id = draft.id === undefined ? undefined : definitionId(draft.id)
  if (draft.id !== undefined && id === undefined) return { reason: 'the member id must be a non-empty id of at most ' + ID_MAX_LENGTH + ' characters' }
  if (draft.permission !== undefined && !isAgentsPermission(draft.permission)) {
    return { reason: 'the permission must be one of ' + AGENTS_PERMISSIONS.join(', ') }
  }
  const preset = textField(draft.preset, 'preset', PIN_MAX_LENGTH)
  if ('reason' in preset) return preset
  const model = textField(draft.model, 'model', PIN_MAX_LENGTH)
  if ('reason' in model) return model
  const reasoningEffort = textField(draft.reasoningEffort, 'reasoning effort', PIN_MAX_LENGTH)
  if ('reason' in reasoningEffort) return reasoningEffort
  const brief = textField(draft.brief, 'brief', BRIEF_MAX_LENGTH)
  if ('reason' in brief) return brief
  const petId = textField(draft.petId, 'pet id', PET_ID_MAX_LENGTH)
  if ('reason' in petId) return petId
  if (petId.value !== undefined && !PET_ID_PATTERN.test(petId.value)) return { reason: 'the pet id must be a lowercase catalog id' }
  const harness = textField(draft.harness, 'harness', HARNESS_ID_MAX_LENGTH)
  if ('reason' in harness) return harness
  if (harness.value !== undefined && !isHarnessId(harness.value)) {
    return { reason: 'the harness must be a lowercase profile id of at most ' + HARNESS_ID_MAX_LENGTH + ' characters' }
  }
  if (harness.value !== undefined && (preset.value !== undefined || draft.permission !== undefined)) {
    return { reason: 'a harness member binds no DSH preset or permission; model and reasoning effort override the harness defaults' }
  }
  return {
    value: {
      ...(id === undefined ? {} : { id }),
      name,
      ...(preset.value === undefined ? {} : { preset: preset.value }),
      ...(harness.value === undefined ? {} : { harness: harness.value }),
      ...(draft.permission === undefined ? {} : { permission: draft.permission }),
      ...(model.value === undefined ? {} : { model: model.value }),
      ...(reasoningEffort.value === undefined ? {} : { reasoningEffort: reasoningEffort.value }),
      ...(brief.value === undefined ? {} : { brief: brief.value }),
      ...(petId.value === undefined ? {} : { petId: petId.value }),
    },
  }
}

/** Validate the full harness configuration before any ledger write. */
export function gateHarnessDraft(value: unknown): Gate<HarnessProfileDraft> {
  const draft = record(value)
  if (draft === undefined) return { reason: 'the harness draft must be an object' }
  const unknown = unknownFieldReason(draft, HARNESS_DRAFT_FIELDS, 'harness draft')
  if (unknown !== undefined) return { reason: unknown }
  if (typeof draft.name !== 'string') return { reason: 'the name must be text' }
  const name = draft.name.trim()
  if (name === '') return { reason: 'the name must not be blank' }
  if (name.length > HARNESS_NAME_MAX_LENGTH) return { reason: 'the name is ' + name.length + ' characters and the cap is ' + HARNESS_NAME_MAX_LENGTH }
  if (name.includes('\u0000')) return { reason: 'the name must not contain a NUL byte' }
  let id: string | undefined
  if (draft.id !== undefined) {
    if (!isHarnessId(draft.id)) return { reason: 'the harness id must be a lowercase id of at most ' + HARNESS_ID_MAX_LENGTH + ' characters' }
    if (isReservedHarnessToolName(derivedHarnessToolName(draft.id))) return { reason: 'the harness id "' + draft.id + '" derives the reserved tool name "' + derivedHarnessToolName(draft.id) + '"' }
    id = draft.id
  }
  if (typeof draft.adapter !== 'string') return { reason: 'the adapter must be text' }
  const adapter = draft.adapter.trim()
  if (adapter === '') return { reason: 'the adapter must not be blank' }
  if (adapter.includes('\u0000')) return { reason: 'the adapter must not contain a NUL byte' }
  if (adapter.length > HARNESS_ADAPTER_MAX_LENGTH) return { reason: 'the adapter is ' + adapter.length + ' characters and the cap is ' + HARNESS_ADAPTER_MAX_LENGTH }
  if (draft.enabled !== undefined && typeof draft.enabled !== 'boolean') return { reason: 'the enabled flag must be a boolean' }
  const description = textField(draft.description, 'description', DESCRIPTION_MAX_LENGTH)
  if ('reason' in description) return description
  if (description.value !== undefined && description.value.includes('\u0000')) return { reason: 'the description must not contain a NUL byte' }
  const command = textField(draft.command, 'command', HARNESS_COMMAND_MAX_LENGTH)
  if ('reason' in command) return command
  if (command.value !== undefined && command.value.includes('\u0000')) return { reason: 'the command must not contain a NUL byte' }
  const model = textField(draft.model, 'model', HARNESS_MODEL_MAX_LENGTH)
  if ('reason' in model) return model
  if (model.value !== undefined && model.value.includes('\u0000')) return { reason: 'the model must not contain a NUL byte' }
  const reasoningEffort = textField(draft.reasoningEffort, 'reasoning effort', PIN_MAX_LENGTH)
  if ('reason' in reasoningEffort) return reasoningEffort
  const cliProfile = textField(draft.cliProfile, 'CLI profile', PIN_MAX_LENGTH)
  if ('reason' in cliProfile) return cliProfile
  if (cliProfile.value !== undefined && !isCodexCliProfileName(cliProfile.value)) return { reason: 'CLI profile must be 1-64 letters, digits, underscores or hyphens (no dots or path separators)' }
  const settingsPath = textField(draft.settingsPath, 'settings path', HARNESS_COMMAND_MAX_LENGTH)
  if ('reason' in settingsPath) return settingsPath
  const appDataDir = textField(draft.appDataDir, 'app data dir', HARNESS_COMMAND_MAX_LENGTH)
  if ('reason' in appDataDir) return appDataDir
  const agent = textField(draft.agent, 'agent', PIN_MAX_LENGTH)
  if ('reason' in agent) return agent
  const sessionMode = textField(draft.sessionMode, 'session mode', PIN_MAX_LENGTH)
  if ('reason' in sessionMode) return sessionMode
  const authMethod = textField(draft.authMethod, 'auth method', PIN_MAX_LENGTH)
  if ('reason' in authMethod) return authMethod
  for (const entry of [reasoningEffort, cliProfile, settingsPath, appDataDir, agent, sessionMode, authMethod]) {
    if (entry.value !== undefined && entry.value.includes('\u0000')) return { reason: 'harness profile text fields must not contain a NUL byte' }
  }
  let settings: Record<string, unknown> | undefined
  if (draft.settings !== undefined) {
    settings = record(draft.settings)
    if (settings === undefined) return { reason: 'the settings field must be a JSON object' }
    let serialized: string
    try { serialized = JSON.stringify(settings) } catch { return { reason: 'the settings field must be JSON-serializable' } }
    if (serialized === undefined || new TextEncoder().encode(serialized).byteLength > HARNESS_SETTINGS_MAX_BYTES) {
      return { reason: 'the settings object exceeds the ' + String(HARNESS_SETTINGS_MAX_BYTES) + ' byte cap' }
    }
    if (hasUnsafeSettingsKey(settings, 0)) return { reason: 'the settings object contains an unsafe __proto__ key or exceeds nesting depth 16' }
  }
  if (settings !== undefined && Object.keys(settings).length === 0) settings = undefined
  if (adapter === 'antigravity' && isAgyMagpieWrapperCommand(command.value) && ((settingsPath.value !== undefined && settingsPath.value !== '') || settings !== undefined)) {
    return { reason: 'agy-magpie wrapper supplies its own --settings and requires acp first; use native agy for custom settings or set appDataDir instead' }
  }
  const cwd = textField(draft.cwd, 'cwd', HARNESS_CWD_MAX_LENGTH)
  if ('reason' in cwd) return cwd
  if (cwd.value !== undefined && cwd.value.includes('\u0000')) return { reason: 'the cwd must not contain a NUL byte' }
  let args: string[] | undefined
  if (draft.args !== undefined) {
    if (!Array.isArray(draft.args) || draft.args.length > HARNESS_ARGS_MAX) {
      return { reason: 'the args must be an array of at most ' + HARNESS_ARGS_MAX + ' strings' }
    }
    const list: string[] = []
    for (const item of draft.args) {
      if (typeof item !== 'string' || item.length > HARNESS_ARG_MAX_LENGTH) return { reason: 'each arg must be text of at most ' + HARNESS_ARG_MAX_LENGTH + ' characters' }
      if (item.includes('\u0000')) return { reason: 'an arg must not contain a NUL byte' }
      list.push(item)
    }
    args = list
  }
  let env: Record<string, string> | undefined
  if (draft.env !== undefined) {
    const entries = record(draft.env)
    if (entries === undefined) return { reason: 'the env must be an object of KEY=VALUE text' }
    const keys = Object.keys(entries)
    if (keys.length > HARNESS_ENV_MAX) return { reason: 'the env carries ' + keys.length + ' entries and the cap is ' + HARNESS_ENV_MAX }
    const out: Record<string, string> = {}
    for (const key of keys) {
      if (!ENV_KEY_RE.test(key)) return { reason: 'the env key "' + key + '" is not a variable name' }
      const entry = entries[key]
      if (typeof entry !== 'string' || entry.length > HARNESS_ENV_VALUE_MAX_LENGTH) {
        return { reason: 'each env value must be text of at most ' + HARNESS_ENV_VALUE_MAX_LENGTH + ' characters' }
      }
      if (entry.includes('\u0000')) return { reason: 'an env value must not contain a NUL byte' }
      Object.defineProperty(out, key, { value: entry, enumerable: true, writable: true, configurable: true })
    }
    env = out
  }
  const transport = draft.transport === undefined ? 'local' : draft.transport
  if (transport !== 'local' && transport !== 'ssh') return { reason: 'the transport must be local or ssh' }
  const sshHost = textField(draft.sshHost, 'ssh host', PIN_MAX_LENGTH)
  if ('reason' in sshHost) return sshHost
  if (sshHost.value !== undefined && sshHost.value.includes('\u0000')) return { reason: 'the ssh host must not contain a NUL byte' }
  if (transport === 'ssh' && sshHost.value === undefined) return { reason: 'an ssh harness names one dsh-ssh host alias' }
  if (draft.timeoutMs !== undefined) {
    if (typeof draft.timeoutMs !== 'number' || !Number.isInteger(draft.timeoutMs) || draft.timeoutMs < HARNESS_TIMEOUT_MIN_MS || draft.timeoutMs > HARNESS_TIMEOUT_MAX_MS) {
      return { reason: 'the timeout must be a whole number of milliseconds between ' + HARNESS_TIMEOUT_MIN_MS + ' and ' + HARNESS_TIMEOUT_MAX_MS }
    }
  }
  if (draft.permissions !== undefined && (typeof draft.permissions !== 'string' || !(HARNESS_PERMISSION_MODES as readonly string[]).includes(draft.permissions))) {
    return { reason: 'the permissions must be one of ' + HARNESS_PERMISSION_MODES.join(', ') }
  }
  return {
    value: {
      ...(id === undefined ? {} : { id }),
      name,
      adapter,
      ...(description.value === undefined ? {} : { description: description.value }),
      enabled: draft.enabled ?? true,
      ...(command.value === undefined ? {} : { command: command.value }),
      ...(model.value === undefined ? {} : { model: model.value }),
      ...(reasoningEffort.value === undefined ? {} : { reasoningEffort: reasoningEffort.value }),
      ...(cliProfile.value === undefined ? {} : { cliProfile: cliProfile.value }),
      ...(settingsPath.value === undefined ? {} : { settingsPath: settingsPath.value }),
      ...(settings === undefined ? {} : { settings }),
      ...(appDataDir.value === undefined ? {} : { appDataDir: appDataDir.value }),
      ...(agent.value === undefined ? {} : { agent: agent.value }),
      ...(sessionMode.value === undefined ? {} : { sessionMode: sessionMode.value }),
      ...(authMethod.value === undefined ? {} : { authMethod: authMethod.value }),
      ...(args === undefined ? {} : { args }),
      ...(env === undefined ? {} : { env }),
      ...(cwd.value === undefined ? {} : { cwd: cwd.value }),
      transport,
      ...(transport === 'ssh' && sshHost.value !== undefined ? { sshHost: sshHost.value } : {}),
      ...(draft.timeoutMs === undefined ? {} : { timeoutMs: draft.timeoutMs }),
      ...(draft.permissions === undefined ? {} : { permissions: draft.permissions as HarnessPermissionMode }),
    },
  }
}

export function isAgyMagpieWrapperCommand(command: string | undefined): boolean {
  const trimmed = command?.trim() ?? ''
  if (trimmed === '') return false
  const base = (trimmed.split(/[\\/]/).pop() ?? '').toLowerCase()
  return base === 'agy-magpie' || base === 'agy-magpie.exe' || base === 'agy-magpie.cmd' || base === 'agy-magpie.bat'
}

export function isCodexCliProfileName(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(value)
}

export function isValidHarnessSettings(value: unknown): value is Record<string, unknown> {
  const obj = record(value)
  if (obj === undefined || hasUnsafeSettingsKey(obj, 0)) return false
  let serialized: string | undefined
  try { serialized = JSON.stringify(obj) } catch { return false }
  return serialized !== undefined && new TextEncoder().encode(serialized).byteLength <= HARNESS_SETTINGS_MAX_BYTES
}

function hasUnsafeSettingsKey(value: unknown, depth: number): boolean {
  if (depth > 16) return true
  if (value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(entry => hasUnsafeSettingsKey(entry, depth + 1))
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === '__proto__') return true
    if (hasUnsafeSettingsKey(entry, depth + 1)) return true
  }
  return false
}

export function parseHarnessRequestBody(value: unknown): HarnessRequestBody | undefined {
  const body = record(value)
  if (body === undefined) return undefined
  const unknown = unknownFieldReason(body, ['harness'], 'request')
  if (unknown !== undefined) return undefined
  const harness = gateHarnessDraft(body.harness)
  return 'reason' in harness ? undefined : { harness: harness.value }
}

export function parseHarnessDeleteRequestBody(value: unknown): HarnessDeleteRequestBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['harnessId', 'confirm'])) return undefined
  if (!isHarnessId(body.harnessId) || body.confirm !== true) return undefined
  return { harnessId: body.harnessId, confirm: true }
}

export function parseHarnessProbeRequestBody(value: unknown): HarnessProbeRequestBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['harnessId']) || !isHarnessId(body.harnessId)) return undefined
  return { harnessId: body.harnessId }
}

function opaqueHandle(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || value.length > HARNESS_SESSION_FILTER_MAX_LENGTH) return undefined
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return undefined
  }
  return value
}

const HARNESS_LIVE_QUERY_FIELDS = ['id', 'callId', 'parentSessionId', 'runId', 'profileId'] as const

export function parseHarnessLiveQuery(search: string): HarnessLiveQuery | undefined {
  const raw = search.startsWith('?') ? search.slice(1) : search
  if (raw === '') return {}
  let params: URLSearchParams
  try {
    params = new URLSearchParams(raw)
  } catch {
    return undefined
  }
  for (const key of params.keys()) {
    if (!(HARNESS_LIVE_QUERY_FIELDS as readonly string[]).includes(key)) return undefined
  }
  const query: HarnessLiveQuery = {}
  let matched = false
  for (const field of HARNESS_LIVE_QUERY_FIELDS) {
    const value = params.get(field)
    if (value === null) continue
    const parsed = opaqueHandle(value)
    if (parsed === undefined) return undefined
    query[field] = parsed
    matched = true
  }
  return matched ? query : undefined
}

export function parseHarnessMessageBody(value: unknown): HarnessMessageBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['id', 'text'])) return undefined
  const id = opaqueHandle(body.id)
  if (id === undefined) return undefined
  if (typeof body.text !== 'string' || body.text.length > HARNESS_PROMPT_MAX_LENGTH || body.text.trim() === '') return undefined
  return { id, text: body.text }
}

export function parseHarnessSessionActionBody(value: unknown): HarnessSessionActionBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['id'])) return undefined
  const id = opaqueHandle(body.id)
  return id === undefined ? undefined : { id }
}

export function parseHarnessPermissionBody(value: unknown): HarnessPermissionBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['id', 'requestId', 'optionId'])) return undefined
  const id = opaqueHandle(body.id)
  const requestId = opaqueHandle(body.requestId)
  const optionId = opaqueHandle(body.optionId)
  if (id === undefined || requestId === undefined || optionId === undefined) return undefined
  return { id, requestId, optionId }
}

function launchCwd(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (!boundedString(value, HARNESS_CWD_MAX_LENGTH)) return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.includes('\u0000') || /[\r\n]/.test(trimmed)) return null
  return trimmed
}

function parseNativeLaunchTarget(value: unknown): NativeLaunchTarget | undefined {
  const target = record(value)
  if (target === undefined) return undefined
  if (target.kind === 'squad') {
    if (!exactKeys(target, ['kind', 'teamId'])) return undefined
    const teamId = definitionId(target.teamId)
    return teamId === undefined ? undefined : { kind: 'squad', teamId }
  }
  if (target.kind === 'member') {
    if (!exactKeys(target, ['kind', 'teamId', 'memberId'])) return undefined
    const teamId = definitionId(target.teamId)
    const memberId = definitionId(target.memberId)
    return teamId === undefined || memberId === undefined ? undefined : { kind: 'member', teamId, memberId }
  }
  if (target.kind === 'harness') {
    if (!exactKeys(target, ['kind', 'harnessId']) || !isHarnessId(target.harnessId)) return undefined
    return { kind: 'harness', harnessId: target.harnessId }
  }
  return undefined
}

export function parseNativeLaunchBody(value: unknown): NativeLaunchRequestBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['target', 'cwd', 'firstMessage', 'sessionId', 'requestId'])) return undefined
  const target = parseNativeLaunchTarget(body.target)
  if (target === undefined) return undefined
  const cwd = launchCwd(body.cwd)
  if (cwd === null) return undefined
  if (body.firstMessage !== undefined && (!boundedString(body.firstMessage, FIRST_MESSAGE_MAX_LENGTH) || body.firstMessage.trim() === '')) return undefined
  const firstMessage = typeof body.firstMessage === 'string' ? body.firstMessage : undefined
  const sessionId = body.sessionId === undefined ? undefined : opaqueHandle(body.sessionId)
  const requestId = body.requestId === undefined ? undefined : opaqueHandle(body.requestId)
  if (body.sessionId !== undefined && sessionId === undefined) return undefined
  if (body.requestId !== undefined && requestId === undefined) return undefined
  return {
    target,
    ...(cwd === undefined ? {} : { cwd }),
    ...(firstMessage === undefined ? {} : { firstMessage }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(requestId === undefined ? {} : { requestId }),
  }
}

export function parseNativeMirrorPromptBody(value: unknown): NativeMirrorPromptBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['localSessionId', 'text', 'requestId', 'mode'])) return undefined
  const localSessionId = opaqueHandle(body.localSessionId)
  if (localSessionId === undefined) return undefined
  if (typeof body.text !== 'string' || body.text.trim() === '' || body.text.length > HARNESS_PROMPT_MAX_LENGTH) return undefined
  const requestId = body.requestId === undefined ? undefined : opaqueHandle(body.requestId)
  if (body.requestId !== undefined && requestId === undefined) return undefined
  if (body.mode !== undefined && body.mode !== 'queue' && body.mode !== 'steer') return undefined
  return {
    localSessionId,
    text: body.text,
    ...(requestId === undefined ? {} : { requestId }),
    ...(body.mode === undefined ? {} : { mode: body.mode }),
  }
}

function parseMirrorSessionIdBody(value: unknown): NativeMirrorCancelBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['localSessionId'])) return undefined
  const localSessionId = opaqueHandle(body.localSessionId)
  return localSessionId === undefined ? undefined : { localSessionId }
}

export const parseNativeMirrorCancelBody = parseMirrorSessionIdBody
export const parseNativeMirrorCloseBody = parseMirrorSessionIdBody
export function parseNativeMirrorStatusBody(value: unknown): NativeMirrorStatusBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['localSessionId', 'refresh']) || (body.refresh !== undefined && typeof body.refresh !== 'boolean')) return undefined
  const localSessionId = opaqueHandle(body.localSessionId)
  if (localSessionId === undefined) return undefined
  return { localSessionId, ...(body.refresh === true ? { refresh: true } : {}) }
}

export function parseNativeMirrorPermissionBody(value: unknown): NativeMirrorPermissionBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['localSessionId', 'requestId', 'optionId'])) return undefined
  const localSessionId = opaqueHandle(body.localSessionId)
  const requestId = opaqueHandle(body.requestId)
  const optionId = opaqueHandle(body.optionId)
  if (localSessionId === undefined || requestId === undefined || optionId === undefined) return undefined
  return { localSessionId, requestId, optionId }
}

function runtimePatchFields(body: Record<string, unknown>): { value?: { model?: string; reasoningEffort?: string; sessionMode?: string } } {
  const model = textField(body.model, 'model', HARNESS_MODEL_MAX_LENGTH)
  if ('reason' in model) return {}
  const reasoningEffort = textField(body.reasoningEffort, 'reasoning effort', PIN_MAX_LENGTH)
  if ('reason' in reasoningEffort) return {}
  const sessionMode = textField(body.sessionMode, 'session mode', PIN_MAX_LENGTH)
  if ('reason' in sessionMode) return {}
  for (const entry of [model, reasoningEffort, sessionMode]) {
    if (entry.value !== undefined && entry.value.includes('\u0000')) return {}
  }
  if (model.value === undefined && reasoningEffort.value === undefined && sessionMode.value === undefined) return {}
  return {
    value: {
      ...(model.value === undefined ? {} : { model: model.value }),
      ...(reasoningEffort.value === undefined ? {} : { reasoningEffort: reasoningEffort.value }),
      ...(sessionMode.value === undefined ? {} : { sessionMode: sessionMode.value }),
    },
  }
}

export function parseHarnessOptionsBody(value: unknown): HarnessOptionsRequestBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['harness', 'model', 'refresh']) || (body.refresh !== undefined && typeof body.refresh !== 'boolean')) return undefined
  const rawHarness = record(body.harness)
  if (rawHarness === undefined) return undefined
  const harness = gateHarnessDraft(rawHarness.name === undefined ? { ...rawHarness, name: 'probe' } : rawHarness)
  if ('reason' in harness) return undefined
  const model = body.model === undefined ? undefined : textField(body.model, 'model', HARNESS_MODEL_MAX_LENGTH)
  if (model !== undefined && ('reason' in model || model.value?.includes('\u0000') === true)) return undefined
  return { harness: harness.value, ...(model?.value === undefined ? {} : { model: model.value }), ...(body.refresh === true ? { refresh: true } : {}) }
}

export function parseHarnessConfigureBody(value: unknown): HarnessConfigureRequestBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['id', 'model', 'reasoningEffort', 'sessionMode'])) return undefined
  const id = opaqueHandle(body.id)
  const patch = runtimePatchFields(body).value
  if (id === undefined || patch === undefined) return undefined
  return { id, ...patch }
}

export function parseNativeMirrorConfigureBody(value: unknown): NativeMirrorConfigureBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['localSessionId', 'model', 'reasoningEffort', 'sessionMode'])) return undefined
  const localSessionId = opaqueHandle(body.localSessionId)
  const patch = runtimePatchFields(body).value
  if (localSessionId === undefined || patch === undefined) return undefined
  return { localSessionId, ...patch }
}

export function parseNativeMirrorSwitchBody(value: unknown): NativeMirrorSwitchBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['localSessionId', 'target', 'model', 'reasoningEffort'])) return undefined
  const localSessionId = opaqueHandle(body.localSessionId)
  const target = parseNativeLaunchTarget(body.target)
  if (localSessionId === undefined || target === undefined) return undefined
  const model = body.model === undefined ? undefined : textField(body.model, 'model', HARNESS_MODEL_MAX_LENGTH)
  if (model !== undefined && ('reason' in model || model.value?.includes('\u0000') === true)) return undefined
  const reasoningEffort = body.reasoningEffort === undefined ? undefined : textField(body.reasoningEffort, 'reasoning effort', PIN_MAX_LENGTH)
  if (reasoningEffort !== undefined && ('reason' in reasoningEffort || reasoningEffort.value?.includes('\u0000') === true)) return undefined
  return {
    localSessionId,
    target,
    ...(model?.value === undefined ? {} : { model: model.value }),
    ...(reasoningEffort?.value === undefined ? {} : { reasoningEffort: reasoningEffort.value }),
  }
}

export function parseMemberDraft(value: unknown): MemberDraft | undefined {
  const gated = gateMemberDraft(value)
  return 'reason' in gated ? undefined : gated.value
}

export function gateTeamDraft(value: unknown): Gate<TeamDraft> {
  const draft = record(value)
  if (draft === undefined) return { reason: 'the squad draft must be an object' }
  const unknown = unknownFieldReason(draft, TEAM_DRAFT_FIELDS, 'squad draft')
  if (unknown !== undefined) return { reason: unknown }
  if (typeof draft.name !== 'string') return { reason: 'the name must be text' }
  const name = draft.name.trim()
  if (name === '') return { reason: 'the name must not be blank' }
  if (name.length > NAME_MAX_LENGTH) return { reason: 'the name is ' + name.length + ' characters and the cap is ' + NAME_MAX_LENGTH }
  const id = draft.id === undefined ? undefined : definitionId(draft.id)
  if (draft.id !== undefined && id === undefined) return { reason: 'the squad id must be a non-empty id of at most ' + ID_MAX_LENGTH + ' characters' }
  if (draft.order !== undefined && (typeof draft.order !== 'number' || !Number.isInteger(draft.order))) return { reason: 'the order must be a whole number' }
  const description = textField(draft.description, 'description', DESCRIPTION_MAX_LENGTH)
  if ('reason' in description) return description
  const workspaceId = textField(draft.workspaceId, 'workspace id', PIN_MAX_LENGTH)
  if ('reason' in workspaceId) return workspaceId
  const leadPreset = textField(draft.leadPreset, 'lead preset', PIN_MAX_LENGTH)
  if ('reason' in leadPreset) return leadPreset
  const leadHarness = textField(draft.leadHarness, 'lead harness', HARNESS_ID_MAX_LENGTH)
  if ('reason' in leadHarness) return leadHarness
  const leadPetId = textField(draft.leadPetId, 'lead pet id', PET_ID_MAX_LENGTH)
  if ('reason' in leadPetId) return leadPetId
  if (leadPetId.value !== undefined && !PET_ID_PATTERN.test(leadPetId.value)) return { reason: 'the lead pet id must be a lowercase catalog id' }
  if (leadHarness.value !== undefined && !isHarnessId(leadHarness.value)) {
    return { reason: 'the lead harness must be a lowercase profile id of at most ' + HARNESS_ID_MAX_LENGTH + ' characters' }
  }
  if (leadHarness.value !== undefined && leadPreset.value !== undefined) {
    return { reason: 'a squad lead binds either a DSH preset or a harness profile, not both' }
  }
  return {
    value: {
      ...(id === undefined ? {} : { id }),
      name,
      ...(description.value === undefined ? {} : { description: description.value }),
      ...(workspaceId.value === undefined ? {} : { workspaceId: workspaceId.value }),
      ...(leadPreset.value === undefined ? {} : { leadPreset: leadPreset.value }),
      ...(leadHarness.value === undefined ? {} : { leadHarness: leadHarness.value }),
      ...(leadPetId.value === undefined ? {} : { leadPetId: leadPetId.value }),
      ...(draft.order === undefined ? {} : { order: draft.order }),
    },
  }
}

export function parseTeamDraft(value: unknown): TeamDraft | undefined {
  const gated = gateTeamDraft(value)
  return 'reason' in gated ? undefined : gated.value
}

export function gateTeamRequestBody(value: unknown): Gate<TeamRequestBody> {
  const body = record(value)
  if (body === undefined) return { reason: 'the request body must be an object' }
  const unknown = unknownFieldReason(body, ['team'], 'request')
  if (unknown !== undefined) return { reason: unknown }
  const team = gateTeamDraft(body.team)
  if ('reason' in team) return team
  return { value: { team: team.value } }
}

export function parseTeamRequestBody(value: unknown): TeamRequestBody | undefined {
  const gated = gateTeamRequestBody(value)
  return 'reason' in gated ? undefined : gated.value
}

export function parseTeamDeleteRequestBody(value: unknown): TeamDeleteRequestBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['teamId'])) return undefined
  const teamId = definitionId(body.teamId)
  return teamId === undefined ? undefined : { teamId }
}

export function gateMemberRequestBody(value: unknown): Gate<MemberRequestBody> {
  const body = record(value)
  if (body === undefined) return { reason: 'the request body must be an object' }
  const unknown = unknownFieldReason(body, ['teamId', 'member'], 'request')
  if (unknown !== undefined) return { reason: unknown }
  const teamId = definitionId(body.teamId)
  if (teamId === undefined) return { reason: 'the request must name a squad id of at most ' + ID_MAX_LENGTH + ' characters' }
  const member = gateMemberDraft(body.member)
  if ('reason' in member) return member
  return { value: { teamId, member: member.value } }
}

export function parseMemberRequestBody(value: unknown): MemberRequestBody | undefined {
  const gated = gateMemberRequestBody(value)
  return 'reason' in gated ? undefined : gated.value
}

export function parseMemberDeleteRequestBody(value: unknown): MemberDeleteRequestBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['teamId', 'memberId'])) return undefined
  const teamId = definitionId(body.teamId)
  const memberId = definitionId(body.memberId)
  return teamId === undefined || memberId === undefined ? undefined : { teamId, memberId }
}

/** Bound the first message here; an absent message launches without prompting. */
export function parseRunRequestBody(value: unknown): RunRequestBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['teamId', 'memberId', 'firstMessage', 'parentSessionId'])) return undefined
  const teamId = definitionId(body.teamId)
  const memberId = definitionId(body.memberId)
  if (teamId === undefined || memberId === undefined) return undefined
  if (body.firstMessage !== undefined && !boundedString(body.firstMessage, FIRST_MESSAGE_MAX_LENGTH)) return undefined
  const firstMessage = typeof body.firstMessage === 'string' && body.firstMessage.trim() !== '' ? body.firstMessage : undefined
  const parentSessionId = body.parentSessionId === undefined ? undefined : opaqueHandle(body.parentSessionId)
  if (body.parentSessionId !== undefined && parentSessionId === undefined) return undefined
  return {
    teamId,
    memberId,
    ...(firstMessage === undefined ? {} : { firstMessage }),
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
  }
}

/** A standalone harness wake requires a non-blank task with no attachments. */
export function parseHarnessRunBody(value: unknown): HarnessRunRequestBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['harnessId', 'firstMessage', 'parentSessionId'])) return undefined
  if (!isHarnessId(body.harnessId)) return undefined
  if (typeof body.firstMessage !== 'string' || body.firstMessage.trim() === '' || body.firstMessage.length > HARNESS_PROMPT_MAX_LENGTH) return undefined
  const parentSessionId = body.parentSessionId === undefined ? undefined : opaqueHandle(body.parentSessionId)
  if (body.parentSessionId !== undefined && parentSessionId === undefined) return undefined
  return { harnessId: body.harnessId, firstMessage: body.firstMessage, ...(parentSessionId === undefined ? {} : { parentSessionId }) }
}

export function parseSquadRunRequestBody(value: unknown): SquadRunRequestBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['teamId', 'goal', 'firstMessage'])) return undefined
  const teamId = definitionId(body.teamId)
  if (teamId === undefined) return undefined
  if (body.goal !== undefined && !boundedString(body.goal, SQUAD_GOAL_MAX_LENGTH)) return undefined
  if (body.firstMessage !== undefined && !boundedString(body.firstMessage, FIRST_MESSAGE_MAX_LENGTH)) return undefined
  const goal = typeof body.goal === 'string' && body.goal.trim() !== '' ? body.goal.trim() : undefined
  const firstMessage = typeof body.firstMessage === 'string' && body.firstMessage.trim() !== '' ? body.firstMessage : undefined
  return { teamId, ...(goal === undefined ? {} : { goal }), ...(firstMessage === undefined ? {} : { firstMessage }) }
}

/** A designer session opens from one non-blank guided prompt and an optional display title. */
export function parseSquadDesignRequestBody(value: unknown): SquadDesignRequestBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['prompt', 'title'])) return undefined
  const prompt = optionalText(body.prompt, SQUAD_DESIGN_PROMPT_MAX_LENGTH)
  if (prompt === undefined || prompt === null) return undefined
  const title = optionalText(body.title, NAME_MAX_LENGTH)
  if (title === null) return undefined
  return { prompt, ...(title === undefined ? {} : { title }) }
}

/** Require a name; absent intent legitimately asks for a name-only description. */
export function parseDescribeRequestBody(value: unknown): DescribeRequestBody | undefined {
  const body = record(value)
  if (body === undefined || !exactKeys(body, ['name', 'intent'])) return undefined
  const name = optionalText(body.name, NAME_MAX_LENGTH)
  if (name === undefined || name === null) return undefined
  const intent = optionalText(body.intent, DESCRIBE_INTENT_MAX_LENGTH)
  if (intent === null) return undefined
  return { name, ...(intent === undefined ? {} : { intent }) }
}

/** The Host registers exactly these paths and no others. */
export const DSH_AGENTS_ROUTE_PATHS = [
  DSH_AGENTS_API_PREFIX + '/state',
  DSH_AGENTS_API_PREFIX + '/asks',
  DSH_AGENTS_API_PREFIX + '/asks/answer',
  DSH_AGENTS_API_PREFIX + '/team',
  DSH_AGENTS_API_PREFIX + '/team/delete',
  DSH_AGENTS_API_PREFIX + '/member',
  DSH_AGENTS_API_PREFIX + '/member/delete',
  DSH_AGENTS_API_PREFIX + '/run',
  DSH_AGENTS_API_PREFIX + '/squad/run',
  DSH_AGENTS_API_PREFIX + '/squad/design',
  DSH_AGENTS_API_PREFIX + '/squad/formations',
  DSH_AGENTS_API_PREFIX + '/squad/formations/start',
  DSH_AGENTS_API_PREFIX + '/squad/formations/read',
  DSH_AGENTS_API_PREFIX + '/squad/formations/step',
  DSH_AGENTS_API_PREFIX + '/squad/formations/debrief',
  DSH_AGENTS_API_PREFIX + '/describe',
  DSH_AGENTS_API_PREFIX + '/harness',
  DSH_AGENTS_API_PREFIX + '/harness/delete',
  DSH_AGENTS_API_PREFIX + '/harness/discover',
  DSH_AGENTS_API_PREFIX + '/harness/probe',
  DSH_AGENTS_API_PREFIX + '/harness/options',
  DSH_AGENTS_API_PREFIX + '/harness/configure',
  DSH_AGENTS_API_PREFIX + '/harness/run',
  DSH_AGENTS_API_PREFIX + '/harness/live',
  DSH_AGENTS_API_PREFIX + '/harness/message',
  DSH_AGENTS_API_PREFIX + '/harness/cancel',
  DSH_AGENTS_API_PREFIX + '/harness/permission',
  DSH_AGENTS_API_PREFIX + '/harness/close',
  DSH_AGENTS_API_PREFIX + '/native/launch',
  DSH_AGENTS_API_PREFIX + '/native-mirror/ids',
  DSH_AGENTS_API_PREFIX + '/native-mirror/prompt',
  DSH_AGENTS_API_PREFIX + '/native-mirror/cancel',
  DSH_AGENTS_API_PREFIX + '/native-mirror/permission',
  DSH_AGENTS_API_PREFIX + '/native-mirror/configure',
  DSH_AGENTS_API_PREFIX + '/native-mirror/switch',
  DSH_AGENTS_API_PREFIX + '/native-mirror/status',
  DSH_AGENTS_API_PREFIX + '/native-mirror/close',
] as const

export {
  gateFormationDebriefBody,
  gateFormationReadBody,
  gateFormationStartBody,
  gateFormationStepBody,
} from './core/formation-record.ts'
