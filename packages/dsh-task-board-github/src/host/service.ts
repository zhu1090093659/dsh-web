/**
 * The board remains the ledger authority; this provider owns its payload, identity cache, and outbound HTTP.
 * A cache miss rebuilds identities from the board instead of trusting stale state.
 */
import { isDeepStrictEqual } from 'node:util'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { HostTimerFace } from '../core/timers.ts'
import type { ExecutionRecord, TaskRecord, TaskStatus } from '../core/task-record.ts'
import type { TaskBoardExtensionHost } from '../core/contract.ts'
import {
  GITHUB_COMMENT_MAX_CHARS,
  ME_ASSIGNEE,
  normalizeGitHubMetadata,
  readTaskGitHubMetadata,
  type GitHubPullRequestMetadata,
  type GitHubRepoConfig,
  type GitHubTaskMetadata,
  type ResolvedGitHubRepoConfig,
  resolveRepoConfig,
} from '../core/types.ts'
import {
  composeIssuePrompt,
  computeLabelWriteBack,
  isDshManagedLabel,
  isIssueIncluded,
  materializeTaskFromIssue,
  reconcileIssueWithTask,
  reconcileRemoteClose,
} from '../core/projection.ts'
import { isPromptEdited, issueSourceHash, type IssuePromptSource } from '../core/prompt.ts'
import { addIssueSkip, issueSkipKey, issueSkipKeys, normalizeIssueSkipList, type IssueSkipEntry } from '../core/skip.ts'
import { workspaceIdForRepository, type WorkspaceMatchCandidate } from '../core/workspace-match.ts'
import { IssueAnalysisError, splitModelRoute, type AnalysisRoute, type IssueAnalyzer } from './analysis.ts'
import { GitHubApiClient, proxyClientOptions } from './client.ts'
import { buildCiFailureFollowUpMessage, planCiFollowUp, resolvePullRequestCiProjection, summarizeChecks } from '../core/ci.ts'
import type { ProxyConfiguration } from './proxy.ts'

export interface AnalysisRequest {
  model?: string
    /** Without overwrite consent, a manually edited prompt refuses analysis. */
  overwrite?: boolean
}

export class AnalysisRequestError extends Error {
  constructor(readonly code: 'not-linked' | 'not-configured' | 'frozen' | 'prompt-edited' | 'in-flight' | 'no-model' | 'no-analyzer', message: string) {
    super(message)
    this.name = 'AnalysisRequestError'
  }
}

/** An absent registry leaves every card on the board's workspace inheritance. */
export interface WorkspaceRegistryEntryFace extends WorkspaceMatchCandidate {
  readonly title?: string
  readonly defaultEnvironmentId?: string
}

export interface WorkspaceRegistryFace {
  list(): readonly WorkspaceRegistryEntryFace[]
  readonly environments?: { mainDirectory?(id: string): string }
}

function normalizeWorkspaceCandidate(
  registry: WorkspaceRegistryFace,
  row: WorkspaceRegistryEntryFace,
): WorkspaceMatchCandidate {
  let path = typeof row.path === 'string' && row.path !== '' ? row.path : undefined
  if (path === undefined && typeof row.defaultEnvironmentId === 'string' && row.defaultEnvironmentId !== '') {
    const mainDirectory = registry.environments?.mainDirectory
    if (typeof mainDirectory === 'function') {
      try {
        const resolved = mainDirectory.call(registry.environments, row.defaultEnvironmentId)
        if (typeof resolved === 'string' && resolved !== '') path = resolved
      } catch {
        // Leave path undefined so the name/title fallback or inheritance still applies.
      }
    }
  }
  const name = row.name ?? row.title
  return {
    id: row.id,
    ...(path === undefined ? {} : { path }),
    ...(name === undefined ? {} : { name }),
  }
}

export interface GitHubSyncServiceOptions {
  host: TaskBoardExtensionHost
  client?: GitHubApiClient
  repositories?: GitHubRepoConfig[]
  timers?: HostTimerFace
  now?: () => number
  workspaceRegistry?: () => WorkspaceRegistryFace | undefined
  onPass?: () => void
    /** Resolve the token per pass because the async credential store may not be serving at activation. */
  credential?: () => Promise<string | undefined>
    /** An absent analyzer refuses analysis while synchronization keeps using the template. */
  analyzer?: IssueAnalyzer
  defaultModel?: () => Promise<string | undefined>
    /** Only the self-built client consults this proxy; an injected client already owns transport. */
  proxy?: () => ProxyConfiguration
    /** Optional provider-owned state file persisting deleted-issue skip tombstones. */
  stateFile?: string
  fiberSignal?: AbortSignal
  runTask?: <T>(callback: () => Promise<T>) => Promise<T | undefined>
}

const DEFAULT_TIMERS: HostTimerFace = {
  timeout(callback: () => void, delay: number): () => void {
    const handle = setTimeout(callback, delay)
    return () => { clearTimeout(handle) }
  },
  interval(callback: () => void, delay: number): () => void {
    const handle = setInterval(callback, delay)
    return () => { clearInterval(handle) }
  },
}

function identityKey(owner: string, repository: string, issueNumber: number): string {
  return issueSkipKey(owner, repository, issueNumber)
}

export class GitHubSyncService {
  readonly host: TaskBoardExtensionHost
  readonly client: GitHubApiClient
  readonly repositories: ResolvedGitHubRepoConfig[]
  private readonly timers: HostTimerFace
  private readonly now: () => number
  private readonly workspaceRegistry: (() => WorkspaceRegistryFace | undefined) | undefined
  private readonly onPass: (() => void) | undefined
  private readonly credential: (() => Promise<string | undefined>) | undefined
  private pollTimer: (() => void) | undefined
  private stopped = false
  private inFlight: { since: number } | undefined
  private lastSyncAt: number | undefined
  private lastSyncErrors: string[] = []
  private consecutiveEmptySyncs = 0
  private readonly identityIndex = new Map<string, string>()
  private authenticatedLogin: string | undefined
  private readonly analyzer: IssueAnalyzer | undefined
  private readonly defaultModel: (() => Promise<string | undefined>) | undefined
  private readonly analyses = new Map<string, { controller: AbortController; done: Promise<void> }>()
  private readonly ciInFlight = new Set<string>()
  private readonly stateFile: string | undefined
  private readonly fiberSignal: AbortSignal | undefined
  private readonly runTask: <T>(callback: () => Promise<T>) => Promise<T | undefined>
  private detachFiberAbort: (() => void) | undefined
  private skipEntries: IssueSkipEntry[] = []
  private skipSet = new Set<string>()

  constructor(options: GitHubSyncServiceOptions) {
    this.host = options.host
    this.client = options.client ?? new GitHubApiClient(proxyClientOptions(options.proxy?.()))
    this.repositories = (options.repositories ?? []).map(resolveRepoConfig)
    this.timers = options.timers ?? DEFAULT_TIMERS
    this.now = options.now ?? Date.now
    this.workspaceRegistry = options.workspaceRegistry
    this.onPass = options.onPass
    this.credential = options.credential
    this.analyzer = options.analyzer
    this.defaultModel = options.defaultModel
    this.stateFile = options.stateFile
    this.fiberSignal = options.fiberSignal
    this.runTask = options.runTask ?? (callback => callback())
    this.loadSyncState()
  }

  private loadSyncState(): void {
    if (this.stateFile === undefined) return
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as { skip?: unknown } | null
      this.skipEntries = normalizeIssueSkipList(parsed?.skip)
      this.skipSet = issueSkipKeys(this.skipEntries)
    } catch {
      this.skipEntries = []
      this.skipSet = new Set()
    }
  }

  private persistSyncState(): void {
    if (this.stateFile === undefined) return
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true })
      const tmp = this.stateFile + '.' + String(process.pid) + '.tmp'
      writeFileSync(tmp, JSON.stringify({ version: 1, skip: this.skipEntries }, null, 2), 'utf8')
      renameSync(tmp, this.stateFile)
    } catch {
      // Persistence failure leaves in-memory tombstones active for this process.
    }
  }

  isIssueSkipped(owner: string, repository: string, issueNumber: number): boolean {
    return this.skipSet.has(issueSkipKey(owner, repository, issueNumber))
  }

  clearIssueSkip(owner: string, repository: string, issueNumber: number): boolean {
    const key = issueSkipKey(owner, repository, issueNumber)
    if (!this.skipSet.has(key)) return false
    this.skipSet.delete(key)
    this.skipEntries = this.skipEntries.filter(entry => issueSkipKey(entry.owner, entry.repository, entry.issueNumber) !== key)
    this.persistSyncState()
    return true
  }

  skippedIssues(): readonly IssueSkipEntry[] {
    return [...this.skipEntries]
  }

    /** A credential-store read failure must reach the pass's normal missing-credential path. */
    /** Apply a stored credential immediately and clear the cached login tied to the old account. */
  async reloadCredential(): Promise<void> {
    this.authenticatedLogin = undefined
    await this.refreshCredential()
  }

  private async refreshCredential(): Promise<void> {
    if (this.credential === undefined) return
    try {
      this.client.setToken(await this.credential())
    } catch {
      // Leave the client on whatever it already had.
    }
  }

    /** Resolve workspaces per materialization so checkouts added after mount are visible. */
  workspaceIdFor(repository: string): string | undefined {
    const registry = this.workspaceRegistry?.()
    if (registry === undefined) return undefined
    let workspaces: readonly WorkspaceRegistryEntryFace[]
    try {
      workspaces = registry.list()
    } catch {
      return undefined
    }
    if (!Array.isArray(workspaces)) return undefined
    const candidates = workspaces.map(row => normalizeWorkspaceCandidate(registry, row))
    return workspaceIdForRepository(repository, candidates)
  }

    /** Cache `@me` for this service lifetime; credential changes remount the service. */
  private async effectiveConfig(config: ResolvedGitHubRepoConfig): Promise<ResolvedGitHubRepoConfig> {
    if (config.assignee !== ME_ASSIGNEE) return config
    let login = this.authenticatedLogin
    if (login === undefined) {
      const user = await this.client.getAuthenticatedUser()
      login = user.login.trim().toLowerCase()
      this.authenticatedLogin = login
    }
    return { ...config, assignee: login }
  }

  findRepoConfig(owner: string, repository: string): ResolvedGitHubRepoConfig | undefined {
    const o = owner.toLowerCase()
    const r = repository.toLowerCase()
    return this.repositories.find(cfg => cfg.owner.toLowerCase() === o && cfg.repository.toLowerCase() === r)
  }

  start(): void {
    if (this.stopped || this.pollTimer !== undefined) return
    if (this.fiberSignal !== undefined && this.detachFiberAbort === undefined) {
      if (this.fiberSignal.aborted) {
        this.dispose()
        return
      }
      const onAbort = (): void => {
        this.stop()
        for (const { controller } of this.analyses.values()) controller.abort()
      }
      this.fiberSignal.addEventListener('abort', onAbort, { once: true })
      this.detachFiberAbort = () => {
        this.fiberSignal?.removeEventListener('abort', onAbort)
      }
    }
    this.reindex()
    this.clearStalePendingAnalyses()
    const intervals = this.repositories
      .map(r => r.pollingIntervalMs)
      .filter(ms => ms > 0)
    if (intervals.length === 0) return

    const minInterval = Math.min(...intervals)
    this.pollTimer = this.timers.interval(() => {
      this.runBackgroundSync()
    }, minInterval)

    this.runBackgroundSync()
  }

  private runBackgroundSync(): void {
    if (this.stopped || this.fiberSignal?.aborted === true) return
    void this.runTask(() => this.syncAll()).then(result => {
      if (result === undefined) return
      if (result.errors.length > 0) {
        console.warn('[dsh-task-board-github] sync reported errors: ' + result.errors.join(' | '))
      }
    }).catch(error => {
      console.error('[dsh-task-board-github] sync failed', error)
    })
  }

  stop(): void {
    if (this.pollTimer !== undefined) {
      this.pollTimer()
      this.pollTimer = undefined
    }
  }

  dispose(): void {
    this.stopped = true
    this.detachFiberAbort?.()
    this.detachFiberAbort = undefined
    this.stop()
    this.identityIndex.clear()
    for (const { controller } of this.analyses.values()) controller.abort()
    this.analyses.clear()
  }

    /** A pending marker loses its host request on restart, so clear it instead of showing progress forever. */
  private clearStalePendingAnalyses(): void {
    for (const { task, payload } of this.host.tasks.linked()) {
      if (typeof payload.analysisPendingSince !== 'number') continue
      if (this.analyses.has(task.id)) continue
      this.writePayload(task.id, { analysisPendingSince: undefined })
    }
  }

  private promptSourceOf(gh: GitHubTaskMetadata, config: ResolvedGitHubRepoConfig): IssuePromptSource {
    return {
      owner: config.owner,
      repository: config.repository,
      issueNumber: gh.issueNumber,
      issueUrl: gh.issueUrl,
      title: gh.remoteTitle ?? '',
      body: gh.remoteBody ?? '',
      labels: gh.remoteLabels.filter(label => !isDshManagedLabel(label, config) && label !== config.inclusionLabel),
    }
  }

    /** Model precedence is request, repository, card, then Host default. */
  private async analysisRoute(task: TaskRecord, config: ResolvedGitHubRepoConfig, requested?: string): Promise<{ route: AnalysisRoute; qualified: string } | undefined> {
    const candidates: Array<string | undefined> = [requested, config.analysisModel, task.model]
    for (const candidate of candidates) {
      const route = splitModelRoute(candidate)
      if (route !== undefined) return { route, qualified: `${route.provider}/${route.model}` }
    }
    let fallback: string | undefined
    try {
      fallback = await this.defaultModel?.()
    } catch {
      fallback = undefined
    }
    const route = splitModelRoute(fallback)
    return route === undefined ? undefined : { route, qualified: `${route.provider}/${route.model}` }
  }

    /** Validate synchronously, run the model call in the background, and store progress through the board gate. */
  beginAnalysis(taskId: string, request: AnalysisRequest = {}): Promise<void> {
    const task = this.host.tasks.get(taskId)
    const gh = this.metadataOf(task)
    if (task === undefined || gh === undefined) throw new AnalysisRequestError('not-linked', 'task is not linked to a GitHub issue')
    const config = this.findRepoConfig(gh.owner, gh.repository)
    if (config === undefined) throw new AnalysisRequestError('not-configured', `repository ${gh.owner}/${gh.repository} is not configured`)
    if (this.analyzer === undefined) throw new AnalysisRequestError('no-analyzer', 'this deployment serves no model service for issue analysis')
    if (task.executions.length > 0 || task.archivedAt !== undefined) {
      throw new AnalysisRequestError('frozen', 'the card has started executing; its prompt is read-only')
    }
    if (request.overwrite !== true && isPromptEdited(task.prompt, gh.promptHash, {
      ...(gh.remoteTitle === undefined ? {} : { title: gh.remoteTitle }),
      ...(gh.remoteBody === undefined ? {} : { body: gh.remoteBody }),
    })) {
      throw new AnalysisRequestError('prompt-edited', 'the prompt was edited by hand; confirm overwriting it')
    }
    if (this.analyses.has(taskId)) throw new AnalysisRequestError('in-flight', 'an analysis is already running for this card')

    const controller = new AbortController()
    const analyzer = this.analyzer
    this.writePayload(taskId, { analysisPendingSince: this.now(), analysisError: undefined })
    const done = (async () => {
      try {
        const resolved = await this.analysisRoute(task, config, request.model)
        if (resolved === undefined) throw new AnalysisRequestError('no-model', 'no model route is configured: pick a model, pin one on the card, or set a host default')
        const source = this.promptSourceOf(gh, config)
        const analysis = await analyzer.analyze(source, resolved.route, controller.signal)
        this.recordAnalysis(taskId, {
          ...analysis,
          sourceHash: issueSourceHash(source.title, source.body),
          model: resolved.qualified,
          generatedAt: this.now(),
        })
      } catch (error) {
        if (controller.signal.aborted && this.stopped) return
        const message = error instanceof IssueAnalysisError || error instanceof AnalysisRequestError
          ? error.message
          : error instanceof Error ? error.message : String(error)
        this.writePayload(taskId, { analysisPendingSince: undefined, analysisError: message })
      } finally {
        this.analyses.delete(taskId)
      }
    })()
    this.analyses.set(taskId, { controller, done })
    return done
  }

  private recordAnalysis(taskId: string, analysis: NonNullable<GitHubTaskMetadata['analysis']>): void {
    const task = this.host.tasks.get(taskId)
    const gh = this.metadataOf(task)
    if (task === undefined || gh === undefined) return
    const config = this.findRepoConfig(gh.owner, gh.repository)
    if (config === undefined) return
    const generated = composeIssuePrompt(
      { number: gh.issueNumber, html_url: gh.issueUrl, title: gh.remoteTitle ?? '', body: gh.remoteBody ?? '', labels: gh.remoteLabels },
      config,
      analysis,
    )
    try {
      this.host.tasks.patchContent(taskId, { prompt: generated.prompt })
    } catch {
            // If execution starts while analysis runs, preserve the recorded prompt and keep the analysis only as history.
      this.writePayload(taskId, {
        analysis,
        analysisPendingSince: undefined,
        analysisError: 'the card started executing before the analysis finished; its prompt was left unchanged',
      })
      return
    }
    this.writePayload(taskId, { analysis, promptHash: generated.promptHash, analysisPendingSince: undefined, analysisError: undefined })
  }

  clearAnalysis(taskId: string, overwrite = false): void {
    const task = this.host.tasks.get(taskId)
    const gh = this.metadataOf(task)
    if (task === undefined || gh === undefined) throw new AnalysisRequestError('not-linked', 'task is not linked to a GitHub issue')
    const config = this.findRepoConfig(gh.owner, gh.repository)
    if (config === undefined) throw new AnalysisRequestError('not-configured', `repository ${gh.owner}/${gh.repository} is not configured`)
    if (task.executions.length > 0 || task.archivedAt !== undefined) {
      throw new AnalysisRequestError('frozen', 'the card has started executing; its prompt is read-only')
    }
    if (!overwrite && isPromptEdited(task.prompt, gh.promptHash, {
      ...(gh.remoteTitle === undefined ? {} : { title: gh.remoteTitle }),
      ...(gh.remoteBody === undefined ? {} : { body: gh.remoteBody }),
    })) {
      throw new AnalysisRequestError('prompt-edited', 'the prompt was edited by hand; confirm overwriting it')
    }
    const generated = composeIssuePrompt(
      { number: gh.issueNumber, html_url: gh.issueUrl, title: gh.remoteTitle ?? '', body: gh.remoteBody ?? '', labels: gh.remoteLabels },
      config,
    )
    this.host.tasks.patchContent(taskId, { prompt: generated.prompt })
    this.writePayload(taskId, { analysis: undefined, analysisError: undefined, promptHash: generated.promptHash })
  }

  /** Compatibility method name: moves to the todo column. */
  moveToBacklog(taskId: string): void {
    const task = this.host.tasks.get(taskId)
    if (task === undefined || this.metadataOf(task) === undefined) throw new AnalysisRequestError('not-linked', 'task is not linked to a GitHub issue')
    this.host.tasks.setStatus(taskId, 'todo', 'github-analysis')
  }

    /** Rebuild identities at start and after any lookup miss. */
  reindex(): void {
    this.identityIndex.clear()
    for (const { task, payload } of this.host.tasks.linked()) {
      const metadata = normalizeGitHubMetadata(payload)
      if (metadata === undefined) continue
      this.identityIndex.set(identityKey(metadata.owner, metadata.repository, metadata.issueNumber), task.id)
    }
  }

  private remember(taskId: string, metadata: GitHubTaskMetadata | undefined): void {
    if (metadata === undefined) return
    this.identityIndex.set(identityKey(metadata.owner, metadata.repository, metadata.issueNumber), taskId)
  }

    /** Board deletion events keep stale identities from resurrecting cards. */
  handleTaskDeleted(taskId: string): void {
    let added = false
    for (const [key, value] of [...this.identityIndex]) {
      if (value !== taskId) continue
      this.identityIndex.delete(key)
      const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(key)
      if (match === null) continue
      const issueNumber = Number(match[3])
      if (!Number.isInteger(issueNumber) || issueNumber <= 0) continue
      this.skipEntries = addIssueSkip(this.skipEntries, {
        owner: match[1],
        repository: match[2],
        issueNumber,
        deletedAt: this.now(),
      })
      added = true
    }
    if (added) {
      this.skipSet = issueSkipKeys(this.skipEntries)
      this.persistSyncState()
    }
  }

  private metadataOf(task: TaskRecord | undefined): GitHubTaskMetadata | undefined {
    return readTaskGitHubMetadata(task)
  }

  private findByGitHubIdentity(owner: string, repository: string, issueNumber: number, allowReindex = true): TaskRecord | undefined {
    const key = identityKey(owner, repository, issueNumber)
    const known = this.identityIndex.get(key)
    if (known !== undefined) {
      const task = this.host.tasks.get(known)
      if (task !== undefined) return task
      this.identityIndex.delete(key)
    }
    if (!allowReindex) return undefined
    // A cache miss rebuilds once from the board rather than losing an identity it still holds.
    this.reindex()
    const found = this.identityIndex.get(key)
    return found === undefined ? undefined : this.host.tasks.get(found)
  }

  private payloadOf(next: TaskRecord): Record<string, unknown> | undefined {
    const value = next.integrations?.github
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
  }

  private applyRecord(next: TaskRecord, previous: TaskRecord | undefined): void {
    if (previous !== undefined) {
      const remoteState = readTaskGitHubMetadata(next)?.remoteState
      const payload = this.payloadOf(next)
      if (remoteState !== undefined && payload !== undefined) {
        const close = reconcileRemoteClose(previous, remoteState)
        const remoteUpdatedAtMs = readTaskGitHubMetadata(next)?.lastRemoteUpdatedAt
        const localMoveWins = typeof previous.movedAt === 'number'
          && typeof remoteUpdatedAtMs === 'number'
          && previous.movedAt > remoteUpdatedAtMs
          && previous.status !== close.status
          && previous.status !== 'running'
        next = localMoveWins
          ? { ...next, status: previous.status }
          : {
            ...next,
            status: close.status,
            integrations: {
              ...next.integrations,
              github: { ...payload, remoteClose: close.remoteClose },
            },
          }
      }
    }
        // Explicit undefined values let the merge clear deactivated, error, and close-cycle fields.
    const payload = this.payloadOf(next)
    const metadata = readTaskGitHubMetadata(next)
    // An unchanged issue differs only in updatedAt and lastSyncedAt. Compare the
    // parsed values so the insertion order of an older ledger cannot make equal data look new.
    if (previous !== undefined && payload !== undefined) {
      const previousPayload = this.payloadOf(previous)
      if (previousPayload !== undefined) {
        const comparable = {
          ...next,
          updatedAt: previous.updatedAt,
          integrations: { ...next.integrations, github: { ...payload, lastSyncedAt: previousPayload.lastSyncedAt } },
        }
        if (isDeepStrictEqual(JSON.parse(JSON.stringify(comparable)), JSON.parse(JSON.stringify(previous)))) {
          this.remember(next.id, metadata)
          return
        }
      }
    }
    if (previous === undefined) {
      const workspaceId = this.workspaceIdFor(metadata?.repository ?? '')
      const created = this.host.tasks.create(
        {
          title: next.title,
          description: next.description,
          prompt: next.prompt,
          status: next.status,
          ...(next.parentId === undefined ? {} : { parentId: next.parentId }),
          ...(workspaceId === undefined ? {} : { workspaceId }),
        },
        {
          ...(payload === undefined ? {} : { payload }),
          ...(next.hidden === true ? { hidden: true } : {}),
        },
      )
      this.remember(created.id, metadata)
      return
    }
    const contentChanged = next.title !== previous.title
      || next.description !== previous.description
      || next.prompt !== previous.prompt
    if (contentChanged) {
      try {
                // A content-gate refusal is the board immutability contract, not a synchronization error.
        this.host.tasks.patchContent(next.id, {
          title: next.title,
          description: next.description,
          prompt: next.prompt,
        })
      } catch {
        // Frozen card: keep the local content.
      }
    }
    if (next.status !== previous.status) {
      try {
        const initiator = next.status === 'done' ? 'github:remote-close' : 'github:remote-reopen'
        this.host.tasks.setStatus(next.id, next.status, initiator)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.writePayload(next.id, { lastSyncError: message })
        return
      }
    }
    try {
      if (payload !== undefined) this.host.integration.write(next.id, payload)
    } catch (error) {
            // Roll back a status move that lacks provenance so the next pass can retry the transition.
      if (next.status !== previous.status) {
        try { this.host.tasks.setStatus(next.id, previous.status, 'github:sync-rollback') } catch { /* the outer sync error remains authoritative */ }
      }
      throw error
    }
    this.remember(next.id, metadata)
  }

  private writePayload(taskId: string, patch: Partial<GitHubTaskMetadata>): void {
    const clean: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(patch)) clean[key] = value
    try {
      this.host.integration.write(taskId, clean)
    } catch {
      // A disabled provider or a refused payload must never break a sync.
    }
  }

    /** Use a timestamped re-entry guard so a wedged pass can be taken over after one poll interval. */
  async syncAll(): Promise<{ synced: number; errors: string[] }> {
    if (this.stopped) return { synced: 0, errors: [] }
    const now = this.now()
    const held = this.inFlight
    if (held !== undefined && now - held.since < this.pollIntervalMs()) {
      return { synced: 0, errors: [] }
    }
    const passToken = { since: now }
    this.inFlight = passToken
    let totalSynced = 0
    const errors: string[] = []

        // Read the live token per pass; activation-time reads can race the credential store.
    await this.refreshCredential()
    if (!this.client.hasCredential()) {
            // Report one pass-level cause instead of duplicating it for every repository.
      const message = 'no GitHub API credential available (the harness credential store could not be read for '
        + this.repositories[0]?.owner + '/' + (this.repositories[0]?.repository ?? '?')
        + ' and no GITHUB_TOKEN / GH_TOKEN is set in the environment)'
      this.lastSyncErrors = [message]
      this.consecutiveEmptySyncs += 1
      if (this.inFlight === passToken) this.inFlight = undefined
      return { synced: 0, errors: [message] }
    }

    try {
      for (const repo of this.repositories) {
        try {
          const result = await this.syncRepository(repo.owner, repo.repository)
          totalSynced += result.synced
          errors.push(...result.errors)
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error))
        }
      }
    } finally {
      if (this.inFlight === passToken) this.inFlight = undefined
    }

        // Record health even for an empty pass so a stalled poll remains visible.
    if (errors.length === 0 && totalSynced > 0) {
      this.lastSyncAt = this.now()
      this.lastSyncErrors = []
      this.consecutiveEmptySyncs = 0
    } else {
      this.lastSyncErrors = errors
      this.consecutiveEmptySyncs += 1
    }
    try { this.onPass?.() } catch { /* a health reporter cannot fail a pass */ }

    return { synced: totalSynced, errors }
  }

  private pollIntervalMs(): number {
    const intervals = this.repositories
      .map(repository => repository.pollingIntervalMs)
      .filter(ms => ms > 0)
    return intervals.length === 0 ? 60_000 : Math.min(...intervals)
  }

  syncHealth(): {
    running: boolean
    inFlight: boolean
    lastSyncAt?: number
    lastErrors: string[]
    consecutiveEmptySyncs: number
    staleSince?: number
    staleAfterMs?: number
  } {
    const now = this.now()
    const staleAfter = this.pollIntervalMs() * 3
    return {
      running: !this.stopped && this.repositories.length > 0,
      inFlight: this.inFlight !== undefined,
      ...(this.lastSyncAt === undefined ? {} : { lastSyncAt: this.lastSyncAt }),
      lastErrors: [...this.lastSyncErrors],
      consecutiveEmptySyncs: this.consecutiveEmptySyncs,
      ...(this.lastSyncAt !== undefined && now - this.lastSyncAt > staleAfter
        ? { staleSince: this.lastSyncAt, staleAfterMs: staleAfter }
        : {}),
    }
  }

  async syncRepository(owner: string, repository: string): Promise<{ synced: number; errors: string[] }> {
    const config = this.findRepoConfig(owner, repository)
    if (config === undefined) {
      return { synced: 0, errors: [`repository ${owner}/${repository} is not configured`] }
    }
    if (!this.client.hasCredential()) {
      return { synced: 0, errors: ['no GitHub API credential available'] }
    }

    const now = this.now()
    const errors: string[] = []
    let synced = 0
    const checkedPullTaskIds = new Set<string>()
        // Resolve `@me` once per pass so every inclusion decision compares the same login.
    const effective = await this.effectiveConfig(config)

    try {
      const issues = await this.client.listIssues(effective.owner, effective.repository)
      const activeIssueNumbers = new Set<number>()
      // Rebuild identity index once per pass instead of once per unindexed issue (O(T + I) vs O(I * T)).
      this.reindex()

      for (const issue of issues) {
        const hasInclusion = isIssueIncluded(issue, effective)
        const existing = this.findByGitHubIdentity(effective.owner, effective.repository, issue.number, false)

        // A completed card keeps its final state; syncing it again only rewrites the ledger.
        if (existing?.status === 'done') {
          activeIssueNumbers.add(issue.number)
          synced += 1
          continue
        }

        if (hasInclusion) {
          if (existing === undefined && this.isIssueSkipped(effective.owner, effective.repository, issue.number)) {
            continue
          }
          activeIssueNumbers.add(issue.number)
          if (existing !== undefined) {
            let updated = reconcileIssueWithTask(existing, issue, now, effective)
            if (this.metadataOf(updated)?.pullRequest !== undefined) {
              checkedPullTaskIds.add(updated.id)
              updated = await this.checkPullRequestStatus(updated, effective)
            }
            this.applyRecord(updated, existing)
            await this.maybeRunCiFollowUp(updated.id)
            synced += 1
          } else {
            const newTask = materializeTaskFromIssue(issue, crypto.randomUUID(), now, effective)
            this.applyRecord(newTask, undefined)
            synced += 1
          }
        } else if (existing !== undefined) {
          let updated = reconcileIssueWithTask(existing, issue, now, effective)
          if (this.metadataOf(updated)?.pullRequest !== undefined) {
            checkedPullTaskIds.add(updated.id)
            updated = await this.checkPullRequestStatus(updated, effective)
          }
          this.applyRecord(updated, existing)
          await this.maybeRunCiFollowUp(updated.id)
          synced += 1
        }
      }

      for (const task of this.host.tasks.list()) {
        if (task.status === 'done') continue
        const gh = this.metadataOf(task)
        if (
          gh !== undefined
          && gh.owner.toLowerCase() === config.owner.toLowerCase()
          && gh.repository.toLowerCase() === config.repository.toLowerCase()
          && !activeIssueNumbers.has(gh.issueNumber)
          && gh.deactivated !== true
        ) {
          try {
            const single = await this.client.getIssue(effective.owner, effective.repository, gh.issueNumber)
            if (!isIssueIncluded(single, effective)) {
              this.applyRecord(reconcileIssueWithTask(task, single, now, effective), task)
            }
          } catch (error) {
                        // A failed single-issue read cannot prove exclusion; record it and re-evaluate on the next pass.
            const message = error instanceof Error ? error.message : String(error)
            this.writePayload(task.id, { lastSyncError: message })
          }
        }
      }

      for (const task of this.host.tasks.list()) {
        if (checkedPullTaskIds.has(task.id) || task.archivedAt !== undefined) continue
        const gh = this.metadataOf(task)
        if (gh === undefined || gh.pullRequest?.state !== 'open') continue
        if (gh.owner.toLowerCase() !== effective.owner.toLowerCase() || gh.repository.toLowerCase() !== effective.repository.toLowerCase()) continue
        const updated = await this.checkPullRequestStatus(task, effective)
        this.applyRecord(updated, task)
        await this.maybeRunCiFollowUp(task.id)
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      errors.push(msg)
      for (const task of this.host.tasks.list()) {
        if (task.status === 'done') continue
        const gh = this.metadataOf(task)
        if (
          gh !== undefined
          && gh.owner.toLowerCase() === config.owner.toLowerCase()
          && gh.repository.toLowerCase() === config.repository.toLowerCase()
        ) {
          this.writePayload(task.id, { lastSyncError: msg })
        }
      }
    }

    return { synced, errors }
  }

  async syncTask(taskId: string): Promise<{ ok: boolean; error?: string; task?: TaskRecord }> {
    const task = this.host.tasks.get(taskId)
    const metadata = this.metadataOf(task)
    if (task === undefined || metadata === undefined) {
      return { ok: false, error: 'task is not linked to GitHub' }
    }
    if (task.status === 'done' && metadata.pullRequest?.state !== 'open') return { ok: true, task }
    const config = this.findRepoConfig(metadata.owner, metadata.repository)
    if (config === undefined) {
      return { ok: false, error: `repository ${metadata.owner}/${metadata.repository} is not configured` }
    }
    if (!this.client.hasCredential()) {
      return { ok: false, error: 'no GitHub API credential available' }
    }

    const now = this.now()
    const effective = await this.effectiveConfig(config)
    try {
      const issue = await this.client.getIssue(effective.owner, effective.repository, metadata.issueNumber)
      let updated = reconcileIssueWithTask(task, issue, now, effective)
      if (task.status === 'done') updated = { ...updated, status: 'done' }
      if (this.metadataOf(updated)?.pullRequest !== undefined) {
        updated = await this.checkPullRequestStatus(updated, effective)
      }
      this.applyRecord(updated, task)
      await this.maybeRunCiFollowUp(task.id)
      return { ok: true, task: this.host.tasks.get(taskId) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.writePayload(task.id, { lastSyncError: message })
      return { ok: false, error: message }
    }
  }

  private writeTarget(taskId: string): { gh: GitHubTaskMetadata; config: ResolvedGitHubRepoConfig } {
    const task = this.host.tasks.get(taskId)
    const gh = this.metadataOf(task)
    if (task === undefined || gh === undefined) {
      throw new Error('task is not linked to a GitHub issue')
    }
    const config = this.findRepoConfig(gh.owner, gh.repository)
    if (config === undefined) {
      throw new Error(`repository ${gh.owner}/${gh.repository} is not configured`)
    }
    if (!this.client.hasCredential()) {
      throw new Error('no GitHub API credential available')
    }
    return { gh, config }
  }

    /** Refuse an oversized comment instead of truncating text the agent did not write. */
  async postComment(taskId: string, body: string): Promise<{ id: number; url: string }> {
    const text = body.trim()
    if (text === '') throw new Error('a comment needs a non-empty body')
    if (text.length > GITHUB_COMMENT_MAX_CHARS) {
      throw new Error(`the comment body is ${text.length} characters; the limit is ${GITHUB_COMMENT_MAX_CHARS}`)
    }
    const { gh, config } = this.writeTarget(taskId)
    const comment = await this.client.createComment(config.owner, config.repository, gh.issueNumber, text)
    this.writePayload(taskId, { lastSyncedAt: this.now(), lastSyncError: undefined })
    return { id: comment.id, url: comment.html_url }
  }

    /** Close only after the linked pull request is merged; a successful local run is not reviewed work. */
  async closeIssue(taskId: string): Promise<{ issueNumber: number; state: 'closed' }> {
    const { gh, config } = this.writeTarget(taskId)
    if (gh.remoteState === 'closed') return { issueNumber: gh.issueNumber, state: 'closed' }
    const pullRequest = gh.pullRequest
    if (pullRequest === undefined) {
      throw new Error(`issue #${gh.issueNumber} has no linked pull request, so there is no merged work to close it with`)
    }
    // Trust the live remote pull-request state over a stale cached flag.
    const live = await this.client.getPullRequest(config.owner, config.repository, pullRequest.number)
    if (live.merged !== true) {
      throw new Error(`pull request #${pullRequest.number} is not merged yet, so the issue stays open`)
    }
    await this.client.updateIssue(config.owner, config.repository, gh.issueNumber, { state: 'closed' })
    this.writePayload(taskId, {
      remoteState: 'closed',
      lastSyncedAt: this.now(),
      lastSyncError: undefined,
    })
    return { issueNumber: gh.issueNumber, state: 'closed' }
  }

    /** Label write-back reports failures instead of throwing into board events. */
  async writeBackTaskStatus(taskId: string, targetStatus: TaskStatus): Promise<void> {
    const task = this.host.tasks.get(taskId)
    const gh = this.metadataOf(task)
    if (task === undefined || gh === undefined) return
    const config = this.findRepoConfig(gh.owner, gh.repository)
    if (config === undefined || !this.client.hasCredential()) return

    const now = this.now()
    const prActive = gh.pullRequest !== undefined && gh.pullRequest.state === 'open'
    const { labelsToAdd, labelsToRemove } = computeLabelWriteBack(gh.remoteLabels, targetStatus, prActive, config)

    if (labelsToAdd.length === 0 && labelsToRemove.length === 0) return

    try {
      if (labelsToAdd.length > 0) {
        await this.client.addIssueLabels(config.owner, config.repository, gh.issueNumber, labelsToAdd)
      }
      for (const remove of labelsToRemove) {
        await this.client.removeIssueLabel(config.owner, config.repository, gh.issueNumber, remove)
      }
      const nextLabels = [
        ...gh.remoteLabels.filter((l: string) => !labelsToRemove.includes(l)),
        ...labelsToAdd.filter((l: string) => !gh.remoteLabels.includes(l)),
      ]
      this.writePayload(task.id, {
        remoteLabels: nextLabels,
        lastSyncedAt: now,
        lastSyncError: undefined,
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.writePayload(task.id, { lastSyncError: msg })
    }
  }

  async handleExecutionSettled(taskId: string, execution: ExecutionRecord): Promise<void> {
    const task = this.host.tasks.get(taskId)
    const gh = this.metadataOf(task)
    if (task === undefined || gh === undefined) return
    if (gh.remoteClose?.state === 'deferred' && gh.remoteClose.executionId === execution.id) {
      const settledColumn: TaskStatus = task.status === 'running' && execution.result === 'succeeded' ? 'done' : task.status
      this.writePayload(taskId, {
        remoteClose: { state: 'settled', executionId: execution.id, settledStatus: settledColumn },
      })
    }
    const config = this.findRepoConfig(gh.owner, gh.repository)
    if (config === undefined) return

    await this.writeBackTaskStatus(taskId, task.status)

    if (execution.result === 'succeeded' && config.prCreationEnabled && gh.pullRequest === undefined) {
      const candidates = [
        `issue-${String(gh.issueNumber)}`,
        `dsh/issue-${String(gh.issueNumber)}`,
        `task-${task.id.slice(0, 8)}`,
      ]
      let matchedBranch: string | undefined
      for (const candidate of candidates) {
        try {
          const branch = await this.client.getBranch(config.owner, config.repository, candidate)
          if (branch !== null) {
            matchedBranch = candidate
            break
          }
        } catch {
          // ignore probe error
        }
      }

      if (matchedBranch !== undefined) {
        try {
          await this.createPullRequest(taskId, { headBranch: matchedBranch })
        } catch (error) {
                    // Pull-request creation failure must not fail the settled task execution.
          const message = error instanceof Error ? error.message : String(error)
          this.writePayload(taskId, {
            lastSyncError: `Auto PR creation failed: ${message}`,
          })
        }
      } else {
        this.writePayload(taskId, {
          lastSyncError: `Auto PR creation skipped: remote branch not found (tried: ${candidates.join(', ')})`,
        })
      }
    }
  }

  async createPullRequest(
    taskId: string,
    input: { headBranch: string; baseBranch?: string; title?: string; body?: string; draft?: boolean },
  ): Promise<GitHubPullRequestMetadata> {
    const task = this.host.tasks.get(taskId)
    const gh = this.metadataOf(task)
    if (task === undefined || gh === undefined) {
      throw new Error('task is not linked to a GitHub issue')
    }
    const config = this.findRepoConfig(gh.owner, gh.repository)
    if (config === undefined) {
      throw new Error(`repository ${gh.owner}/${gh.repository} is not configured`)
    }
    if (!this.client.hasCredential()) {
      throw new Error('no GitHub API credential available')
    }

    const headBranch = input.headBranch.trim()
    if (headBranch === '') throw new Error('headBranch is required')
    const baseBranch = (input.baseBranch ?? config.baseBranch).trim()

    const branch = await this.client.getBranch(config.owner, config.repository, headBranch)
    if (branch === null) {
      throw new Error(`branch "${headBranch}" does not exist on remote`)
    }

    const title = (input.title ?? task.title).trim()
    const fixesClause = `Fixes #${String(gh.issueNumber)}`
    const body = input.body !== undefined
      ? input.body
      : `${fixesClause}\n\n${task.description}`.trim()

    const draft = input.draft ?? (config.draftPrPolicy === 'draft')

    const prPayload = await this.client.createPullRequest(config.owner, config.repository, {
      title,
      head: headBranch,
      base: baseBranch,
      body,
      draft,
    })

    const now = this.now()
        // Tool results must be lossless JSON, so omit absent optional members.
    const mergedAt = prPayload.merged_at === undefined || prPayload.merged_at === null
      ? undefined
      : Date.parse(prPayload.merged_at)
    const pullRequest: GitHubPullRequestMetadata = {
      number: prPayload.number,
      url: prPayload.html_url,
      state: prPayload.state === 'closed' ? (prPayload.merged ? 'merged' : 'closed') : 'open',
      ...(prPayload.draft === true ? { draft: true } : {}),
      headBranch,
      baseBranch,
      ...(mergedAt === undefined || Number.isNaN(mergedAt) ? {} : { mergedAt }),
    }

    try {
      await this.client.addIssueLabels(config.owner, config.repository, gh.issueNumber, [config.prPhaseLabel])
    } catch {
      // non-fatal
    }

    const nextLabels = gh.remoteLabels.includes(config.prPhaseLabel)
      ? gh.remoteLabels
      : [...gh.remoteLabels, config.prPhaseLabel]

    this.writePayload(task.id, {
      pullRequest,
      remoteLabels: nextLabels,
      lastSyncedAt: now,
      lastSyncError: undefined,
    })

    await this.refreshPullRequestChecks(task.id, config)
    return pullRequest
  }

  async linkPullRequest(taskId: string, pullRequestNumber: number): Promise<GitHubPullRequestMetadata> {
    const task = this.host.tasks.get(taskId)
    const gh = this.metadataOf(task)
    if (task === undefined || gh === undefined) {
      throw new Error('task is not linked to a GitHub issue')
    }
    const config = this.findRepoConfig(gh.owner, gh.repository)
    if (config === undefined) {
      throw new Error(`repository ${gh.owner}/${gh.repository} is not configured`)
    }
    if (!this.client.hasCredential()) {
      throw new Error('no GitHub API credential available')
    }

    const prPayload = await this.client.getPullRequest(config.owner, config.repository, pullRequestNumber)
    const now = this.now()

    const mergedAt = prPayload.merged_at === undefined || prPayload.merged_at === null
      ? undefined
      : Date.parse(prPayload.merged_at)
    const pullRequest: GitHubPullRequestMetadata = {
      number: prPayload.number,
      url: prPayload.html_url,
      state: prPayload.state === 'closed' ? (prPayload.merged ? 'merged' : 'closed') : 'open',
      ...(prPayload.draft === true ? { draft: true } : {}),
      ...(prPayload.head === undefined ? {} : { headBranch: prPayload.head.ref }),
      ...(prPayload.base === undefined ? {} : { baseBranch: prPayload.base.ref }),
      ...(mergedAt === undefined || Number.isNaN(mergedAt) ? {} : { mergedAt }),
    }

    try {
      await this.client.addIssueLabels(config.owner, config.repository, gh.issueNumber, [config.prPhaseLabel])
    } catch {
      // non-fatal
    }

    const nextLabels = gh.remoteLabels.includes(config.prPhaseLabel)
      ? gh.remoteLabels
      : [...gh.remoteLabels, config.prPhaseLabel]

    this.writePayload(task.id, {
      pullRequest,
      remoteLabels: nextLabels,
      lastSyncedAt: now,
      lastSyncError: undefined,
    })

    await this.refreshPullRequestChecks(task.id, config)
    return pullRequest
  }

  private async checkPullRequestStatus(
    task: TaskRecord,
    config: ResolvedGitHubRepoConfig,
  ): Promise<TaskRecord> {
    const gh = this.metadataOf(task)
    if (gh?.pullRequest === undefined) return task
    const currentPr = gh.pullRequest
    if (currentPr.state === 'merged') return task

    try {
      const pr = await this.client.getPullRequest(config.owner, config.repository, currentPr.number)
      const now = this.now()
      const isMerged = pr.merged === true
      const isClosed = pr.state === 'closed'

      if (isMerged) {
        const mergedAt = pr.merged_at ? Date.parse(pr.merged_at) : now
        const updatedPr: GitHubPullRequestMetadata = {
          ...currentPr,
          state: 'merged',
          mergedAt: Number.isFinite(mergedAt) ? mergedAt : now,
          phase: 'settled',
          checks: currentPr.checks ?? null,
        }

        const labelsToRemove = new Set([config.prPhaseLabel])
        const labelsToAdd = [config.stateLabels.done]
        try {
          await this.client.removeIssueLabel(config.owner, config.repository, gh.issueNumber, config.prPhaseLabel)
          await this.client.addIssueLabels(config.owner, config.repository, gh.issueNumber, labelsToAdd)
        } catch {
          // non-fatal
        }

        let nextRemoteState = gh.remoteState
        if (config.closeIssueOnMerge && gh.remoteState !== 'closed') {
          try {
            await this.client.updateIssue(config.owner, config.repository, gh.issueNumber, { state: 'closed' })
            nextRemoteState = 'closed'
          } catch {
            // non-fatal
          }
        }

        const nextLabels = [
          ...gh.remoteLabels.filter((l: string) => !labelsToRemove.has(l)),
          ...labelsToAdd.filter((l: string) => !gh.remoteLabels.includes(l)),
        ]

        return {
          ...task,
          integrations: {
            ...task.integrations,
            github: {
              ...gh,
              remoteState: nextRemoteState,
              remoteLabels: nextLabels,
              pullRequest: updatedPr,
              needsYou: undefined,
              ciFollowUp: undefined,
              lastSyncedAt: now,
              lastSyncError: undefined,
            },
          },
        }
      } else if (isClosed) {
                // A pull request closed without merge must not close its issue.
        const updatedPr: GitHubPullRequestMetadata = { ...currentPr, state: 'closed', phase: 'settled' }
        try {
          await this.client.removeIssueLabel(config.owner, config.repository, gh.issueNumber, config.prPhaseLabel)
        } catch {
          // non-fatal
        }
        const nextLabels = gh.remoteLabels.filter((l: string) => l !== config.prPhaseLabel)
        return {
          ...task,
          integrations: {
            ...task.integrations,
            github: {
              ...gh,
              remoteLabels: nextLabels,
              pullRequest: updatedPr,
              needsYou: undefined,
              ciFollowUp: undefined,
              lastSyncedAt: now,
              lastSyncError: undefined,
            },
          },
        }
      }
      return await this.applyOpenPrCi(task, gh, currentPr, pr, now)
    } catch {
      // non-fatal on PR check
    }

    return task
  }

  private async applyOpenPrCi(
    task: TaskRecord,
    gh: GitHubTaskMetadata,
    currentPr: GitHubPullRequestMetadata,
    pr: Awaited<ReturnType<GitHubApiClient['getPullRequest']>>,
    now: number,
  ): Promise<TaskRecord> {
    const headSha = typeof pr.head.sha === 'string' && pr.head.sha !== ''
      ? pr.head.sha
      : (currentPr.headSha ?? '')
    const ref = headSha !== '' ? headSha : pr.head.ref
    const [runs, combined] = await Promise.all([
      this.client.listCheckRuns(gh.owner, gh.repository, ref),
      this.client.getCombinedStatus(gh.owner, gh.repository, ref),
    ])
    const summary = summarizeChecks({ runs, statusState: combined.state })
    const projection = resolvePullRequestCiProjection({
      state: 'open',
      ...(pr.draft === undefined && currentPr.draft === undefined ? {} : { draft: pr.draft ?? currentPr.draft }),
      autoMerge: pr.auto_merge !== undefined && pr.auto_merge !== null,
      checks: summary.checks,
      ...(headSha === '' ? {} : { headSha }),
      ...(currentPr.phase === undefined ? {} : { previousPhase: currentPr.phase }),
      ...(gh.needsYou === undefined ? {} : { previousNeedsYou: gh.needsYou }),
      ...(gh.ciFollowUp === undefined ? {} : { previousFollowUp: gh.ciFollowUp }),
    })
    const failedLabels = summary.failed.map(item => `${item.name} (${item.conclusion})`)
    const updatedPr: GitHubPullRequestMetadata = {
      ...currentPr,
      state: 'open',
      checks: summary.checks,
      checksCompleted: summary.allCompleted,
      ...(pr.draft === undefined ? {} : { draft: pr.draft }),
      ...(headSha === '' ? {} : { headSha }),
      ...(failedLabels.length === 0 ? {} : { failedChecks: failedLabels }),
      ...(projection.phase === undefined ? {} : { phase: projection.phase }),
    }
    return {
      ...task,
      integrations: {
        ...task.integrations,
        github: {
          ...gh,
          pullRequest: updatedPr,
          needsYou: projection.needsYou,
          ciFollowUp: projection.ciFollowUp,
          lastSyncedAt: now,
          lastSyncError: undefined,
        },
      },
    }
  }

  private async maybeRunCiFollowUp(taskId: string): Promise<void> {
    const task = this.host.tasks.get(taskId)
    const gh = this.metadataOf(task)
    const pr = gh?.pullRequest
    if (task === undefined || gh === undefined || pr === undefined || pr.state !== 'open') return
    const deliver = this.host.sessions?.followUp
    const plan = planCiFollowUp({
      ...(pr.phase === undefined ? {} : { phase: pr.phase }),
      checks: pr.checks ?? null,
      allCompleted: pr.checksCompleted === true,
      ...(pr.headSha === undefined ? {} : { headSha: pr.headSha }),
      ...(gh.ciFollowUp === undefined ? {} : { followUp: gh.ciFollowUp }),
      deliveryAvailable: typeof deliver === 'function',
    })
    if (plan.kind === 'none') return
    if (plan.kind === 'update') {
      this.writePayload(taskId, { ciFollowUp: plan.followUp })
      return
    }
    if (this.ciInFlight.has(taskId) || deliver === undefined) return
    this.ciInFlight.add(taskId)
    const text = buildCiFailureFollowUpMessage({
      prNumber: pr.number,
      prUrl: pr.url,
      ...(pr.headBranch === undefined ? {} : { headBranch: pr.headBranch }),
      headSha: pr.headSha ?? '',
      failedChecks: pr.failedChecks ?? [],
      attempt: plan.attempt,
    })
    try {
      await deliver.call(this.host.sessions, taskId, text)
      this.writePayload(taskId, { ciFollowUp: { ...plan.followUp, lastAttemptAt: this.now() } })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.writePayload(taskId, {
        ciFollowUp: {
          ...(gh.ciFollowUp ?? { attempts: 0 }),
          lastError: message,
        },
      })
    } finally {
      this.ciInFlight.delete(taskId)
    }
  }

  private async refreshPullRequestChecks(taskId: string, config: ResolvedGitHubRepoConfig): Promise<void> {
    try {
      const current = this.host.tasks.get(taskId)
      if (current === undefined || this.metadataOf(current)?.pullRequest === undefined) return
      const updated = await this.checkPullRequestStatus(current, config)
      this.applyRecord(updated, current)
      await this.maybeRunCiFollowUp(taskId)
    } catch {
      // CI follow-up is best-effort and never breaks linking or synchronization.
    }
  }

  dismissNeedsYou(taskId: string): void {
    const task = this.host.tasks.get(taskId)
    const gh = this.metadataOf(task)
    if (task === undefined || gh === undefined) return
    const headSha = gh.pullRequest?.headSha
    const currentFollow = gh.ciFollowUp ?? { attempts: 0 }
    this.writePayload(taskId, {
      needsYou: undefined,
      ciFollowUp: {
        ...currentFollow,
        ...(headSha === undefined ? {} : { dismissedHeadSha: headSha }),
      },
    })
  }

  listTasks(filter: { owner?: string; repository?: string; state?: 'open' | 'closed' | 'all'; hasPr?: boolean } = {}): TaskRecord[] {
    return (this.host.tasks.list() as TaskRecord[]).filter((task: TaskRecord) => {
      const gh = this.metadataOf(task)
      if (gh === undefined) return false
      if (filter.owner !== undefined && gh.owner.toLowerCase() !== filter.owner.toLowerCase()) return false
      if (filter.repository !== undefined && gh.repository.toLowerCase() !== filter.repository.toLowerCase()) return false
      if (filter.state !== undefined && filter.state !== 'all') {
        if (gh.remoteState !== filter.state) return false
      }
      if (filter.hasPr !== undefined) {
        const has = gh.pullRequest !== undefined
        if (filter.hasPr !== has) return false
      }
      return true
    })
  }

  snapshotSummary(): {
    enabled: boolean
    repositories: Array<{
      owner: string
      repository: string
      inclusionLabel: string
      prCreationEnabled: boolean
      hasCredential: boolean
    }>
    hasCredential: boolean
        /** Publish sync health with configuration so a stalled poll is visible on the board. */
    health: {
      running: boolean
      inFlight: boolean
      lastSyncAt?: number
      lastErrors: string[]
      consecutiveEmptySyncs: number
      staleSince?: number
      staleAfterMs?: number
    }
  } {
    const hasCred = this.client.hasCredential()
    return {
      enabled: this.repositories.length > 0,
      hasCredential: hasCred,
      repositories: this.repositories.map(r => ({
        owner: r.owner,
        repository: r.repository,
        inclusionLabel: r.inclusionLabel,
        prCreationEnabled: r.prCreationEnabled,
        hasCredential: hasCred,
      })),
      health: this.syncHealth(),
    }
  }
}
