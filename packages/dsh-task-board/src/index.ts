
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-api-gateway'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { TaskBoardHostService, type HostTimerFace } from './host-service.ts'
import { createOwnerPeer } from './host-runner.ts'
import { parseTaskDraft, TaskParseError } from './host-ai.ts'
import { TASK_PERMISSIONS, isTaskPermission, type TaskPermission } from './core/tasks.ts'
import { LEGACY_AGENT_TEAMS_TOOL, DEFAULT_PARENT_DISPATCH_PRESET, DEFAULT_SUBTASK_DEPTH, SUBTASK_DEPTH_MAX, SUBTASK_DEPTH_MIN, resolveParentDispatchPreset } from './core/subtask.ts'
import { DEFAULT_SESSION_POLL_SECONDS, SESSION_POLL_MAX_SECONDS, SESSION_POLL_MIN_SECONDS } from './core/poll-cadence.ts'
import { DEFAULT_RUN_LAUNCH_WIDTH, RUN_LAUNCH_WIDTH_MAX, RUN_LAUNCH_WIDTH_MIN } from './core/launch-width.ts'
import { DEFAULT_SPEND_BUDGET_TOKENS } from './core/spend-budget.ts'
import { DEFAULT_SESSION_PERMISSION } from './core/handover.ts'
import type { CardDefaults } from './core/card-defaults.ts'
import { buildTaskBoardTools, TASK_BOARD_TOOL_NAMES } from './host/agent-tools.ts'
import { PLUGIN_TOOL_SECTION_ORDERS, visibleToolText } from './tool-surface.ts'
import { makeTaskBoardRoutes, type TaskBoardConnectionTrust } from './host-routes.ts'
import type { ModelInfoResolver, TaskBoardAttachmentStore } from './host/attachments.ts'
import { TASK_BOARD_SERVICE_NAME, type TaskBoardExtension } from './core/extension.ts'
import type { TaskBoardAction } from './protocol.ts'
import { mountOnce } from './mount-once.ts'
import { tryRunAsFiberTask } from './fiber-lifecycle.ts'
import { normalizeCatalog, type ModelCatalogView } from './core/model-catalog.ts'

const SECTION_ORDER = PLUGIN_TOOL_SECTION_ORDERS['task-board']

export const DEFAULT_PROXY_TOKEN_ENV = 'DSH_TASK_BOARD_PROXY_TOKEN'

export const inject = ['systemPrompt', 'typertGateway', 'workspaceRegistry', 'webServer', 'agents', 'commands']

export const TASK_BOARD_GUIDANCE = '本机已安装 dsh-task-board 插件（DSH Web GUI 的任务看板）：侧边栏「任务看板」入口；在 dsh-web 插件全家桶仓库（packages/dsh-task-board）统一维护，经聚合包 web-ui-all 一键安装。能力：多列看板管理任务；Host 权威账本；关闭浏览器后仍由 Host 执行和结算；任务可钉住工作区、agent 预设和权限；任务可建子任务（深度上限可配 1..3，默认 1 层，子任务不能再带子任务），执行父任务会并发执行其子任务树，子任务可单独覆盖权限与模型；另注册 task_board_* agent 工具（list/get/create/update/set_parent/run/manage/schedule），任何会话都可直接读写看板、子任务与定时计划，但运行任务会真实执行并消耗额度，高于会话默认权限的绑定仍必须由用户在 GUI 人工确认（工具刻意不提供确认能力）；支持 Host 本地时区的 5 段 cron，错过的触发点不补跑；可选且默认关闭的空闲系统睡眠保护允许屏幕熄灭，但不承诺拦截合盖、手动睡眠、休眠、关机或唤醒已睡眠机器。执行消耗 API 额度。用户提到「任务看板 / 看板 / 定时任务」时即指本插件，请据此协作。若你同时用 todo_write 维护会话顶部的可见计划列表，最终回复前必须再次调用 todo_write 收尾：没有剩余工作时不要保留 in_progress，已完成的最后一步要标为 completed。'

export interface Config {
  announceToAgent?: Volatile<boolean>
  enabled?: Volatile<boolean>
  homeSummaryEnabled?: Volatile<boolean>
  preventIdleSleep?: Volatile<boolean>
  /** Deployment-level proxy authorities reload the row so routes re-register with the new access. */
  trustedProxyHosts?: string[]
  proxyTokenEnv?: string
  /** Forwarded loopback traffic is trusted only when explicitly enabled and still requires the browser marker. */
  trustForwardedProxy?: Volatile<boolean>
  sessionDefaultPermission?: TaskPermission
  maxSubtaskDepth?: Volatile<number>
  /** Cadence applies only while the board has work to reconcile; idle boards do not poll. */
  sessionPollSeconds?: Volatile<number>
  /** Parent-card runs with unfinished descendants use this preset; blank falls back to liangshen. */
  parentDispatchPreset?: Volatile<string>
  /** Launch width queues bursts instead of dropping runs and applies to the next admission. */
  runLaunchWidth?: Volatile<number>
  /** Token cap is read per gate; zero disables it and skipped schedules keep their budget. */
  spendBudgetTokens?: Volatile<number>
  cardDefaultMode?: Volatile<string>
  /** Default permission remains subject to the pre-execution confirmation gate. */
  cardDefaultPermission?: Volatile<TaskPermission | ''>
  cardDefaultModel?: Volatile<string>
  cardDefaultReasoningEffort?: Volatile<string>
  /** Optional project directory whose .dsh/boards.json holds the shared card fields only. */
  sharedBoardProjectDir?: string
}

export interface ConfigInput {
  announceToAgent?: boolean
  enabled?: boolean
  homeSummaryEnabled?: boolean
  preventIdleSleep?: boolean
  trustedProxyHosts?: string[]
  proxyTokenEnv?: string
  trustForwardedProxy?: boolean
  sessionDefaultPermission?: TaskPermission
  maxSubtaskDepth?: number
  sessionPollSeconds?: number
  parentDispatchPreset?: string
  runLaunchWidth?: number
  spendBudgetTokens?: number
  cardDefaultMode?: string
  cardDefaultPermission?: TaskPermission | ''
  cardDefaultModel?: string
  cardDefaultReasoningEffort?: string
  sharedBoardProjectDir?: string
}

export const Config: z<ConfigInput, Config> = z.object({
  announceToAgent: z.boolean().default(false).volatile(),
  enabled: z.boolean().default(true).volatile(),
  homeSummaryEnabled: z.boolean().default(false).volatile(),
  preventIdleSleep: z.boolean().default(false).volatile(),
  trustedProxyHosts: z.array(z.string()).default([]),
  proxyTokenEnv: z.string().min(1).default(DEFAULT_PROXY_TOKEN_ENV),
  trustForwardedProxy: z.boolean().default(false).volatile(),
  sessionDefaultPermission: z.union(TASK_PERMISSIONS),
  maxSubtaskDepth: z.number().min(SUBTASK_DEPTH_MIN).max(SUBTASK_DEPTH_MAX).default(DEFAULT_SUBTASK_DEPTH).volatile(),
  sessionPollSeconds: z.number().min(SESSION_POLL_MIN_SECONDS).max(SESSION_POLL_MAX_SECONDS).default(DEFAULT_SESSION_POLL_SECONDS).volatile(),
  parentDispatchPreset: z.string().default(DEFAULT_PARENT_DISPATCH_PRESET).volatile(),
  runLaunchWidth: z.number().min(RUN_LAUNCH_WIDTH_MIN).max(RUN_LAUNCH_WIDTH_MAX).default(DEFAULT_RUN_LAUNCH_WIDTH).volatile(),
  spendBudgetTokens: z.number().min(DEFAULT_SPEND_BUDGET_TOKENS).default(DEFAULT_SPEND_BUDGET_TOKENS).volatile(),
  cardDefaultMode: z.string().default('').volatile(),
  cardDefaultPermission: z.union([...TASK_PERMISSIONS, '']).default('').volatile(),
  cardDefaultModel: z.string().default('').volatile(),
  cardDefaultReasoningEffort: z.string().default('').volatile(),
  sharedBoardProjectDir: z.string().default(''),
})

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Loader event emitted after volatile values are committed into the owning fiber.
     * @mode emit
     */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}

export function readConfigField<T>(field: Volatile<T> | T | undefined, fallback: T): T {
  if (field === undefined) return fallback
  if (typeof field === 'object' && field !== null && typeof (field as { get?: unknown }).get === 'function') {
    return (field as Volatile<T>).get() as T
  }
  return field as T
}

export function resolveProxyAccess(config: Config | undefined, env: NodeJS.ProcessEnv = process.env): {
  trustedProxyHosts: string[]
  proxyToken?: string
  trustForwardedProxy: () => boolean
} {
  const trustForwardedProxy = (): boolean => readConfigField(config?.trustForwardedProxy, DEFAULT_TRUST_FORWARDED_PROXY)
  const trustedProxyHosts = config?.trustedProxyHosts ?? []
  if (trustedProxyHosts.length === 0) return { trustedProxyHosts, trustForwardedProxy }
  const proxyTokenEnv = config?.proxyTokenEnv ?? DEFAULT_PROXY_TOKEN_ENV
  if (proxyTokenEnv.trim() === '') throw new Error('task-board: proxyTokenEnv must not be empty')
  const proxyToken = env[proxyTokenEnv]
  if (proxyToken === undefined || proxyToken === '') {
    throw new Error(`task-board: trustedProxyHosts requires a non-empty ${proxyTokenEnv} environment variable`)
  }
  return { trustedProxyHosts, proxyToken, trustForwardedProxy }
}

export const DEFAULT_TRUST_FORWARDED_PROXY = false

export function resolveConnectionTrust(ctx: Context): TaskBoardConnectionTrust | undefined {
  try {
    const connection = ctx.get('connection') as Partial<TaskBoardConnectionTrust> | undefined
    if (connection === undefined || connection === null) return undefined
    return typeof connection.admit === 'function'
      ? connection as TaskBoardConnectionTrust
      : undefined
  } catch {
    return undefined
  }
}

interface AgentToolRegistry {
  register(definition: ToolDefinition): () => void
  get?(name: string, scope?: unknown): unknown
}

function lookupOf(registry: AgentToolRegistry | undefined): { get: (name: string, scope?: unknown) => unknown } | undefined {
  return registry !== undefined && typeof registry.get === 'function' ? { get: registry.get.bind(registry) } : undefined
}

export function resolveToolRegistry(ctx: Context): AgentToolRegistry | undefined {
  try {
    const tools = ctx.get('tools') as AgentToolRegistry | undefined
    return tools !== undefined && typeof tools.register === 'function' ? tools : undefined
  } catch {
    return undefined
  }
}

export function resolveHostTimers(ctx: Context): HostTimerFace | undefined {
  try {
    const get = (ctx as { get(name: string): unknown }).get.bind(ctx)
    const timer = (get('std:timer') ?? get('timer')) as Partial<HostTimerFace> | undefined
    if (timer === undefined) return undefined
    return typeof timer.timeout === 'function' && typeof timer.interval === 'function'
      ? { timeout: timer.timeout.bind(timer), interval: timer.interval.bind(timer) }
      : undefined
  } catch {
    return undefined
  }
}

const DEFAULT_ANNOUNCE = false

interface PermissionPresetsFace {
  catalog(): { defaultPreset?: unknown }
}

export function resolveHostDefaultPermission(ctx: Context): TaskPermission | undefined {
  try {
    const presets = ctx.get('permissionPresets') as PermissionPresetsFace | undefined
    if (presets === undefined || typeof presets.catalog !== 'function') return undefined
    const preset = presets.catalog()?.defaultPreset
    return isTaskPermission(preset) ? preset : undefined
  } catch {
    return undefined
  }
}

export function resolveLlmRuntime(ctx: Context): LlmRuntime | undefined {
  try {
    const llm = ctx.get('llm') as LlmRuntime | undefined
    return llm !== undefined && typeof (llm as { stream?: unknown }).stream === 'function' ? llm : undefined
  } catch {
    return undefined
  }
}

export function resolveAttachmentStore(ctx: Context): TaskBoardAttachmentStore | undefined {
  try {
    const store = ctx.get('attachments') as TaskBoardAttachmentStore | undefined
    return store !== undefined && typeof store.saveImage === 'function' ? store : undefined
  } catch {
    return undefined
  }
}

export function resolveModelInfoReader(ctx: Context): ModelInfoResolver | undefined {
  return async (provider: string, model: string): Promise<{ inputModalities?: readonly string[] } | undefined> => {
    const llm = resolveLlmRuntime(ctx)
    if (llm === undefined) return undefined
    try {
      const info = await llm.resolveModelInfo(provider, model)
      return { ...(info.inputModalities === undefined ? {} : { inputModalities: info.inputModalities }) }
    } catch (error) {
      console.warn('[dsh-task-board] could not resolve the model info of ' + provider + '/' + model + '; the image preflight allows the route', error)
      return undefined
    }
  }
}

interface SessionControllerFace {
  resolveAgent(
    sessionId: Parameters<Context['agents']['get']>[0],
  ): Promise<
    | { readonly agent: Parameters<Context['commands']['execute']>[0] }
    | { readonly error: { readonly message?: string } }
  >
}

export function resolveSessionController(ctx: Context): SessionControllerFace | undefined {
  try {
    const controller = (ctx as { get?: (name: string) => unknown }).get?.('sessionController') as SessionControllerFace | undefined
    return controller !== undefined && typeof controller.resolveAgent === 'function' ? controller : undefined
  } catch {
    return undefined
  }
}

export async function resolveExecutionAgent(
  ctx: Context,
  sessionId: Parameters<Context['agents']['get']>[0],
): Promise<Parameters<Context['commands']['execute']>[0]> {
  const live = ctx.agents.get(sessionId)
  if (live !== undefined) return live
  const controller = resolveSessionController(ctx)
  if (controller !== undefined) {
    const resolved = await controller.resolveAgent(sessionId)
    if ('agent' in resolved && resolved.agent !== undefined) return resolved.agent
    const detail = 'error' in resolved && typeof resolved.error?.message === 'string' && resolved.error.message !== ''
      ? `: ${resolved.error.message}`
      : ''
    throw new Error(`execution session ${sessionId} is not available${detail}`)
  }
  throw new Error(`execution session ${sessionId} is not available`)
}

export const apply = mountOnce('@linxin666/dsh-client-ui-task-board', applyImpl)

function applyImpl(ctx: Context, config?: Config): void {
  const enabled = (): boolean => readConfigField(config?.enabled, true)
  const announceToAgent = (): boolean => readConfigField(config?.announceToAgent, DEFAULT_ANNOUNCE)
  const preventIdleSleep = (): boolean => readConfigField(config?.preventIdleSleep, false)
  const maxSubtaskDepth = (): number => readConfigField(config?.maxSubtaskDepth, DEFAULT_SUBTASK_DEPTH)
  const sessionPollSeconds = (): number => readConfigField(config?.sessionPollSeconds, DEFAULT_SESSION_POLL_SECONDS)
  const parentDispatchPreset = (): string => resolveParentDispatchPreset(readConfigField(config?.parentDispatchPreset, DEFAULT_PARENT_DISPATCH_PRESET))
  const runLaunchWidth = (): number => readConfigField(config?.runLaunchWidth, DEFAULT_RUN_LAUNCH_WIDTH)
  const spendBudgetTokens = (): number => readConfigField(config?.spendBudgetTokens, DEFAULT_SPEND_BUDGET_TOKENS)
  const sessionDefaultPermission = (): TaskPermission =>
    config?.sessionDefaultPermission ?? resolveHostDefaultPermission(ctx) ?? DEFAULT_SESSION_PERMISSION

  let hostForCatalog: TaskBoardHostService | undefined
  const modelCatalog = async (): Promise<ModelCatalogView | undefined> => {
    const runner = hostForCatalog?.runner
    return runner === undefined ? undefined : normalizeCatalog(await runner.modelCatalog())
  }
  const cardDefaults = (): CardDefaults => {
    const permission = readConfigField<TaskPermission | ''>(config?.cardDefaultPermission, '')
    return {
      mode: readConfigField(config?.cardDefaultMode, '').trim() || undefined,
      permission: isTaskPermission(permission) ? permission : undefined,
      model: readConfigField(config?.cardDefaultModel, '').trim() || undefined,
      reasoningEffort: readConfigField(config?.cardDefaultReasoningEffort, '').trim() || undefined,
    }
  }
  // The 0.2.1 gateway requires every request to name the peer it speaks for:
  // the board calls as the host-local owner, so its peer is minted on this
  // fiber and aborts with it (see createOwnerPeer).
  const ownerPeer = createOwnerPeer(ctx)
  // A deployment that registers the legacy Agent Teams fingerprint cannot
// orchestrate under the dispatcher preset: the preset's own compatibility
// gate stops and waits for a human reply, which a scheduled or unattended run
// never brings. Read at launch, so a runtime mounted after this
// row is still judged, and read tolerantly: no registry, no lookup half, or a
// throw all answer false, which keeps today's behaviour rather than refusing
// cards on a guess.
  const legacyAgentTeams = (): boolean => {
    const lookup = lookupOf(resolveToolRegistry(ctx))
    if (lookup === undefined) return false
    try {
      return lookup.get(LEGACY_AGENT_TEAMS_TOOL) !== undefined
    } catch {
      return false
    }
  }
  const host = new TaskBoardHostService(ctx.typertGateway, {
    workspaceRegistry: ctx.workspaceRegistry,
    ownerPeer,
    sessionDefaultPermission,
    maxSubtaskDepth: maxSubtaskDepth(),
    parentDispatchPreset,
    runLaunchWidth,
    spendBudgetTokens,
    cardDefaults,
    modelCatalog,
    attachments: () => resolveAttachmentStore(ctx),
    modelInfo: () => resolveModelInfoReader(ctx),
    legacyAgentTeams,
    timers: resolveHostTimers(ctx),
    runTask: callback => tryRunAsFiberTask(ctx, callback),
    sharedBoardProjectDir: config?.sharedBoardProjectDir,
    commandDispatcher: {
      async execute(sessionId, line, signal) {
        const agent = await resolveExecutionAgent(ctx, sessionId)
        return (await ctx.commands.execute(agent, line, [], signal))?.result
      },
    },
  })
  hostForCatalog = host
  host.setConfiguration(enabled(), preventIdleSleep(), sessionPollSeconds())
  host.start()

  if (typeof (ctx as { provide?: unknown }).provide === 'function') {
    ctx.provide(TASK_BOARD_SERVICE_NAME, {
      registerExtension: (extension: TaskBoardExtension) => host.registerExtension(extension),
      isExtensionEnabled: (extensionId: string) => host.extensions.isActive(extensionId),
      snapshot: () => host.snapshot(),
      apply: (requestId: string, action: TaskBoardAction, initiator?: string) => host.apply(requestId, action, initiator),
      subscribe: (listener: () => void) => host.subscribe(listener),
      modelCatalogOptions: () => host.modelCatalogOptions(),
    })
  }

  // Agent tools: the same Host ledger the browser drives, so any session can
  // list, create, link, run and settle board work. Registration follows the
  // master switch (a disabled board answers no tool call), and the mount
  // effect below owns the disposers. Provider tools register through the
  // extension registry, which follows the same gate and rebinds when the tool
  // registry appears late.
  let disposeTools: (() => void) | undefined
  const setToolsEnabled = (active: boolean): void => {
    if (!active) {
      disposeTools?.()
      disposeTools = undefined
      return
    }
    host.extensions.setToolRegistry(() => resolveToolRegistry(ctx))
    if (disposeTools !== undefined) return
    const registry = resolveToolRegistry(ctx)
    if (registry === undefined) return
    const disposers = buildTaskBoardTools(host).map(tool => registry.register(tool))
    disposeTools = () => {
      for (const dispose of disposers.splice(0)) dispose()
    }
  }
  setToolsEnabled(enabled())
  // A registry that activates after this row (or a row activated before it) is
  // followed through scoped injection where the runtime serves one; capture-only
  // contexts without it register through the direct resolution above.
  const scopedInject = (ctx as { inject?: (names: readonly string[], callback: (scoped: Context) => unknown) => unknown }).inject
  if (typeof scopedInject === 'function') {
    scopedInject.call(ctx, ['tools'], () => {
      setToolsEnabled(enabled())
      host.extensions.setToolRegistry(() => resolveToolRegistry(ctx))
      // Cordis unloads and re-runs this callback when the injected service's
      // provider fiber changes, and the old registry dies with its provider.
      // Releasing the guard here is what lets the callback register into the
      // NEW registry instead of short-circuiting on the stale disposer.
      return () => {
        disposeTools?.()
        disposeTools = undefined
      }
    })
  }

  let admittedConnection: TaskBoardConnectionTrust | undefined
  const scopedInjectConnection = (ctx as { inject?: (names: readonly string[], callback: (scoped: Context) => unknown) => unknown }).inject
  if (typeof scopedInjectConnection === 'function') {
    scopedInjectConnection.call(ctx, ['connection', 'connection.authentication'], (scoped: Context) => {
      scoped.effect(() => {
        admittedConnection = resolveConnectionTrust(scoped)
        return () => {
          admittedConnection = undefined
        }
      }, 'task-board: connection trust')
    })
  }

  ctx.effect(() => {
    const disposers: Array<() => void> = []
    try {
      const routes = makeTaskBoardRoutes(host, {
        ...resolveProxyAccess(config),
        connection: () => admittedConnection ?? resolveConnectionTrust(ctx),
      }, {
        attachments: () => resolveAttachmentStore(ctx),
        parseTask: async (request, signal) => {
          const llm = resolveLlmRuntime(ctx)
          if (llm === undefined) throw new TaskParseError('no-model', 'this deployment serves no llm service')
          return await parseTaskDraft(llm, request, signal)
        },
      })
      for (const route of routes) disposers.push(ctx.webServer.register(route))
    } catch (error) {
      setToolsEnabled(false)
      for (const dispose of disposers) dispose()
      host.dispose()
      throw error
    }
    return () => {
      setToolsEnabled(false)
      for (const dispose of disposers) dispose()
      host.dispose()
    }
  }, 'task-board: host ledger, scheduler, and routes')

  let disposeSection: (() => void) | undefined
  let applied: { enabled: boolean; announceToAgent: boolean; preventIdleSleep: boolean; maxSubtaskDepth: number; sessionPollSeconds: number } | undefined

  // Apply the current values to the host service and the announcement. A
  // commit that changes nothing visible is a no-op, so following a coarse
  // invalidation cannot churn the system-prompt registry. The section is kept
  // under one disposer: re-registering first tears the old one down so a
  // duplicate-name registration never throws.
  const sync = (): void => {
    const next = {
      enabled: enabled(),
      announceToAgent: announceToAgent(),
      preventIdleSleep: preventIdleSleep(),
      maxSubtaskDepth: maxSubtaskDepth(),
      sessionPollSeconds: sessionPollSeconds(),
    }
    if (applied !== undefined && applied.enabled === next.enabled && applied.announceToAgent === next.announceToAgent && applied.preventIdleSleep === next.preventIdleSleep && applied.maxSubtaskDepth === next.maxSubtaskDepth && applied.sessionPollSeconds === next.sessionPollSeconds) {
      return
    }
    applied = next
    host.ledger.setMaxSubtaskDepth(next.maxSubtaskDepth)
    host.setConfiguration(next.enabled, next.preventIdleSleep, next.sessionPollSeconds)
    setToolsEnabled(next.enabled)
    if (disposeSection !== undefined) {
      disposeSection()
      disposeSection = undefined
    }
    if (!next.enabled || !next.announceToAgent) return
    disposeSection = ctx.systemPrompt.section({
      name: 'plugin:task-board',
      order: SECTION_ORDER,
      text: visibleToolText(lookupOf(resolveToolRegistry(ctx)), TASK_BOARD_TOOL_NAMES, TASK_BOARD_GUIDANCE),
    })
  }

  // A settings edit of a volatile field is committed into the references this
  // fiber already holds, with no remount and no second call to apply: the
  // commit event is what makes the edit take effect without a restart.
  ctx.on('loader/volatile-update', () => { sync() })
  sync()
}
