import {
  TASK_BOARD_API_VERSION,
  type TaskBoardExtension,
  type TaskBoardExtensionActionRequest,
  type TaskBoardExtensionHost,
} from '../core/contract.ts'
import type { HostTimerFace } from '../core/timers.ts'
import type { WorkspaceRegistryFace } from './service.ts'
import { GITHUB_EXTENSION_ID, readTaskGitHubMetadata, type GitHubRepoConfig } from '../core/types.ts'
import type { IssueAnalyzer } from './analysis.ts'
import { GitHubApiClient, proxyClientOptions } from './client.ts'
import { GitHubSyncService } from './service.ts'
import type { ProxyConfiguration } from './proxy.ts'
import { buildGitHubTools, buildSetupTools } from './tools.ts'
import type { GitHubSetup } from './setup.ts'

export { GITHUB_EXTENSION_ID }

export interface GitHubExtensionOptions {
  repositories?: GitHubRepoConfig[]
  client?: GitHubApiClient
  token?: string
    /** A credential reference is a name, never a token value. */
  tokenEnv?: string
  timers?: HostTimerFace
  now?: () => number
  workspaceRegistry?: () => WorkspaceRegistryFace | undefined
    /** The service arrives after construction, so expose it through this live handle. */
  onService?: (service: GitHubSyncService | undefined) => void
    /** Resolve the live token per pass; `token` is only the no-credential-seam fallback. */
  credential?: () => Promise<string | undefined>
  enabled?: () => boolean
  setup?: GitHubSetup
  analyzer?: IssueAnalyzer
  defaultModel?: () => Promise<string | undefined>
  stateFile?: string
    /** Proxy settings belong to the mount key because the client fixes its transport when built. */
  proxy?: () => ProxyConfiguration
  fiberSignal?: AbortSignal
  runTask?: <T>(callback: () => Promise<T>) => Promise<T | undefined>
}

function requireTaskId(request: TaskBoardExtensionActionRequest): string {
  if (request.taskId === undefined || request.taskId === '') {
    throw new Error(`github action "${request.action}" requires a taskId`)
  }
  return request.taskId
}

function stringField(request: TaskBoardExtensionActionRequest, key: string): string | undefined {
  const value = request.payload?.[key]
  return typeof value === 'string' ? value : undefined
}

function numberField(request: TaskBoardExtensionActionRequest, key: string): number | undefined {
  const value = request.payload?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function createGitHubExtension(options: GitHubExtensionOptions = {}): TaskBoardExtension {
  let service: GitHubSyncService | undefined
  const disposers: Array<() => void> = []

  const settings = (host: TaskBoardExtensionHost): GitHubSyncService => {
    service ??= new GitHubSyncService({
      onPass: () => {
        if (service === undefined) return
        try { host.publish(service.snapshotSummary()) } catch { /* best-effort */ }
      },
      host,
      client: options.client ?? new GitHubApiClient({
        token: options.token,
        tokenEnv: options.tokenEnv,
        ...proxyClientOptions(options.proxy?.()),
      }),
      repositories: options.repositories,
      timers: options.timers,
      now: options.now,
      credential: options.credential,
      workspaceRegistry: options.workspaceRegistry,
      analyzer: options.analyzer,
      defaultModel: options.defaultModel,
      stateFile: options.stateFile,
      fiberSignal: options.fiberSignal,
      runTask: options.runTask,
    })
    return service
  }

  return {
    id: GITHUB_EXTENSION_ID,
    apiVersion: TASK_BOARD_API_VERSION,
    enabled: () => options.enabled?.() ?? true,
    start(host) {
      const sync = settings(host)
      options.onService?.(sync)
      disposers.push(host.events.onExecutionSettled(event => {
        const task = host.tasks.get(event.taskId)
        const execution = task?.executions.find(entry => entry.id === event.executionId)
        if (execution === undefined) return
        void sync.handleExecutionSettled(event.taskId, execution).catch(() => {})
      }))
      disposers.push(host.events.onStatusChanged(event => {
        void sync.writeBackTaskStatus(event.taskId, event.status).catch(() => {})
      }))
            // Remove deleted cards from the provider-owned identity index.
      disposers.push(host.events.onTaskDeleted(event => {
        try {
          sync.handleTaskDeleted(event.taskId)
        } catch {
          // A provider-side bookkeeping failure must not disturb the board.
        }
      }))
      for (const tool of [...buildGitHubTools(sync), ...buildSetupTools(options.setup)]) {
        try {
          disposers.push(host.registerTool(tool))
        } catch {
          // A missing tool registry costs the tool surface only.
        }
      }
      try {
        host.publish(sync.snapshotSummary())
      } catch {
        // A refused summary only costs the settings card its status line.
      }
      sync.start()
    },
    describeTask(task) {
      const gh = readTaskGitHubMetadata(task)
      if (gh === undefined) return undefined
      const out: Record<string, unknown> = {}
      if (gh.needsYou === true) out.needsYou = true
      if (gh.pullRequest?.phase !== undefined) out.phase = gh.pullRequest.phase
      if (gh.pullRequest?.checks !== undefined && gh.pullRequest.checks !== null) out.checks = gh.pullRequest.checks
      return Object.keys(out).length === 0 ? undefined : out
    },
    stop() {
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* best-effort */ }
      }
      options.onService?.(undefined)
      service?.dispose()
      service = undefined
    },
    async handleAction(request: TaskBoardExtensionActionRequest) {
      if (service === undefined) throw new Error('GitHub extension is not running')
      switch (request.action) {
        case 'refresh': {
          const taskId = request.taskId
          if (taskId !== undefined && taskId !== '') {
            const result = await service.syncTask(taskId)
            if (!result.ok) throw new Error(result.error ?? 'sync failed')
            return { ok: true, synced: 1 }
          }
          const owner = stringField(request, 'owner')
          const repository = stringField(request, 'repository')
          const result = owner !== undefined && repository !== undefined
            ? await service.syncRepository(owner, repository)
            : await service.syncAll()
          if (result.errors.length > 0) throw new Error(result.errors.join('; '))
          return { ok: true, synced: result.synced }
        }
        case 'create-pr': {
          const taskId = requireTaskId(request)
          const headBranch = stringField(request, 'headBranch')
          if (headBranch === undefined || headBranch.trim() === '') throw new Error('headBranch is required')
          const baseBranch = stringField(request, 'baseBranch')
          const title = stringField(request, 'title')
          const body = stringField(request, 'body')
          const pullRequest = await service.createPullRequest(taskId, {
            headBranch,
            ...(baseBranch === undefined ? {} : { baseBranch }),
            ...(title === undefined ? {} : { title }),
            ...(body === undefined ? {} : { body }),
            ...(request.payload?.draft === undefined ? {} : { draft: request.payload.draft === true }),
          })
          return { ok: true, pullRequest }
        }
        case 'link-pr': {
          const taskId = requireTaskId(request)
          const pullRequestNumber = numberField(request, 'pullRequestNumber')
          if (pullRequestNumber === undefined || !Number.isInteger(pullRequestNumber) || pullRequestNumber <= 0) {
            throw new Error('pullRequestNumber must be a positive integer')
          }
          const pullRequest = await service.linkPullRequest(taskId, pullRequestNumber)
          return { ok: true, pullRequest }
        }
        case 'dismiss-needs-you': {
          service.dismissNeedsYou(requireTaskId(request))
          return { ok: true }
        }
        case 'analyze': {
                    // Validate synchronously, then run the model call in the background because it outlives the action channel.
          const taskId = requireTaskId(request)
          const model = stringField(request, 'model')
          void service.beginAnalysis(taskId, {
            ...(model === undefined || model.trim() === '' ? {} : { model: model.trim() }),
            overwrite: request.payload?.overwrite === true,
          })
          return { ok: true, started: true }
        }
        case 'clear-analysis': {
          service.clearAnalysis(requireTaskId(request), request.payload?.overwrite === true)
          return { ok: true }
        }
        // Compatibility action name; moves the card to todo.
        case 'move-backlog': {
          service.moveToBacklog(requireTaskId(request))
          return { ok: true }
        }
        default:
          throw new Error(`unknown GitHub action "${request.action}"`)
      }
    },
  }
}
