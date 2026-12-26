/**
 * Client-side reactive controller for multi-device remote project aggregation,
 * device selection, resumable incremental session streaming, and interactive remote turns.
 */

import type {
  MirrorTargetSummary,
  RemoteDeviceConfig,
  RemoteDeviceConfigPatch,
  RemoteDeviceSnapshot,
  RemoteModelSelection,
  RemoteProjectFileMatch,
  RemoteProjectSkill,
  RemotePromptImageMediaType,
  RemotePromptImageUploadReceipt,
  RemoteProjectsClientFrame,
  RemoteProjectsConfig,
  RemoteProjectsServerFrame,
  RemoteProjectFileContent,
  RemoteProjectGitState,
  RemoteSessionActionRequest,
  RemoteSessionActionResponse,
  RemoteSessionItem,
  RemoteSessionPage,
  RemoteSessionReading,
  RemoteSessionStats,
  RemoteSessionTodo,
  RemoteSessionTransportMeta,
  RemoteSessionTurn,
  RemoteWorkingDirectoryHost,
  RemoteHarnessCatalog,
  RemoteHarnessLaunchParams,
  RemoteHarnessOptionSet,
  RemoteHarnessOptionsParams,
  RemoteHarnessPermissionMode,
  RemoteHarnessSource,
} from '../../protocol.ts'
import type { RemoteProjectsStreamConnection } from '../api.ts'
import { tt } from '../panel/helpers.ts'
import { REMOTE_PROMPT_IMAGE_MAX_COUNT, REMOTE_PROMPT_IMAGE_MAX_TOTAL_BYTES } from '../../protocol.ts'
import { localWorkingDirectoryOf } from '../../remote-projects/working-directory.ts'
import type { RemoteProjectsTogglePreference } from './preferences.ts'

export const SSH_REMOTE_SESSION_PANEL_ID = 'ssh-remote-session' as const
const SELECTED_DEVICE_STORAGE_KEY = 'dsh-ssh:selected-device'
const HERO_DEVICE_STORAGE_KEY = 'dsh-ssh:hero-device'
const HARNESS_SESSION_DEVICES_KEY = 'dsh-ssh:harness-session-devices'
const HARNESS_SESSION_DEVICES_LIMIT = 100
const HARNESS_CATALOG_CACHE_MS = 30_000
const HARNESS_OPTIONS_CACHE_MS = 30_000
const HEARTBEAT_INTERVAL_MS = 25_000
const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 15_000
const AUTO_REFRESH_MS = 60_000

function incrementedForkTitle(title: string): string {
  const ascii = /^(.*?)\((\d+)\)$/u.exec(title)
  if (ascii?.[1] !== undefined && ascii[2] !== undefined) return `${ascii[1]}(${BigInt(ascii[2]) + 1n})`
  const fullWidth = /^(.*?)\uFF08(\d+)\uFF09$/u.exec(title)
  if (fullWidth?.[1] !== undefined && fullWidth[2] !== undefined) return `${fullWidth[1]}\uFF08${BigInt(fullWidth[2]) + 1n}\uFF09`
  return `${title} (1)`
}

function increasedForkTitle(title: string, taken: ReadonlySet<string>): string {
  let next = incrementedForkTitle(title)
  while (taken.has(next)) next = incrementedForkTitle(next)
  return next
}

export type DeviceFilter = 'all' | 'local' | string

export interface RemoteProjectsApi {
  listRemoteProjects(): Promise<{ devices: RemoteDeviceSnapshot[]; config: RemoteProjectsConfig; mirrors?: string[]; mirrorTargets?: MirrorTargetSummary[]; mirrorParents?: Record<string, string>; mirrorModes?: Record<string, string> }>
  syncRemoteProjects(options?: { alias?: string; aliases?: string[]; force?: boolean; signal?: AbortSignal }): Promise<{
    devices: RemoteDeviceSnapshot[]
    device?: RemoteDeviceSnapshot
    mirrors?: string[]
    mirrorTargets?: MirrorTargetSummary[]
    mirrorParents?: Record<string, string>
    mirrorModes?: Record<string, string>
  }>
  patchRemoteDeviceConfig(patch: RemoteDeviceConfigPatch): Promise<{
    device: RemoteDeviceConfig
    devices: RemoteDeviceSnapshot[]
    config: RemoteProjectsConfig
  }>
  addRemotePinnedProject(alias: string, path: string, title?: string): Promise<{
    device: RemoteDeviceConfig
    devices: RemoteDeviceSnapshot[]
    config: RemoteProjectsConfig
  }>
  removeRemotePinnedProject(alias: string, path: string): Promise<{
    device: RemoteDeviceConfig
    devices: RemoteDeviceSnapshot[]
    config: RemoteProjectsConfig
  }>
  readRemoteSession(params: {
    alias: string
    sessionId: string
    limit?: number
    beforeSeq?: number
    afterSeq?: number
    fileVersion?: string
  }): Promise<RemoteSessionPage>
  listRemoteProjectFiles?(params: {
    alias: string
    cwd: string
    query?: string
    limit?: number
  }): Promise<RemoteProjectFileMatch[]>
  listRemoteProjectSkills?(params: {
    alias: string
    cwd: string
  }): Promise<RemoteProjectSkill[]>
  uploadRemotePromptImage?(params: {
    mediaType: RemotePromptImageMediaType
    name?: string
    dataBase64: string
  }): Promise<RemotePromptImageUploadReceipt>
  discardRemotePromptImage?(params: { id: string }): Promise<void>
  readRemoteSessionAttachment?(params: { alias: string; attachmentId: string }): Promise<string>
  sessionMeta?(paths: string[], alias?: string): Promise<{ device: string; branches: Record<string, string | null> }>
  readRemoteProjectFile?(params: { alias: string; cwd: string; path: string }): Promise<RemoteProjectFileContent>
  writeRemoteProjectFile?(params: { alias: string; cwd: string; path: string; content: string }): Promise<{ path: string; size: number }>
  readRemoteProjectGit?(params: { alias: string; cwd: string; path?: string }): Promise<RemoteProjectGitState>
  forkRemoteSideSession?(params: { alias: string; sessionId: string }): Promise<string>
  mirrorRemoteSession?(params: { alias: string; sessionId: string }): Promise<{
    sessionId: string
    mirrorSessionIds: string[]
    title?: string
    mirrorTargets?: MirrorTargetSummary[]
    mirrorParents?: Record<string, string>
    mirrorModes?: Record<string, string>
  }>
  createMirrorSession?(params: {
    alias: string
    cwd: string
    agentPreset?: string
    provider?: string
    model?: string
    reasoningEffort?: string
    permissionMode?: string
  }): Promise<{ sessionId: string; mirrorSessionIds: string[]; mirrorTargets?: MirrorTargetSummary[]; mirrorParents?: Record<string, string>; mirrorModes?: Record<string, string> }>
  mutateRemoteSession?(params: RemoteSessionActionRequest): Promise<RemoteSessionActionResponse>
  promptMirrorSession?(params: {
    localSessionId: string
    requestId: string
    mode?: 'queue' | 'steer'
    content?: unknown
    prompt?: string
  }): Promise<{ accepted: true }>
  cancelMirrorSession?(params: { localSessionId: string }): Promise<{ accepted: true }>
  selectMirrorModel?(params: {
    localSessionId: string
    provider: string
    model: string
    reasoningEffort?: string
  }): Promise<{ selected: { provider: string; model: string; reasoningEffort?: string } }>
  listRemoteHarnessCatalog?(): Promise<RemoteHarnessCatalog>
  getRemoteHarnessOptions?(params: RemoteHarnessOptionsParams): Promise<RemoteHarnessOptionSet>
  launchRemoteHarness?(params: RemoteHarnessLaunchParams): Promise<{ sessionId: string }>
  ls?(alias: string, path: string): Promise<RemoteDirectoryEntry[]>
  openRemoteProjectsStream(): RemoteProjectsStreamConnection
}

export type RemoteRightPanelTab = 'guide' | 'files' | 'side' | 'git' | 'tasks' | 'context' | 'file'

export interface RemoteDirectoryEntry {
  name: string
  type: 'dir' | 'file' | 'other'
  size?: number
  mtimeMs?: number
}

export interface RemoteRightPanelState {
  open: boolean
  tab: RemoteRightPanelTab
  filePath: string | null
  fileContent: string | null
  fileBinary: boolean
  fileTruncated: boolean
  fileSize: number
  fileDirty: boolean
  git: RemoteProjectGitState | null
  diffPath: string | null
  loading: boolean
  error: string | null
}

export interface StreamingToolState {
  callId?: string
  name: string
  arguments?: string
  output?: string
  isError?: boolean
  done: boolean
}

export interface StreamingTurnState {
  requestId: string
  runId: string | null
  prompt: string
  images?: readonly RemoteDraftImage[]
  text: string
  reasoning: string
  tools: StreamingToolState[]
  startedAt: number
}

export interface RemoteDraftImage {
  id: string
  mediaType: RemotePromptImageMediaType
  name?: string
  dataBase64: string
  bytes: number
}

export interface QueuedRemotePrompt {
  id: string
  prompt: string
  images: readonly RemoteDraftImage[]
  createdAt: number
}

export type RemoteSubmitMode = 'queue' | 'steer'

export interface ActiveRemoteSession {
  alias: string
  projectPath: string
  projectTitle: string
  sessionId: string | null
  title: string
  cwd: string
  workingDirectory?: string | null
  workingDirectoryHost?: RemoteWorkingDirectoryHost | null
  model?: string
  provider?: string
  reasoningEffort?: string
  modelOverride?: RemoteModelSelection
  agentPreset?: string
  permissionOverridden?: boolean
  stats?: RemoteSessionStats
  turns?: RemoteSessionTurn[]
  todos?: RemoteSessionTodo[]
  contextWindow?: number
  branch?: string | null
  rightPanel: RemoteRightPanelState
  turnStartedAt?: number
  fileVersion?: string
  running: boolean
  items: RemoteSessionItem[]
  earliestSeq: number | null
  latestSeq: number | null
  hasMoreBefore: boolean
  totalItems: number
  loading: boolean
  loadingMore: boolean
  error: string | null
  errorSource: 'read' | 'send' | null
  watchState: 'idle' | 'connecting' | 'watching' | 'error'
  transport?: RemoteSessionTransportMeta
  streamingTurn: StreamingTurnState | null
  queuedPrompts: QueuedRemotePrompt[]
  draftPrompt: string
  draftImages: RemoteDraftImage[]
  permissionMode: 'workspace-write' | 'danger-full-access' | 'read-only'
}

export interface RemoteRenameRequest {
  alias: string
  sessionId: string
  displayTitle: string
  projectPath: string
  projectTitle: string
}

export interface RemoteArchiveActivityItem {
  kind: string
  items?: ReadonlyArray<{ id?: string; label?: string }>
}

export interface RemoteArchiveConfirmRequest {
  alias: string
  sessionId: string
  displayTitle: string
  activity: ReadonlyArray<RemoteArchiveActivityItem>
}

export interface RemoteProjectsSnapshot {
  selectedDevice: DeviceFilter
  heroDevice: string
  heroWorkspace: { alias: string; path: string; title: string } | null
  heroModel: RemoteModelSelection | null
  heroPermissionMode: 'workspace-write' | 'danger-full-access' | 'read-only'
  heroAgentPreset: string | null
  heroHarness: HeroHarnessSelection | null
  heroHarnessModel: string | null
  heroHarnessEffort: string | null
  heroHarnessPermissions: RemoteHarnessPermissionMode
  heroHarnessSessionMode: string | null
  heroHarnessCatalog: RemoteHarnessCatalog
  heroHarnessCatalogLoading: boolean
  heroHarnessOptions: RemoteHarnessOptionSet | null
  heroHarnessOptionsLoading: boolean
  heroHarnessOptionsError: string | null
  heroHarnessError: string | null
  heroHarnessLaunching: boolean
  heroBranch: string | null
  devices: RemoteDeviceSnapshot[]
  config: RemoteProjectsConfig
  syncingAliases: ReadonlySet<string>
  deviceError: string | null
  panelActive: boolean
  activeSession: ActiveRemoteSession | null
  mirrorSessionIds: ReadonlySet<string>
  activeMirrorKey: string | null
  renameRequest: RemoteRenameRequest | null
  archiveConfirmRequest: RemoteArchiveConfirmRequest | null
  addProjectDialogOpen: boolean
  addProjectDefaultAlias: string | null
  workspaceHeaderAddActive: boolean
}

export interface RemoteProjectsNavigation {
  selectPanel(panelId: string | null): void
  openSshPanel(tab?: 'hosts' | 'projects' | 'terminal', alias?: string): void
  openNativeSession?(sessionId: string): void
  ensureSessionListed?(sessionId: string): Promise<void>
}

export interface RemoteProjectsControllerOptions {
  autoRefresh?: RemoteProjectsTogglePreference
}

export interface HeroHarnessSelection {
  key: string
  source: RemoteHarnessSource
  label: string
  adapter: string
}

export interface HeroHarnessDefaults {
  model?: string
  reasoningEffort?: string
  permissions?: RemoteHarnessPermissionMode
  sessionMode?: string
}

interface HarnessSessionDeviceTarget {
  alias: string
  projectPath: string
}

function emptyHarnessCatalog(): RemoteHarnessCatalog {
  return { available: false, adapters: [], profiles: [] }
}

function readStoredHarnessDevices(): Map<string, HarnessSessionDeviceTarget> {
  const out = new Map<string, HarnessSessionDeviceTarget>()
  try {
    const raw = globalThis.localStorage?.getItem(HARNESS_SESSION_DEVICES_KEY)
    if (raw === null || raw === undefined || raw === '') return out
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return out
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (id === '' || typeof value !== 'object' || value === null) continue
      const row = value as { alias?: unknown; projectPath?: unknown }
      if (typeof row.alias !== 'string' || row.alias === '' || typeof row.projectPath !== 'string' || row.projectPath === '') continue
      if (out.size >= HARNESS_SESSION_DEVICES_LIMIT) break
      out.set(id, { alias: row.alias, projectPath: row.projectPath })
    }
  } catch { /* Storage unavailable or malformed. */ }
  return out
}

function writeStoredHarnessDevices(devices: Map<string, HarnessSessionDeviceTarget>): void {
  try {
    globalThis.localStorage?.setItem(HARNESS_SESSION_DEVICES_KEY, JSON.stringify(Object.fromEntries(devices)))
  } catch { /* Ignore storage write errors. */ }
}

function harnessLaunchRequestId(): string {
  try {
    const uuid: string | undefined = globalThis.crypto?.randomUUID?.()
    if (uuid !== undefined && uuid !== '') return uuid
  } catch { /* fall through */ }
  return 'harness-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}

function readStoredDeviceFilter(): DeviceFilter {
  try {
    const raw = globalThis.localStorage?.getItem(SELECTED_DEVICE_STORAGE_KEY)
    if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  } catch {
    // Storage unavailable in restricted contexts.
  }
  return 'all'
}

function writeStoredDeviceFilter(value: DeviceFilter): void {
  try {
    globalThis.localStorage?.setItem(SELECTED_DEVICE_STORAGE_KEY, value)
  } catch {
    // Ignore storage write errors.
  }
}

function readStoredHeroDevice(): string {
  try {
    const raw = globalThis.localStorage?.getItem(HERO_DEVICE_STORAGE_KEY)
    if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  } catch {
    // Storage unavailable in restricted contexts.
  }
  return 'local'
}

function writeStoredHeroDevice(value: string): void {
  try {
    globalThis.localStorage?.setItem(HERO_DEVICE_STORAGE_KEY, value)
  } catch {
    // Ignore storage write errors.
  }
}

function mergeSessionItems(existing: readonly RemoteSessionItem[], incoming: readonly RemoteSessionItem[]): RemoteSessionItem[] {
  if (incoming.length === 0) return [...existing]
  const bySeq = new Map<number, RemoteSessionItem>()
  for (const item of existing) bySeq.set(item.seq, item)
  for (const item of incoming) bySeq.set(item.seq, item)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

function projectExpandKey(alias: string, projectId: string): string {
  return `${alias}\0${projectId}`
}

function createRightPanelState(): RemoteRightPanelState {
  return {
    open: false,
    tab: 'guide',
    filePath: null,
    fileContent: null,
    fileBinary: false,
    fileTruncated: false,
    fileSize: 0,
    fileDirty: false,
    git: null,
    diffPath: null,
    loading: false,
    error: null,
  }
}

export class RemoteProjectsController {
  private readonly api: RemoteProjectsApi
  private readonly nav: RemoteProjectsNavigation
  private sideController: RemoteProjectsController | null = null
  private sideSessionKey: string | null = null
  private sideForkPromise: Promise<RemoteProjectsController> | null = null
  private readonly listeners = new Set<() => void>()

  private selectedDevice: DeviceFilter = readStoredDeviceFilter()
  private heroDevice = readStoredHeroDevice()
  private heroWorkspace: { alias: string; path: string; title: string } | null = null
  private heroModel: RemoteModelSelection | null = null
  private heroPermissionMode: 'workspace-write' | 'danger-full-access' | 'read-only' = 'workspace-write'
  private heroAgentPreset: string | null = null
  private heroHarness: HeroHarnessSelection | null = null
  private heroHarnessModel: string | null = null
  private heroHarnessEffort: string | null = null
  private heroHarnessPermissions: RemoteHarnessPermissionMode = 'auto'
  private heroHarnessSessionMode: string | null = null
  private heroHarnessCatalog: RemoteHarnessCatalog = emptyHarnessCatalog()
  private heroHarnessCatalogLoading = false
  private heroHarnessCatalogInFlight: Promise<void> | null = null
  private heroHarnessCatalogAt = Number.NEGATIVE_INFINITY
  private heroHarnessOptions: RemoteHarnessOptionSet | null = null
  private heroHarnessOptionsLoading = false
  private heroHarnessOptionsError: string | null = null
  private heroHarnessOptionsKey = ''
  private heroHarnessOptionsAt = Number.NEGATIVE_INFINITY
  private heroHarnessOptionsRequest = 0
  private heroHarnessOptionsInFlightKey = ''
  private heroHarnessOptionsInFlightGen = 0
  private heroHarnessOptionsInFlight: Promise<void> | null = null
  private heroHarnessError: string | null = null
  private heroHarnessLaunchSeq = 0
  private heroHarnessActiveLaunchSeq: number | null = null
  private readonly harnessSessionDevices: Map<string, HarnessSessionDeviceTarget> = readStoredHarnessDevices()
  private heroBranch: string | null = null
  private heroBranchRequest = 0
  private devices: RemoteDeviceSnapshot[] = []
  private config: RemoteProjectsConfig = { version: 1, devices: [] }
  private loadingDevices = false
  private syncInFlight = new Map<string, number>()
  private readonly syncRequests = new Set<{ controller: AbortController; aliases: Set<string> }>()
  private readonly autoRefresh: RemoteProjectsTogglePreference | undefined
  private autoRefreshUnsubscribe: (() => void) | undefined
  private deviceError: string | null = null
  private mirrorSessionIds = new Set<string>()
  private mirrorTargets = new Map<string, { alias: string; remoteId: string }>()
  private mirrorParents = new Map<string, string>()
  private mirrorModes = new Map<string, string>()
  private mainViewLocalId: string | null = null
  private renameRequest: RemoteRenameRequest | null = null
  private archiveConfirmRequest: RemoteArchiveConfirmRequest | null = null
  private expandedProjects = new Set<string>()
  private panelActive = false
  private pausedByVisibility = false
  private activeSession: ActiveRemoteSession | null = null
  private addProjectDialogOpen = false
  private workspaceHeaderAddActive = false
  private addProjectDefaultAlias: string | null = null

  private stream: RemoteProjectsStreamConnection | null = null
  private streamReady = false
  private pendingFrames: RemoteProjectsClientFrame[] = []
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private refreshTimer: ReturnType<typeof setInterval> | undefined
  private requestCounter = 0
  private queueCounter = 0
  private pendingPromptSends = new Map<string, {
    prompt: string
    images: RemoteDraftImage[]
    restore: 'draft' | 'queue'
    queuedItem?: QueuedRemotePrompt
  }>()
  private disposed = false
  private transportErrorMessage: string | null = null
  private loadedOnce = false
  private visibilityListener: (() => void) | undefined

  private snapshot: RemoteProjectsSnapshot

  constructor(api: RemoteProjectsApi, nav: RemoteProjectsNavigation, options: RemoteProjectsControllerOptions = {}) {
    this.api = api
    this.nav = nav
    this.autoRefresh = options.autoRefresh
    this.snapshot = this.buildSnapshot()
    this.autoRefreshUnsubscribe = this.autoRefresh?.subscribe(() => { this.syncAutoRefreshTimer() })
    if (this.heroDevice !== 'local') void this.refreshHeroHarnessCatalog()

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      this.visibilityListener = () => {
        if (this.disposed) return
        if (document.visibilityState === 'hidden') {
          if (this.panelActive && this.activeSession?.sessionId) {
            this.pausedByVisibility = true
            this.pauseActiveWatch()
          }
          return
        }
        if (document.visibilityState === 'visible') {
          if (this.panelActive && this.activeSession?.sessionId && (this.pausedByVisibility || this.activeSession.watchState !== 'watching')) {
            this.pausedByVisibility = false
            this.ensureStreamAndSubscribe()
          } else {
            this.pausedByVisibility = false
          }
          this.refreshEnabledDevices()
        }
      }
      document.addEventListener('visibilitychange', this.visibilityListener)
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): RemoteProjectsSnapshot => this.snapshot

  private buildSnapshot(): RemoteProjectsSnapshot {
    return {
      selectedDevice: this.selectedDevice,
      heroDevice: this.heroDevice,
      heroWorkspace: this.heroWorkspace,
      heroModel: this.heroModel,
      heroPermissionMode: this.heroPermissionMode,
      heroAgentPreset: this.heroAgentPreset,
      heroHarness: this.heroHarness === null ? null : { ...this.heroHarness },
      heroHarnessModel: this.heroHarnessModel,
      heroHarnessEffort: this.heroHarnessEffort,
      heroHarnessPermissions: this.heroHarnessPermissions,
      heroHarnessSessionMode: this.heroHarnessSessionMode,
      heroHarnessCatalog: this.heroHarnessCatalog,
      heroHarnessCatalogLoading: this.heroHarnessCatalogLoading,
      heroHarnessOptions: this.heroHarnessOptions,
      heroHarnessOptionsLoading: this.heroHarnessOptionsLoading,
      heroHarnessOptionsError: this.heroHarnessOptionsError,
      heroHarnessError: this.heroHarnessError,
      heroHarnessLaunching: this.heroHarnessActiveLaunchSeq !== null,
      heroBranch: this.heroBranch,
      devices: this.devices,
      config: this.config,
      syncingAliases: new Set(this.syncInFlight.keys()),
      deviceError: this.deviceError,
      panelActive: this.panelActive,
      activeSession: this.activeSession,
      mirrorSessionIds: new Set(this.mirrorSessionIds),
      activeMirrorKey: this.computeActiveMirrorKey(),
      renameRequest: this.renameRequest,
      archiveConfirmRequest: this.archiveConfirmRequest,
      addProjectDialogOpen: this.addProjectDialogOpen,
      addProjectDefaultAlias: this.addProjectDefaultAlias,
      workspaceHeaderAddActive: this.workspaceHeaderAddActive,
    }
  }

  private commit(): void {
    this.snapshot = this.buildSnapshot()
    for (const fn of [...this.listeners]) fn()
  }

  private seenProjects = new Set<string>()

  private applyDevices(devices: RemoteDeviceSnapshot[], config?: RemoteProjectsConfig): void {
    this.devices = devices
    const active = this.activeSession
    if (active !== null && active.streamingTurn !== null) {
      this.syncRunningToDevices(active.alias, active.sessionId, true)
    }
    if (config !== undefined) this.config = config
    for (const dev of devices) {
      const projectKeys = dev.projects.map(proj => projectExpandKey(dev.alias, proj.id))
      if (dev.ungroupedSessions.length > 0) projectKeys.push(projectExpandKey(dev.alias, '__ungrouped__'))
      for (const key of projectKeys) {
        if (this.seenProjects.has(key)) continue
        this.seenProjects.add(key)
        this.expandedProjects.add(key)
      }
    }
    // If selectedDevice references a removed host, fall back gracefully to 'all'.
    if (this.selectedDevice !== 'all' && this.selectedDevice !== 'local') {
      if (devices.length > 0 && !devices.some(d => d.alias === this.selectedDevice)) {
        this.selectedDevice = 'all'
        writeStoredDeviceFilter('all')
      }
    }
    if (this.heroDevice !== 'local' && !devices.some(d => d.alias === this.heroDevice)) {
      this.heroDevice = 'local'
      this.heroWorkspace = null
      this.heroModel = null
      this.heroAgentPreset = null
      this.heroBranch = null
      this.resetHeroHarness()
      writeStoredHeroDevice('local')
    }
  }

  async ensureLoaded(): Promise<void> {
    if (this.loadedOnce || this.loadingDevices || this.disposed) return
    this.loadedOnce = true
    this.syncAutoRefreshTimer()
    await this.loadDevices({ syncStale: true })
  }

  private syncAutoRefreshTimer(): void {
    const enabled = this.autoRefresh?.get() === true
    if (!enabled || this.disposed || !this.loadedOnce) {
      if (this.refreshTimer !== undefined) {
        clearInterval(this.refreshTimer)
        this.refreshTimer = undefined
      }
      return
    }
    if (this.refreshTimer !== undefined || typeof setInterval !== 'function') return
    this.refreshTimer = setInterval(() => { this.refreshEnabledDevices() }, AUTO_REFRESH_MS)
  }

  private refreshEnabledDevices(): void {
    if (this.disposed || !this.loadedOnce || this.autoRefresh?.get() !== true || this.syncInFlight.size > 0) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    const aliases = this.devices.filter(d => d.enabled).map(d => d.alias)
    if (aliases.length === 0) return
    void this.syncDevices({ aliases, force: false })
  }

  async loadDevices(options: { syncStale?: boolean } = {}): Promise<void> {
    if (this.disposed) return
    this.loadingDevices = true
    this.deviceError = null
    this.commit()
    try {
      const res = await this.api.listRemoteProjects()
      if (this.disposed) return
      this.applyDevices(res.devices, res.config)
      this.applyMirrorIds(res.mirrors)
      this.setMirrorTargets(res.mirrorTargets)
      this.setMirrorParents(res.mirrorParents)
      this.setMirrorModes(res.mirrorModes)
      this.loadingDevices = false
      this.commit()

      if (options.syncStale) {
        const toSync = res.devices
          .filter(d => d.enabled && (d.stale || d.status === 'idle'))
          .map(d => d.alias)
        if (toSync.length > 0) {
          void this.syncDevices({ aliases: toSync, force: false })
        }
      }
    } catch (error) {
      if (this.disposed) return
      this.loadingDevices = false
      this.deviceError = error instanceof Error ? error.message : String(error)
      this.commit()
    }
  }

  async syncDevices(options: { alias?: string; aliases?: string[]; force?: boolean } = {}): Promise<void> {
    if (this.disposed) return
    const targets = [...new Set(options.alias !== undefined
      ? [options.alias]
      : (options.aliases !== undefined
        ? options.aliases
        : this.devices.filter(d => d.enabled).map(d => d.alias)))]
    if (targets.length === 0) return
    const request = { controller: new AbortController(), aliases: new Set(targets) }
    this.syncRequests.add(request)

    for (const alias of targets) this.syncInFlight.set(alias, (this.syncInFlight.get(alias) ?? 0) + 1)
    this.deviceError = null
    this.commit()

    try {
      const res = await this.api.syncRemoteProjects({ ...options, signal: request.controller.signal })
      if (this.disposed) return
      this.applyDevices(res.devices)
      this.applyMirrorIds(res.mirrors)
      this.setMirrorTargets(res.mirrorTargets)
      this.setMirrorParents(res.mirrorParents)
      this.setMirrorModes(res.mirrorModes)
    } catch (error) {
      if (this.disposed) return
      if (request.controller.signal.aborted) return
      this.deviceError = error instanceof Error ? error.message : String(error)
    } finally {
      this.syncRequests.delete(request)
      for (const alias of targets) {
        const remaining = (this.syncInFlight.get(alias) ?? 1) - 1
        if (remaining > 0) this.syncInFlight.set(alias, remaining)
        else this.syncInFlight.delete(alias)
      }
      if (!this.disposed) this.commit()
    }
  }

  cancelSync(alias?: string): void {
    for (const request of this.syncRequests) {
      if (alias === undefined || request.aliases.has(alias)) request.controller.abort()
    }
  }

  selectDevice(device: DeviceFilter): void {
    this.selectedDevice = device
    writeStoredDeviceFilter(device)
    this.commit()
  }

  selectHeroDevice(device: string): void {
    const next = device === 'all' ? 'local' : device
    if (this.heroDevice === next) return
    this.heroDevice = next
    this.heroModel = null
    this.heroPermissionMode = 'workspace-write'
    this.heroAgentPreset = null
    this.resetHeroHarness()
    this.heroBranch = null
    if (this.heroWorkspace !== null && this.heroWorkspace.alias !== next) this.heroWorkspace = null
    writeStoredHeroDevice(next)
    this.commit()
    if (next !== 'local') {
      void this.refreshHeroHarnessCatalog()
    }
  }

  selectHeroWorkspace(target: { alias: string; projectPath: string; projectTitle: string }): void {
    this.heroHarnessLaunchSeq += 1
    this.heroWorkspace = { alias: target.alias, path: target.projectPath, title: target.projectTitle }
    this.heroBranch = null
    this.commit()
    void this.refreshHeroBranch()
    if (this.heroHarness !== null) void this.refreshHeroHarnessOptions(true)
  }

  selectHeroModel(selection: RemoteModelSelection | null): void {
    this.heroModel = selection === null ? null : { ...selection }
    this.commit()
  }

  selectHeroPermissionMode(mode: 'workspace-write' | 'danger-full-access' | 'read-only'): void {
    this.heroPermissionMode = mode
    this.commit()
  }

  selectHeroAgentPreset(id: string | null): void {
    this.heroAgentPreset = id === null || id.trim() === '' ? null : id.trim()
    this.clearHeroHarnessSelection()
    this.commit()
  }

  selectHeroHarness(selection: HeroHarnessSelection | null, defaults: HeroHarnessDefaults = {}): void {
    if (selection === null) {
      this.clearHeroHarnessSelection()
      this.commit()
      return
    }
    this.heroHarnessLaunchSeq += 1
    this.heroHarness = { ...selection, source: { ...selection.source } as RemoteHarnessSource }
    this.heroHarnessModel = defaults.model !== undefined && defaults.model.trim() !== '' ? defaults.model.trim() : null
    this.heroHarnessEffort = defaults.reasoningEffort !== undefined && defaults.reasoningEffort.trim() !== '' ? defaults.reasoningEffort.trim() : null
    this.heroHarnessPermissions = defaults.permissions ?? 'auto'
    this.heroHarnessSessionMode = defaults.sessionMode !== undefined && defaults.sessionMode.trim() !== '' ? defaults.sessionMode.trim() : null
    this.resetHeroHarnessOptionsState()
    this.heroHarnessError = null
    this.commit()
    void this.refreshHeroHarnessOptions()
  }

  selectHeroHarnessModel(patch: { model?: string | null; reasoningEffort?: string | null; sessionMode?: string | null }): void {
    if (patch.model !== undefined) this.heroHarnessModel = patch.model !== null && patch.model.trim() !== '' ? patch.model.trim() : null
    if (patch.reasoningEffort !== undefined) this.heroHarnessEffort = patch.reasoningEffort !== null && patch.reasoningEffort.trim() !== '' ? patch.reasoningEffort.trim() : null
    if (patch.sessionMode !== undefined) this.heroHarnessSessionMode = patch.sessionMode !== null && patch.sessionMode.trim() !== '' ? patch.sessionMode.trim() : null
    this.commit()
    if (patch.model !== undefined) void this.refreshHeroHarnessOptions()
  }

  selectHeroHarnessPermissions(mode: RemoteHarnessPermissionMode): void {
    if (mode !== 'auto' && mode !== 'manual') return
    this.heroHarnessPermissions = mode
    this.commit()
  }

  clearHeroHarnessError(): void {
    if (this.heroHarnessError === null) return
    this.heroHarnessError = null
    this.commit()
  }

  rejectHeroHarnessImages(): void {
    this.heroHarnessError = tt('projects.hero.harnessTextOnly')
    this.commit()
  }

  harnessDeviceForSession(sessionId: string): HarnessSessionDeviceTarget | undefined {
    return this.harnessSessionDevices.get(sessionId)
  }

  private clearHeroHarnessSelection(): void {
    this.heroHarnessLaunchSeq += 1
    this.heroHarness = null
    this.heroHarnessError = null
    this.resetHeroHarnessOptionsState()
  }

  private resetHeroHarnessOptionsState(): void {
    this.heroHarnessOptions = null
    this.heroHarnessOptionsLoading = false
    this.heroHarnessOptionsError = null
    this.heroHarnessOptionsKey = ''
    this.heroHarnessOptionsAt = Number.NEGATIVE_INFINITY
    this.heroHarnessOptionsRequest += 1
    this.heroHarnessOptionsInFlight = null
    this.heroHarnessOptionsInFlightKey = ''
    this.heroHarnessOptionsInFlightGen = 0
  }

  private resetHeroHarness(): void {
    this.clearHeroHarnessSelection()
    this.heroHarnessModel = null
    this.heroHarnessEffort = null
    this.heroHarnessPermissions = 'auto'
    this.heroHarnessSessionMode = null
  }

  refreshHeroHarnessCatalog(force = false): Promise<void> {
    if (typeof this.api.listRemoteHarnessCatalog !== 'function' || this.disposed) return Promise.resolve()
    if (this.heroHarnessCatalogInFlight !== null) return this.heroHarnessCatalogInFlight
    if (!force && Date.now() - this.heroHarnessCatalogAt < HARNESS_CATALOG_CACHE_MS) return Promise.resolve()
    const load = this.api.listRemoteHarnessCatalog
    this.heroHarnessCatalogLoading = true
    this.commit()
    let tracked: Promise<void> | null = null
    tracked = Promise.resolve(load.call(this.api)).then((catalog) => {
      if (this.disposed) return
      this.heroHarnessCatalog = catalog !== undefined && Array.isArray(catalog.adapters) && Array.isArray(catalog.profiles)
        ? catalog
        : emptyHarnessCatalog()
      this.heroHarnessCatalogAt = Date.now()
    }, () => {
      // Keep the last known catalog when a background refresh fails.
    }).finally(() => {
      if (this.disposed) return
      this.heroHarnessCatalogLoading = false
      if (this.heroHarnessCatalogInFlight === tracked) this.heroHarnessCatalogInFlight = null
      this.commit()
    })
    this.heroHarnessCatalogInFlight = tracked
    return tracked
  }

  refreshHeroHarnessOptions(force = false): Promise<void> {
    const harness = this.heroHarness
    const workspace = this.heroWorkspace
    if (harness === null || workspace === null || workspace.alias !== this.heroDevice || typeof this.api.getRemoteHarnessOptions !== 'function') {
      if (this.heroHarnessOptions !== null || this.heroHarnessOptionsLoading) {
        this.heroHarnessOptions = null
        this.heroHarnessOptionsLoading = false
        this.heroHarnessOptionsKey = ''
        this.heroHarnessOptionsRequest += 1
        this.commit()
      }
      return Promise.resolve()
    }
    const key = JSON.stringify([harness.source, workspace.alias, workspace.path, this.heroHarnessModel])
    if (!force && this.heroHarnessOptions !== null && this.heroHarnessOptionsKey === key && Date.now() - this.heroHarnessOptionsAt < HARNESS_OPTIONS_CACHE_MS) {
      return Promise.resolve()
    }
    if (this.heroHarnessOptionsInFlight !== null && this.heroHarnessOptionsInFlightGen === this.heroHarnessOptionsRequest && this.heroHarnessOptionsInFlightKey === key) {
      return this.heroHarnessOptionsInFlight
    }
    const probe = this.api.getRemoteHarnessOptions
    const request = ++this.heroHarnessOptionsRequest
    this.heroHarnessOptionsLoading = true
    this.heroHarnessOptionsError = null
    this.commit()
    const params: RemoteHarnessOptionsParams = {
      alias: workspace.alias,
      cwd: workspace.path,
      source: { ...harness.source },
      ...(this.heroHarnessModel !== null ? { model: this.heroHarnessModel } : {}),
      ...(force ? { refresh: true } : {}),
    }
    let tracked: Promise<void> | null = null
    tracked = Promise.resolve(probe.call(this.api, params)).then((options) => {
      if (this.disposed || request !== this.heroHarnessOptionsRequest) return
      this.heroHarnessOptions = options
      this.heroHarnessOptionsKey = key
      this.heroHarnessOptionsAt = Date.now()
      this.heroHarnessOptionsError = null
    }, (error: unknown) => {
      if (this.disposed || request !== this.heroHarnessOptionsRequest) return
      this.heroHarnessOptionsError = error instanceof Error && error.message !== '' ? error.message : tt('projects.hero.harnessOptionsRetry')
    }).finally(() => {
      if (this.heroHarnessOptionsInFlight === tracked) {
        this.heroHarnessOptionsInFlight = null
        this.heroHarnessOptionsInFlightKey = ''
        this.heroHarnessOptionsInFlightGen = 0
      }
      if (this.disposed || request !== this.heroHarnessOptionsRequest) return
      this.heroHarnessOptionsLoading = false
      this.commit()
    })
    this.heroHarnessOptionsInFlight = tracked
    this.heroHarnessOptionsInFlightKey = key
    this.heroHarnessOptionsInFlightGen = request
    return tracked
  }

  private async refreshHeroBranch(): Promise<void> {
    const workspace = this.heroWorkspace
    if (workspace === null || typeof this.api.sessionMeta !== 'function') return
    const request = ++this.heroBranchRequest
    try {
      const meta = await this.api.sessionMeta([workspace.path], workspace.alias)
      if (this.disposed || request !== this.heroBranchRequest) return
      const current = this.heroWorkspace
      if (current === null || current.alias !== workspace.alias || current.path !== workspace.path) return
      this.heroBranch = meta.branches[workspace.path] ?? null
      this.commit()
    } catch {
      // A branch lookup failure keeps the remote workspace selectable without a branch chip.
    }
  }

  async sendHeroRemotePrompt(
    prompt: string,
    images: readonly Omit<RemoteDraftImage, 'id'>[] = [],
    onSubmitted?: () => void,
  ): Promise<void> {
    if (this.heroHarness !== null) {
      if (images.length > 0) {
        this.rejectHeroHarnessImages()
        return Promise.resolve()
      }
      if (prompt.trim() === '') return Promise.resolve()
      await this.launchHeroHarnessSession(prompt, onSubmitted)
      return
    }
    const target = this.heroWorkspace
    if (target === null || target.alias !== this.heroDevice) return Promise.resolve()
    if (prompt.trim() === '' && images.length === 0) return Promise.resolve()
    const device = this.devices.find(d => d.alias === target.alias)
    const model = this.heroModel ?? device?.defaultModel ?? null
    const agentPreset = this.heroAgentPreset ?? (device?.agentPresets ?? []).find(preset => preset.isDefault === true)?.id ?? null
    const targetProject = { alias: target.alias, projectPath: target.path, projectTitle: target.title }
    const options = {
      ...(model !== null ? {
        provider: model.provider,
        model: model.model,
        ...(model.reasoningEffort !== undefined ? { reasoningEffort: model.reasoningEffort } : {}),
        modelOverride: model,
      } : {}),
      permissionMode: this.heroPermissionMode,
      ...(agentPreset !== null ? { agentPreset } : {}),
    }
    if (images.length === 0 && this.canCreateMirroredRemoteSession() && typeof this.api.promptMirrorSession === 'function') {
      void this.sendMirroredHeroPrompt(prompt, targetProject, options)
      return
    }
    this.startLegacyNewRemoteSession(targetProject, options)
    if (images.length > 0) this.appendDraftImages(images)
    this.setDraftPrompt(prompt)
    this.sendPrompt()
    return Promise.resolve()
  }

  private validatedHarnessEffort(): string | null {
    const effort = this.heroHarnessEffort
    if (effort === null) return null
    const options = this.heroHarnessOptions
    if (options === null) return effort
    const model = this.heroHarnessModel ?? options.currentModel
    const matched = model !== undefined ? options.models.find(item => item.value === model) : undefined
    if (matched?.efforts !== undefined && !matched.efforts.includes(effort)) return null
    return effort
  }

  private recordHarnessSessionDevice(sessionId: string, target: { alias: string; path: string }): void {
    this.harnessSessionDevices.set(sessionId, { alias: target.alias, projectPath: target.path })
    while (this.harnessSessionDevices.size > HARNESS_SESSION_DEVICES_LIMIT) {
      const oldest = this.harnessSessionDevices.keys().next().value
      if (oldest === undefined) break
      this.harnessSessionDevices.delete(oldest)
    }
    writeStoredHarnessDevices(this.harnessSessionDevices)
  }

  private async launchHeroHarnessSession(prompt: string, onSubmitted?: () => void): Promise<void> {
    const harness = this.heroHarness
    const target = this.heroWorkspace
    if (harness === null || target === null || target.alias !== this.heroDevice) return
    if (this.heroHarnessActiveLaunchSeq !== null) return
    if (typeof this.api.launchRemoteHarness !== 'function' || typeof this.nav.openNativeSession !== 'function') {
      this.heroHarnessError = tt('projects.hero.harnessStartFailed')
      this.commit()
      return
    }
    const launch = this.api.launchRemoteHarness
    const effort = this.validatedHarnessEffort()
    const params: RemoteHarnessLaunchParams = {
      alias: target.alias,
      cwd: target.path,
      source: { ...harness.source },
      ...(this.heroHarnessModel !== null ? { model: this.heroHarnessModel } : {}),
      ...(effort !== null ? { reasoningEffort: effort } : {}),
      permissions: this.heroHarnessPermissions,
      ...(this.heroHarnessSessionMode !== null ? { sessionMode: this.heroHarnessSessionMode } : {}),
      firstMessage: prompt,
      requestId: harnessLaunchRequestId(),
    }
    const attempt = ++this.heroHarnessLaunchSeq
    this.heroHarnessActiveLaunchSeq = attempt
    this.heroHarnessError = null
    this.commit()
    try {
      const opened = await launch.call(this.api, params)
      if (this.disposed) return
      this.recordHarnessSessionDevice(opened.sessionId, target)
      if (attempt !== this.heroHarnessLaunchSeq) return
      const prev = this.activeSession
      if (prev !== null) {
        if (prev.sessionId !== null) this.sendOrQueue({ type: 'unsubscribe', alias: prev.alias, sessionId: prev.sessionId })
        this.activeSession = null
        this.panelActive = false
      }
      this.heroHarnessActiveLaunchSeq = null
      this.commit()
      try { onSubmitted?.() } catch { /* Composer already cleared or unmounted. */ }
      try { await this.nav.ensureSessionListed?.(opened.sessionId) } catch { /* openNativeSession still runs */ }
      if (this.disposed || attempt !== this.heroHarnessLaunchSeq) return
      this.nav.openNativeSession(opened.sessionId)
    } catch (error) {
      if (this.disposed || attempt !== this.heroHarnessLaunchSeq) return
      this.heroHarnessError = error instanceof Error && error.message !== '' ? error.message : tt('projects.hero.harnessStartFailed')
    } finally {
      if (this.heroHarnessActiveLaunchSeq === attempt) {
        this.heroHarnessActiveLaunchSeq = null
        if (!this.disposed) this.commit()
      }
    }
  }

  private async sendMirroredHeroPrompt(
    prompt: string,
    target: { alias: string; projectPath: string; projectTitle: string },
    options: {
      provider?: string
      model?: string
      reasoningEffort?: string
      modelOverride?: RemoteModelSelection
      permissionMode?: 'workspace-write' | 'danger-full-access' | 'read-only'
      agentPreset?: string
    },
  ): Promise<void> {
    const sessionId = await this.createMirroredRemoteSession(target, options)
    if (sessionId === null) {
      this.startLegacyNewRemoteSession(target, options)
      this.setDraftPrompt(prompt)
      this.sendPrompt()
      return
    }
    let requestId = ''
    try { requestId = globalThis.crypto?.randomUUID?.() ?? '' } catch { requestId = '' }
    if (requestId === '') requestId = `mirror-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    try {
      if (typeof this.api.promptMirrorSession !== 'function') throw new Error('mirror prompt is unavailable')
      await this.api.promptMirrorSession({
        localSessionId: sessionId,
        requestId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      })
    } catch (error) {
      this.startLegacyNewRemoteSession(target, options)
      this.setDraftPrompt(prompt)
      const active = this.activeSession
      if (active !== null) {
        this.activeSession = { ...active, error: error instanceof Error ? error.message : String(error), errorSource: 'send' }
        this.commit()
      }
    }
  }

  async toggleDeviceEnabled(alias: string, enabled: boolean): Promise<void> {
    if (this.disposed) return
    this.deviceError = null
    this.commit()
    if (!enabled) this.cancelSync(alias)
    try {
      const res = await this.api.patchRemoteDeviceConfig({ alias, enabled })
      if (this.disposed) return
      this.applyDevices(res.devices, res.config)
      this.commit()
      if (enabled) {
        await this.syncDevices({ alias, force: true })
      }
    } catch (error) {
      if (this.disposed) return
      this.deviceError = error instanceof Error ? error.message : String(error)
      this.commit()
    }
  }

  async patchDeviceConfig(patch: RemoteDeviceConfigPatch): Promise<void> {
    if (this.disposed) return
    this.deviceError = null
    this.commit()
    try {
      const res = await this.api.patchRemoteDeviceConfig(patch)
      if (this.disposed) return
      this.applyDevices(res.devices, res.config)
      this.commit()
      if (res.device.enabled) {
        await this.syncDevices({ alias: res.device.alias, force: true })
      }
    } catch (error) {
      if (this.disposed) return
      this.deviceError = error instanceof Error ? error.message : String(error)
      this.commit()
    }
  }

  async addPinnedProject(alias: string, path: string, title?: string): Promise<void> {
    const res = await this.api.addRemotePinnedProject(alias, path, title)
    if (this.disposed) return
    this.applyDevices(res.devices, res.config)
    this.commit()
    await this.syncDevices({ alias, force: true })
  }

  async removePinnedProject(alias: string, path: string): Promise<void> {
    const res = await this.api.removeRemotePinnedProject(alias, path)
    if (this.disposed) return
    this.applyDevices(res.devices, res.config)
    this.commit()
    await this.syncDevices({ alias, force: true })
  }

  async ignoreProject(alias: string, path: string, title?: string): Promise<void> {
    const current = this.config.devices.find(device => device.alias === alias)?.ignoredProjects ?? []
    const ignoredProjects = [
      { path, ...(title !== undefined && title.trim() !== '' ? { title } : {}) },
      ...current.filter(project => project.path !== path),
    ]
    const res = await this.api.patchRemoteDeviceConfig({ alias, ignoredProjects })
    if (this.disposed) return
    this.applyDevices(res.devices, res.config)
    this.commit()
  }

  async restoreIgnoredProject(alias: string, path: string): Promise<void> {
    const current = this.config.devices.find(device => device.alias === alias)?.ignoredProjects ?? []
    const res = await this.api.patchRemoteDeviceConfig({
      alias,
      ignoredProjects: current.filter(project => project.path !== path),
    })
    if (this.disposed) return
    this.applyDevices(res.devices, res.config)
    this.commit()
  }

  toggleProjectExpanded(alias: string, projectId: string): void {
    const key = projectExpandKey(alias, projectId)
    if (this.expandedProjects.has(key)) this.expandedProjects.delete(key)
    else this.expandedProjects.add(key)
    this.commit()
  }

  isProjectExpanded(alias: string, projectId: string): boolean {
    return this.expandedProjects.has(projectExpandKey(alias, projectId))
  }

  openAddProjectDialog(defaultAlias?: string): void {
    this.addProjectDialogOpen = true
    this.addProjectDefaultAlias = defaultAlias ?? (
      this.selectedDevice !== 'all' && this.selectedDevice !== 'local'
        ? this.selectedDevice
        : (this.devices[0]?.alias ?? null)
    )
    this.commit()
  }

  closeAddProjectDialog(): void {
    if (!this.addProjectDialogOpen) return
    this.addProjectDialogOpen = false
    this.commit()
  }

  setWorkspaceHeaderAddActive(active: boolean): void {
    if (this.workspaceHeaderAddActive === active) return
    this.workspaceHeaderAddActive = active
    this.commit()
  }

  private applyMirrorIds(ids: unknown): void {
    if (!Array.isArray(ids)) return
    const next = new Set(this.mirrorSessionIds)
    for (const id of ids) {
      if (typeof id === 'string' && id !== '') next.add(id)
    }
    if (next.size === this.mirrorSessionIds.size) return
    this.mirrorSessionIds = next
  }

  isMirrorSessionId(sessionId: string): boolean {
    return this.mirrorSessionIds.has(sessionId)
  }

  hasMirrorSessions(): boolean {
    return this.mirrorSessionIds.size > 0
  }

  private setMirrorTargets(targets: unknown): void {
    if (!Array.isArray(targets)) return
    const merged = new Map(this.mirrorTargets)
    for (const item of targets) {
      if (item === null || typeof item !== 'object') continue
      const row = item as { localId?: unknown; alias?: unknown; remoteId?: unknown }
      if (typeof row.localId !== 'string' || row.localId === '') continue
      if (typeof row.alias !== 'string' || row.alias === '') continue
      if (typeof row.remoteId !== 'string' || row.remoteId === '') continue
      merged.set(row.localId, { alias: row.alias, remoteId: row.remoteId })
      this.mirrorSessionIds.add(row.localId)
    }
    this.mirrorTargets = merged
  }

  private setMirrorParents(parents: unknown): void {
    if (parents === null || typeof parents !== 'object' || Array.isArray(parents)) return
    const merged = new Map(this.mirrorParents)
    for (const [localId, parentLocalId] of Object.entries(parents)) {
      if (localId !== '' && typeof parentLocalId === 'string' && parentLocalId !== '') {
        merged.set(localId, parentLocalId)
      }
    }
    this.mirrorParents = merged
  }

  private setMirrorModes(modes: unknown): void {
    if (modes === null || typeof modes !== 'object' || Array.isArray(modes)) return
    const merged = new Map(this.mirrorModes)
    for (const [localId, mode] of Object.entries(modes)) {
      if (localId !== '' && (mode === 'continuable' || mode === 'one-shot')) merged.set(localId, mode)
    }
    this.mirrorModes = merged
  }

  mirrorParentLocalId(localSessionId: string): string | undefined {
    return this.mirrorParents.get(localSessionId)
  }

  mirrorModeOf(localSessionId: string): string | undefined {
    return this.mirrorModes.get(localSessionId)
  }

  acceptMirrorMeta(meta: { mirrors?: unknown; mirrorTargets?: unknown; mirrorParents?: unknown; mirrorModes?: unknown }): void {
    if (meta.mirrors !== undefined) this.applyMirrorIds(meta.mirrors)
    if (meta.mirrorTargets !== undefined) this.setMirrorTargets(meta.mirrorTargets)
    if (meta.mirrorParents !== undefined) this.setMirrorParents(meta.mirrorParents)
    if (meta.mirrorModes !== undefined) this.setMirrorModes(meta.mirrorModes)
    this.commit()
  }

  remoteTargetForLocal(localSessionId: string): { alias: string; remoteId: string } | undefined {
    const hit = this.mirrorTargets.get(localSessionId)
    return hit === undefined ? undefined : { ...hit }
  }

  mirrorTargetsForAlias(alias: string): Array<{ localId: string; remoteId: string }> {
    const out: Array<{ localId: string; remoteId: string }> = []
    for (const [localId, target] of this.mirrorTargets) {
      if (target.alias === alias) out.push({ localId, remoteId: target.remoteId })
    }
    return out
  }

  setMainViewLocalSession(localSessionId: string | null): void {
    const next = typeof localSessionId === 'string' && localSessionId !== '' ? localSessionId : null
    if (this.mainViewLocalId === next) return
    this.mainViewLocalId = next
    this.commit()
  }

  private computeActiveMirrorKey(): string | null {
    if (this.mainViewLocalId === null) return null
    const target = this.mirrorTargets.get(this.mainViewLocalId)
    return target === undefined ? null : `${target.alias}:${target.remoteId}`
  }

  requestRemoteRename(target: RemoteRenameRequest): void {
    this.renameRequest = target
    this.commit()
  }

  closeRemoteRename(): void {
    if (this.renameRequest === null) return
    this.renameRequest = null
    this.commit()
  }

  requestRemoteArchiveConfirm(target: RemoteArchiveConfirmRequest): void {
    this.archiveConfirmRequest = target
    this.commit()
  }

  closeRemoteArchiveConfirm(): void {
    if (this.archiveConfirmRequest === null) return
    this.archiveConfirmRequest = null
    this.commit()
  }

  private applyActionResponse(res: RemoteSessionActionResponse): void {
    const device = res.device
    if (device !== undefined && typeof device.alias === 'string') {
      const index = this.devices.findIndex(d => d.alias === device.alias)
      if (index >= 0) {
        const next = [...this.devices]
        next[index] = device
        this.devices = next
      } else {
        this.devices = [...this.devices, device]
      }
    }
    if (res.mirrors !== undefined) this.applyMirrorIds(res.mirrors)
    if (res.mirrorTargets !== undefined) this.setMirrorTargets(res.mirrorTargets)
    if (res.mirrorParents !== undefined) this.setMirrorParents(res.mirrorParents)
    if (res.mirrorModes !== undefined) this.setMirrorModes(res.mirrorModes)
    if (typeof res.result?.localMirrorId === 'string' && res.result.localMirrorId !== '') {
      this.mirrorSessionIds.add(res.result.localMirrorId)
    }
    this.commit()
  }

  private async runSessionAction(request: RemoteSessionActionRequest): Promise<RemoteSessionActionResponse> {
    const mutate = this.api.mutateRemoteSession
    if (typeof mutate !== 'function') throw new Error('remote session actions are unavailable')
    const res = await mutate.call(this.api, request)
    if (!this.disposed) this.applyActionResponse(res)
    return res
  }

  async pinRemoteSession(alias: string, sessionId: string, pinned: boolean): Promise<void> {
    await this.runSessionAction({ alias, sessionId, action: pinned ? 'pin' : 'unpin' })
  }

  async renameRemoteSession(
    alias: string,
    sessionId: string,
    title: string,
  ): Promise<{ title: string; localMirrorId?: string; localSeq?: number }> {
    const res = await this.runSessionAction({ alias, sessionId, action: 'rename', title })
    return {
      title: res.result.title ?? title.trim(),
      ...(res.result.localMirrorId !== undefined ? { localMirrorId: res.result.localMirrorId } : {}),
      ...(res.result.localSeq !== undefined ? { localSeq: res.result.localSeq } : {}),
    }
  }

  async archiveRemoteSession(alias: string, sessionId: string, stopActivity = false): Promise<void> {
    await this.runSessionAction({
      alias,
      sessionId,
      action: 'archive',
      ...(stopActivity ? { stopActivity: true } : {}),
    })
  }

  async unarchiveRemoteSession(alias: string, sessionId: string): Promise<void> {
    await this.runSessionAction({ alias, sessionId, action: 'unarchive' })
  }

  async markRemoteReading(
    alias: string,
    sessionId: string,
    action: 'mark-read' | 'mark-unread' | 'mark-acknowledge',
    throughTurn?: number,
  ): Promise<RemoteSessionReading | undefined> {
    const res = await this.runSessionAction({
      alias,
      sessionId,
      action,
      ...(throughTurn !== undefined ? { throughTurn } : {}),
    })
    return res.result.reading
  }

  async forkRemoteSession(
    alias: string,
    sessionId: string,
    options: { mirrorChild?: boolean; allowMigration?: boolean; increaseTitle?: boolean } = {},
  ): Promise<{ sessionId: string; localMirrorId?: string }> {
    const beforeDevice = this.devices.find(d => d.alias === alias)
    const beforeSessions = beforeDevice !== undefined
      ? [...beforeDevice.projects.flatMap(p => p.sessions), ...beforeDevice.ungroupedSessions]
      : []
    const sourceTitle = beforeSessions.find(s => s.id === sessionId)?.title.trim() ?? ''
    const taken = new Set(beforeSessions.map(s => s.title.trim()).filter(t => t !== ''))
    const increaseTitle = options.increaseTitle ?? options.mirrorChild !== true
    const res = await this.runSessionAction({
      alias,
      sessionId,
      action: 'fork',
      ...(options.mirrorChild !== undefined ? { mirrorChild: options.mirrorChild } : {}),
      ...(options.allowMigration !== undefined ? { allowMigration: options.allowMigration } : {}),
    })
    const childId = res.result.sessionId
    if (increaseTitle && sourceTitle !== '' && !this.disposed) {
      try {
        await this.renameRemoteSession(alias, childId, increasedForkTitle(sourceTitle, taken))
      } catch {
        // The remote child already exists; reporting fork failure here would provoke a duplicate retry.
      }
    }
    if (!this.disposed) void this.syncDevices({ alias, force: false })
    return {
      sessionId: childId,
      ...(res.result.localMirrorId !== undefined ? { localMirrorId: res.result.localMirrorId } : {}),
    }
  }

  canMirrorRemoteSession(): boolean {
    return typeof this.api.mirrorRemoteSession === 'function' && typeof this.nav.openNativeSession === 'function'
  }

  canCreateMirroredRemoteSession(): boolean {
    return typeof this.api.createMirrorSession === 'function' && typeof this.nav.openNativeSession === 'function'
  }

  /** Create an empty local mirror shell for a new remote session and open it in the native conversation. */
  async createMirroredRemoteSession(
    target: { alias: string; projectPath: string; projectTitle: string },
    options: {
      provider?: string
      model?: string
      reasoningEffort?: string
      permissionMode?: 'workspace-write' | 'danger-full-access' | 'read-only'
      agentPreset?: string
    } = {},
  ): Promise<string | null> {
    const create = this.api.createMirrorSession
    const openNative = this.nav.openNativeSession
    if (typeof create !== 'function' || typeof openNative !== 'function') return null
    let opened: { sessionId: string; mirrorSessionIds: string[]; mirrorTargets?: MirrorTargetSummary[]; mirrorParents?: Record<string, string>; mirrorModes?: Record<string, string> }
    try {
      opened = await create.call(this.api, {
        alias: target.alias,
        cwd: target.projectPath,
        ...(options.agentPreset !== undefined && options.agentPreset !== '' ? { agentPreset: options.agentPreset } : {}),
        ...(options.provider !== undefined ? { provider: options.provider } : {}),
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options.permissionMode !== undefined ? { permissionMode: options.permissionMode } : {}),
      })
    } catch {
      return null
    }
    for (const id of opened.mirrorSessionIds) {
      if (typeof id === 'string' && id !== '') this.mirrorSessionIds.add(id)
    }
    this.mirrorSessionIds.add(opened.sessionId)
    if (opened.mirrorTargets !== undefined) {
      this.setMirrorTargets(opened.mirrorTargets)
    } else {
      this.mirrorTargets.set(opened.sessionId, { alias: target.alias, remoteId: opened.sessionId })
    }
    if (opened.mirrorParents !== undefined) this.setMirrorParents(opened.mirrorParents)
    if (opened.mirrorModes !== undefined) this.setMirrorModes(opened.mirrorModes)
    const prev = this.activeSession
    if (prev !== null) {
      if (prev.sessionId !== null) this.sendOrQueue({ type: 'unsubscribe', alias: prev.alias, sessionId: prev.sessionId })
      this.activeSession = null
      this.panelActive = false
    }
    this.commit()
    try {
      openNative.call(this.nav, opened.sessionId)
    } catch {
      return null
    }
    return opened.sessionId
  }

  /**
   * Open a remote session through the official native conversation by mirroring
   * its log (and subagent logs) into local live Sessions. Returns false when the
   * Host mirror surface is unavailable so callers can fall back.
   */
  async openRemoteSessionMirrored(target: {
    alias: string
    projectPath: string
    projectTitle: string
    sessionId: string
    sessionTitle?: string
  }): Promise<boolean> {
    const mirror = this.api.mirrorRemoteSession
    const openNative = this.nav.openNativeSession
    if (typeof mirror !== 'function' || typeof openNative !== 'function') return false
    let opened: { sessionId: string; mirrorSessionIds: string[]; title?: string; mirrorTargets?: MirrorTargetSummary[]; mirrorParents?: Record<string, string>; mirrorModes?: Record<string, string> }
    try {
      opened = await mirror.call(this.api, { alias: target.alias, sessionId: target.sessionId })
    } catch {
      return false
    }
    for (const id of opened.mirrorSessionIds) {
      if (typeof id === 'string' && id !== '') this.mirrorSessionIds.add(id)
    }
    this.mirrorSessionIds.add(opened.sessionId)
    if (opened.mirrorTargets !== undefined) {
      this.setMirrorTargets(opened.mirrorTargets)
    } else {
      this.mirrorTargets.set(opened.sessionId, { alias: target.alias, remoteId: target.sessionId })
    }
    if (opened.mirrorParents !== undefined) this.setMirrorParents(opened.mirrorParents)
    if (opened.mirrorModes !== undefined) this.setMirrorModes(opened.mirrorModes)
    const prev = this.activeSession
    if (prev !== null) {
      if (prev.sessionId !== null) this.sendOrQueue({ type: 'unsubscribe', alias: prev.alias, sessionId: prev.sessionId })
      this.activeSession = null
      this.panelActive = false
    }
    this.commit()
    try {
      openNative.call(this.nav, opened.sessionId)
    } catch {
      return false
    }
    return true
  }

  openRemoteSession(target: {
    alias: string
    projectPath: string
    projectTitle: string
    sessionId: string
    sessionTitle?: string
  }): void {
    const prev = this.activeSession
    if (prev !== null && prev.sessionId !== null && (prev.alias !== target.alias || prev.sessionId !== target.sessionId)) {
      this.sendOrQueue({ type: 'unsubscribe', alias: prev.alias, sessionId: prev.sessionId })
    }

    const sameSession = prev !== null && prev.alias === target.alias && prev.sessionId === target.sessionId
    if (!sameSession) {
      this.resetSideController()
      const dev = this.devices.find(d => d.alias === target.alias)
      this.panelActive = true
      this.pausedByVisibility = false
      this.activeSession = {
        alias: target.alias,
        projectPath: target.projectPath,
        projectTitle: target.projectTitle,
        sessionId: target.sessionId,
        title: target.sessionTitle?.trim() || target.sessionId,
        cwd: target.projectPath,
        provider: dev?.defaultModel?.provider,
        model: dev?.defaultModel?.model,
        reasoningEffort: dev?.defaultModel?.reasoningEffort,
        running: false,
        items: [],
        earliestSeq: null,
        latestSeq: null,
        hasMoreBefore: false,
        totalItems: 0,
        loading: true,
        loadingMore: false,
        error: null,
        errorSource: null,
        watchState: 'connecting',
        streamingTurn: null,
        queuedPrompts: [],
        draftPrompt: '',
        draftImages: [],
        permissionMode: prev?.permissionMode ?? 'workspace-write',
        rightPanel: createRightPanelState(),
      }
      this.commit()
      this.ensureStreamAndSubscribe()
    } else {
      this.panelActive = true
      this.pausedByVisibility = false
      this.commit()
      this.ensureStreamAndSubscribe()
    }

    try {
      this.nav.selectPanel(SSH_REMOTE_SESSION_PANEL_ID)
    } catch {
      // Layout service may not be ready in isolated unit tests.
    }
  }

  startNewRemoteSession(
    target: { alias: string; projectPath: string; projectTitle: string },
    options: {
      provider?: string
      model?: string
      reasoningEffort?: string
      modelOverride?: RemoteModelSelection
      permissionMode?: 'workspace-write' | 'danger-full-access' | 'read-only'
      agentPreset?: string
    } = {},
  ): void {
    if (this.canCreateMirroredRemoteSession()) {
      void this.createMirroredRemoteSession(target, options).then((sessionId) => {
        if (sessionId === null) this.startLegacyNewRemoteSession(target, options)
      })
      return
    }
    this.startLegacyNewRemoteSession(target, options)
  }

  private startLegacyNewRemoteSession(
    target: { alias: string; projectPath: string; projectTitle: string },
    options: {
      provider?: string
      model?: string
      reasoningEffort?: string
      modelOverride?: RemoteModelSelection
      permissionMode?: 'workspace-write' | 'danger-full-access' | 'read-only'
      agentPreset?: string
    } = {},
  ): void {
    const prev = this.activeSession
    this.resetSideController()
    if (prev !== null && prev.sessionId !== null) {
      this.sendOrQueue({ type: 'unsubscribe', alias: prev.alias, sessionId: prev.sessionId })
    }
    const dev = this.devices.find(d => d.alias === target.alias)
    const permissionMode = options.permissionMode ?? prev?.permissionMode ?? 'workspace-write'
    this.panelActive = true
    this.pausedByVisibility = false
    this.activeSession = {
      alias: target.alias,
      projectPath: target.projectPath,
      projectTitle: target.projectTitle,
      sessionId: null,
      title: '',
      cwd: target.projectPath,
      provider: options.provider ?? dev?.defaultModel?.provider,
      model: options.model ?? dev?.defaultModel?.model,
      reasoningEffort: options.reasoningEffort ?? dev?.defaultModel?.reasoningEffort,
      ...(options.modelOverride !== undefined ? { modelOverride: options.modelOverride } : {}),
      ...(options.agentPreset !== undefined && options.agentPreset !== '' ? { agentPreset: options.agentPreset } : {}),
      running: false,
      items: [],
      earliestSeq: null,
      latestSeq: null,
      hasMoreBefore: false,
      totalItems: 0,
      loading: false,
      loadingMore: false,
      error: null,
      errorSource: null,
      watchState: 'idle',
      streamingTurn: null,
      queuedPrompts: [],
      draftPrompt: '',
      draftImages: [],
      permissionMode,
      ...(options.permissionMode !== undefined ? { permissionOverridden: true } : {}),
      rightPanel: createRightPanelState(),
    }
    this.commit()
    try {
      this.nav.selectPanel(SSH_REMOTE_SESSION_PANEL_ID)
    } catch {
      // Layout may not be mounted yet.
    }
  }

  setDraftPrompt(text: string): void {
    if (this.activeSession === null) return
    this.activeSession = { ...this.activeSession, draftPrompt: text }
    this.commit()
  }

  appendDraftImages(images: readonly Omit<RemoteDraftImage, 'id'>[]): void {
    const active = this.activeSession
    if (active === null || images.length === 0) return
    const next = [...active.draftImages]
    let totalBytes = next.reduce((sum, image) => sum + image.bytes, 0)
    for (const image of images) {
      if (next.length >= REMOTE_PROMPT_IMAGE_MAX_COUNT) break
      if (totalBytes + image.bytes > REMOTE_PROMPT_IMAGE_MAX_TOTAL_BYTES) break
      next.push({
        ...image,
        id: `dimg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      })
      totalBytes += image.bytes
    }
    if (next.length === active.draftImages.length) return
    this.activeSession = { ...active, draftImages: next }
    this.commit()
  }

  removeDraftImage(id: string): void {
    const active = this.activeSession
    if (active === null) return
    const next = active.draftImages.filter(image => image.id !== id)
    if (next.length === active.draftImages.length) return
    this.activeSession = { ...active, draftImages: next }
    this.commit()
  }

  async listRemoteProjectSkills(): Promise<RemoteProjectSkill[]> {
    const active = this.activeSession
    if (active === null || typeof this.api.listRemoteProjectSkills !== 'function') return []
    return await this.api.listRemoteProjectSkills({
      alias: active.alias,
      cwd: active.cwd || active.projectPath,
    })
  }

  setPermissionMode(mode: 'workspace-write' | 'danger-full-access' | 'read-only'): void {
    if (this.activeSession === null) return
    this.activeSession = { ...this.activeSession, permissionMode: mode, permissionOverridden: true }
    this.commit()
  }

  setModelSelection(selection: RemoteModelSelection | undefined): void {
    if (this.activeSession === null) return
    if (selection === undefined) {
      const dev = this.devices.find(d => d.alias === this.activeSession?.alias)
      this.activeSession = {
        ...this.activeSession,
        modelOverride: undefined,
        provider: dev?.defaultModel?.provider ?? this.activeSession.provider,
        model: dev?.defaultModel?.model ?? this.activeSession.model,
        reasoningEffort: dev?.defaultModel?.reasoningEffort,
      }
      this.commit()
      return
    }
    this.activeSession = {
      ...this.activeSession,
      provider: selection.provider,
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
      modelOverride: selection,
    }
    this.commit()
  }

  async searchProjectFiles(query: string): Promise<RemoteProjectFileMatch[]> {
    const active = this.activeSession
    if (active === null || typeof this.api.listRemoteProjectFiles !== 'function') return []
    const cwd = active.cwd || active.projectPath
    if (!cwd) return []
    try {
      return await this.api.listRemoteProjectFiles({
        alias: active.alias,
        cwd,
        query,
        limit: 40,
      })
    } catch {
      return []
    }
  }

  private patchRightPanel(patch: Partial<RemoteRightPanelState>): void {
    const active = this.activeSession
    if (active === null) return
    this.activeSession = { ...active, rightPanel: { ...active.rightPanel, ...patch } }
    this.commit()
  }

  toggleRightPanel(): void {
    const active = this.activeSession
    if (active === null) return
    const open = !active.rightPanel.open
    this.patchRightPanel({ open })
    if (open && active.rightPanel.tab === 'git' && active.rightPanel.git === null) {
      void this.refreshRightPanelGit()
    }
  }

  openRightPanelTab(tab: RemoteRightPanelTab): void {
    const active = this.activeSession
    if (active === null) return
    this.patchRightPanel({ open: true, tab, error: null })
    if (tab === 'git') void this.refreshRightPanelGit()
  }

  backToRightPanelGuide(): void {
    this.patchRightPanel({ tab: 'guide', error: null })
  }

  async listRemoteDirectory(path: string): Promise<RemoteDirectoryEntry[]> {
    const active = this.activeSession
    if (active === null || typeof this.api.ls !== 'function') return []
    return this.api.ls(active.alias, path)
  }

  async openRemoteFile(path: string): Promise<void> {
    const active = this.activeSession
    if (active === null) return
    const readFile = this.api.readRemoteProjectFile
    if (typeof readFile !== 'function') {
      this.patchRightPanel({ open: true, tab: 'file', filePath: path, error: null })
      return
    }
    this.patchRightPanel({
      open: true,
      tab: 'file',
      filePath: path,
      fileContent: null,
      fileBinary: false,
      fileTruncated: false,
      fileSize: 0,
      fileDirty: false,
      loading: true,
      error: null,
    })
    try {
      const file = await readFile.call(this.api, { alias: active.alias, cwd: localWorkingDirectoryOf(active), path })
      if (this.disposed) return
      const cur = this.activeSession
      if (cur === null || cur.alias !== active.alias || cur.rightPanel.filePath !== path) return
      this.patchRightPanel({
        filePath: file.path,
        fileContent: file.content,
        fileBinary: file.binary === true,
        fileTruncated: file.truncated === true,
        fileSize: file.size,
        fileDirty: false,
        loading: false,
        error: null,
      })
    } catch (error) {
      if (this.disposed) return
      const cur = this.activeSession
      if (cur === null || cur.alias !== active.alias || cur.rightPanel.filePath !== path) return
      this.patchRightPanel({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  setRightPanelFileDraft(content: string): void {
    this.patchRightPanel({ fileContent: content, fileDirty: true, error: null })
  }

  async saveRightPanelFile(): Promise<void> {
    const active = this.activeSession
    if (active === null || active.rightPanel.filePath === null || active.rightPanel.fileContent === null) return
    const writeFile = this.api.writeRemoteProjectFile
    if (typeof writeFile !== 'function') {
      this.patchRightPanel({ error: tt('projects.rightPanel.saveUnavailable') })
      return
    }
    const path = active.rightPanel.filePath
    const content = active.rightPanel.fileContent
    this.patchRightPanel({ loading: true, error: null })
    try {
      const result = await writeFile.call(this.api, {
        alias: active.alias,
        cwd: localWorkingDirectoryOf(active),
        path,
        content,
      })
      if (this.disposed) return
      const cur = this.activeSession
      if (cur === null || cur.alias !== active.alias || cur.rightPanel.filePath !== path) return
      this.patchRightPanel({ fileSize: result.size, fileDirty: false, loading: false, error: null })
    } catch (error) {
      if (this.disposed) return
      this.patchRightPanel({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async refreshRightPanelGit(path?: string): Promise<void> {
    const active = this.activeSession
    if (active === null) return
    const readGit = this.api.readRemoteProjectGit
    if (typeof readGit !== 'function') {
      this.patchRightPanel({ git: { repo: false, files: [] }, loading: false, error: null })
      return
    }
    this.patchRightPanel({
      loading: true,
      error: null,
      ...(path !== undefined ? { diffPath: path } : {}),
    })
    try {
      const git = await readGit.call(this.api, {
        alias: active.alias,
        cwd: localWorkingDirectoryOf(active),
        ...(path !== undefined ? { path } : {}),
      })
      if (this.disposed) return
      const cur = this.activeSession
      if (cur === null || cur.alias !== active.alias) return
      this.patchRightPanel({
        git,
        loading: false,
        error: null,
        ...(git.branch !== undefined ? { branch: git.branch } : {}),
        ...(path !== undefined ? { diffPath: git.diffPath ?? path } : {}),
      })
    } catch (error) {
      if (this.disposed) return
      const cur = this.activeSession
      if (cur === null || cur.alias !== active.alias) return
      this.patchRightPanel({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async refreshActiveBranch(): Promise<void> {
    const active = this.activeSession
    if (active === null || typeof this.api.sessionMeta !== 'function') return
    const alias = active.alias
    const cwd = active.cwd || active.projectPath
    if (cwd === '') return
    try {
      const meta = await this.api.sessionMeta([cwd], alias)
      if (this.disposed) return
      const cur = this.activeSession
      if (cur === null || cur.alias !== alias || (cur.cwd || cur.projectPath) !== cwd) return
      const branch = meta.branches[cwd] ?? null
      if (cur.branch === branch) return
      this.activeSession = { ...cur, branch }
      this.commit()
    } catch {
      // Branch metadata is optional decoration.
    }
  }

  /** Lazily fork and open a remote side conversation inheriting the active session context. */
  async ensureSideController(): Promise<RemoteProjectsController> {
    const active = this.activeSession
    if (active === null || active.sessionId === null) {
      throw new Error(tt('projects.rightPanel.sideUnavailable'))
    }
    const device = this.devices.find(candidate => candidate.alias === active.alias)
    if (device !== undefined && device.hostTurnAvailable === false) {
      throw new Error(tt('projects.rightPanel.sideHostUnavailable'))
    }
    const key = `${active.alias}\0${active.sessionId}`
    if (this.sideController !== null && this.sideSessionKey === key) return this.sideController
    if (this.sideForkPromise !== null && this.sideSessionKey === key) return this.sideForkPromise
    const fork = this.api.forkRemoteSideSession
    if (typeof fork !== 'function') throw new Error(tt('projects.rightPanel.sideUnavailable'))
    if (this.sideController !== null) {
      this.sideController.dispose()
      this.sideController = null
    }
    this.sideSessionKey = key
    const promise = (async (): Promise<RemoteProjectsController> => {
      const sessionId = await fork.call(this.api, { alias: active.alias, sessionId: active.sessionId! })
      const child = new RemoteProjectsController(this.api, this.nav)
      try {
        await child.loadDevices({ syncStale: false })
      } catch {
        // Device metadata is optional for opening the side session.
      }
      child.openRemoteSession({
        alias: active.alias,
        projectPath: active.cwd || active.projectPath,
        projectTitle: active.projectTitle,
        sessionId,
        sessionTitle: tt('projects.rightPanel.side'),
      })
      this.sideController = child
      return child
    })()
    this.sideForkPromise = promise
    try {
      return await promise
    } catch (error) {
      this.sideSessionKey = null
      throw error
    } finally {
      if (this.sideForkPromise === promise) this.sideForkPromise = null
    }
  }

  getSideController(): RemoteProjectsController | null {
    return this.sideController
  }

  private resetSideController(): void {
    this.sideController?.dispose()
    this.sideController = null
    this.sideSessionKey = null
  }

  async refreshActiveSession(): Promise<void> {
    const active = this.activeSession
    if (active === null || active.sessionId === null || this.disposed) return
    const { alias, sessionId } = active
    this.activeSession = { ...active, loading: active.items.length === 0, error: null, errorSource: null }
    this.commit()
    try {
      const page = await this.api.readRemoteSession({ alias, sessionId, limit: 40 })
      if (this.disposed) return
      if (this.activeSession?.alias !== alias || this.activeSession?.sessionId !== sessionId) return
      this.applySnapshotPage(page)
    } catch (error) {
      if (this.disposed) return
      if (this.activeSession?.alias !== alias || this.activeSession?.sessionId !== sessionId) return
      this.activeSession = {
        ...this.activeSession,
        loading: false,
        error: error instanceof Error ? error.message : String(error),
        errorSource: 'read',
      }
      this.commit()
    }
  }

  clearError(): void {
    const active = this.activeSession
    if (active === null || active.error === null) return
    this.activeSession = { ...active, error: null, errorSource: null }
    this.commit()
  }

  async loadEarlierMessages(): Promise<void> {
    const active = this.activeSession
    if (active === null || active.sessionId === null || active.loadingMore || !active.hasMoreBefore) return
    if (active.earliestSeq === null) return
    const { alias, sessionId, earliestSeq, fileVersion } = active
    this.activeSession = { ...active, loadingMore: true, error: null, errorSource: null }
    this.commit()
    try {
      const page = await this.api.readRemoteSession({
        alias,
        sessionId,
        limit: 40,
        beforeSeq: earliestSeq,
        fileVersion,
      })
      if (this.disposed) return
      if (this.activeSession?.alias !== alias || this.activeSession?.sessionId !== sessionId) return
      const merged = mergeSessionItems(page.items, this.activeSession.items)
      this.activeSession = {
        ...this.activeSession,
        items: merged,
        earliestSeq: merged.length > 0 ? merged[0]!.seq : this.activeSession.earliestSeq,
        hasMoreBefore: page.hasMoreBefore,
        totalItems: Math.max(this.activeSession.totalItems, page.totalItems),
        transport: page.transport,
        loadingMore: false,
      }
      this.commit()
    } catch (error) {
      if (this.disposed) return
      if (this.activeSession?.alias !== alias || this.activeSession?.sessionId !== sessionId) return
      this.activeSession = {
        ...this.activeSession,
        loadingMore: false,
        error: error instanceof Error ? error.message : String(error),
        errorSource: 'read',
      }
      this.commit()
    }
  }

  sendPrompt(rawPrompt?: string, mode: RemoteSubmitMode = 'queue'): void {
    const active = this.activeSession
    if (active === null) return
    const prompt = (rawPrompt ?? active.draftPrompt).trim()
    const images = active.draftImages
    if (prompt === '' && images.length === 0) return

    const running = active.running || active.streamingTurn !== null
    if (running) {
      if (mode === 'steer') this.sendSteerPrompt(prompt, images)
      else this.enqueuePrompt(prompt, images)
      return
    }
    this.startPromptTurn(prompt, images, 'queue', true)
  }

  private enqueuePrompt(prompt: string, images: readonly RemoteDraftImage[]): void {
    const active = this.activeSession
    if (active === null) return
    if (active.queuedPrompts.length >= 20) {
      this.activeSession = { ...active, error: tt('projects.composer.queueFull'), errorSource: 'send' }
      this.commit()
      return
    }
    this.queueCounter += 1
    const item: QueuedRemotePrompt = {
      id: `q-${this.queueCounter}`,
      prompt,
      images: [...images],
      createdAt: Date.now(),
    }
    this.activeSession = {
      ...active,
      draftPrompt: '',
      draftImages: [],
      error: null,
      errorSource: null,
      queuedPrompts: [...active.queuedPrompts, item],
    }
    this.commit()
  }

  removeQueuedPrompt(id: string): void {
    const active = this.activeSession
    if (active === null) return
    const queuedPrompts = active.queuedPrompts.filter(item => item.id !== id)
    if (queuedPrompts.length === active.queuedPrompts.length) return
    this.activeSession = { ...active, queuedPrompts }
    this.commit()
  }

  steerQueuedPrompt(id: string): void {
    const active = this.activeSession
    if (active === null) return
    const item = active.queuedPrompts.find(candidate => candidate.id === id)
    if (item === undefined) return
    const queuedPrompts = active.queuedPrompts.filter(candidate => candidate.id !== id)
    this.activeSession = { ...active, queuedPrompts }
    this.commit()
    const running = active.running || active.streamingTurn !== null
    if (running) this.sendSteerPrompt(item.prompt, item.images, item)
    else this.startPromptTurn(item.prompt, item.images, 'queue', false, item)
  }

  private isSameActiveTarget(active: ActiveRemoteSession): boolean {
    const current = this.activeSession
    return current !== null
      && current.alias === active.alias
      && current.projectPath === active.projectPath
      && current.sessionId === active.sessionId
  }

  private promptSendFrame(
    active: ActiveRemoteSession,
    requestId: string,
    prompt: string,
    mode: RemoteSubmitMode,
    stream: boolean,
    imageIds?: string[],
  ): RemoteProjectsClientFrame {
    const override = active.modelOverride
    return {
      type: 'send',
      requestId,
      alias: active.alias,
      cwd: active.cwd || active.projectPath,
      ...(active.sessionId !== null ? { sessionId: active.sessionId } : {}),
      prompt,
      ...(imageIds !== undefined && imageIds.length > 0 ? { images: imageIds } : {}),
      permissionMode: active.permissionMode,
      ...(active.agentPreset !== undefined ? { agentPreset: active.agentPreset } : {}),
      ...(override !== undefined ? {
        provider: override.provider,
        model: override.model,
        ...(override.reasoningEffort !== undefined ? { reasoningEffort: override.reasoningEffort } : {}),
      } : {}),
      mode,
      stream,
    }
  }

  private uploadPromptImageIds(images: readonly RemoteDraftImage[]): Promise<string[]> {
    const upload = this.api.uploadRemotePromptImage
    if (typeof upload !== 'function') {
      return Promise.reject(new Error(tt('projects.composer.imageUploadFailed', { error: 'unavailable' })))
    }
    return Promise.all(images.map(image => upload.call(this.api, {
      mediaType: image.mediaType,
      ...(image.name !== undefined ? { name: image.name } : {}),
      dataBase64: image.dataBase64,
    }))).then(receipts => receipts.map(receipt => receipt.id))
  }

  private sendSteerPrompt(
    prompt: string,
    images: readonly RemoteDraftImage[],
    queuedItem?: QueuedRemotePrompt,
  ): void {
    const active = this.activeSession
    if (active === null) return
    this.requestCounter += 1
    const requestId = `req-${this.requestCounter}`
    this.pendingPromptSends.set(requestId, {
      prompt,
      images: [...images],
      restore: queuedItem !== undefined ? 'queue' : 'draft',
      ...(queuedItem !== undefined ? { queuedItem } : {}),
    })
    this.activeSession = {
      ...active,
      ...(queuedItem === undefined ? { draftPrompt: '', draftImages: [] } : {}),
      error: null,
      errorSource: null,
    }
    this.commit()
    this.ensureStreamOpen()
    const isSameTarget = (): boolean => this.isSameActiveTarget(active)
    const sendFrame = (imageIds?: string[]): void => {
      if (!isSameTarget() || !this.pendingPromptSends.has(requestId)) return
      this.sendOrQueue(this.promptSendFrame(active, requestId, prompt, 'steer', false, imageIds))
    }
    if (images.length === 0) {
      sendFrame()
      return
    }
    if (typeof this.api.uploadRemotePromptImage !== 'function') {
      this.failPendingPromptSend(requestId, new Error(tt('projects.composer.imageUploadFailed', { error: 'unavailable' })))
      return
    }
    void this.uploadPromptImageIds(images).then((imageIds) => {
      if (this.disposed) return
      sendFrame(imageIds)
    }).catch((error: unknown) => {
      if (this.disposed) return
      if (!isSameTarget()) return
      const message = error instanceof Error ? error.message : String(error)
      this.failPendingPromptSend(requestId, new Error(tt('projects.composer.imageUploadFailed', { error: message })))
    })
  }

  private completePendingPromptSend(requestId: string, ok: boolean, error?: string): boolean {
    const pending = this.pendingPromptSends.get(requestId)
    if (pending === undefined) return false
    if (!ok) return this.failPendingPromptSend(requestId, new Error(error ?? 'remote request failed'))
    this.pendingPromptSends.delete(requestId)
    const active = this.activeSession
    if (active !== null) {
      this.activeSession = { ...active, error: null, errorSource: null }
      this.commit()
    }
    return true
  }

  private failPendingPromptSend(requestId: string, error: Error): boolean {
    const pending = this.pendingPromptSends.get(requestId)
    if (pending === undefined) return false
    this.pendingPromptSends.delete(requestId)
    const active = this.activeSession
    if (active === null) return true
    let queuedPrompts = active.queuedPrompts
    if (pending.restore === 'queue' && pending.queuedItem !== undefined) {
      const item = pending.queuedItem
      queuedPrompts = [item, ...active.queuedPrompts.filter(candidate => candidate.id !== item.id)]
    }
    this.activeSession = {
      ...active,
      queuedPrompts,
      ...(pending.restore === 'draft' ? {
        draftPrompt: active.draftPrompt === '' ? pending.prompt : active.draftPrompt,
        draftImages: active.draftImages.length === 0 ? [...pending.images] : active.draftImages,
      } : {}),
      error: error.message,
      errorSource: 'send',
    }
    this.commit()
    return true
  }

  private startPromptTurn(
    prompt: string,
    images: readonly RemoteDraftImage[],
    mode: RemoteSubmitMode,
    clearDraft: boolean,
    queuedItem?: QueuedRemotePrompt,
  ): void {
    const active = this.activeSession
    if (active === null || active.streamingTurn !== null) return
    this.requestCounter += 1
    const requestId = `req-${this.requestCounter}`
    const nowMs = Date.now()
    this.activeSession = {
      ...active,
      ...(clearDraft ? { draftPrompt: '', draftImages: [] } : {}),
      error: null,
      errorSource: null,
      running: true,
      turnStartedAt: nowMs,
      streamingTurn: {
        requestId,
        runId: null,
        prompt,
        ...(images.length > 0 ? { images } : {}),
        text: '',
        reasoning: '',
        tools: [],
        startedAt: nowMs,
      },
    }
    this.syncRunningToDevices(active.alias, active.sessionId, true)
    this.commit()

    this.ensureStreamOpen()
    const isSameActiveTarget = (): boolean => this.isSameActiveTarget(active)
    const sendFrame = (imageIds?: string[]): void => {
      this.sendOrQueue(this.promptSendFrame(active, requestId, prompt, mode, true, imageIds))
    }
    if (images.length === 0) {
      sendFrame()
      return
    }
    if (typeof this.api.uploadRemotePromptImage !== 'function') {
      this.restoreDraftAfterUploadFailure(requestId, prompt, images, new Error(tt('projects.composer.imageUploadFailed', { error: 'unavailable' })), queuedItem)
      return
    }
    void this.uploadPromptImageIds(images).then((imageIds) => {
      if (this.disposed) return
      if (!isSameActiveTarget()) return
      if (this.activeSession?.streamingTurn?.requestId !== requestId) {
        this.restoreDraftAfterUploadFailure(
          requestId,
          prompt,
          images,
          new Error(tt('projects.composer.imageUploadFailed', { error: 'stream disconnected' })),
          queuedItem,
        )
        return
      }
      sendFrame(imageIds)
    }).catch((error: unknown) => {
      if (this.disposed) return
      if (!isSameActiveTarget()) return
      const message = error instanceof Error ? error.message : String(error)
      this.restoreDraftAfterUploadFailure(
        requestId,
        prompt,
        images,
        new Error(tt('projects.composer.imageUploadFailed', { error: message })),
        queuedItem,
      )
    })
  }

  private restoreDraftAfterUploadFailure(
    requestId: string,
    prompt: string,
    images: readonly RemoteDraftImage[],
    error: Error,
    queuedItem?: QueuedRemotePrompt,
  ): void {
    const current = this.activeSession
    if (current === null) return
    if (current.streamingTurn !== null && current.streamingTurn.requestId !== requestId) return
    let queuedPrompts = current.queuedPrompts
    if (queuedItem !== undefined) {
      queuedPrompts = [queuedItem, ...current.queuedPrompts.filter(item => item.id !== queuedItem.id)]
    }
    this.activeSession = {
      ...current,
      queuedPrompts,
      ...(queuedItem === undefined ? {
        draftPrompt: current.draftPrompt === '' ? prompt : current.draftPrompt,
        draftImages: current.draftImages.length === 0 ? [...images] : current.draftImages,
      } : {}),
      running: false,
      turnStartedAt: undefined,
      streamingTurn: null,
      error: error.message,
      errorSource: 'send',
    }
    this.syncRunningToDevices(current.alias, current.sessionId, false)
    this.commit()
  }

  private maybeDispatchQueued(): void {
    const active = this.activeSession
    if (active === null) return
    if (active.streamingTurn !== null || active.running) return
    const next = active.queuedPrompts[0]
    if (next === undefined) return
    this.activeSession = { ...active, queuedPrompts: active.queuedPrompts.slice(1) }
    this.commit()
    this.startPromptTurn(next.prompt, next.images, 'queue', false, next)
  }

  cancelActiveTurn(): void {
    const active = this.activeSession
    if (active === null) return
    const runId = active.streamingTurn?.runId
    if (runId) {
      this.sendOrQueue({
        type: 'cancel',
        runId,
        alias: active.alias,
        ...(active.sessionId !== null ? { sessionId: active.sessionId } : {}),
      })
      return
    }
    if (active.sessionId !== null && active.running) {
      this.sendOrQueue({ type: 'cancel-session', alias: active.alias, sessionId: active.sessionId })
    }
  }

  openSshHostsManager(tab: 'hosts' | 'projects' = 'projects'): void {
    this.nav.openSshPanel(tab)
  }

  openTerminalForDevice(alias: string): void {
    this.nav.openSshPanel('terminal', alias)
  }

  /** Reconcile shell active-panel selection so leaving the remote session stops background SSH watches. */
  syncPanelSelection(activePanelId: string | null): void {
    const nextActive = activePanelId === SSH_REMOTE_SESSION_PANEL_ID
    if (nextActive) {
      if (!this.panelActive) {
        this.panelActive = true
        this.pausedByVisibility = false
        this.commit()
        if (this.activeSession?.sessionId && this.activeSession.watchState !== 'watching') {
          this.ensureStreamAndSubscribe()
        }
      }
      return
    }
    this.leaveRemoteSessionPanel()
  }

  private pauseActiveWatch(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    const active = this.activeSession
    if (active !== null && active.sessionId !== null) {
      this.pendingFrames = this.pendingFrames.filter(
        f => !(f.type === 'subscribe' && f.alias === active.alias && f.sessionId === active.sessionId),
      )
      if (this.stream !== null && this.streamReady && this.stream.isOpen()) {
        this.stream.send({ type: 'unsubscribe', alias: active.alias, sessionId: active.sessionId })
      }
      if (active.streamingTurn === null) {
        this.stopHeartbeat()
        if (active.watchState !== 'idle') {
          this.activeSession = { ...active, watchState: 'idle' }
          this.commit()
        }
      }
    }
  }

  private leaveRemoteSessionPanel(): void {
    const wasPanelActive = this.panelActive
    this.panelActive = false
    this.pausedByVisibility = false
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    const active = this.activeSession
    let changed = wasPanelActive
    if (active !== null && active.sessionId !== null) {
      this.pendingFrames = this.pendingFrames.filter(
        f => !(f.type === 'subscribe' && f.alias === active.alias && f.sessionId === active.sessionId),
      )
      if ((wasPanelActive || active.watchState !== 'idle') && this.stream !== null && this.streamReady && this.stream.isOpen()) {
        this.stream.send({ type: 'unsubscribe', alias: active.alias, sessionId: active.sessionId })
      }
      if (active.streamingTurn === null) {
        this.stopHeartbeat()
        if (active.watchState !== 'idle') {
          this.activeSession = { ...active, watchState: 'idle' }
          changed = true
        }
      }
    }
    if (changed) this.commit()
  }

  backToLocalConversation(): void {
    this.leaveRemoteSessionPanel()
    try {
      this.nav.selectPanel(null)
    } catch {
      // Ignore if layout not ready.
    }
  }

  private ensureStreamAndSubscribe(): void {
    const active = this.activeSession
    if (active === null || active.sessionId === null || this.disposed) return
    if (!this.panelActive || this.pausedByVisibility) return
    this.ensureStreamOpen()
    const frame: RemoteProjectsClientFrame = {
      type: 'subscribe',
      alias: active.alias,
      sessionId: active.sessionId,
      ...(active.items.length > 0 && active.latestSeq !== null ? { afterSeq: active.latestSeq } : {}),
      ...(active.fileVersion !== undefined ? { fileVersion: active.fileVersion } : {}),
      limit: 40,
    }
    this.sendOrQueue(frame)
  }

  private ensureStreamOpen(): void {
    if (this.disposed) return
    if (this.stream !== null) return
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }

    const conn = this.api.openRemoteProjectsStream()
    this.stream = conn
    this.streamReady = false

    conn.onOpen = () => {
      if (this.stream !== conn || this.disposed) return
      this.streamReady = true
      this.reconnectAttempts = 0
      this.startHeartbeat()
      const queued = this.pendingFrames.splice(0).filter(
        frame => frame.type !== 'send' || this.activeSession?.streamingTurn?.requestId === frame.requestId,
      )
      for (const frame of queued) conn.send(frame)
      // Re-subscribe active session on reconnect only when this panel is visible and active.
      const active = this.activeSession
      if (
        this.panelActive
        && !this.pausedByVisibility
        && active?.sessionId
        && !queued.some(f => f.type === 'subscribe' && f.sessionId === active.sessionId)
      ) {
        conn.send({
          type: 'subscribe',
          alias: active.alias,
          sessionId: active.sessionId,
          ...(active.items.length > 0 && active.latestSeq !== null ? { afterSeq: active.latestSeq } : {}),
          ...(active.fileVersion !== undefined ? { fileVersion: active.fileVersion } : {}),
          limit: 40,
        })
      }
    }

    conn.onFrame = (frame) => {
      if (this.stream !== conn || this.disposed) return
      this.handleServerFrame(frame)
    }

    conn.onClose = (reason) => {
      if (this.stream !== conn) return
      this.stream = null
      this.streamReady = false
      this.stopHeartbeat()
      if (this.disposed) return

      if (this.activeSession !== null) {
        const active = this.activeSession
        if (active.streamingTurn !== null || active.running) {
          this.transportErrorMessage = reason ?? 'stream disconnected'
          this.activeSession = {
            ...active,
            running: true,
            streamingTurn: null,
            watchState: 'error',
            error: reason ?? 'stream disconnected',
            errorSource: 'send',
          }
        } else if (active.sessionId !== null) {
          this.activeSession = {
            ...active,
            loading: false,
            watchState: 'error',
          }
        }
        this.commit()
        if (this.panelActive && !this.pausedByVisibility && this.activeSession.sessionId !== null) {
          this.scheduleReconnect()
        }
      }
    }
  }

  private sendOrQueue(frame: RemoteProjectsClientFrame): void {
    if (this.stream !== null && this.streamReady && this.stream.isOpen()) {
      this.stream.send(frame)
      return
    }
    // Replace duplicate pending subscribe for the same session to avoid bursts.
    if (frame.type === 'subscribe') {
      this.pendingFrames = this.pendingFrames.filter(
        f => !(f.type === 'subscribe' && f.alias === frame.alias && f.sessionId === frame.sessionId),
      )
    }
    this.pendingFrames.push(frame)
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      if (this.stream !== null && this.streamReady && this.stream.isOpen()) {
        this.stream.send({ type: 'ping' })
      }
    }, HEARTBEAT_INTERVAL_MS)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== undefined) return
    this.reconnectAttempts += 1
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts - 1))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (this.disposed || !this.panelActive || this.pausedByVisibility || this.activeSession?.sessionId === null) return
      this.ensureStreamAndSubscribe()
    }, delay)
  }

  private consumeTransportError(currentError: string | null): string | null {
    const transportMessage = this.transportErrorMessage
    this.transportErrorMessage = null
    return transportMessage !== null && currentError === transportMessage ? null : currentError
  }

  private applySnapshotPage(page: RemoteSessionPage, options: { clearStreamingTurn?: boolean; clearError?: boolean } = {}): void {
    const active = this.activeSession
    if (active === null || active.alias !== page.alias || active.sessionId !== page.sessionId) return
    const items = page.unchanged ? active.items : mergeSessionItems(active.items, page.items)
    const hasEarlierLocal = active.earliestSeq !== null
      && page.earliestSeq !== null
      && active.earliestSeq < page.earliestSeq
    const hasMoreBefore = page.unchanged
      ? active.hasMoreBefore
      : (hasEarlierLocal ? active.hasMoreBefore : page.hasMoreBefore)
    const nextStreaming = options.clearStreamingTurn ? null : active.streamingTurn
    const nextRunning = nextStreaming !== null ? true : page.running
    const afterTransportError = this.consumeTransportError(active.error)
    const nextError = options.clearError || active.errorSource === 'read' ? null : afterTransportError
    this.activeSession = {
      ...active,
      title: page.title ?? active.title,
      cwd: page.cwd ?? active.cwd,
      workingDirectory: page.workingDirectory !== undefined ? page.workingDirectory : active.workingDirectory,
      workingDirectoryHost: page.workingDirectoryHost !== undefined ? page.workingDirectoryHost : active.workingDirectoryHost,
      model: active.modelOverride ? active.modelOverride.model : (page.model ?? active.model),
      provider: active.modelOverride ? active.modelOverride.provider : (page.provider ?? active.provider),
      reasoningEffort: active.modelOverride ? active.modelOverride.reasoningEffort : (page.reasoningEffort ?? active.reasoningEffort),
      permissionMode: active.permissionOverridden ? active.permissionMode : (page.permissionMode ?? active.permissionMode),
      ...(page.agentPreset !== undefined && page.agentPreset !== '' ? { agentPreset: page.agentPreset } : {}),
      stats: page.stats ?? active.stats,
      ...(page.turns !== undefined ? { turns: page.turns } : {}),
      ...(page.todos !== undefined ? { todos: page.todos } : {}),
      ...(page.contextWindow !== undefined ? { contextWindow: page.contextWindow } : {}),
      turnStartedAt: nextRunning ? (active.turnStartedAt ?? Date.now()) : undefined,
      fileVersion: page.fileVersion ?? active.fileVersion,
      running: nextRunning,
      streamingTurn: nextStreaming,
      items,
      earliestSeq: items.length > 0 ? items[0]!.seq : page.earliestSeq,
      latestSeq: page.latestSeq ?? (items.length > 0 ? items[items.length - 1]!.seq : active.latestSeq),
      hasMoreBefore,
      totalItems: page.unchanged ? active.totalItems : Math.max(page.totalItems, items.length),
      loading: false,
      error: nextError,
      errorSource: nextError === null ? null : active.errorSource,
      watchState: this.panelActive ? 'watching' : 'idle',
      transport: page.transport,
    }
    this.syncSessionMetaInDevices(page.alias, page.sessionId, {
      running: this.activeSession.running,
      title: page.title,
    })
    this.commit()
    void this.refreshActiveBranch()
    this.maybeDispatchQueued()
  }

  private syncRunningToDevices(alias: string, sessionId: string | null, running: boolean): void {
    if (sessionId === null) return
    this.syncSessionMetaInDevices(alias, sessionId, { running })
  }

  private syncSessionMetaInDevices(
    alias: string,
    sessionId: string,
    patch: { running: boolean; title?: string },
  ): void {
    let anyChanged = false
    const nextDevices = this.devices.map(dev => {
      if (dev.alias !== alias) return dev
      let devChanged = false
      const updateList = (list: RemoteDeviceSnapshot['ungroupedSessions']) => {
        let listChanged = false
        const mapped = list.map(s => {
          if (s.id !== sessionId) return s
          const nextTitle = patch.title !== undefined && patch.title.trim() !== '' ? patch.title : s.title
          if (s.running === patch.running && s.title === nextTitle) return s
          listChanged = true
          return { ...s, running: patch.running, title: nextTitle }
        })
        if (listChanged) devChanged = true
        return listChanged ? mapped : list
      }
      const nextProjects = dev.projects.map(proj => {
        const nextSessions = updateList(proj.sessions)
        return nextSessions === proj.sessions ? proj : { ...proj, sessions: nextSessions }
      })
      const nextUngrouped = updateList(dev.ungroupedSessions)
      if (!devChanged) return dev
      anyChanged = true
      return { ...dev, projects: nextProjects, ungroupedSessions: nextUngrouped }
    })
    if (anyChanged) this.devices = nextDevices
  }

  private async finalizeCompletedTurn(alias: string, sessionId: string, requestId: string): Promise<void> {
    try {
      const page = await this.api.readRemoteSession({ alias, sessionId, limit: 40 })
      if (this.disposed) return
      const cur = this.activeSession
      if (cur === null || cur.alias !== alias || cur.sessionId !== sessionId) return
      const shouldClear = cur.streamingTurn?.requestId === requestId
      this.applySnapshotPage(page, { clearStreamingTurn: shouldClear, clearError: shouldClear })
      if (this.panelActive && !this.pausedByVisibility) {
        this.ensureStreamAndSubscribe()
      }
    } catch (error) {
      if (this.disposed) return
      const cur = this.activeSession
      if (cur === null || cur.alias !== alias || cur.sessionId !== sessionId) return
      if (cur.streamingTurn?.requestId === requestId) {
        this.activeSession = {
          ...cur,
          running: false,
          streamingTurn: null,
          loading: false,
          error: error instanceof Error ? error.message : String(error),
          errorSource: 'send',
        }
        this.syncRunningToDevices(alias, sessionId, false)
        this.commit()
        this.maybeDispatchQueued()
      }
    }
  }

  private handleServerFrame(frame: RemoteProjectsServerFrame): void {
    if (frame.type === 'pong') return

    const active = this.activeSession
    if (active === null) return

    if (frame.type === 'snapshot') {
      this.applySnapshotPage(frame.page)
      return
    }

    if (frame.type === 'delta') {
      if (active.alias !== frame.alias || active.sessionId !== frame.sessionId) return
      const merged = mergeSessionItems(active.items, frame.items)
      const nextRunning = active.streamingTurn !== null ? true : frame.running
      const afterTransportError = this.consumeTransportError(active.error)
      const nextError = active.errorSource === 'read' ? null : afterTransportError
      this.activeSession = {
        ...active,
        title: frame.title ?? active.title,
        model: active.modelOverride ? active.modelOverride.model : (frame.model ?? active.model),
        provider: active.modelOverride ? active.modelOverride.provider : (frame.provider ?? active.provider),
        reasoningEffort: active.modelOverride ? active.modelOverride.reasoningEffort : (frame.reasoningEffort ?? active.reasoningEffort),
        permissionMode: active.permissionOverridden ? active.permissionMode : (frame.permissionMode ?? active.permissionMode),
        ...(frame.agentPreset !== undefined && frame.agentPreset !== '' ? { agentPreset: frame.agentPreset } : {}),
        stats: frame.stats ?? active.stats,
        ...(frame.turns !== undefined ? { turns: frame.turns } : {}),
        ...(frame.todos !== undefined ? { todos: frame.todos } : {}),
        ...(frame.contextWindow !== undefined ? { contextWindow: frame.contextWindow } : {}),
        turnStartedAt: nextRunning ? (active.turnStartedAt ?? Date.now()) : undefined,
        fileVersion: frame.fileVersion ?? active.fileVersion,
        running: nextRunning,
        items: merged,
        earliestSeq: merged.length > 0 ? merged[0]!.seq : active.earliestSeq,
        latestSeq: frame.latestSeq ?? (merged.length > 0 ? merged[merged.length - 1]!.seq : active.latestSeq),
        totalItems: Math.max(active.totalItems, merged.length),
        loading: false,
        error: nextError,
        errorSource: nextError === null ? null : active.errorSource,
        watchState: 'watching',
        transport: frame.transport,
      }
      this.syncSessionMetaInDevices(frame.alias, frame.sessionId, {
        running: this.activeSession.running,
        title: frame.title,
      })
      this.commit()
      this.maybeDispatchQueued()
      return
    }

    if (frame.type === 'status') {
      if (active.alias !== frame.alias || active.sessionId !== frame.sessionId) return
      const recoveredRead = frame.state === 'watching' && active.errorSource === 'read'
      const error = frame.error !== undefined ? frame.error : (frame.state !== 'error' && !recoveredRead ? this.consumeTransportError(active.error) : recoveredRead ? null : active.error)
      this.activeSession = {
        ...active,
        watchState: frame.state === 'paused' ? 'idle' : frame.state,
        loading: frame.state === 'error' ? false : active.loading,
        error,
        errorSource: frame.error !== undefined ? 'read' : (error === null ? null : active.errorSource),
      }
      this.commit()
      return
    }

    if (frame.type === 'turn_started') {
      if (active.streamingTurn?.requestId !== frame.requestId) return
      const assignedSessionId = active.sessionId === null && typeof frame.sessionId === 'string' && frame.sessionId !== ''
      this.activeSession = {
        ...active,
        sessionId: frame.sessionId ?? active.sessionId,
        streamingTurn: { ...active.streamingTurn, runId: frame.runId },
      }
      if (assignedSessionId && typeof frame.sessionId === 'string') this.syncRunningToDevices(active.alias, frame.sessionId, true)
      this.commit()
      if (assignedSessionId) void this.syncDevices({ alias: active.alias, force: true })
      return
    }

    if (frame.type === 'turn_event') {
      if (active.streamingTurn?.runId !== frame.runId) return
      const turn = active.streamingTurn
      let nextSessionId = active.sessionId
      let nextText = turn.text
      let nextReasoning = turn.reasoning
      let nextTools = turn.tools

      const ev = frame.event
      if (ev.kind === 'session') {
        nextSessionId = ev.sessionId
      } else if (ev.kind === 'delta') {
        if (ev.text) nextText += ev.text
        if (ev.reasoning) nextReasoning += ev.reasoning
      } else if (ev.kind === 'tool_start') {
        nextTools = [
          ...turn.tools,
          {
            callId: ev.callId,
            name: ev.name,
            arguments: ev.arguments,
            done: false,
          },
        ]
      } else if (ev.kind === 'tool_end') {
        const idx = ev.callId !== undefined
          ? turn.tools.findIndex(t => t.callId === ev.callId)
          : turn.tools.findIndex(t => !t.done && t.name === ev.name)
        if (idx >= 0) {
          nextTools = turn.tools.map((t, i) => i === idx
            ? { ...t, output: ev.output, isError: ev.isError, done: true }
            : t)
        } else {
          nextTools = [
            ...turn.tools,
            {
              callId: ev.callId,
              name: ev.name || 'tool',
              output: ev.output,
              isError: ev.isError,
              done: true,
            },
          ]
        }
      }

      const resolvedSessionId = frame.sessionId ?? nextSessionId
      this.activeSession = {
        ...active,
        sessionId: resolvedSessionId,
        streamingTurn: {
          ...turn,
          text: nextText,
          reasoning: nextReasoning,
          tools: nextTools,
        },
      }
      const assignedSessionId = active.sessionId === null && resolvedSessionId !== null
      if (assignedSessionId) this.syncRunningToDevices(active.alias, resolvedSessionId, true)
      this.commit()
      if (assignedSessionId) {
        void this.syncDevices({ alias: active.alias, force: true })
      }
      return
    }

    if (frame.type === 'turn_done') {
      if (
        frame.requestId !== undefined
        && this.completePendingPromptSend(frame.requestId, frame.ok, frame.error)
      ) {
        if (frame.ok) void this.syncDevices({ alias: active.alias, force: true })
        return
      }
      if (active.streamingTurn?.requestId !== frame.requestId && active.streamingTurn?.runId !== frame.runId) {
        return
      }
      const nextSessionId = frame.sessionId ?? active.sessionId
      const turnRequestId = active.streamingTurn.requestId

      if (frame.ok && nextSessionId !== null) {
        // Keep streamingTurn visible until the durable snapshot arrives (no empty-state flash, single fetch).
        this.activeSession = {
          ...active,
          sessionId: nextSessionId,
          title: active.title || nextSessionId,
          error: null,
          errorSource: null,
        }
        this.commit()
        void this.finalizeCompletedTurn(active.alias, nextSessionId, turnRequestId)
      } else {
        const turnSnapshot = active.streamingTurn
        const producedNothing = turnSnapshot !== null
          && turnSnapshot.text === ''
          && turnSnapshot.reasoning === ''
          && turnSnapshot.tools.length === 0
        const restoreDraft = !frame.cancelled && producedNothing && turnSnapshot !== null
        this.activeSession = {
          ...active,
          sessionId: nextSessionId,
          title: active.title || (nextSessionId ?? ''),
          running: false,
          streamingTurn: null,
          ...(restoreDraft ? {
            draftPrompt: active.draftPrompt === '' ? turnSnapshot.prompt : active.draftPrompt,
            draftImages: active.draftImages.length === 0 && turnSnapshot.images !== undefined
              ? [...turnSnapshot.images]
              : active.draftImages,
          } : {}),
          error: frame.ok ? null : (frame.error ?? 'remote turn failed'),
          errorSource: frame.ok ? null : 'send',
        }
        this.syncRunningToDevices(active.alias, nextSessionId, false)
        this.commit()
        if (nextSessionId !== null && this.panelActive && !this.pausedByVisibility) {
          this.ensureStreamAndSubscribe()
        }
        this.maybeDispatchQueued()
      }
      void this.syncDevices({ alias: active.alias, force: true })
      return
    }

    if (frame.type === 'error') {
      if (
        frame.requestId !== undefined
        && this.failPendingPromptSend(frame.requestId, new Error(frame.error))
      ) {
        return
      }
      const clearTurn = frame.requestId !== undefined && active.streamingTurn?.requestId === frame.requestId
      const turnSnapshot = active.streamingTurn
      const producedNothing = turnSnapshot !== null
        && turnSnapshot.text === ''
        && turnSnapshot.reasoning === ''
        && turnSnapshot.tools.length === 0
      this.activeSession = {
        ...active,
        loading: false,
        running: clearTurn ? false : active.running,
        streamingTurn: clearTurn ? null : active.streamingTurn,
        ...(clearTurn && producedNothing && turnSnapshot !== null ? {
          draftPrompt: active.draftPrompt === '' ? turnSnapshot.prompt : active.draftPrompt,
          draftImages: active.draftImages.length === 0 && turnSnapshot.images !== undefined
            ? [...turnSnapshot.images]
            : active.draftImages,
        } : {}),
        error: frame.error,
        errorSource: frame.requestId !== undefined ? 'send' : 'read',
      }
      if (clearTurn) this.syncRunningToDevices(active.alias, active.sessionId, false)
      this.commit()
      if (clearTurn) this.maybeDispatchQueued()
    }
  }

  dispose(): void {
    this.disposed = true
    this.cancelSync()
    this.autoRefreshUnsubscribe?.()
    this.autoRefreshUnsubscribe = undefined
    this.resetSideController()
    this.stopHeartbeat()
    if (this.refreshTimer !== undefined) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = undefined
    }
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    if (this.visibilityListener !== undefined && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener)
      this.visibilityListener = undefined
    }
    if (this.stream !== null) {
      this.stream.close()
      this.stream = null
    }
    this.pendingFrames = []
    this.listeners.clear()
  }
}
