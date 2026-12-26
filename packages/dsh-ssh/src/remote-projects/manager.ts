/**
 * Orchestrates multi-device remote project discovery, high-efficiency session
 * content retrieval, LRU projection caching, adaptive incremental watchers, and
 * live interactive remote turns over the shared SshEngine connection pool.
 */

import { createHash, randomBytes } from 'node:crypto'
import type { SshEngine } from '../engine.ts'
import type {
  RemoteDeviceConfig,
  RemoteDeviceConfigPatch,
  RemoteDeviceSnapshot,
  RemoteProjectFileMatch,
  RemoteProjectFileContent,
  RemoteProjectFileWriteResult,
  RemoteProjectGitState,
  RemoteProjectSkill,
  RemotePromptImageMediaType,
  RemotePromptImageUploadReceipt,
  RemoteProjectsConfig,
  RemoteProjectsServerFrame,
  RemoteSessionActionKind,
  RemoteSessionActionRequest,
  RemoteSessionActionResult,
  RemoteSessionMeta,
  RemoteSessionPage,
  RemoteSessionReading,
  RemoteSessionSummary,
  SshHostSummary,
} from '../protocol.ts'
import {
  REMOTE_PROMPT_IMAGE_MAX_BYTES,
  REMOTE_PROMPT_IMAGE_MAX_COUNT,
  REMOTE_PROMPT_IMAGE_MAX_TOTAL_BYTES,
} from '../protocol.ts'
import { RemoteProjectsConfigStore } from './config-store.ts'
import {
  buildActiveRemoteTurnsCommand,
  buildImageReadStdin,
  buildIndexCacheCheckCommand,
  buildIndexProbeStdin,
  buildHostTurnSocketCommand,
  buildRemoteTurnCancelCommand,
  buildProjectFilesStdin,
  buildProjectFileStdin,
  buildProjectGitStdin,
  buildProjectSkillsStdin,
  buildRemoteTurnCommand,
  buildRemoteTurnStdin,
  buildSessionMetaStdin,
  buildSessionReadStdin,
  buildWorkspaceFlagStdin,
  decodeFramedEnvelope,
  decodeIndexCacheCheck,
  REMOTE_NODE_COMMAND,
  validateAttachmentId,
  validateRasterImagePath,
  validateRemotePath,
  validateSessionId,
  type RemoteImageReadOutput,
  type RemoteIndexProbeOutput,
  type IndexCacheCheckResult,
  type RemoteProjectFilesOutput,
  type RemoteProjectFileOutput,
  type RemoteProjectGitOutput,
  type RemoteProjectSkillsOutput,
  type RemoteSessionMetaOutput,
  type RemoteSessionReadOutput,
  type RemoteTurnImageInput,
  type RemoteIndexProbeInput,
  type RemoteSessionReadInput,
  type RemoteWorkspaceFlagInput,
} from './remote-scripts.ts'
import { RemoteProbeWorker } from './worker.ts'
import type {
  HostTurnPromptRequest,
  HostTurnRequest,
  HostTurnResponse,
  HostTurnSessionActionRequest,
} from './host-turn-protocol.ts'
import {
  normalizeSessionMetaPaths,
  resolveLocalBranches,
  resolveLocalDeviceLabel,
} from './session-meta.ts'
import {
  clampPageLimit,
  decompressSessionBytes,
  DEFAULT_MAX_TEXT_CHARS,
  DEFAULT_MAX_TOOL_CHARS,
  parseHeadlessEventLine,
  createSessionJsonlProjector,
  sliceSessionPage,
  type ParsedSessionLog,
  type SessionJsonlProjector,
} from './session-parser.ts'

export interface RemoteProjectsManagerOptions {
  store?: RemoteProjectsConfigStore
  maxConcurrentSyncs?: number
  syncTimeoutMs?: number
  sessionTimeoutMs?: number
  turnIdleTimeoutMs?: number
  maxConcurrentTurns?: number
  maxRawSessionBytes?: number
  lruMaxEntries?: number
  lruMaxBytes?: number
  watchActiveIntervalMs?: number
  watchIdleIntervalMs?: number
  backoffBaseMs?: number
  backoffMaxMs?: number
  now?: () => number
}

const MAX_REMOTE_IMAGE_BYTES = REMOTE_PROMPT_IMAGE_MAX_BYTES
const MAX_IMAGE_LRU_BYTES = 24 * 1024 * 1024
const MAX_IMAGE_LRU_ENTRIES = 64
const PROMPT_IMAGE_TTL_MS = 10 * 60 * 1000
const MAX_PENDING_PROMPT_IMAGE_COUNT = 24
const MAX_PENDING_PROMPT_IMAGE_BYTES = 60 * 1024 * 1024
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export interface RemoteImagePayload {
  mediaType: string
  data: Buffer
  immutable: boolean
}

export class RemoteImageError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'RemoteImageError'
    this.status = status
  }
}

export class RemotePromptImageError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'RemotePromptImageError'
    this.status = status
  }
}

export class RemoteActionError extends Error {
  readonly code?: string
  readonly details?: unknown
  constructor(message: string, code?: string, details?: unknown) {
    super(message)
    this.name = 'RemoteActionError'
    if (code !== undefined) this.code = code
    if (details !== undefined) this.details = details
  }
}

export function sanitizePromptImageName(raw: string): string {
  let out = ''
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) continue
    out += ch
  }
  return out.trim().slice(0, 120)
}

function sniffRasterMime(buf: Buffer): string | undefined {
  if (buf.length < 12) return undefined
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  const hdr6 = buf.subarray(0, 6).toString('ascii')
  if (hdr6 === 'GIF87a' || hdr6 === 'GIF89a') return 'image/gif'
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) return 'image/webp'
  return undefined
}

interface BackoffState {
  failures: number
  nextRetryAt: number
}

interface CachedParsedSession {
  key: string
  fileVersion: string
  parsed: ParsedSessionLog
  projector?: SessionJsonlProjector
  approxBytes: number
  touchedAt: number
}

interface WatchEntry {
  key: string
  alias: string
  sessionId: string
  filePath?: string
  fileVersion?: string
  latestSeq: number | null
  running: boolean
  title?: string
  turnsJson?: string
  todosJson?: string
  consecutiveErrors: number
  timer?: ReturnType<typeof setTimeout>
  inFlight: boolean
  disposed: boolean
  controller: AbortController
  send: (frame: RemoteProjectsServerFrame) => void
}

interface InFlightSessionEntry {
  task: Promise<RemoteSessionPage>
  controller: AbortController
  consumers: number
  settled: boolean
}

const PERMANENT_WATCH_ERROR_RE = /remote session not found|unknown ssh host/i

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    return Promise.reject(new Error('operation aborted'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new Error('operation aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

interface ActiveTurnEntry {
  runId: string
  alias: string
  sessionId?: string
  cancelRequested?: boolean
  cancelRemotePromise?: Promise<number | null>
  abort: AbortController
  hostCancel?: () => void
}

function withDeadline<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms)
    timer.unref?.()
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      () => { clearTimeout(timer); resolve(fallback) },
    )
  })
}

interface PendingPromptImage {
  id: string
  mediaType: RemotePromptImageMediaType
  data: Buffer
  name?: string
  storedAt: number
}

const DEFAULT_MAX_CONCURRENT_SYNCS = 3
const DEFAULT_SYNC_TIMEOUT_MS = 12_000
const DEFAULT_SESSION_TIMEOUT_MS = 20_000
const DEFAULT_TURN_IDLE_TIMEOUT_MS = 180_000
const DETACHED_RUNS_CACHE_TTL_MS = 5_000
const DEFAULT_MAX_CONCURRENT_TURNS = 8
const DEFAULT_MAX_RAW_SESSION_BYTES = 6 * 1024 * 1024
const DEFAULT_LRU_MAX_ENTRIES = 24
const DEFAULT_LRU_MAX_BYTES = 24 * 1024 * 1024
const DEFAULT_WATCH_ACTIVE_MS = 1_500
const DEFAULT_WATCH_IDLE_MS = 5_000
const DEFAULT_BACKOFF_BASE_MS = 5_000
const DEFAULT_BACKOFF_MAX_MS = 120_000
const MAX_LINE_BUFFER_BYTES = 512 * 1024
const READING_CACHE_TTL_MS = 4_000

const ACTION_KINDS = new Set<RemoteSessionActionKind>([
  'pin',
  'unpin',
  'rename',
  'archive',
  'unarchive',
  'mark-read',
  'mark-unread',
  'mark-acknowledge',
  'fork',
])

const WORKSPACE_FLAG_ACTIONS = new Set<RemoteSessionActionKind>(['pin', 'unpin', 'archive', 'unarchive'])

interface ReadingCacheEntry {
  fetchedAt: number
  records: Map<string, RemoteSessionReading>
}

export class RemoteProjectsManager {
  readonly engine: SshEngine
  readonly configStore: RemoteProjectsConfigStore

  private readonly maxConcurrentSyncs: number
  private readonly syncTimeoutMs: number
  private readonly sessionTimeoutMs: number
  private readonly turnIdleTimeoutMs: number
  private readonly maxConcurrentTurns: number
  private readonly maxRawSessionBytes: number
  private readonly lruMaxEntries: number
  private readonly lruMaxBytes: number
  private readonly watchActiveIntervalMs: number
  private readonly watchIdleIntervalMs: number
  private readonly backoffBaseMs: number
  private readonly backoffMaxMs: number
  private readonly now: () => number

  private readonly snapshots = new Map<string, RemoteDeviceSnapshot>()
  private readonly backoff = new Map<string, BackoffState>()
  private readonly inFlightSync = new Map<string, Promise<RemoteDeviceSnapshot>>()
  private readonly inFlightSession = new Map<string, InFlightSessionEntry>()
  private readonly parsedLru = new Map<string, CachedParsedSession>()
  private parsedLruBytes = 0
  private readonly watches = new Map<string, WatchEntry>()
  private readonly activeTurns = new Map<string, ActiveTurnEntry>()
  private readonly readingByAlias = new Map<string, ReadingCacheEntry>()
  private readonly readingInflight = new Map<string, Promise<Map<string, RemoteSessionReading> | undefined>>()
  private readonly detachedRunsCache = new Map<string, { sessionIds: Set<string>; runIds: Set<string>; at: number }>()
  private readonly detachedRunsInFlight = new Map<string, Promise<boolean>>()
  private readonly hostTurnRunningByAlias = new Map<string, Map<string, boolean>>()
  private readonly projectFilesCache = new Map<string, { fetchedAt: number; files: RemoteProjectFileMatch[]; truncated: boolean }>()
  private readonly imageLru = new Map<string, { fetchedAt: number; payload: RemoteImagePayload }>()
  private imageLruBytes = 0
  private readonly inFlightImage = new Map<string, Promise<RemoteImagePayload>>()
  private readonly imageAliasEpoch = new Map<string, number>()
  private readonly workers = new Map<string, RemoteProbeWorker>()
  private readonly pendingPromptImages = new Map<string, PendingPromptImage>()
  private pendingPromptImageBytes = 0
  private disposed = false

  constructor(engine: SshEngine, options: RemoteProjectsManagerOptions = {}) {
    this.engine = engine
    this.configStore = options.store ?? new RemoteProjectsConfigStore()
    this.maxConcurrentSyncs = Math.max(1, options.maxConcurrentSyncs ?? DEFAULT_MAX_CONCURRENT_SYNCS)
    this.syncTimeoutMs = options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS
    this.sessionTimeoutMs = options.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS
    this.turnIdleTimeoutMs = options.turnIdleTimeoutMs ?? DEFAULT_TURN_IDLE_TIMEOUT_MS
    this.maxConcurrentTurns = Math.max(1, options.maxConcurrentTurns ?? DEFAULT_MAX_CONCURRENT_TURNS)
    this.maxRawSessionBytes = options.maxRawSessionBytes ?? DEFAULT_MAX_RAW_SESSION_BYTES
    this.lruMaxEntries = Math.max(1, options.lruMaxEntries ?? DEFAULT_LRU_MAX_ENTRIES)
    this.lruMaxBytes = Math.max(1024, options.lruMaxBytes ?? DEFAULT_LRU_MAX_BYTES)
    this.watchActiveIntervalMs = options.watchActiveIntervalMs ?? DEFAULT_WATCH_ACTIVE_MS
    this.watchIdleIntervalMs = options.watchIdleIntervalMs ?? DEFAULT_WATCH_IDLE_MS
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS
    this.now = options.now ?? (() => Date.now())

    for (const cached of this.configStore.readCache()) {
      this.snapshots.set(cached.alias, cached)
    }
  }

  getConfig(): RemoteProjectsConfig {
    return this.configStore.readConfig()
  }

  patchDeviceConfig(patch: RemoteDeviceConfigPatch): RemoteDeviceConfig {
    const updated = this.configStore.patchDevice(patch)
    const prev = this.snapshots.get(updated.alias)
    if (prev !== undefined) {
      this.snapshots.set(updated.alias, {
        ...prev,
        enabled: updated.enabled,
        stale: true,
        fingerprint: undefined,
      })
    }
    this.backoff.delete(updated.alias)
    return updated
  }

  addPinnedProject(alias: string, path: string, title?: string): RemoteDeviceConfig {
    const host = this.engine.find(alias)
    if (host === undefined) throw new Error(`unknown ssh host '${alias}'`)
    const updated = this.configStore.addPinnedProject(alias, path, title)
    const prev = this.snapshots.get(alias)
    if (prev !== undefined) {
      this.snapshots.set(alias, { ...prev, enabled: true, stale: true, fingerprint: undefined })
    }
    return updated
  }

  removePinnedProject(alias: string, path: string): RemoteDeviceConfig {
    const updated = this.configStore.removePinnedProject(alias, path)
    const prev = this.snapshots.get(alias)
    if (prev !== undefined) {
      this.snapshots.set(alias, { ...prev, stale: true, fingerprint: undefined })
    }
    return updated
  }

  /**
   * Clear volatile cached state, LRU entries, active watches, and turns for an alias
   * while preserving its saved aggregation configuration (used when SSH host connection fields change).
   */
  invalidateAlias(alias: string): void {
    this.snapshots.delete(alias)
    this.detachedRunsCache.delete(alias)
    this.hostTurnRunningByAlias.delete(alias)
    this.backoff.delete(alias)
    this.inFlightSync.delete(alias)
    this.readingByAlias.delete(alias)
    this.readingInflight.delete(alias)
    for (const key of [...this.inFlightSession.keys()]) {
      if (key.startsWith(`${alias}\0`)) {
        this.inFlightSession.get(key)?.controller.abort()
        this.inFlightSession.delete(key)
      }
    }
    for (const [key, entry] of this.parsedLru) {
      if (key.startsWith(`${alias}\0`)) {
        this.parsedLruBytes -= entry.approxBytes
        this.parsedLru.delete(key)
      }
    }
    for (const key of [...this.projectFilesCache.keys()]) {
      if (key.startsWith(`${alias}\0`)) this.projectFilesCache.delete(key)
    }
    this.imageAliasEpoch.set(alias, (this.imageAliasEpoch.get(alias) ?? 0) + 1)
    for (const [key, entry] of this.imageLru) {
      if (key.startsWith(`${alias}\0`)) {
        this.imageLruBytes -= entry.payload.data.byteLength
        this.imageLru.delete(key)
      }
    }
    for (const [key, watch] of this.watches) {
      if (watch.alias === alias) {
        this.stopWatch(key)
      }
    }
    for (const [runId, turn] of this.activeTurns) {
      if (turn.alias === alias) {
        turn.abort.abort()
        this.activeTurns.delete(runId)
      }
    }
    const worker = this.workers.get(alias)
    if (worker !== undefined) {
      this.workers.delete(alias)
      worker.dispose()
    }
    this.configStore.writeCache([...this.snapshots.values()])
  }

  dropAlias(alias: string): void {
    this.invalidateAlias(alias)
    this.configStore.removeAlias(alias)
  }

  /** Return all configured SSH hosts merged with cached project snapshots without blocking on SSH. */
  listDevices(): RemoteDeviceSnapshot[] {
    const hosts = this.engine.list()
    const config = this.configStore.readConfig()
    const configByAlias = new Map(config.devices.map(d => [d.alias, d]))

    return hosts.map(host => this.mergeSnapshot(host, configByAlias.get(host.alias)))
  }

  private hideIgnoredProjects(snapshot: RemoteDeviceSnapshot, cfg?: RemoteDeviceConfig): RemoteDeviceSnapshot {
    const ignored = new Set((cfg?.ignoredProjects ?? []).map(project => project.path))
    if (ignored.size === 0) return snapshot
    return {
      ...snapshot,
      projects: snapshot.projects.filter(project => !ignored.has(project.path)),
      ungroupedSessions: snapshot.ungroupedSessions.filter(session => !ignored.has(session.cwd)),
    }
  }

  private mergeSnapshot(host: SshHostSummary, cfg?: RemoteDeviceConfig): RemoteDeviceSnapshot {
    const existing = this.snapshots.get(host.alias)
    const enabled = cfg?.enabled ?? false
    const bo = this.backoff.get(host.alias)
    const inFlight = this.inFlightSync.has(host.alias)

    if (existing !== undefined) {
      return this.hideIgnoredProjects(this.withReading(
        {
          ...existing,
          host: host.host,
          user: host.user,
          port: host.port,
          enabled,
          status: inFlight ? 'syncing' : existing.status,
          ...(bo !== undefined && bo.nextRetryAt > this.now() ? { nextRetryAt: bo.nextRetryAt } : { nextRetryAt: undefined }),
        },
        this.readingByAlias.get(host.alias)?.records,
      ), cfg)
    }

    return this.hideIgnoredProjects({
      alias: host.alias,
      host: host.host,
      user: host.user,
      port: host.port,
      enabled,
      status: inFlight ? 'syncing' : 'idle',
      dshAvailable: false,
      stale: true,
      projects: (cfg?.pinnedProjects ?? []).map(p => ({
        id: `pinned:${p.path}`,
        alias: host.alias,
        path: p.path,
        title: p.title ?? (p.path.replace(/\/+$/, '').split('/').pop() || p.path),
        manual: true,
        sessions: [],
      })),
      ungroupedSessions: [],
    }, cfg)
  }

  /**
   * Sync one remote device (single-flight coalesced, fingerprint-checked, circuit-breaker guarded).
   */
  async syncDevice(alias: string, options: { force?: boolean; signal?: AbortSignal } = {}): Promise<RemoteDeviceSnapshot> {
    const host = this.engine.find(alias)
    if (host === undefined) throw new Error(`unknown ssh host '${alias}'`)
    const cfg = this.configStore.getDevice(alias)

    if (options.force) {
      this.backoff.delete(alias)
    } else {
      const bo = this.backoff.get(alias)
      if (bo !== undefined && bo.nextRetryAt > this.now()) {
        return this.mergeSnapshot(host, cfg)
      }
    }

    if (options.signal?.aborted) {
      throw new Error('operation aborted')
    }

    const active = this.inFlightSync.get(alias)
    if (active !== undefined) {
      if (!options.force) return raceAbort(active, options.signal)
      await raceAbort(active, options.signal).catch(() => undefined)
      if (options.signal?.aborted) throw new Error('operation aborted')
      return this.syncDevice(alias, options)
    }

    const task = this.executeDeviceSync(host, cfg, Boolean(options.force), options.signal)
      .finally(() => {
        this.inFlightSync.delete(alias)
      })
    this.inFlightSync.set(alias, task)
    const result = await raceAbort(task, options.signal)
    return this.hideIgnoredProjects(result, cfg)
  }

  /**
   * Sync all enabled devices (or explicit aliases) with bounded concurrency so a
   * slow or offline host never starves healthy devices.
   */
  async syncAll(options: { aliases?: string[]; force?: boolean; signal?: AbortSignal } = {}): Promise<RemoteDeviceSnapshot[]> {
    const hosts = this.engine.list()
    const config = this.configStore.readConfig()
    const enabledSet = new Set(config.devices.filter(d => d.enabled).map(d => d.alias))

    const targetAliases = options.aliases !== undefined && options.aliases.length > 0
      ? options.aliases.filter(a => hosts.some(h => h.alias === a))
      : hosts.filter(h => enabledSet.has(h.alias)).map(h => h.alias)

    if (targetAliases.length === 0) return this.listDevices()

    let cursor = 0
    const workerCount = Math.min(this.maxConcurrentSyncs, targetAliases.length)
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < targetAliases.length) {
        if (this.disposed || options.signal?.aborted) return
        const alias = targetAliases[cursor]!
        cursor += 1
        try {
          await this.syncDevice(alias, { force: options.force, signal: options.signal })
        } catch {
          // Per-host errors are already recorded on the host snapshot.
        }
      }
    })
    await Promise.all(workers)
    if (options.signal?.aborted) throw new Error('operation aborted')
    return this.listDevices()
  }

  private workerFor(alias: string): RemoteProbeWorker | undefined {
    if (typeof (this.engine as { openExecChannel?: unknown }).openExecChannel !== 'function') return undefined
    let worker = this.workers.get(alias)
    if (worker === undefined) {
      worker = new RemoteProbeWorker(this.engine, alias)
      this.workers.set(alias, worker)
    }
    return worker
  }

  private async tryIndexCache(
    alias: string,
    input: RemoteIndexProbeInput,
    signal?: AbortSignal,
  ): Promise<IndexCacheCheckResult | undefined> {
    try {
      const command = buildIndexCacheCheckCommand({ dshHome: input.dshHome, dshBin: input.dshBin })
      const result = await this.engine.execStream(alias, command, {
        timeoutMs: Math.min(this.syncTimeoutMs, 5_000),
        maxStdoutBytes: 2 * 1024 * 1024,
        attempts: 1,
        signal,
      })
      if (!result.success || result.exitCode !== 0) return undefined
      return decodeIndexCacheCheck(result.stdout.toString('utf8'), input)
    } catch {
      return undefined
    }
  }

  private async executeDeviceSync(
    host: SshHostSummary,
    cfg: RemoteDeviceConfig,
    force: boolean,
    signal?: AbortSignal,
  ): Promise<RemoteDeviceSnapshot> {
    const started = this.now()
    const prev = this.snapshots.get(host.alias)
    const input: RemoteIndexProbeInput = {
      dshHome: cfg.dshHome,
      dshBin: cfg.dshBin,
      previousFingerprint: force ? undefined : prev?.fingerprint,
      pinnedProjects: cfg.pinnedProjects,
      maxSessionsPerProject: 60,
    }
    const probeLiveness = async (
      projects: ReadonlyArray<{ sessions: readonly RemoteSessionSummary[] }>,
      ungroupedSessions: readonly RemoteSessionSummary[],
      hostTurnAlive: boolean,
    ): Promise<boolean> => {
      const openIds = new Set<string>()
      for (const project of projects) {
        for (const session of project.sessions) if (session.running) openIds.add(session.id)
      }
      for (const session of ungroupedSessions) if (session.running) openIds.add(session.id)
      if (openIds.size === 0) return true
      if (!hostTurnAlive) return this.refreshDetachedRuns(host.alias)
      const [hostOk, detachedOk] = await Promise.all([
        this.refreshHostTurnRuns(host.alias, [...openIds]),
        this.refreshDetachedRuns(host.alias),
      ])
      return hostOk && detachedOk
    }

    try {
      let payload: RemoteIndexProbeOutput | undefined
      const liveWorker = this.workers.get(host.alias)?.alive === true
      if (!force && prev !== undefined && prev.platform !== 'win32' && !liveWorker) {
        const cached = await this.tryIndexCache(host.alias, input, signal)
        if (cached?.status === 'fresh') payload = cached.payload
        else if (cached?.status === 'miss') input.previousFingerprint = undefined
      }
      if (payload === undefined) {
        const worker = this.workerFor(host.alias)
        if (worker !== undefined) {
          try {
            payload = await worker.request<RemoteIndexProbeOutput>('probe', input, this.syncTimeoutMs, signal)
          } catch (error) {
            if (signal?.aborted) throw error
            payload = undefined
          }
        }
      }
      if (payload === undefined) {
        const stdin = buildIndexProbeStdin(input)
        const execResult = await this.engine.execStream(host.alias, REMOTE_NODE_COMMAND, {
          stdin,
          timeoutMs: this.syncTimeoutMs,
          maxStdoutBytes: 4 * 1024 * 1024,
          attempts: 2,
          signal,
        })

        if (!execResult.success) {
          const errMsg = execResult.error
            ?? (execResult.stderr.trim() || `remote probe exited with code ${execResult.exitCode}`)
          return this.recordSyncFailure(host, cfg, errMsg, this.now() - started)
        }

        payload = decodeFramedEnvelope<RemoteIndexProbeOutput>(execResult.stdout).payload
      }
      if (!payload.ok) {
        return this.recordSyncFailure(host, cfg, payload.error ?? 'remote probe returned failure', this.now() - started)
      }

      this.backoff.delete(host.alias)
      const fetchedAt = this.now()
      const latencyMs = Math.max(0, fetchedAt - started)

      if (payload.unchanged && prev !== undefined) {
        const refreshed: RemoteDeviceSnapshot = {
          ...prev,
          host: host.host,
          user: host.user,
          port: host.port,
          enabled: cfg.enabled,
          status: 'online',
          fetchedAt,
          latencyMs,
          stale: false,
          error: undefined,
          nextRetryAt: undefined,
          ...(payload.hostTurnAvailable !== undefined ? { hostTurnAvailable: payload.hostTurnAvailable } : {}),
          ...(payload.hostTurnPresetsAvailable !== undefined ? { hostTurnPresetsAvailable: payload.hostTurnPresetsAvailable } : {}),
        }
        const hostTurnAlive = refreshed.hostTurnAvailable === true
        const probeOk = await probeLiveness(refreshed.projects, refreshed.ungroupedSessions, hostTurnAlive)
        const reconcileCached = (session: RemoteSessionSummary): RemoteSessionSummary => {
          if (session.running && !probeOk && !this.isLocalTurnActive(host.alias, session.id)) return session
          return this.resolveSessionRunning(host.alias, session.id, session.running, hostTurnAlive) ? session : { ...session, running: false }
        }
        const nextProjects = refreshed.projects.map(project => ({
          ...project,
          sessions: project.sessions.map(reconcileCached),
        }))
        const nextUngrouped = refreshed.ungroupedSessions.map(reconcileCached)
        const reconciled = { ...refreshed, projects: nextProjects, ungroupedSessions: nextUngrouped }
        this.snapshots.set(host.alias, reconciled)
        return reconciled
      }

      const hostTurnAlive = payload.hostTurnAvailable === true
      const probeOk = await probeLiveness(payload.projects ?? [], payload.ungroupedSessions ?? [], hostTurnAlive)
      const reconcileSession = (session: RemoteSessionSummary): RemoteSessionSummary => {
        if (session.running && !probeOk && !this.isLocalTurnActive(host.alias, session.id)) return session
        return this.resolveSessionRunning(host.alias, session.id, session.running, hostTurnAlive)
          ? session
          : { ...session, running: false }
      }
      const projects = (payload.projects ?? []).map(p => ({
        ...p,
        alias: host.alias,
        sessions: p.sessions.map(reconcileSession),
      }))
      const snapshot: RemoteDeviceSnapshot = {
        alias: host.alias,
        host: host.host,
        user: host.user,
        port: host.port,
        enabled: cfg.enabled,
        status: 'online',
        hostname: payload.hostname,
        platform: payload.platform,
        dshHome: payload.dshHome,
        dshAvailable: Boolean(payload.dshAvailable),
        dshPath: payload.dshPath,
        hostTurnAvailable: Boolean(payload.hostTurnAvailable),
        hostTurnPresetsAvailable: Boolean(payload.hostTurnPresetsAvailable),
        ...(payload.models !== undefined ? { models: payload.models } : {}),
        ...(payload.defaultModel !== undefined ? { defaultModel: payload.defaultModel } : {}),
        ...(payload.agentPresets !== undefined ? { agentPresets: payload.agentPresets } : {}),
        fingerprint: payload.fingerprint,
        fetchedAt,
        latencyMs,
        stale: false,
        projects,
        ungroupedSessions: (payload.ungroupedSessions ?? []).map(reconcileSession),
      }
      this.snapshots.set(host.alias, snapshot)
      this.persistCache()
      return snapshot
    } catch (error) {
      if (signal?.aborted) throw error
      const message = error instanceof Error ? error.message : String(error)
      return this.recordSyncFailure(host, cfg, message, this.now() - started)
    }
  }

  private recordSyncFailure(
    host: SshHostSummary,
    cfg: RemoteDeviceConfig,
    error: string,
    latencyMs: number,
  ): RemoteDeviceSnapshot {
    const prevBo = this.backoff.get(host.alias)
    const failures = (prevBo?.failures ?? 0) + 1
    const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * Math.pow(3, failures - 1))
    const nextRetryAt = this.now() + delay
    this.backoff.set(host.alias, { failures, nextRetryAt })

    const prev = this.snapshots.get(host.alias)
    const isOffline = /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|timed out|All configured authentication/i.test(error)
    const snapshot: RemoteDeviceSnapshot = {
      alias: host.alias,
      host: host.host,
      user: host.user,
      port: host.port,
      enabled: cfg.enabled,
      status: isOffline ? 'offline' : 'error',
      hostname: prev?.hostname,
      platform: prev?.platform,
      dshHome: prev?.dshHome,
      dshAvailable: prev?.dshAvailable ?? false,
      dshPath: prev?.dshPath,
      hostTurnAvailable: prev?.hostTurnAvailable,
      hostTurnPresetsAvailable: prev?.hostTurnPresetsAvailable,
      ...(prev?.models !== undefined ? { models: prev.models } : {}),
      ...(prev?.defaultModel !== undefined ? { defaultModel: prev.defaultModel } : {}),
      ...(prev?.agentPresets !== undefined ? { agentPresets: prev.agentPresets } : {}),
      ...(prev?.reading !== undefined ? { reading: prev.reading } : {}),
      fingerprint: prev?.fingerprint,
      fetchedAt: prev?.fetchedAt,
      latencyMs: Math.max(0, latencyMs),
      stale: true,
      error,
      nextRetryAt,
      projects: prev?.projects ?? [],
      ungroupedSessions: prev?.ungroupedSessions ?? [],
    }
    this.snapshots.set(host.alias, snapshot)
    return snapshot
  }

  private persistCache(): void {
    const all = [...this.snapshots.values()].filter(s => s.enabled || s.projects.length > 0)
    this.configStore.writeCache(all)
  }

  private withReading(
    snapshot: RemoteDeviceSnapshot,
    records: Map<string, RemoteSessionReading> | undefined,
  ): RemoteDeviceSnapshot {
    if (records === undefined) return snapshot
    const reading: Record<string, RemoteSessionReading> = {}
    for (const [id, rec] of records) {
      reading[id] = { ...rec }
    }
    return { ...snapshot, reading }
  }

  async refreshRemoteReading(alias: string): Promise<void> {
    const records = await this.listRemoteReading(alias, { force: true })
    const snap = this.snapshots.get(alias)
    if (snap === undefined || records === undefined) return
    this.snapshots.set(alias, this.withReading(snap, records))
  }

  async listRemoteReading(
    alias: string,
    options: { force?: boolean } = {},
  ): Promise<Map<string, RemoteSessionReading> | undefined> {
    const prev = this.snapshots.get(alias)
    if (prev?.hostTurnAvailable === false) return undefined
    const cached = this.readingByAlias.get(alias)
    if (!options.force && cached !== undefined && this.now() - cached.fetchedAt < READING_CACHE_TTL_MS) {
      return cached.records
    }
    const inflight = this.readingInflight.get(alias)
    if (inflight !== undefined) return inflight
    const task = (async () => {
      try {
        const responses = await this.hostTurnResponses(alias, { op: 'list-reading' }, 'reading list', { timeoutMs: 8_000 })
        for (const response of responses) {
          if (response.type !== 'reading-list') continue
          const records = new Map<string, RemoteSessionReading>()
          for (const item of response.items) {
            if (typeof item.sessionId !== 'string' || item.sessionId === '') continue
            records.set(item.sessionId, {
              completedTurn: Number.isFinite(item.completedTurn) && item.completedTurn >= 0 ? item.completedTurn : 0,
              readTurn: Number.isFinite(item.readTurn) && item.readTurn >= 0 ? item.readTurn : 0,
              manualUnread: item.manualUnread === true,
              failed: item.failed === true,
            })
          }
          this.readingByAlias.set(alias, { fetchedAt: this.now(), records })
          return records
        }
      } catch {
        // Reading reminders degrade gracefully when the bridge or service is absent.
      }
      return cached?.records
    })().finally(() => {
      this.readingInflight.delete(alias)
    })
    this.readingInflight.set(alias, task)
    return task
  }

  private findKnownSessionFilePath(alias: string, sessionId: string): string | undefined {
    const snap = this.snapshots.get(alias)
    if (snap === undefined) return undefined
    for (const proj of snap.projects) {
      const match = proj.sessions.find(s => s.id === sessionId)
      if (match?.filePath !== undefined) return match.filePath
    }
    const ungrouped = snap.ungroupedSessions.find(s => s.id === sessionId)
    return ungrouped?.filePath
  }

  private lruKey(alias: string, sessionId: string): string {
    return `${alias}\0${sessionId}`
  }

  private getLru(alias: string, sessionId: string): CachedParsedSession | undefined {
    const key = this.lruKey(alias, sessionId)
    const entry = this.parsedLru.get(key)
    if (entry === undefined) return undefined
    // Refresh recency order.
    this.parsedLru.delete(key)
    entry.touchedAt = this.now()
    this.parsedLru.set(key, entry)
    return entry
  }

  private putLru(alias: string, sessionId: string, fileVersion: string, parsed: ParsedSessionLog, approxBytes: number, projector?: SessionJsonlProjector): void {
    const key = this.lruKey(alias, sessionId)
    const prev = this.parsedLru.get(key)
    if (prev !== undefined) {
      this.parsedLruBytes -= prev.approxBytes
      this.parsedLru.delete(key)
    }
    if (approxBytes > this.lruMaxBytes) return
    while (this.parsedLru.size >= this.lruMaxEntries || this.parsedLruBytes + approxBytes > this.lruMaxBytes) {
      const oldestKey = this.parsedLru.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.parsedLru.get(oldestKey)
      this.parsedLru.delete(oldestKey)
      if (oldest !== undefined) this.parsedLruBytes -= oldest.approxBytes
    }
    this.parsedLru.set(key, { key, fileVersion, parsed, approxBytes, touchedAt: this.now(), ...(projector !== undefined ? { projector } : {}) })
    this.parsedLruBytes += approxBytes
  }

  /**
   * Read a paginated window or incremental delta of a remote session.
   * Uses remote projection + gzip compression on Node 24/zstd hosts, falling back
   * cleanly to compressed raw-zstd transfer + local LRU-cached projection on older remotes.
   */
  async readSession(options: {
    alias: string
    sessionId: string
    filePath?: string
    limit?: number
    beforeSeq?: number
    afterSeq?: number
    previousFileVersion?: string
    previousRunning?: boolean
    signal?: AbortSignal
  }): Promise<RemoteSessionPage> {
    const alias = options.alias.trim()
    const sessionId = validateSessionId(options.sessionId)
    const host = this.engine.find(alias)
    if (host === undefined) throw new Error(`unknown ssh host '${alias}'`)
    const limit = clampPageLimit(options.limit)

    if (options.signal?.aborted) {
      throw new Error('operation aborted')
    }

    const dedupeKey = [
      alias,
      sessionId,
      options.beforeSeq ?? '',
      options.afterSeq ?? '',
      options.previousFileVersion ?? '',
      limit,
    ].join('\0')
    const existing = this.inFlightSession.get(dedupeKey)
    if (existing !== undefined) return this.consumeSessionTask(existing, options.signal)

    // Serve earlier-page pagination directly from local LRU cache when we already have this version.
    if (options.beforeSeq !== undefined && options.previousFileVersion !== undefined) {
      const cached = this.getLru(alias, sessionId)
      if (cached !== undefined && cached.fileVersion === options.previousFileVersion) {
        return this.reconcilePageRunningAsync(sliceSessionPage(cached.parsed, {
          alias,
          sessionId,
          fileVersion: cached.fileVersion,
          limit,
          beforeSeq: options.beforeSeq,
          transport: { mode: 'cache', compressed: false, wireBytes: 0, durationMs: 0 },
        }))
      }
    }

    const controller = new AbortController()
    const task = this.executeSessionRead(alias, sessionId, {
      filePath: options.filePath ?? this.findKnownSessionFilePath(alias, sessionId),
      limit,
      beforeSeq: options.beforeSeq,
      afterSeq: options.afterSeq,
      previousFileVersion: options.previousFileVersion,
      previousRunning: options.previousRunning,
      signal: controller.signal,
    }).then(page => controller.signal.aborted ? page : this.reconcilePageRunningAsync(page))

    const entry: InFlightSessionEntry = { task, controller, consumers: 0, settled: false }
    this.inFlightSession.set(dedupeKey, entry)
    void entry.task.then(
      () => { entry.settled = true },
      () => { entry.settled = true },
    ).finally(() => {
      if (this.inFlightSession.get(dedupeKey) === entry) this.inFlightSession.delete(dedupeKey)
    })
    return this.consumeSessionTask(entry, options.signal)
  }

  private consumeSessionTask(entry: InFlightSessionEntry, signal?: AbortSignal): Promise<RemoteSessionPage> {
    if (signal?.aborted) return Promise.reject(new Error('operation aborted'))
    entry.consumers += 1
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      entry.consumers -= 1
      if (!entry.settled && entry.consumers === 0) entry.controller.abort()
    }
    if (signal === undefined) {
      return entry.task.then(
        (value) => { release(); return value },
        (error: unknown) => { release(); throw error },
      )
    }
    return new Promise<RemoteSessionPage>((resolve, reject) => {
      const onAbort = (): void => {
        release()
        reject(new Error('operation aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      entry.task.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          release()
          resolve(value)
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort)
          release()
          reject(error)
        },
      )
    })
  }

  private async executeSessionRead(
    alias: string,
    sessionId: string,
    options: {
      filePath?: string
      limit: number
      beforeSeq?: number
      afterSeq?: number
      previousFileVersion?: string
      previousRunning?: boolean
      signal?: AbortSignal
    },
  ): Promise<RemoteSessionPage> {
    const started = this.now()
    const cfg = this.configStore.getDevice(alias)
    const input: RemoteSessionReadInput = {
      dshHome: cfg.dshHome,
      sessionId,
      filePath: options.filePath,
      previousFileVersion: options.previousFileVersion,
      limit: options.limit,
      beforeSeq: options.beforeSeq,
      afterSeq: options.afterSeq,
      maxToolChars: DEFAULT_MAX_TOOL_CHARS,
      maxTextChars: DEFAULT_MAX_TEXT_CHARS,
      maxRawBytes: this.maxRawSessionBytes,
    }
    const stdin = buildSessionReadStdin(input)

    let payload: RemoteSessionReadOutput | undefined
    let compressed = false
    let wireBytes = 0
    const worker = this.workerFor(alias)
    if (worker !== undefined) {
      try {
        const response = await worker.requestEnvelope<RemoteSessionReadOutput>('session-read', input, this.sessionTimeoutMs, options.signal)
        payload = response.payload
        compressed = response.compressed
        wireBytes = response.wireBytes
      } catch (error) {
        if (options.signal?.aborted) throw error
        payload = undefined
      }
    }
    if (payload === undefined) {
      const execResult = await this.engine.execStream(alias, REMOTE_NODE_COMMAND, {
        stdin,
        timeoutMs: this.sessionTimeoutMs,
        maxStdoutBytes: Math.ceil(this.maxRawSessionBytes * 1.5) + 256 * 1024,
        attempts: 2,
        signal: options.signal,
      })

      if (!execResult.success) {
        throw new Error(
          execResult.error
          ?? (execResult.stderr.trim() || `remote session read exited with code ${execResult.exitCode}`),
        )
      }

      const decoded = decodeFramedEnvelope<RemoteSessionReadOutput>(execResult.stdout)
      payload = decoded.payload
      compressed = decoded.compressed
      wireBytes = decoded.wireBytes
    }
    const durationMs = Math.max(0, this.now() - started)
    if (!payload.ok) {
      throw new Error(payload.error ?? 'remote session read failed')
    }

    if (payload.unchanged) {
      const cachedRunning = this.getLru(alias, sessionId)?.parsed.running
      const baseRunning = options.previousRunning ?? cachedRunning ?? false
      const page: RemoteSessionPage = {
        alias,
        sessionId,
        fileVersion: payload.fileVersion ?? options.previousFileVersion,
        unchanged: true,
        items: [],
        earliestSeq: null,
        latestSeq: options.afterSeq ?? null,
        hasMoreBefore: false,
        totalItems: 0,
        running: baseRunning,
        transport: {
          mode: 'unchanged',
          compressed,
          wireBytes,
          durationMs,
        },
      }
      if (baseRunning && !this.isLocalTurnActive(alias, sessionId) && this.snapshots.get(alias)?.hostTurnAvailable === false) {
        await this.refreshDetachedRuns(alias).catch(() => false)
      }
      return this.reconcilePageRunning(page)
    }

    if (payload.mode === 'raw-zstd' && typeof payload.rawBase64 === 'string') {
      const rawBuf = Buffer.from(payload.rawBase64, 'base64')
      const text = decompressSessionBytes(rawBuf)
      const prevProjector = this.getLru(alias, sessionId)?.projector
      const projector = prevProjector ?? createSessionJsonlProjector({
        maxToolChars: DEFAULT_MAX_TOOL_CHARS,
        maxTextChars: DEFAULT_MAX_TEXT_CHARS,
      })
      const parsed = projector.parse(text)
      const fileVersion = payload.fileVersion ?? `${this.now()}:${rawBuf.length}`
      this.putLru(alias, sessionId, fileVersion, parsed, Buffer.byteLength(text, 'utf8'), projector)
      return sliceSessionPage(parsed, {
        alias,
        sessionId,
        fileVersion,
        limit: options.limit,
        beforeSeq: options.beforeSeq,
        afterSeq: options.afterSeq,
        transport: {
          mode: 'local-projected',
          compressed: true,
          wireBytes,
          durationMs,
        },
      })
    }

    return {
      alias,
      sessionId,
      cwd: payload.cwd,
      ...(payload.workingDirectory !== undefined ? { workingDirectory: payload.workingDirectory } : {}),
      ...(payload.workingDirectoryHost !== undefined ? { workingDirectoryHost: payload.workingDirectoryHost } : {}),
      title: payload.title,
      fileVersion: payload.fileVersion,
      unchanged: false,
      items: payload.items ?? [],
      earliestSeq: payload.earliestSeq ?? null,
      latestSeq: payload.latestSeq ?? null,
      hasMoreBefore: Boolean(payload.hasMoreBefore),
      totalItems: payload.totalItems ?? (payload.items?.length ?? 0),
      running: Boolean(payload.running),
      model: payload.model,
      provider: payload.provider,
      ...(payload.reasoningEffort !== undefined ? { reasoningEffort: payload.reasoningEffort } : {}),
      ...(payload.permissionMode !== undefined ? { permissionMode: payload.permissionMode } : {}),
      ...(payload.agentPreset !== undefined ? { agentPreset: payload.agentPreset } : {}),
      ...(payload.stats !== undefined ? { stats: payload.stats } : {}),
      ...(payload.turns !== undefined ? { turns: payload.turns } : {}),
      ...(payload.todos !== undefined ? { todos: payload.todos } : {}),
      ...(payload.contextWindow !== undefined ? { contextWindow: payload.contextWindow } : {}),
      transport: {
        mode: 'remote-projected',
        compressed,
        wireBytes,
        durationMs,
      },
    }
  }

  /**
   * Read raw JSONL header and event lines from a remote session for local native-session mirroring.
   * `previousFileVersion` plus `afterSeq` short-circuits an unchanged log and returns only newer events.
   */
  async readSessionRawMirror(
    alias: string,
    sessionId: string,
    options: {
      filePath?: string
      previousFileVersion?: string
      afterSeq?: number
      signal?: AbortSignal
    } = {},
  ): Promise<{ unchanged: boolean; fileVersion?: string; headerLine?: string; eventLines?: string[] }> {
    const cleanAlias = alias.trim()
    const cleanSessionId = validateSessionId(sessionId)
    const host = this.engine.find(cleanAlias)
    if (host === undefined) throw new Error(`unknown ssh host '${cleanAlias}'`)
    const cfg = this.configStore.getDevice(cleanAlias)
    const input: RemoteSessionReadInput = {
      dshHome: cfg.dshHome,
      sessionId: cleanSessionId,
      filePath: options.filePath ?? this.findKnownSessionFilePath(cleanAlias, cleanSessionId),
      previousFileVersion: options.previousFileVersion,
      limit: 1,
      afterSeq: options.afterSeq,
      maxToolChars: DEFAULT_MAX_TOOL_CHARS,
      maxTextChars: DEFAULT_MAX_TEXT_CHARS,
      maxRawBytes: this.maxRawSessionBytes,
      raw: true,
    }
    const stdin = buildSessionReadStdin(input)
    let payload: RemoteSessionReadOutput | undefined
    const worker = this.workerFor(cleanAlias)
    if (worker !== undefined) {
      try {
        const response = await worker.requestEnvelope<RemoteSessionReadOutput>('session-read', input, this.sessionTimeoutMs, options.signal)
        payload = response.payload
      } catch (error) {
        if (options.signal?.aborted) throw error
        payload = undefined
      }
    }
    if (payload === undefined) {
      const execResult = await this.engine.execStream(cleanAlias, REMOTE_NODE_COMMAND, {
        stdin,
        timeoutMs: this.sessionTimeoutMs,
        maxStdoutBytes: Math.ceil(this.maxRawSessionBytes * 8 * 1.4) + 1024 * 1024,
        attempts: 2,
        signal: options.signal,
      })
      if (!execResult.success) {
        throw new Error(
          execResult.error
          ?? (execResult.stderr.trim() || `remote session raw read exited with code ${execResult.exitCode}`),
        )
      }
      payload = decodeFramedEnvelope<RemoteSessionReadOutput>(execResult.stdout).payload
    }
    if (!payload.ok) throw new Error(payload.error ?? 'remote session raw read failed')
    if (payload.unchanged) return { unchanged: true, fileVersion: payload.fileVersion }
    if (payload.mode === 'raw-zstd' && typeof payload.rawBase64 === 'string') {
      const text = decompressSessionBytes(Buffer.from(payload.rawBase64, 'base64'))
      const extracted = extractRawMirrorLines(text, options.afterSeq ?? -1)
      return { unchanged: false, fileVersion: payload.fileVersion, ...extracted }
    }
    if (typeof payload.rawBase64 !== 'string') throw new Error('remote session raw read returned no payload')
    let packed: { header?: unknown; lines?: unknown }
    try {
      packed = JSON.parse(Buffer.from(payload.rawBase64, 'base64').toString('utf8')) as { header?: unknown; lines?: unknown }
    } catch {
      throw new Error('remote session raw read returned malformed payload')
    }
    if (typeof packed.header !== 'string' || packed.header === '') {
      throw new Error('remote session raw read returned no header')
    }
    const eventLines = Array.isArray(packed.lines)
      ? packed.lines.filter((line): line is string => typeof line === 'string')
      : []
    return { unchanged: false, fileVersion: payload.fileVersion, headerLine: packed.header, eventLines }
  }

  /** Fast bounded remote project file search for @ mention autocomplete in the composer. */
  async listProjectFiles(options: {
    alias: string
    cwd: string
    query?: string
    limit?: number
  }): Promise<RemoteProjectFileMatch[]> {
    const alias = options.alias.trim()
    const host = this.engine.find(alias)
    if (host === undefined) throw new Error(`unknown ssh host '${alias}'`)
    const cwd = validateRemotePath(options.cwd, 'cwd')
    const query = (options.query ?? '').trim()
    const limit = Math.max(1, Math.min(80, options.limit ?? 40))

    const filterAndRank = (files: RemoteProjectFileMatch[]): RemoteProjectFileMatch[] => {
      if (query === '') return files.slice(0, limit)
      const q = query.toLowerCase()
      const scored: Array<{ file: RemoteProjectFileMatch; score: number }> = []
      for (const file of files) {
        const lower = file.path.toLowerCase()
        if (!lower.includes(q)) continue
        const slashIdx = lower.lastIndexOf('/')
        const base = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower
        const score = base.startsWith(q)
          ? 0
          : lower.startsWith(q)
            ? 1
            : base.includes(q)
              ? 2
              : 3
        scored.push({ file, score })
      }
      scored.sort((a, b) => (
        a.score - b.score
        || a.file.path.length - b.file.path.length
        || a.file.path.localeCompare(b.file.path)
      ))
      return scored.slice(0, limit).map(entry => entry.file)
    }

    const fetchRemote = async (remoteQuery: string, remoteLimit: number): Promise<{
      files: RemoteProjectFileMatch[]
      truncated: boolean
    }> => {
      const stdin = buildProjectFilesStdin({ cwd, query: remoteQuery, limit: remoteLimit })
      const execResult = await this.engine.execStream(alias, REMOTE_NODE_COMMAND, {
        stdin,
        timeoutMs: 8_000,
        maxStdoutBytes: 1024 * 1024,
        attempts: 1,
      })
      if (!execResult.success) {
        throw new Error(execResult.error ?? (execResult.stderr.trim() || 'remote project file listing failed'))
      }
      const decoded = decodeFramedEnvelope<RemoteProjectFilesOutput>(execResult.stdout)
      if (!decoded.payload.ok) {
        throw new Error(decoded.payload.error ?? 'remote project file listing failed')
      }
      return {
        files: decoded.payload.files ?? [],
        truncated: Boolean(decoded.payload.truncated),
      }
    }

    const cacheSet = (key: string, entry: { fetchedAt: number; files: RemoteProjectFileMatch[]; truncated: boolean }): void => {
      this.projectFilesCache.set(key, entry)
      if (this.projectFilesCache.size > 48) {
        const oldestKey = this.projectFilesCache.keys().next().value
        if (oldestKey !== undefined) this.projectFilesCache.delete(oldestKey)
      }
    }

    const indexKey = `${alias}\0${cwd}`
    let indexEntry = this.projectFilesCache.get(indexKey)
    if (indexEntry === undefined || this.now() - indexEntry.fetchedAt >= 15_000) {
      const fetched = await fetchRemote('', 1600)
      indexEntry = { fetchedAt: this.now(), files: fetched.files, truncated: fetched.truncated }
      cacheSet(indexKey, indexEntry)
    }

    if (query === '' || !indexEntry.truncated) {
      return filterAndRank(indexEntry.files)
    }

    // Repo exceeded the 1600-entry index cap: run a deeper targeted remote query with short caching.
    const queryKey = `${alias}\0${cwd}\0q:${query.toLowerCase()}`
    const cachedQuery = this.projectFilesCache.get(queryKey)
    if (cachedQuery !== undefined && this.now() - cachedQuery.fetchedAt < 15_000) {
      return cachedQuery.files.slice(0, limit)
    }
    const fetchedQuery = await fetchRemote(query, 80)
    cacheSet(queryKey, { fetchedAt: this.now(), files: fetchedQuery.files, truncated: fetchedQuery.truncated })
    return fetchedQuery.files.slice(0, limit)
  }

  /** Read one bounded text file from a remote project, restricted to the session working directory. */
  async readProjectFile(options: {
    alias: string
    cwd: string
    path: string
  }): Promise<RemoteProjectFileContent> {
    const alias = options.alias.trim()
    if (this.engine.find(alias) === undefined) throw new Error(`unknown ssh host '${alias}'`)
    const cwd = validateRemotePath(options.cwd, 'cwd')
    const filePath = validateRemotePath(options.path, 'path')
    const stdin = buildProjectFileStdin({ cwd, path: filePath, maxBytes: 1024 * 1024 })
    const execResult = await this.engine.execStream(alias, REMOTE_NODE_COMMAND, {
      stdin,
      timeoutMs: 8_000,
      maxStdoutBytes: 4 * 1024 * 1024,
      attempts: 1,
    })
    if (!execResult.success) {
      throw new Error(execResult.error ?? (execResult.stderr.trim() || 'remote file read failed'))
    }
    const decoded = decodeFramedEnvelope<RemoteProjectFileOutput>(execResult.stdout)
    if (!decoded.payload.ok) {
      throw new Error(decoded.payload.error ?? 'remote file read failed')
    }
    return {
      path: decoded.payload.path ?? filePath,
      content: typeof decoded.payload.content === 'string' ? decoded.payload.content : '',
      size: decoded.payload.size ?? 0,
      ...(decoded.payload.binary === true ? { binary: true } : {}),
      ...(decoded.payload.truncated === true ? { truncated: true } : {}),
    }
  }

  /** Write one bounded text file inside the remote project working directory. */
  async writeProjectFile(options: {
    alias: string
    cwd: string
    path: string
    content: string
  }): Promise<RemoteProjectFileWriteResult> {
    const alias = options.alias.trim()
    if (this.engine.find(alias) === undefined) throw new Error(`unknown ssh host '${alias}'`)
    const cwd = validateRemotePath(options.cwd, 'cwd')
    const filePath = validateRemotePath(options.path, 'path')
    const stdin = buildProjectFileStdin({
      cwd,
      path: filePath,
      content: options.content,
      write: true,
      maxBytes: 1024 * 1024,
    })
    const execResult = await this.engine.execStream(alias, REMOTE_NODE_COMMAND, {
      stdin,
      timeoutMs: 8_000,
      maxStdoutBytes: 512 * 1024,
      attempts: 1,
    })
    if (!execResult.success) {
      throw new Error(execResult.error ?? (execResult.stderr.trim() || 'remote file write failed'))
    }
    const decoded = decodeFramedEnvelope<RemoteProjectFileOutput>(execResult.stdout)
    if (!decoded.payload.ok) throw new Error(decoded.payload.error ?? 'remote file write failed')
    return { path: decoded.payload.path ?? filePath, size: decoded.payload.size ?? 0 }
  }

  /** Read remote git status and, when a path is given, its bounded working diff. */
  async readProjectGit(options: {
    alias: string
    cwd: string
    path?: string
  }): Promise<RemoteProjectGitState> {
    const alias = options.alias.trim()
    if (this.engine.find(alias) === undefined) throw new Error(`unknown ssh host '${alias}'`)
    const cwd = validateRemotePath(options.cwd, 'cwd')
    const path = options.path !== undefined ? validateRemotePath(options.path, 'path') : undefined
    const stdin = buildProjectGitStdin({ cwd, ...(path !== undefined ? { path } : {}) })
    const execResult = await this.engine.execStream(alias, REMOTE_NODE_COMMAND, {
      stdin,
      timeoutMs: 12_000,
      maxStdoutBytes: 2 * 1024 * 1024,
      attempts: 1,
    })
    if (!execResult.success) {
      throw new Error(execResult.error ?? (execResult.stderr.trim() || 'remote git status failed'))
    }
    const decoded = decodeFramedEnvelope<RemoteProjectGitOutput>(execResult.stdout)
    if (!decoded.payload.ok) throw new Error(decoded.payload.error ?? 'remote git status failed')
    return {
      repo: decoded.payload.repo === true,
      ...(decoded.payload.branch !== undefined ? { branch: decoded.payload.branch } : {}),
      files: Array.isArray(decoded.payload.files) ? decoded.payload.files : [],
      ...(decoded.payload.diff !== undefined ? { diff: decoded.payload.diff } : {}),
      ...(decoded.payload.diffPath !== undefined ? { diffPath: decoded.payload.diffPath } : {}),
      ...(decoded.payload.diffTruncated === true ? { diffTruncated: true } : {}),
    }
  }

  /** Discover the user-invocable skill catalog the remote project session can see. */
  async listProjectSkills(options: {
    alias: string
    cwd: string
    signal?: AbortSignal
  }): Promise<RemoteProjectSkill[]> {
    const alias = options.alias.trim()
    const host = this.engine.find(alias)
    if (host === undefined) throw new Error(`unknown ssh host '${alias}'`)
    const cwd = validateRemotePath(options.cwd, 'cwd')
    const cfg = this.configStore.getDevice(alias)
    const stdin = buildProjectSkillsStdin({
      cwd,
      ...(cfg.dshHome !== undefined ? { dshHome: cfg.dshHome } : {}),
    })
    const execResult = await this.engine.execStream(alias, REMOTE_NODE_COMMAND, {
      stdin,
      timeoutMs: 8_000,
      maxStdoutBytes: 2 * 1024 * 1024,
      attempts: 1,
      signal: options.signal,
    })
    if (!execResult.success) {
      throw new Error(execResult.error ?? (execResult.stderr.trim() || 'remote skill probe failed'))
    }
    const decoded = decodeFramedEnvelope<RemoteProjectSkillsOutput>(execResult.stdout)
    if (!decoded.payload.ok) {
      throw new Error(decoded.payload.error ?? 'remote skill probe failed')
    }
    const raw = Array.isArray(decoded.payload.skills) ? decoded.payload.skills : []
    const skills: RemoteProjectSkill[] = []
    for (const item of raw) {
      if (typeof item?.name !== 'string' || !SKILL_NAME_RE.test(item.name)) continue
      if (typeof item.description !== 'string') continue
      const description = item.description.trim()
      if (description === '') continue
      skills.push({
        name: item.name,
        description: description.slice(0, 4000),
        userInvocable: item.userInvocable !== false,
        modelInvocable: item.modelInvocable !== false,
      })
      if (skills.length >= 300) break
    }
    return skills
  }

  /** Resolve the device display label and git branch for session working directories on the local host or a remote SSH host. */
  async sessionMeta(options: { alias?: string; paths: unknown[] }): Promise<RemoteSessionMeta> {
    const paths = normalizeSessionMetaPaths(options.paths)
    const alias = options.alias?.trim()
    if (alias === undefined || alias === '') {
      return {
        device: resolveLocalDeviceLabel(this.engine.list()),
        branches: await resolveLocalBranches(paths),
      }
    }
    const host = this.engine.find(alias)
    if (host === undefined) throw new Error(`unknown ssh host '${alias}'`)
    const stdin = buildSessionMetaStdin({ alias, paths })
    const execResult = await this.engine.execStream(alias, REMOTE_NODE_COMMAND, {
      stdin,
      timeoutMs: 8_000,
      maxStdoutBytes: 1024 * 1024,
      attempts: 1,
    })
    if (!execResult.success) {
      throw new Error(execResult.error ?? (execResult.stderr.trim() || 'remote session metadata probe failed'))
    }
    const decoded = decodeFramedEnvelope<RemoteSessionMetaOutput>(execResult.stdout)
    if (!decoded.payload.ok) {
      throw new Error(decoded.payload.error ?? 'remote session metadata probe failed')
    }
    const remoteBranches = decoded.payload.branches ?? {}
    const branches: Record<string, string | null> = {}
    for (const path of paths) {
      const value = remoteBranches[path]
      branches[path] = typeof value === 'string' && value !== '' ? value : null
    }
    return { device: alias, branches }
  }

  /**
   * Lazily fetch one verified raster image from a remote host with single-flight dedupe
   * and bounded in-memory binary LRU caching.
   */
  async readSessionImage(options: {
    alias: string
    source: 'attachment' | 'inline' | 'path'
    attachmentId?: string
    sessionId?: string
    seq?: number
    partIndex?: number
    path?: string
    cwd?: string
  }): Promise<RemoteImagePayload> {
    const alias = options.alias.trim()
    const host = this.engine.find(alias)
    if (host === undefined) throw new RemoteImageError(404, `unknown ssh host '${alias}'`)
    const cfg = this.configStore.getDevice(alias)
    const dshHome = cfg?.dshHome

    let cacheKey: string
    let stdin: string
    let immutable = false
    if (options.source === 'attachment') {
      if (options.attachmentId === undefined) throw new RemoteImageError(400, 'attachmentId is required')
      let attachmentId: string
      try {
        attachmentId = validateAttachmentId(options.attachmentId)
      } catch (err) {
        throw new RemoteImageError(400, err instanceof Error ? err.message : 'invalid attachmentId')
      }
      immutable = true
      cacheKey = `${alias}\0att\0${attachmentId}`
      stdin = buildImageReadStdin({
        source: 'attachment',
        ...(dshHome !== undefined ? { dshHome } : {}),
        attachmentId,
        maxBytes: MAX_REMOTE_IMAGE_BYTES,
      })
    } else if (options.source === 'inline') {
      if (options.sessionId === undefined || options.seq === undefined || options.partIndex === undefined) {
        throw new RemoteImageError(400, 'sessionId, seq, and partIndex are required')
      }
      if (!Number.isInteger(options.seq) || options.seq < 0 || !Number.isInteger(options.partIndex) || options.partIndex < 0) {
        throw new RemoteImageError(400, 'seq and partIndex must be non-negative integers')
      }
      let sessionId: string
      try {
        sessionId = validateSessionId(options.sessionId)
      } catch (err) {
        throw new RemoteImageError(400, err instanceof Error ? err.message : 'invalid sessionId')
      }
      cacheKey = `${alias}\0inline\0${sessionId}\0${options.seq}\0${options.partIndex}`
      stdin = buildImageReadStdin({
        source: 'inline',
        ...(dshHome !== undefined ? { dshHome } : {}),
        sessionId,
        seq: options.seq,
        partIndex: options.partIndex,
        maxBytes: MAX_REMOTE_IMAGE_BYTES,
      })
    } else if (options.source === 'path') {
      if (options.path === undefined) throw new RemoteImageError(400, 'path is required')
      let safePath: string
      let safeCwd: string | undefined
      try {
        safePath = validateRasterImagePath(options.path)
        if (options.cwd !== undefined && options.cwd.trim() !== '') {
          safeCwd = validateRemotePath(options.cwd, 'cwd')
        }
      } catch (err) {
        throw new RemoteImageError(400, err instanceof Error ? err.message : 'invalid image path')
      }
      cacheKey = `${alias}\0path\0${safeCwd ?? ''}\0${safePath}`
      stdin = buildImageReadStdin({
        source: 'path',
        ...(dshHome !== undefined ? { dshHome } : {}),
        path: safePath,
        ...(safeCwd !== undefined ? { cwd: safeCwd } : {}),
        maxBytes: MAX_REMOTE_IMAGE_BYTES,
      })
    } else {
      throw new RemoteImageError(400, 'unsupported image source')
    }

    const ttlMs = immutable ? 10 * 60_000 : 2 * 60_000
    const cached = this.imageLru.get(cacheKey)
    if (cached !== undefined && this.now() - cached.fetchedAt < ttlMs) {
      this.imageLru.delete(cacheKey)
      this.imageLru.set(cacheKey, cached)
      return cached.payload
    }

    const existing = this.inFlightImage.get(cacheKey)
    if (existing !== undefined) return existing

    const startEpoch = this.imageAliasEpoch.get(alias) ?? 0
    const task = (async (): Promise<RemoteImagePayload> => {
      const execResult = await this.engine.execStream(alias, REMOTE_NODE_COMMAND, {
        stdin,
        timeoutMs: 15_000,
        maxStdoutBytes: 20 * 1024 * 1024,
        attempts: 1,
      })
      if (!execResult.success) {
        throw new RemoteImageError(502, execResult.error ?? (execResult.stderr.trim() || 'remote image read failed'))
      }
      const decoded = decodeFramedEnvelope<RemoteImageReadOutput>(execResult.stdout)
      if (!decoded.payload.ok || typeof decoded.payload.base64 !== 'string') {
        throw new RemoteImageError(decoded.payload.status ?? 404, decoded.payload.error ?? 'remote image unavailable')
      }
      const data = Buffer.from(decoded.payload.base64, 'base64')
      if (data.byteLength > MAX_REMOTE_IMAGE_BYTES) {
        throw new RemoteImageError(413, 'image exceeds size limit')
      }
      const verifiedMime = sniffRasterMime(data)
      if (verifiedMime === undefined) {
        throw new RemoteImageError(415, 'unsupported non-raster image content')
      }
      const payload: RemoteImagePayload = { mediaType: verifiedMime, data, immutable }
      if (!this.disposed && (this.imageAliasEpoch.get(alias) ?? 0) === startEpoch) {
        this.storeImageLru(cacheKey, payload)
      }
      return payload
    })()

    this.inFlightImage.set(cacheKey, task)
    try {
      return await task
    } finally {
      this.inFlightImage.delete(cacheKey)
    }
  }

  private storeImageLru(key: string, payload: RemoteImagePayload): void {
    const prev = this.imageLru.get(key)
    if (prev !== undefined) {
      this.imageLruBytes -= prev.payload.data.byteLength
      this.imageLru.delete(key)
    }
    const bytes = payload.data.byteLength
    if (bytes > MAX_IMAGE_LRU_BYTES) return
    while (this.imageLru.size >= MAX_IMAGE_LRU_ENTRIES || this.imageLruBytes + bytes > MAX_IMAGE_LRU_BYTES) {
      const oldestKey = this.imageLru.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.imageLru.get(oldestKey)
      if (oldest !== undefined) this.imageLruBytes -= oldest.payload.data.byteLength
      this.imageLru.delete(oldestKey)
    }
    this.imageLru.set(key, { fetchedAt: this.now(), payload })
    this.imageLruBytes += bytes
  }

  /**
   * Subscribe a client channel to incremental delta updates for one remote session.
   * Uses adaptive polling intervals and fileVersion + afterSeq checks to minimize SSH traffic.
   */
  async startWatch(
    watchKey: string,
    params: { alias: string; sessionId: string; afterSeq?: number; fileVersion?: string; limit?: number },
    send: (frame: RemoteProjectsServerFrame) => void,
  ): Promise<void> {
    this.stopWatch(watchKey)
    if (this.disposed) return

    const alias = params.alias.trim()
    const sessionId = validateSessionId(params.sessionId)
    const entry: WatchEntry = {
      key: watchKey,
      alias,
      sessionId,
      filePath: this.findKnownSessionFilePath(alias, sessionId),
      fileVersion: params.fileVersion,
      latestSeq: params.afterSeq ?? null,
      running: false,
      consecutiveErrors: 0,
      inFlight: false,
      disposed: false,
      controller: new AbortController(),
      send,
    }
    this.watches.set(watchKey, entry)

    try {
      const page = await this.readSession({
        alias,
        sessionId,
        filePath: entry.filePath,
        limit: params.limit,
        afterSeq: params.afterSeq,
        previousFileVersion: params.fileVersion,
        previousRunning: entry.running,
        signal: entry.controller.signal,
      })
      if (entry.disposed) return
      entry.consecutiveErrors = 0
      let runningChanged = false
      let titleChanged = false
      let turnsChanged = false
      let todosChanged = false
      if (!page.unchanged) {
        entry.fileVersion = page.fileVersion ?? entry.fileVersion
        if (page.latestSeq !== null) entry.latestSeq = page.latestSeq
        runningChanged = page.running !== entry.running
        titleChanged = page.title !== undefined && page.title !== entry.title
        const turnsJson = page.turns !== undefined ? JSON.stringify(page.turns) : undefined
        const todosJson = page.todos !== undefined ? JSON.stringify(page.todos) : undefined
        turnsChanged = turnsJson !== undefined && turnsJson !== entry.turnsJson
        todosChanged = todosJson !== undefined && todosJson !== entry.todosJson
        entry.running = page.running
        if (page.title !== undefined) entry.title = page.title
        if (turnsJson !== undefined) entry.turnsJson = turnsJson
        if (todosJson !== undefined) entry.todosJson = todosJson
      }

      if (params.afterSeq !== undefined) {
        if (!page.unchanged && (page.items.length > 0 || runningChanged || titleChanged || turnsChanged || todosChanged)) {
          send({
            type: 'delta',
            alias,
            sessionId,
            items: page.items,
            latestSeq: page.latestSeq,
            fileVersion: page.fileVersion,
            running: page.running,
            title: page.title,
            ...(page.stats !== undefined ? { stats: page.stats } : {}),
            ...(page.turns !== undefined ? { turns: page.turns } : {}),
            ...(page.todos !== undefined ? { todos: page.todos } : {}),
            ...(page.contextWindow !== undefined ? { contextWindow: page.contextWindow } : {}),
            transport: page.transport,
          })
        }
      } else {
        send({ type: 'snapshot', page })
      }
      send({ type: 'status', alias, sessionId, state: 'watching' })
      this.scheduleWatchPoll(entry)
    } catch (error) {
      if (entry.disposed) return
      const msg = error instanceof Error ? error.message : String(error)
      send({ type: 'status', alias, sessionId, state: 'error', error: msg })
      if (PERMANENT_WATCH_ERROR_RE.test(msg)) {
        this.stopWatch(watchKey)
        return
      }
      entry.consecutiveErrors += 1
      this.scheduleWatchPoll(entry)
    }
  }

  stopWatch(watchKey: string): void {
    const entry = this.watches.get(watchKey)
    if (entry === undefined) return
    entry.disposed = true
    entry.controller.abort()
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    this.watches.delete(watchKey)
  }

  private scheduleWatchPoll(entry: WatchEntry): void {
    if (entry.disposed || this.disposed) return
    const delay = entry.consecutiveErrors > 0
      ? Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** (entry.consecutiveErrors - 1))
      : (entry.running ? this.watchActiveIntervalMs : this.watchIdleIntervalMs)
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      void this.pollWatch(entry)
    }, delay)
    entry.timer.unref?.()
  }

  private async pollWatch(entry: WatchEntry): Promise<void> {
    if (entry.disposed || this.disposed || entry.inFlight) return
    entry.inFlight = true
    try {
      const page = await this.readSession({
        alias: entry.alias,
        sessionId: entry.sessionId,
        filePath: entry.filePath,
        afterSeq: entry.latestSeq ?? -1,
        previousFileVersion: entry.fileVersion,
        previousRunning: entry.running,
        limit: 80,
        signal: entry.controller.signal,
      })
      if (entry.disposed) return
      if (entry.consecutiveErrors > 0) {
        entry.consecutiveErrors = 0
        entry.send({ type: 'status', alias: entry.alias, sessionId: entry.sessionId, state: 'watching' })
      }
      const nextRunning = page.running
      const runningChanged = nextRunning !== entry.running
      entry.running = nextRunning
      if (!page.unchanged) {
        entry.fileVersion = page.fileVersion ?? entry.fileVersion
        if (page.latestSeq !== null) entry.latestSeq = page.latestSeq
        const titleChanged = page.title !== undefined && page.title !== entry.title
        const turnsJson = page.turns !== undefined ? JSON.stringify(page.turns) : undefined
        const todosJson = page.todos !== undefined ? JSON.stringify(page.todos) : undefined
        const turnsChanged = turnsJson !== undefined && turnsJson !== entry.turnsJson
        const todosChanged = todosJson !== undefined && todosJson !== entry.todosJson
        if (page.title !== undefined) entry.title = page.title
        if (turnsJson !== undefined) entry.turnsJson = turnsJson
        if (todosJson !== undefined) entry.todosJson = todosJson
        if (page.items.length > 0 || runningChanged || titleChanged || turnsChanged || todosChanged) {
          entry.send({
            type: 'delta',
            alias: entry.alias,
            sessionId: entry.sessionId,
            items: page.items,
            latestSeq: page.latestSeq,
            fileVersion: page.fileVersion,
            running: nextRunning,
            title: page.title,
            ...(page.model !== undefined ? { model: page.model } : {}),
            ...(page.provider !== undefined ? { provider: page.provider } : {}),
            ...(page.reasoningEffort !== undefined ? { reasoningEffort: page.reasoningEffort } : {}),
            ...(page.permissionMode !== undefined ? { permissionMode: page.permissionMode } : {}),
            ...(page.agentPreset !== undefined ? { agentPreset: page.agentPreset } : {}),
            ...(page.stats !== undefined ? { stats: page.stats } : {}),
            ...(page.turns !== undefined ? { turns: page.turns } : {}),
            ...(page.todos !== undefined ? { todos: page.todos } : {}),
            ...(page.contextWindow !== undefined ? { contextWindow: page.contextWindow } : {}),
            transport: page.transport,
          })
        }
      } else if (runningChanged) {
        entry.send({
          type: 'delta',
          alias: entry.alias,
          sessionId: entry.sessionId,
          items: [],
          latestSeq: entry.latestSeq,
          ...(entry.fileVersion !== undefined ? { fileVersion: entry.fileVersion } : {}),
          running: nextRunning,
          ...(entry.title !== undefined ? { title: entry.title } : {}),
          transport: page.transport,
        })
      }
    } catch (error) {
      if (entry.disposed) return
      const msg = error instanceof Error ? error.message : String(error)
      entry.send({ type: 'status', alias: entry.alias, sessionId: entry.sessionId, state: 'error', error: msg })
      if (PERMANENT_WATCH_ERROR_RE.test(msg)) {
        this.stopWatch(entry.key)
        return
      }
      entry.consecutiveErrors += 1
    } finally {
      entry.inFlight = false
      if (!entry.disposed && !this.disposed) {
        this.scheduleWatchPoll(entry)
      }
    }
  }

  /** Stage one pasted prompt image for the next remote turn; the client receives only a short opaque id. */
  storePromptImage(input: {
    mediaType: RemotePromptImageMediaType
    data: Buffer
    name?: string
  }): RemotePromptImageUploadReceipt {
    this.prunePromptImages()
    if (!Buffer.isBuffer(input.data) || input.data.length === 0) {
      throw new RemotePromptImageError(400, 'prompt image is empty')
    }
    if (input.data.length > REMOTE_PROMPT_IMAGE_MAX_BYTES) {
      throw new RemotePromptImageError(413, 'prompt image exceeds size limit')
    }
    const sniffed = sniffRasterMime(input.data)
    if (sniffed !== input.mediaType) {
      throw new RemotePromptImageError(415, 'prompt image bytes do not match the declared media type')
    }
    if (
      this.pendingPromptImages.size >= MAX_PENDING_PROMPT_IMAGE_COUNT
      || this.pendingPromptImageBytes + input.data.length > MAX_PENDING_PROMPT_IMAGE_BYTES
    ) {
      throw new RemotePromptImageError(413, 'too many pending prompt images')
    }
    const id = `pimg-${randomBytes(12).toString('hex')}`
    const name = typeof input.name === 'string' ? sanitizePromptImageName(input.name) : ''
    const entry: PendingPromptImage = {
      id,
      mediaType: input.mediaType,
      data: Buffer.from(input.data),
      ...(name !== '' ? { name } : {}),
      storedAt: this.now(),
    }
    this.pendingPromptImages.set(id, entry)
    this.pendingPromptImageBytes += entry.data.length
    return {
      id,
      attachmentId: `sha256:${createHash('sha256').update(entry.data).digest('hex')}`,
      mediaType: entry.mediaType,
      bytes: entry.data.length,
      ...(entry.name !== undefined ? { name: entry.name } : {}),
    }
  }

  private prunePromptImages(): void {
    if (this.pendingPromptImages.size === 0) return
    const cutoff = this.now() - PROMPT_IMAGE_TTL_MS
    for (const [id, entry] of this.pendingPromptImages) {
      if (entry.storedAt <= cutoff) {
        this.pendingPromptImageBytes = Math.max(0, this.pendingPromptImageBytes - entry.data.length)
        this.pendingPromptImages.delete(id)
      }
    }
  }

  private lookupPromptImages(ids: readonly string[]): PendingPromptImage[] {
    this.prunePromptImages()
    if (ids.length > REMOTE_PROMPT_IMAGE_MAX_COUNT) {
      throw new RemotePromptImageError(400, `at most ${REMOTE_PROMPT_IMAGE_MAX_COUNT} images are allowed per prompt`)
    }
    const seen = new Set<string>()
    const entries: PendingPromptImage[] = []
    let totalBytes = 0
    for (const id of ids) {
      if (typeof id !== 'string' || id === '' || seen.has(id)) {
        throw new RemotePromptImageError(400, 'invalid prompt image reference')
      }
      seen.add(id)
      const entry = this.pendingPromptImages.get(id)
      if (entry === undefined) {
        throw new RemotePromptImageError(400, 'prompt image expired or unknown')
      }
      totalBytes += entry.data.length
      entries.push(entry)
    }
    if (totalBytes > REMOTE_PROMPT_IMAGE_MAX_TOTAL_BYTES) {
      throw new RemotePromptImageError(413, 'prompt images exceed total size limit')
    }
    return entries
  }

  private removePromptImages(ids: readonly string[]): void {
    for (const id of ids) {
      const entry = this.pendingPromptImages.get(id)
      if (entry === undefined) continue
      this.pendingPromptImageBytes = Math.max(0, this.pendingPromptImageBytes - entry.data.length)
      this.pendingPromptImages.delete(id)
    }
  }

  discardPromptImage(id: string): boolean {
    if (!this.pendingPromptImages.has(id)) return false
    this.removePromptImages([id])
    return true
  }

  /**
   * Launch an interactive turn on a remote host via `dsh headless --json`,
   * streaming NDJSON live events back over the WebSocket with clean cancellation.
   */
  async runRemoteTurn(
    params: {
      requestId: string
      alias: string
      cwd: string
      sessionId?: string
      prompt: string
      images?: string[]
      permissionMode?: string
      provider?: string
      model?: string
      reasoningEffort?: string
      agentPreset?: string
      mode?: 'queue' | 'steer'
      stream?: boolean
      freshSession?: boolean
      awaitRemoteAccept?: boolean
      onRunId?: (runId: string) => void
    },
    send: (frame: RemoteProjectsServerFrame) => void,
  ): Promise<void> {
    if (this.disposed) {
      send({ type: 'error', requestId: params.requestId, error: 'remote projects manager is disposed' })
      return
    }
    if (this.activeTurns.size >= this.maxConcurrentTurns) {
      send({ type: 'error', requestId: params.requestId, error: 'too many concurrent remote turns in flight' })
      return
    }

    const alias = params.alias.trim()
    const host = this.engine.find(alias)
    if (host === undefined) {
      send({ type: 'error', requestId: params.requestId, error: `unknown ssh host '${alias}'` })
      return
    }

    const prompt = params.prompt.trim()
    const imageIds = Array.isArray(params.images) ? params.images : []
    const mode: 'queue' | 'steer' = params.mode === 'steer' ? 'steer' : 'queue'
    const stream = params.stream !== false
    if (prompt === '' && imageIds.length === 0) {
      send({ type: 'error', requestId: params.requestId, error: 'prompt cannot be empty' })
      return
    }

    let cleanCwd: string
    let cleanSessionId: string | undefined
    let cfg: RemoteDeviceConfig
    let imageEntries: PendingPromptImage[] = []
    try {
      cleanCwd = validateRemotePath(params.cwd, 'cwd')
      cleanSessionId = params.sessionId !== undefined && params.sessionId !== ''
        ? validateSessionId(params.sessionId)
        : undefined
      cfg = this.configStore.getDevice(alias)
      if (imageIds.length > 0) {
        imageEntries = this.lookupPromptImages(imageIds)
      }
    } catch (error) {
      send({
        type: 'error',
        requestId: params.requestId,
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }

    const cachedPreset = cleanSessionId === undefined ? undefined : this.getLru(alias, cleanSessionId)?.parsed.agentPreset
    const resolvedAgentPreset = params.agentPreset !== undefined && params.agentPreset !== ''
      ? params.agentPreset
      : cachedPreset
    const runId = `rturn-${randomBytes(6).toString('hex')}`
    const abort = new AbortController()
    const activeEntry: ActiveTurnEntry = {
      runId,
      alias,
      ...(cleanSessionId !== undefined ? { sessionId: cleanSessionId } : {}),
      abort,
    }
    this.activeTurns.set(runId, activeEntry)
    params.onRunId?.(runId)
    const started = this.now()
    let resolvedSessionId = cleanSessionId
    let imagesRemoved = false
    const invalidateSnapshot = (): void => {
      const prevSnap = this.snapshots.get(alias)
      if (prevSnap !== undefined) {
        this.snapshots.set(alias, { ...prevSnap, fingerprint: undefined, stale: true })
      }
    }
    try {
      const turnSnapshot = this.snapshots.get(alias)
      const hostTurnAvailable = turnSnapshot?.hostTurnAvailable === true
      const presetNeedsHeadless = resolvedAgentPreset !== undefined && resolvedAgentPreset !== ''
        && turnSnapshot?.hostTurnPresetsAvailable !== true
      if (hostTurnAvailable && !presetNeedsHeadless) {
        const request: HostTurnPromptRequest = {
          op: 'prompt',
          requestId: params.requestId,
          ...(cleanSessionId !== undefined ? { sessionId: cleanSessionId } : {}),
          cwd: cleanCwd,
          prompt,
          ...(imageEntries.length > 0 ? {
            images: imageEntries.map(entry => ({
              mediaType: entry.mediaType,
              data: entry.data.toString('base64'),
              ...(entry.name !== undefined ? { name: entry.name } : {}),
            })),
          } : {}),
          mode,
          stream,
          ...(params.freshSession === true ? { fresh: true } : {}),
          ...(params.permissionMode !== undefined ? { permissionMode: params.permissionMode } : {}),
          ...(params.provider !== undefined && params.model !== undefined ? {
            provider: params.provider,
            model: params.model,
            ...(params.reasoningEffort !== undefined ? { reasoningEffort: params.reasoningEffort } : {}),
          } : {}),
          ...(resolvedAgentPreset !== undefined && resolvedAgentPreset !== '' ? { agentPreset: resolvedAgentPreset } : {}),
        }
        let hostAccepted = false
        let hostDoneSent = false
        let hostResponseError: string | undefined
        let hostSessionId = cleanSessionId
        let hostLineRemainder = ''
        const acceptHost = (sessionId: string): void => {
          if (hostAccepted || activeEntry.cancelRequested === true || abort.signal.aborted || this.activeTurns.get(runId) !== activeEntry) return
          hostAccepted = true
          if (sessionId !== '') hostSessionId = sessionId
          if (hostSessionId !== undefined) activeEntry.sessionId = hostSessionId
          if (!imagesRemoved && imageIds.length > 0) {
            imagesRemoved = true
            this.removePromptImages(imageIds)
          }
          if (hostSessionId !== undefined) {
            activeEntry.hostCancel = () => {
              void this.cancelRemoteSession(alias, hostSessionId ?? sessionId).catch(() => {})
            }
          }
          send({
            type: 'turn_started',
            requestId: params.requestId,
            runId,
            alias,
            cwd: cleanCwd,
            ...(hostSessionId !== undefined ? { sessionId: hostSessionId } : {}),
          })
        }
        const handleHostLine = (line: string): void => {
          const trimmed = line.trim()
          if (trimmed === '') return
          let response: HostTurnResponse
          try {
            response = JSON.parse(trimmed) as HostTurnResponse
          } catch {
            return
          }
          if (response === null || typeof response !== 'object') return
          if (response.type === 'accepted') {
            acceptHost(response.sessionId)
            return
          }
          if (response.type === 'event') {
            if (!hostAccepted) return
            send({
              type: 'turn_event',
              runId,
              alias,
              ...(hostSessionId !== undefined ? { sessionId: hostSessionId } : {}),
              event: response.event,
            })
            return
          }
          if (response.type === 'done') {
            if (!hostAccepted || hostDoneSent) return
            hostDoneSent = true
            send({
              type: 'turn_done',
              runId,
              requestId: params.requestId,
              alias,
              ...(hostSessionId !== undefined ? { sessionId: hostSessionId } : {}),
              ok: response.ok,
              ...(response.cancelled === true ? { cancelled: true } : {}),
              ...(response.error !== undefined ? { error: response.error } : {}),
              durationMs: Math.max(0, this.now() - started),
            })
            return
          }
          if (response.type === 'error') {
            if (!hostAccepted) {
              hostResponseError = response.error
              return
            }
            if (hostDoneSent) return
            hostDoneSent = true
            send({
              type: 'turn_done',
              runId,
              requestId: params.requestId,
              alias,
              ...(hostSessionId !== undefined ? { sessionId: hostSessionId } : {}),
              ok: false,
              error: response.error,
              durationMs: Math.max(0, this.now() - started),
            })
          }
        }
        let hostExec: Awaited<ReturnType<SshEngine['execStream']>> | undefined
        try {
          hostExec = await this.engine.execStream(alias, buildHostTurnSocketCommand({ dshHome: cfg.dshHome }), {
            stdin: JSON.stringify(request) + '\n',
            timeoutMs: 0,
            idleTimeoutMs: this.turnIdleTimeoutMs,
            collectStdout: false,
            attempts: 1,
            signal: abort.signal,
            onStdout: (chunk) => {
              hostLineRemainder += chunk.toString('utf8')
              if (Buffer.byteLength(hostLineRemainder, 'utf8') > MAX_LINE_BUFFER_BYTES) {
                hostLineRemainder = hostLineRemainder.slice(-MAX_LINE_BUFFER_BYTES)
              }
              let nl = hostLineRemainder.indexOf('\n')
              while (nl >= 0) {
                const line = hostLineRemainder.slice(0, nl)
                hostLineRemainder = hostLineRemainder.slice(nl + 1)
                handleHostLine(line)
                nl = hostLineRemainder.indexOf('\n')
              }
            },
          })
        } catch (error) {
          hostResponseError ??= error instanceof Error ? error.message : String(error)
        }
        if (hostLineRemainder.trim() !== '') {
          handleHostLine(hostLineRemainder)
          hostLineRemainder = ''
        }
        if (hostAccepted) {
          invalidateSnapshot()
          if (!hostDoneSent && abort.signal.aborted && activeEntry.cancelRequested !== true) {
            return
          }
          if (!hostDoneSent) {
            const cancelled = hostExec?.cancelled === true
            const error = cancelled
              ? undefined
              : (hostExec?.error ?? (hostExec?.stderr.trim() || `remote host turn ended unexpectedly (exit ${hostExec?.exitCode ?? 'unknown'})`))
            send({
              type: 'turn_done',
              runId,
              requestId: params.requestId,
              alias,
              ...(hostSessionId !== undefined ? { sessionId: hostSessionId } : {}),
              ok: false,
              ...(cancelled ? { cancelled: true } : {}),
              ...(error !== undefined ? { error } : {}),
              durationMs: Math.max(0, this.now() - started),
            })
          }
          return
        }
        const socketUnavailable = hostExec?.exitCode === 42
          || /DSH_SSH_HOST_TURN_UNAVAILABLE:/.test(hostExec?.stderr ?? '')
          || hostResponseError === undefined
        if (socketUnavailable) this.markHostTurnUnavailable(alias)
        if (!socketUnavailable && hostResponseError !== undefined) {
          send({ type: 'error', requestId: params.requestId, error: hostResponseError })
          return
        }
        if (!stream || mode === 'steer') {
          send({
            type: 'error',
            requestId: params.requestId,
            error: 'remote DSH host is not running; steering is unavailable',
          })
          return
        }
      } else if (mode === 'steer') {
        send({
          type: 'error',
          requestId: params.requestId,
          error: 'remote DSH host is not running; steering is unavailable',
        })
        return
      }

      const parsedSession = cleanSessionId === undefined ? undefined : this.getLru(alias, cleanSessionId)?.parsed
      const turnInput = {
        runId,
        cwd: cleanCwd,
        ...(cleanSessionId !== undefined ? { sessionId: cleanSessionId } : {}),
        ...(params.freshSession === true ? { fresh: true } : {}),
        ...(cfg.dshBin !== undefined ? { dshBin: cfg.dshBin } : {}),
        ...(cfg.dshHome !== undefined ? { dshHome: cfg.dshHome } : {}),
        ...(params.permissionMode !== undefined ? { permissionMode: params.permissionMode } : {}),
        provider: params.provider || parsedSession?.provider || turnSnapshot?.defaultModel?.provider || '',
        model: params.model || parsedSession?.model || turnSnapshot?.defaultModel?.model || '',
        ...(params.reasoningEffort !== undefined ? { reasoningEffort: params.reasoningEffort } : {}),
        ...(resolvedAgentPreset !== undefined ? { agentPreset: resolvedAgentPreset } : {}),
      }
      const imageInputs: RemoteTurnImageInput[] = imageEntries.map(entry => ({
        mediaType: entry.mediaType,
        data: entry.data,
        ...(entry.name !== undefined ? { name: entry.name } : {}),
      }))
      const command = buildRemoteTurnCommand(turnInput)
      const stdin = buildRemoteTurnStdin(turnInput, prompt, imageInputs)
      const awaitRemoteAccept = params.awaitRemoteAccept === true
      if (!awaitRemoteAccept && imageIds.length > 0) {
        this.removePromptImages(imageIds)
        imagesRemoved = true
      }
      if (!awaitRemoteAccept) {
        send({
          type: 'turn_started',
          requestId: params.requestId,
          runId,
          alias,
          cwd: cleanCwd,
          ...(cleanSessionId !== undefined ? { sessionId: cleanSessionId } : {}),
        })
      }
      let remoteAccepted = !awaitRemoteAccept
      const acceptRemote = (): void => {
        if (remoteAccepted || activeEntry.cancelRequested === true || abort.signal.aborted || this.activeTurns.get(runId) !== activeEntry) return
        remoteAccepted = true
        if (imageIds.length > 0) {
          this.removePromptImages(imageIds)
          imagesRemoved = true
        }
        send({
          type: 'turn_started',
          requestId: params.requestId,
          runId,
          alias,
          cwd: cleanCwd,
          ...(cleanSessionId !== undefined ? { sessionId: cleanSessionId } : {}),
        })
      }

      let finalOutcome: { ok: boolean; text?: string; error?: string } | undefined
      let lineRemainder = ''

      const flushLine = (line: string): void => {
        const decoded = parseHeadlessEventLine(line)
        if (decoded === undefined) return
        if (decoded.sessionId !== undefined) {
          resolvedSessionId = decoded.sessionId
          activeEntry.sessionId = decoded.sessionId
        }
        if (decoded.accepted === true) acceptRemote()
        if (decoded.event !== undefined) {
          send({
            type: 'turn_event',
            runId,
            alias,
            ...(resolvedSessionId !== undefined ? { sessionId: resolvedSessionId } : {}),
            event: decoded.event,
          })
        }
        if (decoded.final !== undefined) {
          finalOutcome = decoded.final
        }
      }

      const result = await this.engine.execStream(alias, command, {
        stdin,
        timeoutMs: 0,
        idleTimeoutMs: this.turnIdleTimeoutMs,
        collectStdout: false,
        attempts: 1,
        signal: abort.signal,
        onStdout: (chunk) => {
          lineRemainder += chunk.toString('utf8')
          if (Buffer.byteLength(lineRemainder, 'utf8') > MAX_LINE_BUFFER_BYTES) {
            lineRemainder = lineRemainder.slice(-MAX_LINE_BUFFER_BYTES)
          }
          let nl = lineRemainder.indexOf('\n')
          while (nl >= 0) {
            const line = lineRemainder.slice(0, nl)
            lineRemainder = lineRemainder.slice(nl + 1)
            flushLine(line)
            nl = lineRemainder.indexOf('\n')
          }
        },
      })

      if (lineRemainder.trim() !== '') {
        flushLine(lineRemainder)
        lineRemainder = ''
      }

      invalidateSnapshot()

      const durationMs = Math.max(0, this.now() - started)
      if (result.cancelled) {
        if (!activeEntry.cancelRequested) {
          invalidateSnapshot()
          return
        }
        if (activeEntry.cancelRemotePromise !== undefined) {
          const cancelledCount = await activeEntry.cancelRemotePromise
          if (cancelledCount === null || cancelledCount === 0) {
            const probed = await this.refreshDetachedRuns(alias, true)
            const entry = this.detachedRunsCache.get(alias)
            const stillActive = (entry?.runIds.has(runId) ?? false)
              || (resolvedSessionId !== undefined && (entry?.sessionIds.has(resolvedSessionId) ?? false))
            if (!probed || stillActive) {
              send({
                type: 'turn_done',
                runId,
                requestId: params.requestId,
                alias,
                ...(resolvedSessionId !== undefined ? { sessionId: resolvedSessionId } : {}),
                ok: false,
                cancelled: false,
                error: 'remote turn cancellation could not be confirmed; remote turn may still be running',
                durationMs: Math.max(0, this.now() - started),
              })
              return
            }
          }
        }
        send({
          type: 'turn_done',
          runId,
          requestId: params.requestId,
          alias,
          ...(resolvedSessionId !== undefined ? { sessionId: resolvedSessionId } : {}),
          ok: false,
          cancelled: true,
          error: 'remote turn cancelled',
          durationMs,
        })
        return
      }

      if (finalOutcome !== undefined) {
        send({
          type: 'turn_done',
          runId,
          requestId: params.requestId,
          alias,
          ...(resolvedSessionId !== undefined ? { sessionId: resolvedSessionId } : {}),
          ok: finalOutcome.ok,
          ...(finalOutcome.text !== undefined ? { finalText: finalOutcome.text } : {}),
          ...(finalOutcome.error !== undefined ? { error: finalOutcome.error } : {}),
          durationMs,
        })
        return
      }

      const ok = result.success
      const errText = ok
        ? undefined
        : (result.error ?? (result.stderr.trim() || `remote dsh exited with code ${result.exitCode}`))
      send({
        type: 'turn_done',
        runId,
        requestId: params.requestId,
        alias,
        ...(resolvedSessionId !== undefined ? { sessionId: resolvedSessionId } : {}),
        ok,
        ...(errText !== undefined ? { error: errText } : {}),
        durationMs,
      })
    } catch (error) {
      if (abort.signal.aborted && activeEntry.cancelRequested !== true) return
      send({
        type: 'turn_done',
        runId,
        requestId: params.requestId,
        alias,
        ...(resolvedSessionId !== undefined ? { sessionId: resolvedSessionId } : {}),
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Math.max(0, this.now() - started),
      })
    } finally {
      this.activeTurns.delete(runId)
    }
  }

  cancelTurn(runId: string): boolean {
    const active = this.activeTurns.get(runId)
    if (active === undefined) return false
    active.cancelRequested = true
    active.hostCancel?.()
    if (active.hostCancel === undefined) {
      this.detachedRunsCache.delete(active.alias)
      active.cancelRemotePromise = withDeadline(
        this.signalDetachedTurns(active.alias, { runId }).catch(() => null),
        6_000,
        null,
      )
    }
    active.abort.abort()
    this.activeTurns.delete(runId)
    return true
  }

  async cancelDetachedSession(alias: string, sessionId: string): Promise<boolean> {
    let localCancelled = false
    for (const turn of [...this.activeTurns.values()]) {
      if (turn.alias === alias && turn.sessionId === sessionId) {
        if (this.cancelTurn(turn.runId)) localCancelled = true
      }
    }
    this.detachedRunsCache.delete(alias)
    const remoteResult = await withDeadline(
      this.signalDetachedTurns(alias, { sessionId }).catch(() => null),
      6_000,
      null,
    )
    return localCancelled || (remoteResult !== null && remoteResult > 0)
  }

  private async signalDetachedTurns(
    alias: string,
    selector: { runId?: string; sessionId?: string },
  ): Promise<number | null> {
    const cfg = this.configStore.getDevice(alias)
    const result = await this.engine.execStream(alias, buildRemoteTurnCancelCommand({
      dshHome: cfg.dshHome,
      ...selector,
    }), {
      timeoutMs: 10_000,
      attempts: 1,
      collectStdout: true,
      signal: AbortSignal.timeout(10_000),
    })
    if (result.cancelled || result.exitCode !== 0) return null
    if (result.stdout.length === 0) return 0
    try {
      const parsed = JSON.parse(result.stdout.toString('utf8').trim()) as { ok?: unknown; signalled?: unknown; markerWritten?: unknown }
      if (parsed !== null && typeof parsed === 'object' && parsed.ok === true) {
        const count = Array.isArray(parsed.signalled) ? parsed.signalled.length : 0
        return count > 0 ? count : (parsed.markerWritten === true ? 1 : 0)
      }
      return null
    } catch {
      return null
    }
  }

  private async refreshDetachedRuns(alias: string, force = false): Promise<boolean> {
    if (this.disposed) return false
    const cached = this.detachedRunsCache.get(alias)
    if (!force && cached !== undefined && this.now() - cached.at < DETACHED_RUNS_CACHE_TTL_MS) return true
    const inflight = this.detachedRunsInFlight.get(alias)
    if (inflight !== undefined) return inflight
    const task = (async () => {
      const cfg = this.configStore.getDevice(alias)
      const result = await withDeadline(
        this.engine.execStream(alias, buildActiveRemoteTurnsCommand({ dshHome: cfg.dshHome }), {
          timeoutMs: 5_000,
          attempts: 1,
          collectStdout: true,
          signal: AbortSignal.timeout(5_500),
        }).catch(() => undefined),
        6_000,
        undefined,
      )
      if (result !== undefined && !result.cancelled && result.exitCode === 0) {
        try {
          const parsed = JSON.parse(result.stdout.toString('utf8').trim()) as { ok?: unknown; sessions?: unknown }
          if (parsed !== null && typeof parsed === 'object' && parsed.ok === true && Array.isArray(parsed.sessions)) {
            const ids = new Set<string>()
            const runIds = new Set<string>()
            for (const item of parsed.sessions) {
              const row = item as { sessionId?: unknown; runId?: unknown } | null
              const sid = row?.sessionId
              const rid = row?.runId
              if (typeof sid === 'string' && sid !== '') ids.add(sid)
              if (typeof rid === 'string' && rid !== '') runIds.add(rid)
            }
            this.detachedRunsCache.set(alias, { sessionIds: ids, runIds, at: this.now() })
            return true
          }
        } catch { return false }
      }
      return false
    })().finally(() => {
      this.detachedRunsInFlight.delete(alias)
    })
    this.detachedRunsInFlight.set(alias, task)
    return task
  }

  private async refreshHostTurnRuns(alias: string, sessionIds: readonly string[]): Promise<boolean> {
    const ids = [...new Set(sessionIds.filter(id => id !== ''))].slice(0, 200)
    if (ids.length === 0) return true
    const clear = (): void => {
      const states = this.hostTurnRunningByAlias.get(alias)
      for (const id of ids) states?.delete(id)
    }
    try {
      const responses = await this.hostTurnResponses(alias, { op: 'session-states', sessionIds: ids }, 'session states', { timeoutMs: 8_000 })
      for (const response of responses) {
        if (response.type !== 'session-states') continue
        const requested = new Set(ids)
        const next = this.hostTurnRunningByAlias.get(alias) ?? new Map<string, boolean>()
        const seen = new Set<string>()
        for (const item of response.states) {
          if (!requested.has(item.sessionId) || typeof item.running !== 'boolean') continue
          next.set(item.sessionId, item.running)
          seen.add(item.sessionId)
        }
        if (seen.size !== requested.size) break
        this.hostTurnRunningByAlias.set(alias, next)
        return true
      }
    } catch {
      // Older bridges and transient state failures retain the conservative open-turn fallback.
    }
    clear()
    return false
  }

  private markHostTurnUnavailable(alias: string): void {
    const prev = this.snapshots.get(alias)
    if (prev === undefined) return
    if (prev.hostTurnAvailable === false && prev.stale) return
    const reconcile = (session: RemoteSessionSummary): RemoteSessionSummary =>
      this.resolveSessionRunning(alias, session.id, session.running, false)
        ? session
        : { ...session, running: false }
    this.snapshots.set(alias, {
      ...prev,
      hostTurnAvailable: false,
      hostTurnPresetsAvailable: false,
      projects: prev.projects.map(project => ({ ...project, sessions: project.sessions.map(reconcile) })),
      ungroupedSessions: prev.ungroupedSessions.map(reconcile),
      fingerprint: undefined,
      stale: true,
    })
  }

  private isLocalTurnActive(alias: string, sessionId: string): boolean {
    for (const turn of this.activeTurns.values()) {
      if (turn.alias === alias && turn.sessionId === sessionId) return true
    }
    return false
  }

  private resolveSessionRunning(alias: string, sessionId: string, openTurn: boolean, hostTurnAlive?: boolean): boolean {
    if (!openTurn) return false
    if (this.isLocalTurnActive(alias, sessionId)) return true
    if (this.detachedRunsCache.get(alias)?.sessionIds.has(sessionId)) return true
    const snapshot = this.snapshots.get(alias)
    const hostUnavailable = hostTurnAlive !== undefined ? !hostTurnAlive : snapshot?.hostTurnAvailable === false
    const hostRunning = hostUnavailable ? undefined : this.hostTurnRunningByAlias.get(alias)?.get(sessionId)
    if (hostRunning !== undefined) return hostRunning
    if (hostTurnAlive !== undefined) return hostTurnAlive
    return snapshot === undefined || snapshot.hostTurnAvailable !== false
  }

  private async reconcilePageRunningAsync(page: RemoteSessionPage): Promise<RemoteSessionPage> {
    if (
      page.running
      && !this.isLocalTurnActive(page.alias, page.sessionId)
      && this.snapshots.get(page.alias)?.hostTurnAvailable === false
    ) {
      const probed = await this.refreshDetachedRuns(page.alias)
      if (!probed) return page
    }
    return this.reconcilePageRunning(page)
  }

  private reconcilePageRunning(page: RemoteSessionPage): RemoteSessionPage {
    const running = this.resolveSessionRunning(page.alias, page.sessionId, page.running)
    return running === page.running ? page : { ...page, running }
  }

  private async hostTurnResponses(
    alias: string,
    request: HostTurnRequest,
    label: string,
    options: { timeoutMs?: number } = {},
  ): Promise<HostTurnResponse[]> {
    const host = this.engine.find(alias)
    if (host === undefined) throw new Error(`unknown ssh host '${alias}'`)
    const cfg = this.configStore.getDevice(alias)
    const result = await this.engine.execStream(alias, buildHostTurnSocketCommand({ dshHome: cfg.dshHome }), {
      stdin: JSON.stringify(request) + '\n',
      timeoutMs: options.timeoutMs ?? 10_000,
      attempts: 1,
      collectStdout: true,
    })
    if (!result.success) {
      const stderr = result.stderr.trim()
      if (result.exitCode === 42 || stderr.includes('DSH_SSH_HOST_TURN_UNAVAILABLE:')) {
        this.markHostTurnUnavailable(alias)
        throw new RemoteActionError('remote DSH host is not running', 'ssh/host-turn-unavailable')
      }
      throw new RemoteActionError(
        result.error ?? (stderr || `remote ${label} failed (exit ${result.exitCode})`),
        'ssh/host-turn-transport',
      )
    }
    const responses: HostTurnResponse[] = []
    for (const line of result.stdout.toString('utf8').split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try { responses.push(JSON.parse(trimmed) as HostTurnResponse) } catch { /* skip banner lines */ }
    }
    return responses
  }

  async cancelRemoteSession(alias: string, sessionId: string): Promise<boolean> {
    const request: HostTurnRequest = { op: 'cancel', sessionId }
    for (const response of await this.hostTurnResponses(alias, request, 'cancel')) {
      if (response.type === 'accepted-cancel') return true
      if (response.type === 'error') throw new Error(response.error)
    }
    throw new Error('remote cancel returned no acknowledgement')
  }

  /** Continue one remote continuable subagent through the remote host's own subagent service. */
  async promptRemoteSubagent(params: {
    alias: string
    requestId: string
    childSessionId: string
    delivery: 'queue' | 'steer'
    prompt: string
    clientTimeZone?: string
  }): Promise<void> {
    const request: HostTurnRequest = {
      op: 'subagent-prompt',
      requestId: params.requestId,
      childSessionId: params.childSessionId,
      delivery: params.delivery,
      content: [{ type: 'text', text: params.prompt }],
      ...(params.clientTimeZone !== undefined ? { clientTimeZone: params.clientTimeZone } : {}),
    }
    for (const response of await this.hostTurnResponses(params.alias, request, 'subagent prompt')) {
      if (response.type === 'accepted-subagent') return
      if (response.type === 'error') throw new Error(response.error)
    }
    throw new Error('remote subagent prompt returned no acknowledgement')
  }

  /** Stop one remote continuable subagent through the remote host's own subagent service. */
  async interruptRemoteSubagent(alias: string, childSessionId: string): Promise<void> {
    const request: HostTurnRequest = { op: 'subagent-interrupt', childSessionId }
    for (const response of await this.hostTurnResponses(alias, request, 'subagent interrupt')) {
      if (response.type === 'accepted-interrupt') return
      if (response.type === 'error') throw new Error(response.error)
    }
    throw new Error('remote subagent interrupt returned no acknowledgement')
  }

  /** Change a session or continuable subagent model on the remote DSH host through its own controllers. */
  async selectRemoteModel(params: {
    alias: string
    sessionId: string
    provider: string
    model: string
    reasoningEffort?: string
    subagent?: boolean
  }): Promise<void> {
    const request: HostTurnRequest = {
      op: 'select-model',
      sessionId: params.sessionId,
      provider: params.provider,
      model: params.model,
      ...(params.reasoningEffort !== undefined ? { reasoningEffort: params.reasoningEffort } : {}),
      ...(params.subagent === true ? { subagent: true } : {}),
    }
    for (const response of await this.hostTurnResponses(params.alias, request, 'model selection', { timeoutMs: 30_000 })) {
      if (response.type === 'selected-model') return
      if (response.type === 'error') {
        if (response.error === 'unknown operation') {
          throw new RemoteActionError(
            'remote dsh-ssh host bridge does not support model selection; update dsh-ssh on the remote host',
            'ssh/host-turn-model-unsupported',
          )
        }
        throw new RemoteActionError(response.error, response.code ?? 'ssh/host-turn-model-failed', response.details)
      }
    }
    throw new Error('remote model selection returned no acknowledgement')
  }

  /** Fork a side conversation on the remote DSH host from an existing session. */
  async forkRemoteSideSession(alias: string, sessionId: string): Promise<string> {
    const request: HostTurnRequest = {
      op: 'fork-side',
      requestId: `side-${randomBytes(6).toString('hex')}`,
      sessionId,
    }
    for (const response of await this.hostTurnResponses(alias, request, 'side fork')) {
      if (response.type === 'forked') return response.sessionId
      if (response.type === 'error') throw new Error(response.error)
    }
    throw new Error('remote side fork returned no session id')
  }

  async mutateRemoteSession(
    input: RemoteSessionActionRequest,
  ): Promise<{ result: RemoteSessionActionResult; device: RemoteDeviceSnapshot }> {
    const alias = typeof input.alias === 'string' ? input.alias.trim() : ''
    if (alias === '') throw new RemoteActionError('alias is required', 'gateway/bad-request')
    if (!ACTION_KINDS.has(input.action)) throw new RemoteActionError('unsupported session action', 'gateway/bad-request')
    const sessionId = validateSessionId(input.sessionId)
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    if (input.action === 'rename' && title === '') {
      throw new RemoteActionError('session title must not be empty', 'session/title-invalid')
    }

    let actionResult: RemoteSessionActionResult | undefined
    const hostTurnKnownDown = this.snapshots.get(alias)?.hostTurnAvailable === false

    if (WORKSPACE_FLAG_ACTIONS.has(input.action) && hostTurnKnownDown) {
      actionResult = await this.mutateWorkspaceFlagOffline(alias, sessionId, input.action)
    } else {
      try {
        const request: HostTurnSessionActionRequest = {
          op: 'session-action',
          action: input.action,
          sessionId,
          ...(input.action === 'rename' ? { title } : {}),
          ...(input.stopActivity !== undefined ? { stopActivity: input.stopActivity } : {}),
          ...(input.throughTurn !== undefined ? { throughTurn: input.throughTurn } : {}),
          ...(input.action === 'fork' && input.allowMigration !== undefined ? { allowMigration: input.allowMigration } : {}),
        }
        const responses = await this.hostTurnResponses(alias, request, `session ${input.action}`, {
          timeoutMs: input.action === 'fork' ? 60_000 : 15_000,
        })
        for (const response of responses) {
          if (response.type === 'error') {
            if (response.error === 'unknown operation') {
              throw new RemoteActionError(
                `remote host bridge on '${alias}' does not support session actions yet; upgrade dsh-ssh on that host`,
                'ssh/unsupported-action',
              )
            }
            throw new RemoteActionError(response.error, response.code, response.details)
          }
          if (response.type === 'session-action-ok') {
            actionResult = {
              action: response.action,
              sessionId: response.sessionId,
              ...(response.title !== undefined ? { title: response.title } : {}),
              ...(response.pinned !== undefined ? { pinned: response.pinned } : {}),
              ...(response.archived !== undefined ? { archived: response.archived } : {}),
              ...(response.reading !== undefined ? { reading: response.reading } : {}),
            }
            break
          }
        }
        if (actionResult === undefined) {
          throw new RemoteActionError(`remote session ${input.action} returned no result`, 'ssh/no-result')
        }
      } catch (error) {
        if (
          WORKSPACE_FLAG_ACTIONS.has(input.action)
          && error instanceof RemoteActionError
          && error.code === 'ssh/host-turn-unavailable'
        ) {
          actionResult = await this.mutateWorkspaceFlagOffline(alias, sessionId, input.action)
        } else {
          throw error
        }
      }
    }

    this.applySessionActionToLocalSnapshot(alias, actionResult)
    const host = this.engine.find(alias)
    if (host === undefined) throw new RemoteActionError(`unknown ssh host '${alias}'`, 'session/not-found')
    const device = this.mergeSnapshot(host, this.configStore.getDevice(alias))
    void this.syncDevice(alias, { force: false }).catch(() => { /* background convergence */ })
    return { result: actionResult, device }
  }

  private async mutateWorkspaceFlagOffline(
    alias: string,
    sessionId: string,
    action: RemoteSessionActionKind,
  ): Promise<RemoteSessionActionResult> {
    const kind = action === 'pin' || action === 'unpin' ? 'pin' : 'archive'
    const value = action === 'pin' || action === 'archive'
    const flagInput: RemoteWorkspaceFlagInput = {
      dshHome: this.configStore.getDevice(alias).dshHome,
      sessionId,
      kind,
      value,
    }
    const execResult = await this.engine.execStream(alias, REMOTE_NODE_COMMAND, {
      stdin: buildWorkspaceFlagStdin(flagInput),
      timeoutMs: 15_000,
      attempts: 1,
      maxStdoutBytes: 64 * 1024,
    })
    if (!execResult.success) {
      throw new RemoteActionError(
        execResult.error ?? (execResult.stderr.trim() || `remote workspace flag update exited with ${execResult.exitCode}`),
        'ssh/exec-failed',
      )
    }
    const payload = decodeFramedEnvelope<{ ok: boolean; error?: string; code?: string; pinned?: boolean; archived?: boolean }>(
      execResult.stdout,
    ).payload
    if (!payload.ok) throw new RemoteActionError(payload.error ?? 'remote workspace flag update failed', payload.code)
    return {
      action,
      sessionId,
      ...(payload.pinned !== undefined ? { pinned: payload.pinned } : {}),
      ...(payload.archived !== undefined ? { archived: payload.archived } : {}),
    }
  }

  private applySessionActionToLocalSnapshot(alias: string, result: RemoteSessionActionResult): void {
    const snap = this.snapshots.get(alias)
    if (result.reading !== undefined) {
      const records = new Map(this.readingByAlias.get(alias)?.records ?? [])
      records.set(result.sessionId, result.reading)
      this.readingByAlias.set(alias, { fetchedAt: this.now(), records })
    }
    if (snap === undefined) {
      this.persistCache()
      return
    }
    const updateSession = (session: RemoteSessionSummary): RemoteSessionSummary => {
      if (session.id !== result.sessionId) return session
      const next: RemoteSessionSummary = { ...session }
      if (result.action === 'rename' && result.title !== undefined) next.title = result.title
      if (result.pinned !== undefined) next.pinned = result.pinned
      if (result.archived !== undefined) {
        next.archived = result.archived
        if (result.archived) next.pinned = false
      }
      return next
    }
    const nextSnap: RemoteDeviceSnapshot = {
      ...snap,
      projects: snap.projects.map(project => ({ ...project, sessions: project.sessions.map(updateSession) })),
      ungroupedSessions: snap.ungroupedSessions.map(updateSession),
    }
    const merged = this.withReading(nextSnap, this.readingByAlias.get(alias)?.records)
    this.snapshots.set(alias, merged)
    this.persistCache()
  }

  stopAllStreams(): void {
    for (const key of [...this.watches.keys()]) {
      this.stopWatch(key)
    }
    for (const [, turn] of this.activeTurns) {
      turn.abort.abort()
    }
    this.activeTurns.clear()
  }

  dispose(): void {
    this.disposed = true
    this.stopAllStreams()
    for (const entry of this.inFlightSession.values()) entry.controller.abort()
    this.inFlightSession.clear()
    this.detachedRunsCache.clear()
    this.detachedRunsInFlight.clear()
    this.hostTurnRunningByAlias.clear()
    for (const worker of this.workers.values()) worker.dispose()
    this.workers.clear()
    this.parsedLru.clear()
    this.parsedLruBytes = 0
    this.imageLru.clear()
    this.imageLruBytes = 0
    this.inFlightImage.clear()
    this.pendingPromptImages.clear()
    this.pendingPromptImageBytes = 0
  }
}

function extractRawMirrorLines(text: string, afterSeq: number): { headerLine: string; eventLines: string[] } {
  const rawLines = text.split('\n')
  let headerLine = ''
  let headerIndex = -1
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i]!.trim()
    if (trimmed !== '') { headerLine = trimmed; headerIndex = i; break }
  }
  if (headerIndex < 0) throw new Error('remote session file is empty')
  const eventLines: string[] = []
  for (let i = headerIndex + 1; i < rawLines.length; i += 1) {
    const line = rawLines[i]!.trim()
    if (line === '') continue
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { continue }
    if (typeof parsed !== 'object' || parsed === null) continue
    const seq = (parsed as { seq?: unknown }).seq
    if (typeof seq !== 'number' || !Number.isFinite(seq) || seq <= afterSeq) continue
    eventLines.push(line)
  }
  return { headerLine, eventLines }
}
