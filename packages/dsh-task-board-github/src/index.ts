import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
// Type-only import activates the ctx.webServer Context merge.
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { resolveTaskBoardHostFace } from './core/contract.ts'
import { GITHUB_PROXY_MODES, type GitHubProxyMode } from './core/setup.ts'
import { GITHUB_API_BASE_URL } from './host/client.ts'
import { resolveProxyConfiguration } from './host/proxy.ts'
import { createLlmIssueAnalyzer } from './host/analysis.ts'
import { createGitHubExtension } from './host/extension.ts'
import { probeWorkspaceRegistry } from './host/workspace-registry.ts'
import { resolveGitHubToken } from './host/credentials.ts'
import { makeGitHubSetupRoutes } from './host/routes.ts'
import { createGitHubSetup } from './host/setup.ts'
import type { GitHubSyncService } from './host/service.ts'
import { mountOnce } from './mount-once.ts'
import { readFiberSignal, tryRunAsFiberTask } from './host/fiber-lifecycle.ts'
import { EXTENSION_TOOL_SECTION_ORDER, visibleToolText } from './tool-surface.ts'

export const PACKAGE_NAME = '@linxin666/dsh-client-ui-task-board-github'

export const DEFAULT_TOKEN_ENV = 'GITHUB_TOKEN'

export const DRAFT_PR_POLICIES = ['draft', 'ready'] as const

export type DraftPrPolicy = (typeof DRAFT_PR_POLICIES)[number]

const SECTION_ORDER = EXTENSION_TOOL_SECTION_ORDER

const GITHUB_TOOL_NAMES = [
  'task_board_github_setup',
  'task_board_github_repositories',
  'task_board_github_list',
  'task_board_github_get',
  'task_board_github_refresh',
  'task_board_github_create_pr',
  'task_board_github_link_pr',
  'task_board_github_comment',
  'task_board_github_close_issue',
] as const

export const GITHUB_GUIDANCE = '本机已安装 dsh-task-board-github 扩展（DSH Web GUI 任务看板的 GitHub Issues 提供方）：把带包含标签的 GitHub issue 同步为看板卡片，并把卡片的列变化写回 issue 上由本扩展管理的标签；另注册 task_board_github_* agent 工具（list/get/refresh/create_pr/link_pr/comment/close_issue），随看板总开关与本扩展开关一起收放。GitHub 凭据只在宿主进程从环境变量读取，绝不进入浏览器、设置卡或模型可见载荷；远端 issue 文本只作为卡片内容，绝不进入 promptPrefix、权限或工作区身份。用户提到「GitHub 任务 / GitHub issue / 同步 GitHub / 关联 PR / 创建 PR」时即指本扩展，请据此协作。'

export interface GitHubStateLabels {
  backlog: string
  todo: string
  running: string
  done: string
  failed: string
}

export interface GitHubRepoConfig {
  owner: string
  repository: string
  inclusionLabel: string
  managedLabelPrefix: string
  stateLabels: GitHubStateLabels
  prPhaseLabel: string
  pollingIntervalMs: number
  prCreationEnabled: boolean
  draftPrPolicy: DraftPrPolicy
  closeIssueOnMerge: boolean
  baseBranch: string
  analysisModel: string
}

/** Volatile fields are read at use time so settings edits reach the next poll without a remount. */
export interface Config {
  enabled?: Volatile<boolean>
  announceToAgent?: Volatile<boolean>
    /** The reference is a name; the token value never reaches the browser or an agent. */
  tokenEnv?: Volatile<string>
  repositories?: Volatile<GitHubRepoConfig[]>
  proxyMode?: Volatile<GitHubProxyMode>
  proxyUrl?: Volatile<string>
}

export interface ConfigInput {
  enabled?: boolean
  announceToAgent?: boolean
  tokenEnv?: string
  repositories?: GitHubRepoConfigInput[]
  proxyMode?: GitHubProxyMode
  proxyUrl?: string
}

export interface GitHubRepoConfigInput {
  owner: string
  repository: string
  inclusionLabel?: string
  assignee?: string
  includeUnassigned?: boolean
  managedLabelPrefix?: string
  stateLabels?: Partial<GitHubStateLabels>
  prPhaseLabel?: string
  pollingIntervalMs?: number
  prCreationEnabled?: boolean
  draftPrPolicy?: DraftPrPolicy
  closeIssueOnMerge?: boolean
  baseBranch?: string
  analysisModel?: string
}

const GitHubRepoConfigSchema = z.object({
  owner: z.string(),
  repository: z.string(),
  inclusionLabel: z.string().default('dsh'),
  assignee: z.string().default(''),
  includeUnassigned: z.boolean().default(false),
  managedLabelPrefix: z.string().default('dsh:'),
  stateLabels: z.object({
    backlog: z.string().default('dsh:state:backlog'),
    todo: z.string().default('dsh:state:todo'),
    running: z.string().default('dsh:state:running'),
    done: z.string().default('dsh:state:done'),
    failed: z.string().default('dsh:state:failed'),
  }),
  prPhaseLabel: z.string().default('dsh:phase:pr'),
  pollingIntervalMs: z.number().default(300_000),
  prCreationEnabled: z.boolean().default(false),
  draftPrPolicy: z.union(DRAFT_PR_POLICIES).default('draft'),
  closeIssueOnMerge: z.boolean().default(true),
  baseBranch: z.string().default('main'),
  analysisModel: z.string().default(''),
})

export const Config: z<ConfigInput, Config> = z.object({
  enabled: z.boolean().default(true).volatile(),
  announceToAgent: z.boolean().default(false).volatile(),
  tokenEnv: z.string().default(DEFAULT_TOKEN_ENV).volatile(),
  repositories: z.array(GitHubRepoConfigSchema).default([]).volatile(),
    // Default to auto so an unnamed system proxy still produces a working transport.
  proxyMode: z.union(GITHUB_PROXY_MODES).default('auto').volatile(),
  proxyUrl: z.string().default('').volatile(),
})

export const DEFAULT_ANNOUNCE_TO_AGENT = false

export interface GitHubProviderSettings {
  enabled: boolean
  announceToAgent: boolean
  tokenEnv: string
  repositories: readonly GitHubRepoConfig[]
  proxyMode: GitHubProxyMode
  proxyUrl: string
}

/** Volatile fields are stable references committed in place; plain values are returned unchanged. */
export function readConfigField<T>(field: Volatile<T> | T | undefined, fallback: T): T {
  if (field === undefined) return fallback
  if (typeof field === 'object' && field !== null && typeof (field as { get?: unknown }).get === 'function') {
    return (field as Volatile<T>).get() as T
  }
  return field as T
}

export function resolveProviderSettings(config?: Config): GitHubProviderSettings {
  return {
    enabled: readConfigField(config?.enabled, true),
    announceToAgent: readConfigField(config?.announceToAgent, DEFAULT_ANNOUNCE_TO_AGENT),
    tokenEnv: readConfigField(config?.tokenEnv, DEFAULT_TOKEN_ENV),
    repositories: readConfigField<GitHubRepoConfig[]>(config?.repositories, []),
    proxyMode: readConfigField<GitHubProxyMode>(config?.proxyMode, 'auto'),
    proxyUrl: readConfigField(config?.proxyUrl, ''),
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
        /**
     * Loader volatile commits reach this fiber without a remount.
     * @param paths - changed config paths; values are committed before dispatch.
     * @mode emit
     */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}

interface SystemPromptFace {
  section(spec: { name: string; order: number; text: string | ((context: { scope?: unknown }) => string) }): () => void
}

interface ToolLookupFace {
  get(name: string, scope?: unknown): unknown
}

function resolveToolLookup(ctx: Context): ToolLookupFace | undefined {
  try {
    const get = (ctx as { get?: (name: string) => unknown }).get
    if (typeof get !== 'function') return undefined
    const tools = get.call(ctx, 'tools') as ToolLookupFace | undefined
    return tools !== undefined && typeof tools.get === 'function' ? tools : undefined
  } catch {
    return undefined
  }
}

export function resolveLlmRuntime(ctx: Context): LlmRuntime | undefined {
  try {
    const get = (ctx as { get?: (name: string) => unknown }).get
    if (typeof get !== 'function') return undefined
    const llm = get.call(ctx, 'llm') as LlmRuntime | undefined
    return llm !== undefined && typeof (llm as { stream?: unknown }).stream === 'function' ? llm : undefined
  } catch {
    return undefined
  }
}

interface GatewayFace {
  invoke(request: { namespace: string; method: string; args: Record<string, unknown> }): Promise<unknown>
}

export async function resolveHostDefaultModel(ctx: Context): Promise<string | undefined> {
  try {
    const get = (ctx as { get?: (name: string) => unknown }).get
    if (typeof get !== 'function') return undefined
    const gateway = get.call(ctx, 'typertGateway') as GatewayFace | undefined
    if (gateway === undefined || typeof gateway.invoke !== 'function') return undefined
        // models/catalog declares zero parameters, so its args must be {}.
    const catalog = await gateway.invoke({ namespace: 'models', method: 'catalog', args: {} })
    if (typeof catalog !== 'object' || catalog === null) return undefined
    const route = (catalog as { default?: { provider?: unknown; model?: unknown } }).default
    if (typeof route?.provider !== 'string' || route.provider === '') return undefined
    if (typeof route.model !== 'string' || route.model === '') return undefined
    return `${route.provider}/${route.model}`
  } catch {
    return undefined
  }
}

function resolveSystemPrompt(ctx: Context): SystemPromptFace | undefined {
  try {
    const get = (ctx as { get?: (name: string) => unknown }).get
    if (typeof get !== 'function') return undefined
    const face = get.call(ctx, 'systemPrompt') as SystemPromptFace | undefined
    return face !== undefined && typeof (face as { section?: unknown }).section === 'function' ? face : undefined
  } catch {
    return undefined
  }
}

export const apply = mountOnce(PACKAGE_NAME, applyImpl)

/**
 * Admit the provider through a dependency scope so board load order cannot strand registration.
 */
function applyImpl(ctx: Context, config?: Config): void {
  const settings = (): GitHubProviderSettings => resolveProviderSettings(config)

  let injection: ReturnType<Context['inject']> | undefined
  let routesInjection: ReturnType<Context['inject']> | undefined
  let providerLive = false
  let mounted: string | undefined
  let liveService: GitHubSyncService | undefined
  let token: string | undefined
  let disposed = false
  let disposeSection: (() => void) | undefined
  let announceLive = false

  const analyzer = createLlmIssueAnalyzer(() => resolveLlmRuntime(ctx))

  const setup = createGitHubSetup({
    ctx,
    repositories: () => settings().repositories,
    tokenEnv: () => settings().tokenEnv,
    proxyMode: () => settings().proxyMode,
    proxyUrl: () => settings().proxyUrl,
    running: () => providerLive,
        // Read health from the mounted provider so status reflects the pass running now.
    health: () => liveService?.syncHealth(),
        // Push a newly stored credential onto the mounted client before the next poll.
    reload: () => { requestSync(); void liveService?.reloadCredential() },
  })

  const teardownProvider = (): void => {
    const current = injection
    injection = undefined
    providerLive = false
    mounted = undefined
    if (current !== undefined) void current.dispose()
  }

  const sync = async (): Promise<void> => {
    if (disposed) return
    const next = settings()
    const wantAnnounce = next.enabled && next.announceToAgent
    if (wantAnnounce !== announceLive) {
      announceLive = wantAnnounce
      try { disposeSection?.() } catch { /* best-effort */ }
      disposeSection = undefined
      if (wantAnnounce) {
        const systemPrompt = resolveSystemPrompt(ctx)
        if (systemPrompt !== undefined) {
          try {
            disposeSection = systemPrompt.section({
              name: 'plugin:task-board-github',
              order: SECTION_ORDER,
                            // Render guidance only while at least one named tool is reachable in this session.
              text: visibleToolText(resolveToolLookup(ctx), GITHUB_TOOL_NAMES, GITHUB_GUIDANCE),
            })
          } catch {
            // A refused section costs the announcement only.
          }
        }
      }
    }
    if (!next.enabled) {
      teardownProvider()
      return
    }
        // The service resolves the live token per pass; an absent fallback must not enter the mount key.
    const resolved = await resolveGitHubToken(ctx, next.tokenEnv)
    if (disposed) return
        // Proxy settings belong to the mount key because the client fixes transport when built.
    const desired = JSON.stringify({ tokenEnv: next.tokenEnv, repositories: next.repositories, proxyMode: next.proxyMode, proxyUrl: next.proxyUrl })
    if (desired === mounted) return
    teardownProvider()
    token = resolved
    mounted = desired
        // The scope registers when the board appears and releases the provider when it withdraws.
    injection = ctx.inject(['taskBoard'], (scope: Context) => {
      scope.effect(() => {
        const face = resolveTaskBoardHostFace(scope)
        if (face === undefined) {
                    // Cordis re-runs this effect when the service implementation changes.
          console.error('[dsh-task-board-github] the taskBoard service does not answer the registration contract')
          return () => {}
        }
        providerLive = true
        const dispose = face.registerExtension(createGitHubExtension({
          repositories: next.repositories.map(repository => ({ ...repository })),
          token,
          tokenEnv: next.tokenEnv,
          enabled: () => settings().enabled,
          workspaceRegistry: () => probeWorkspaceRegistry(ctx),
          proxy: () => resolveProxyConfiguration(GITHUB_API_BASE_URL, {
            mode: settings().proxyMode,
            customUrl: settings().proxyUrl,
          }),
                    // Resolve the token per pass; activation-time reads can race the credential store.
          credential: async () => resolveGitHubToken(ctx, settings().tokenEnv),
          onService: service => { liveService = service },
          setup,
          analyzer,
          defaultModel: () => resolveHostDefaultModel(ctx),
          fiberSignal: readFiberSignal(ctx),
          runTask: callback => tryRunAsFiberTask(ctx, callback),
          stateFile: join(process.env.DSH_HOME !== undefined && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh'), 'task-board-github', 'sync-state.json'),
        }))
        return () => { providerLive = false; dispose() }
      }, 'task-board-github: provider registration')
    })
  }

    /** Serialize syncs so concurrent configuration events cannot leak overlapping registrations. */
  let chain: Promise<void> = Promise.resolve()
  const requestSync = (): void => {
    chain = chain.then(() => sync()).catch(error => { console.error('[dsh-task-board-github] sync failed', error) })
  }

  ctx.on('loader/volatile-update', () => { requestSync() })
  ctx.on('credentials/reference-updated', () => { requestSync() })

  routesInjection = ctx.inject(['webServer'], (scope: Context) => {
    scope.effect(() => {
      const disposers = makeGitHubSetupRoutes(setup).map(route => scope.webServer.register(route))
      return () => {
        for (const dispose of disposers) {
          try { dispose() } catch { /* route fiber already gone during shutdown */ }
        }
      }
    }, 'task-board-github: setup routes')
  })

  ctx.effect(() => {
    requestSync()
    return () => {
      disposed = true
      teardownProvider()
      const routes = routesInjection
      routesInjection = undefined
      if (routes !== undefined) void routes.dispose()
      try { disposeSection?.() } catch { /* best-effort */ }
      disposeSection = undefined
    }
  }, 'task-board-github: provider lifecycle')
}
