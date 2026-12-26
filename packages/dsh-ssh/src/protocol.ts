/** Pure wire types shared by the Host routes and browser client. */


export type SshAuthKind = 'key' | 'password' | 'agent'

/** Persisted host entry in `$DSH_HOME/dsh-ssh.json`. */
export interface SshHostEntry {
  /** Stable user-chosen identifier used by every operation. */
  alias: string

  host: string

  port: number

  user: string

  auth: {
    kind: SshAuthKind

    keyPath?: string

    passphrase?: string

    password?: string
    /** Imported private-key body; runtime-only and never persisted in plaintext. */
    privateKey?: string
    /** Managed record selected by the user; retained for panel matching after its material is copied. */
    managedKeyId?: string
    /** Agent socket path, `pageant`, or undefined for SSH_AUTH_SOCK then the Windows OpenSSH pipe. */
    agentPath?: string
  }
  /** Local aliases connected through in order. */
  proxyJump: string[]
  /**
   * Shell command whose stdio transports the connection. Expand `%h`, `%p`,
   * `%r`, `%n`, and `%%`; empty or `none` disables it. Mutually exclusive with
   * a non-empty proxyJump.
   */
  proxyCommand?: string

  description?: string

  environment?: string

  tags: string[]

  location?: string
  /** Opt in to remote signing through this machine's agent; stored only when enabled. */
  forwardAgent?: boolean
  createdAt: number
  updatedAt: number
}

/** Secret-free host projection safe for the browser and agent. */
export interface SshHostSummary {
  alias: string
  host: string
  port: number
  user: string
  auth: SshAuthKind

  keyReady: boolean
  proxyJump: string[]
  /** Configured ProxyCommand echoed only to the browser form. */
  proxyCommand?: string
  description?: string
  environment?: string
  tags: string[]
  location?: string
  /** Always a definite boolean so entries stored before forwarding still satisfy browser and tool contracts. */
  forwardAgent: boolean
  createdAt: number
  updatedAt: number
}

/** Browser-only projection carrying the key path needed for managed-key matching. */
export interface SshPanelHostSummary extends SshHostSummary {
  /** Private-key path; never exposed through agent or service summaries. */
  keyPath?: string
  /** Managed key selected for this host; never exposed through agent or service summaries. */
  managedKeyId?: string
}


export interface SshKeyEntry {
  id: string
  name: string
  source: 'path' | 'inline'
  /** Absolute local path for path-backed keys. */
  path?: string
  /** Imported private-key body; runtime-only and never persisted in plaintext. */
  privateKey?: string
  passphrase?: string
  note?: string
  createdAt: number
  updatedAt: number
}

/** Secret-free managed-key projection for the browser. */
export interface SshKeySummary {
  id: string
  name: string
  source: 'path' | 'inline'
  path?: string
  hasPrivateKey: boolean
  hasPassphrase: boolean
  note?: string
  /** Whether the local path exists, checked with stat only. */
  exists: boolean

  usedBy: string[]
  createdAt: number
  updatedAt: number
}

/** Null passphrase explicitly clears it on update. */
export interface SshKeyPayload {
  name?: string
  source?: 'path' | 'inline'
  path?: string
  /** Omission preserves an imported key while editing; null clears it. */
  privateKey?: string | null
  passphrase?: string | null
  /** Empty string clears the note; omission preserves it. */
  note?: string
}


export interface ExecResult {
  success: boolean
  /** Remote exit code, or null when the channel died without one. */
  exitCode: number | null
  timedOut: boolean
  stdout: string
  stderr: string

  durationMs: number
  /** Connection error when the command never ran. */
  error?: string
  /** True when the engine capture cap dropped trailing stdout or stderr bytes. */
  truncated?: boolean
}


export interface ClusterResult {
  alias: string
  ok: boolean
  exitCode?: number | null
  timedOut?: boolean
  stdout?: string
  stderr?: string
  durationMs?: number
  error?: string
  truncated?: boolean
}


export interface TransferProgress {
  phase: 'connecting' | 'transferring' | 'done' | 'error'
  file: string
  transferred: number
  total: number
  percent: number
  speedBps?: number
  error?: string
}


export interface TunnelInfo {
  id: string
  alias: string
  localPort: number
  remoteHost: string
  remotePort: number
  state: 'forwarding' | 'connecting' | 'failed'
  error?: string
  startedAt: number
}


export interface RemoteDirEntry {
  name: string
  type: 'dir' | 'file' | 'other'
  size: number
  mtimeMs: number
  mode?: number
}


export interface TestResult {
  ok: boolean
  latencyMs?: number
  error?: string
}

/** Host create/update payload; updates take the alias from the URL. */
export interface HostPayload {
  alias?: string
  host: string
  port?: number
  user: string
  /** Required on create; omission on update preserves secrets the browser never receives. */
  auth?: SshHostEntry['auth']
  /** Transient managed-key selection resolved on the Host and never persisted on the host row. */
  managedKeyId?: string
  proxyJump?: string[]
  /** Empty string or `none` clears the stored command; omission preserves it. */
  proxyCommand?: string
  description?: string
  environment?: string
  tags?: string[]
  location?: string
  /** Omission preserves forwarding; false clears it. */
  forwardAgent?: boolean
}


export type ImportSkipReason = 'wildcard' | 'existing' | 'match' | 'invalid'


export interface ImportSkipBlock {
  /** Skipped Host pattern or `Match` label. */
  name: string
  reason: ImportSkipReason
}


export interface ImportResult {
  parsed: number
  added: number
  skipped: number
  /** Skipped blocks in scan order, deduplicated by name. */
  skippedBlocks: ImportSkipBlock[]
}


export type TerminalServerFrame =
  /** The shell is ready; sessionId reattaches after a view detach. */
  | { type: 'ready'; alias: string; sessionId: string }
  | { type: 'output'; data: string }
  | { type: 'exit'; code: number | null; error?: string }
  | {
      type: 'auth_prompt'
      name: string
      instructions: string
      prompts: Array<{ prompt: string; echo: boolean }>
    }

export type TerminalClientFrame =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'auth_response'; responses: string[] }
  /** Leave the socket while the host keeps the shell alive for a reattach. */
  | { type: 'detach' }
  /** End the session outright (the view's disconnect control). */
  | { type: 'close' }


export const SSH_API_BASE = '/api/dsh-ssh' as const

export const SSH_API = {
  hosts: SSH_API_BASE + '/hosts',
  keys: SSH_API_BASE + '/keys',
  importSshConfig: SSH_API_BASE + '/hosts/import-ssh-config',
  test: SSH_API_BASE + '/test',
  exec: SSH_API_BASE + '/exec',
  cluster: SSH_API_BASE + '/cluster',
  upload: SSH_API_BASE + '/upload',
  download: SSH_API_BASE + '/download',
  ls: SSH_API_BASE + '/ls',
  tunnel: SSH_API_BASE + '/tunnel',
  terminal: SSH_API_BASE + '/terminal',
  projectsConfig: SSH_API_BASE + '/projects/config',
  projects: SSH_API_BASE + '/projects',
  projectsSync: SSH_API_BASE + '/projects/sync',
  projectsSession: SSH_API_BASE + '/projects/session',
  projectsFiles: SSH_API_BASE + '/projects/files',
  projectsImage: SSH_API_BASE + '/projects/image',
  projectsFileContent: SSH_API_BASE + '/projects/file',
  projectsGit: SSH_API_BASE + '/projects/git',
  projectsSide: SSH_API_BASE + '/projects/side',
  projectsStream: SSH_API_BASE + '/projects/stream',
  projectsSessionMeta: SSH_API_BASE + '/projects/session-meta',
  projectsSkills: SSH_API_BASE + '/projects/skills',
  projectsPromptImage: SSH_API_BASE + '/projects/prompt-image',
  projectsMirror: SSH_API_BASE + '/projects/mirror',
  projectsMirrorNew: SSH_API_BASE + '/projects/mirror/new',
  projectsMirrorPrompt: SSH_API_BASE + '/projects/mirror/prompt',
  projectsMirrorCancel: SSH_API_BASE + '/projects/mirror/cancel',
  projectsMirrorModel: SSH_API_BASE + '/projects/mirror/model',
  projectsSessionAction: SSH_API_BASE + '/projects/session-action',
  projectsHarnessCatalog: SSH_API_BASE + '/projects/harness/catalog',
  projectsHarnessOptions: SSH_API_BASE + '/projects/harness/options',
  projectsHarnessLaunch: SSH_API_BASE + '/projects/harness/launch',
} as const


export type TransferStreamLine =
  | { type: 'progress'; progress: TransferProgress }
  | { type: 'result'; ok: boolean; transferredBytes?: number; error?: string }

export interface RemotePinnedProject {
  path: string
  title?: string
}

export interface RemoteDeviceConfig {
  alias: string
  enabled: boolean
  dshHome?: string
  dshBin?: string
  pinnedProjects: RemotePinnedProject[]
  ignoredProjects?: RemotePinnedProject[]
}

export interface RemoteProjectsConfig {
  version: 1
  devices: RemoteDeviceConfig[]
}

export interface RemoteDeviceConfigPatch {
  alias: string
  enabled?: boolean
  dshHome?: string | null
  dshBin?: string | null
  pinnedProjects?: RemotePinnedProject[]
  ignoredProjects?: RemotePinnedProject[]
}

export interface RemoteSessionSummary {
  id: string
  workspaceId?: string
  cwd: string
  title: string
  createdAt: number
  updatedAt: number
  pinned: boolean
  archived: boolean
  blank: boolean
  running: boolean
  turns: number
  steps: number
  model?: string
  provider?: string
  filePath?: string
  fileSize?: number
  fileMtimeMs?: number
  latestSeq?: number
}

export interface RemoteProjectSummary {
  id: string
  alias: string
  path: string
  title: string
  createdAt?: string
  updatedAt?: string
  manual: boolean
  sessions: RemoteSessionSummary[]
}

export type RemoteDeviceStatus = 'idle' | 'syncing' | 'online' | 'offline' | 'error'

export interface RemoteDeviceSnapshot {
  alias: string
  host: string
  user: string
  port: number
  enabled: boolean
  status: RemoteDeviceStatus
  hostname?: string
  platform?: string
  dshHome?: string
  dshAvailable: boolean
  dshPath?: string
  hostTurnAvailable?: boolean
  hostTurnPresetsAvailable?: boolean
  fingerprint?: string
  fetchedAt?: number
  latencyMs?: number
  stale: boolean
  error?: string
  nextRetryAt?: number
  models?: RemoteModelOption[]
  defaultModel?: RemoteModelSelection
  agentPresets?: RemoteAgentPresetOption[]
  /** Host-authoritative reading records for sessions that have non-trivial read state. */
  reading?: Record<string, RemoteSessionReading>
  projects: RemoteProjectSummary[]
  ungroupedSessions: RemoteSessionSummary[]
}

export interface RemoteSessionReading {
  completedTurn: number
  readTurn: number
  manualUnread: boolean
  failed: boolean
}

export type RemoteSessionActionKind =
  | 'pin'
  | 'unpin'
  | 'rename'
  | 'archive'
  | 'unarchive'
  | 'mark-read'
  | 'mark-unread'
  | 'mark-acknowledge'
  | 'fork'

export interface RemoteSessionActionRequest {
  alias: string
  sessionId: string
  action: RemoteSessionActionKind
  title?: string
  stopActivity?: boolean
  throughTurn?: number
  allowMigration?: boolean
  /** Fork only: create a local native mirror for the forked remote session. */
  mirrorChild?: boolean
}

export interface MirrorTargetSummary {
  localId: string
  alias: string
  remoteId: string
}

export interface RemoteSessionActionResult {
  action: RemoteSessionActionKind
  sessionId: string
  title?: string
  pinned?: boolean
  archived?: boolean
  reading?: RemoteSessionReading
  localMirrorId?: string
  localSeq?: number
}

export interface RemoteSessionActionResponse {
  device: RemoteDeviceSnapshot
  result: RemoteSessionActionResult
  mirrors?: string[]
  mirrorTargets?: MirrorTargetSummary[]
  mirrorParents?: Record<string, string>
  mirrorModes?: Record<string, string>
}

export interface RemoteModelOption {
  provider: string
  providerName?: string
  id: string
  name: string
  contextWindow?: number
  reasoningEfforts?: string[]
}

export interface RemoteModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export type RemoteHarnessPermissionMode = 'auto' | 'manual'

export type RemoteHarnessSource =
  | { kind: 'adapter'; adapter: string }
  | { kind: 'profile'; profileId: string }

export interface RemoteHarnessAdapterOption {
  id: string
  label: string
  defaultCommand: string
  protocol: string
}

export interface RemoteHarnessProfileOption {
  id: string
  name: string
  adapter: string
  adapterLabel: string
  model?: string
  reasoningEffort?: string
  permissions?: RemoteHarnessPermissionMode
}

export interface RemoteHarnessCatalog {
  available: boolean
  adapters: RemoteHarnessAdapterOption[]
  profiles: RemoteHarnessProfileOption[]
}

export interface RemoteHarnessOptionItem {
  value: string
  label: string
  description?: string
  efforts?: string[]
}

export interface RemoteHarnessOptionSet {
  models: RemoteHarnessOptionItem[]
  efforts: string[]
  modes: RemoteHarnessOptionItem[]
  currentModel?: string
  currentEffort?: string
  currentMode?: string
  warnings?: string[]
}

export interface RemoteHarnessTargetParams {
  alias: string
  cwd: string
  source: RemoteHarnessSource
  model?: string
  reasoningEffort?: string
  permissions?: RemoteHarnessPermissionMode
  sessionMode?: string
}

export interface RemoteHarnessOptionsParams extends RemoteHarnessTargetParams {
  refresh?: boolean
}

export interface RemoteHarnessLaunchParams extends RemoteHarnessTargetParams {
  firstMessage: string
  requestId?: string
}

export const HARNESS_REMOTE_LABEL_MAX_LENGTH = 200
export const HARNESS_REMOTE_OPTIONS_MAX_ITEMS = 200

export interface RemoteAgentPresetOption {
  id: string
  name?: string
  description?: string
  order?: number
  isDefault?: boolean
}

export interface RemoteSessionStats {
  turns: number
  steps: number
  uncachedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  contextTokens?: number
  contextWindow?: number
  lastDurationMs?: number
  lastOutputTokens?: number
  llmMs?: number
  toolMs?: number
  decodeMs?: number
  decodeTokens?: number
}

export interface RemoteProjectFileMatch {
  path: string
  kind: 'file' | 'dir'
}

/** One user-invocable skill discovered from the remote host's filesystem roots. */
export interface RemoteProjectSkill {
  name: string
  description: string
  userInvocable: boolean
  modelInvocable: boolean
}

export type RemotePromptImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export const REMOTE_PROMPT_IMAGE_MAX_BYTES = 15 * 1024 * 1024
export const REMOTE_PROMPT_IMAGE_MAX_COUNT = 6
export const REMOTE_PROMPT_IMAGE_MAX_TOTAL_BYTES = 30 * 1024 * 1024

/** Stored image receipt returned by the Host before a prompt references it. */
export interface RemotePromptImageUploadReceipt {
  id: string
  attachmentId?: string
  mediaType: RemotePromptImageMediaType
  bytes: number
  name?: string
}

export type RemoteSessionImageSource = 'attachment' | 'inline' | 'path' | 'url'

/** Lightweight image reference extracted from a remote session message or tool result (never embeds raw bytes). */
export interface RemoteSessionImage {
  source: RemoteSessionImageSource
  /** Durable DSH attachment digest (`sha256:<64hex>`) when `source === 'attachment'`. */
  attachmentId?: string
  /** Owning event seq and content part index when `source === 'inline'`. */
  seq?: number
  partIndex?: number
  /** Remote filesystem path when `source === 'path'`. */
  path?: string
  /** Sanitized HTTP(S) URL when `source === 'url'`. */
  url?: string
  /** Verified or declared raster MIME type (image/png, image/jpeg, image/webp, image/gif). */
  mediaType?: string
  width?: number
  height?: number
  bytes?: number
  name?: string
}

export interface RemoteSessionToolCall {
  callId: string
  name: string
  time?: number
  step?: number
  done?: boolean
  subCalls?: RemoteSessionToolCall[]
  arguments?: string
  output?: string
  outputTruncated?: boolean
  outputTotalBytes?: number
  images?: RemoteSessionImage[]
  isError?: boolean
  error?: string
}

export interface RemoteSessionTokenUsage {
  inputTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  uncachedInputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens?: number
}

/** Git branch metadata for session rows; a null branch means the path is not inside a git checkout. */
export interface RemoteSessionMeta {
  /** Device display label: the remote alias, or the local SSH alias matched to this machine. */
  device: string
  branches: Record<string, string | null>
}

export interface RemoteProjectFileContent {
  path: string
  content: string
  size: number
  binary?: boolean
  truncated?: boolean
}

export interface RemoteProjectFileWriteResult {
  path: string
  size: number
}

export interface RemoteProjectGitFile {
  path: string
  status: string
  staged: boolean
}

export interface RemoteProjectGitState {
  repo: boolean
  branch?: string
  files: RemoteProjectGitFile[]
  diff?: string
  diffPath?: string
  diffTruncated?: boolean
}

export type RemoteSessionItemKind =
  | 'user' | 'assistant' | 'compaction' | 'notice' | 'context' | 'trigger'
  | 'turn-error' | 'turn-max-tokens' | 'retry' | 'command'

export interface RemoteSessionContextChange {
  action?: string
  path: string
}

export interface RemoteSessionContextInfo {
  kind?: string
  form?: string
  baseline?: boolean
  changes?: RemoteSessionContextChange[]
  labels?: string[]
  name?: string
  summary?: string
  senderSessionId?: string
  senderName?: string
  stopReason?: string
  provider?: string
}

/** One durable turn boundary in the remote session. */
export interface RemoteSessionTurn {
  turn: number
  startedAt?: number
  endedAt?: number
  reason?: string
  error?: { message: string; code?: string }
}

/** One item of the model-authored todo snapshot. */
export interface RemoteSessionTodo {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

/** Correlated model-retry attempt facts. */
export interface RemoteSessionRetryInfo {
  retryId: string
  retry: number
  maxRetries?: number
  delayMs: number
  message: string
  code?: string
  state: 'scheduled' | 'started' | 'cancelled'
  provider?: string
}

/** One slash-command run and its outcome. */
export interface RemoteSessionCommandInfo {
  commandId: string
  name: string
  args?: string
  status: 'running' | 'success' | 'error'
  output?: string
}

export interface RemoteSessionErrorInfo {
  message: string
  code?: string
}

export interface RemoteSessionItem {
  seq: number
  updatedSeq?: number
  time: number
  kind: RemoteSessionItemKind
  turn?: number
  step?: number
  text: string
  sourceKind?: string
  context?: RemoteSessionContextInfo
  images?: RemoteSessionImage[]
  reasoning?: string
  toolCalls?: RemoteSessionToolCall[]
  model?: string
  provider?: string
  usage?: RemoteSessionTokenUsage
  interrupted?: boolean
  error?: RemoteSessionErrorInfo
  retry?: RemoteSessionRetryInfo
  command?: RemoteSessionCommandInfo
  truncated?: boolean
  totalBytes?: number
}

export type RemoteSessionTransportMode =
  | 'remote-projected'
  | 'local-projected'
  | 'cache'
  | 'unchanged'

export interface RemoteSessionTransportMeta {
  mode: RemoteSessionTransportMode
  compressed: boolean
  wireBytes: number
  durationMs: number
}

export interface RemoteWorkingDirectoryHost {
  id: string
  cwd: string
}

export interface RemoteSessionPage {
  alias: string
  sessionId: string
  cwd?: string
  workingDirectory?: string | null
  workingDirectoryHost?: RemoteWorkingDirectoryHost | null
  title?: string
  fileVersion?: string
  unchanged: boolean
  items: RemoteSessionItem[]
  earliestSeq: number | null
  latestSeq: number | null
  hasMoreBefore: boolean
  totalItems: number
  running: boolean
  model?: string
  provider?: string
  reasoningEffort?: string
  permissionMode?: 'workspace-write' | 'danger-full-access' | 'read-only'
  agentPreset?: string
  stats?: RemoteSessionStats
  turns?: RemoteSessionTurn[]
  todos?: RemoteSessionTodo[]
  contextWindow?: number
  transport: RemoteSessionTransportMeta
}

export type RemoteTurnLiveEvent =
  | { kind: 'session'; sessionId: string }
  | { kind: 'delta'; text: string; reasoning?: string }
  | { kind: 'tool_start'; callId?: string; name: string; arguments?: string }
  | { kind: 'tool_end'; callId?: string; name: string; output?: string; isError?: boolean }
  | { kind: 'status'; text: string }

export type RemoteProjectsClientFrame =
  | { type: 'subscribe'; alias: string; sessionId: string; afterSeq?: number; fileVersion?: string; limit?: number }
  | { type: 'unsubscribe'; alias: string; sessionId: string }
  | {
      type: 'send'
      requestId: string
      alias: string
      cwd: string
      sessionId?: string
      prompt: string
      /** Host-local prompt image upload ids; prompt may be empty when images are present. */
      images?: string[]
      permissionMode?: string
      provider?: string
      model?: string
      reasoningEffort?: string
      agentPreset?: string
      mode?: 'queue' | 'steer'
      stream?: boolean
    }
  | { type: 'cancel'; runId: string; alias?: string; sessionId?: string }
  | { type: 'cancel-session'; alias: string; sessionId: string }
  | { type: 'ping' }

export type RemoteProjectsServerFrame =
  | { type: 'snapshot'; page: RemoteSessionPage }
  | {
      type: 'delta'
      alias: string
      sessionId: string
      items: RemoteSessionItem[]
      latestSeq: number | null
      fileVersion?: string
      running: boolean
      title?: string
      model?: string
      provider?: string
      reasoningEffort?: string
      permissionMode?: 'workspace-write' | 'danger-full-access' | 'read-only'
      agentPreset?: string
      stats?: RemoteSessionStats
      turns?: RemoteSessionTurn[]
      todos?: RemoteSessionTodo[]
      contextWindow?: number
      transport: RemoteSessionTransportMeta
    }
  | { type: 'turn_started'; requestId: string; runId: string; alias: string; cwd: string; sessionId?: string }
  | { type: 'turn_event'; runId: string; alias: string; sessionId?: string; event: RemoteTurnLiveEvent }
  | {
      type: 'turn_done'
      runId: string
      requestId: string
      alias: string
      sessionId?: string
      ok: boolean
      finalText?: string
      error?: string
      cancelled?: boolean
      durationMs: number
    }
  | { type: 'status'; alias: string; sessionId: string; state: 'watching' | 'paused' | 'error'; error?: string }
  | { type: 'error'; requestId?: string; error: string }
  | { type: 'pong' }
