










import type { Context, Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import { SshEngine } from './engine.ts'
import { DEFAULT_CONNECT_TIMEOUT_MS } from './engine/connection-pool.ts'
import { makeRoutes } from './routes.ts'
import { startHostTurnServer, type HostTurnServerHandle } from './remote-projects/host-turn-server.ts'
import type { SshHostSummary } from './protocol.ts'
import { DSH_SSH_API_VERSION, DSH_SSH_SERVICE, type DshSshHost, type DshSshService } from './service.ts'
import { HostStore } from './store.ts'
import { sshClusterTool, sshDownloadTool, sshExecTool, sshListTool, sshTunnelTool, sshUploadTool } from './tools.ts'
import { OverflowStore } from './engine/overflow-store.ts'
import { mountOnce } from './mount-once.ts'
import { captureConnection } from './connection-trust.ts'
import { PLUGIN_TOOL_SECTION_ORDERS, visibleToolText } from './tool-surface.ts'


export const name = 'ssh'


export const inject = ['webServer', 'tools', 'systemPrompt']

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Volatile config values were committed into the running instance without a remount.
     * @param paths - the changed config paths, as key arrays.
     * @mode emit
     */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}


export type SessionRowMetaMode = 'both' | 'branch' | 'device' | 'none'

export interface Config {
  /** Announce the SSH tools and Host store to agents; off by default to keep prompts clean. */
  announceToAgent?: boolean
  /** Master switch for routes, tools, and the prompt section. */
  enabled?: boolean
  /** xterm font family; empty defers to the plugin CSS hook, official code token, then fallback. */
  terminalFontFamily?: string
  /** Pre-ready connect, key-exchange, and authentication ceiling; raise it for slow PAM/LDAP hosts. */
  connectTimeoutMs?: number
  /** Name the local computer on local workspace headers (and inline on flat-list rows) instead of the generic Local label. */
  showLocalDeviceName?: boolean
  /** Sidebar metadata kinds: the branch on session rows, the device on workspace headers (inline on flat-list rows). */
  sessionRowMeta?: SessionRowMetaMode
  /** Poll explicitly enabled aggregate devices every 60 seconds; off by default. */
  remoteProjectsAutoRefresh?: boolean
  /** Inject the device scope dropdown beside New Session in the sidebar; on by default. */
  showSidebarDeviceSelector?: boolean
}

/** Stable reference a volatile config field updates in place. */
interface ConfigRef<T> {

  get(): T
}

/** A live volatile reference, or a plain value from a hand-built context. */
type ConfigField<T> = ConfigRef<T> | T


export interface ResolvedConfig {
  announceToAgent?: ConfigField<boolean>
  enabled?: ConfigField<boolean>
  terminalFontFamily?: ConfigField<string>
  connectTimeoutMs?: ConfigField<number>
  showLocalDeviceName?: ConfigField<boolean>
  sessionRowMeta?: ConfigField<SessionRowMetaMode>
  remoteProjectsAutoRefresh?: ConfigField<boolean>
  showSidebarDeviceSelector?: ConfigField<boolean>
}

/**
 * The Host derives this entry's settings form from this schema. Every field is
 * volatile so edits reach the running instance without a remount.
 */
export const Config = z.object({
  announceToAgent: z.boolean().default(false).volatile(),
  enabled: z.boolean().default(true).volatile(),
  terminalFontFamily: z.string().default('').volatile(),
  connectTimeoutMs: z.number().step(1).min(1_000).max(600_000).default(DEFAULT_CONNECT_TIMEOUT_MS).volatile()
    .description('TCP connect, SSH key exchange and user authentication timeout in milliseconds; raise it for hosts whose authentication is slow.'),
  showLocalDeviceName: z.boolean().default(false).volatile()
    .description('Name the local computer on local workspace headers (and inline on flat-list rows) instead of the generic Local label.'),
  sessionRowMeta: z.union(['both', 'branch', 'device', 'none'] as const).default('both').volatile()
    .description('Sidebar metadata kinds: the branch on session rows, the device on workspace headers (inline on flat-list rows).'),
  remoteProjectsAutoRefresh: z.boolean().default(false).volatile()
    .description('Refresh explicitly enabled remote-project devices every 60 seconds while the app is visible; manual refresh always remains available.'),
  showSidebarDeviceSelector: z.boolean().default(true).volatile()
    .description('Inject the device scope dropdown beside New Session in the sidebar; turn off to avoid this sidebar UI.'),
})

/** Schema defaults for hand-built contexts; the loader applies them normally. */
const DEFAULT_ANNOUNCE = false
const DEFAULT_ENABLED = true


function readConfigField<T>(field: ConfigField<T> | undefined, fallback: T): T {
  if (field === undefined) return fallback
  if (typeof field === 'object' && field !== null && typeof (field as ConfigRef<T>).get === 'function') {
    const value = (field as ConfigRef<T>).get()
    return value === undefined ? fallback : value
  }
  return field as T
}

/** Loader record carrying the profile row's raw config, excluding defaults and inherited layers. */
interface LoaderEntry {
  options?: { config?: unknown }
}


function profileConfig(ctx: Context): Record<string, unknown> | undefined {
  const entry = (ctx.fiber as Fiber & { entry?: LoaderEntry }).entry
  const config = entry?.options?.config
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return undefined
  return config as Record<string, unknown>
}


const SECTION_ORDER = PLUGIN_TOOL_SECTION_ORDERS.ssh


const SSH_TOOL_NAMES = ['ssh_list', 'ssh_exec', 'ssh_upload', 'ssh_download', 'ssh_tunnel', 'ssh_cluster'] as const


export const SSH_GUIDANCE = '本机已安装 dsh-ssh 插件（DSH 远程 SSH 运维）：侧边栏「SSH」入口；在 dsh-web 插件全家桶仓库（packages/dsh-ssh）统一维护。能力：主机配置存 $DSH_HOME/dsh-ssh.json（默认 ~/.dsh）（可从 ~/.ssh/config 导入）；持久连接池复用长连接（空闲 30 分钟自动断开）；ssh_list 列出主机、ssh_exec 执行远程命令、ssh_upload/ssh_download 传输文件、ssh_tunnel 本地端口转发（访问远程数据库/内网服务）、ssh_cluster 按 aliases/environment/tags 至少一种非空 selector 筛选后集群并发执行；支持密钥/密码/ssh-agent 认证、passphrase 密钥、ProxyJump 跳板机（别名或 [user@]host[:port] 地址）与 OpenSSH 语义的 ProxyCommand（跳过堡垒机客户端场景，只能由用户在 GUI 配置，agent 不可写）；Web 终端走 WebSocket。限制：主机操作由用户在 GUI 中配置后 agent 方可使用；密码、密钥口令与导入的私钥正文由系统钥匙串中的主密钥加密，配置文件只存密文；命令输出不遮敏、可能含敏感信息，超长部分按阈值截断并落宿主本机 overflow 文件回传路径指针；断线重连可能重放非幂等命令；传输/执行消耗真实远程资源，先确认再操作。路径区分：本机（dsh host）上的文件与命令一律用本地工具（read / write / edit / bash），ssh_* 工具只针对远程主机上的路径。用户提到「SSH / 远程服务器 / 服务器操作 / 跳板机 / 隧道 / 部署 / 上传下载」时即指本插件，请据此协作。'

/** Forward the public host summary while withholding the privileged ProxyCommand text. */
function toServiceHost(summary: SshHostSummary): DshSshHost {
  const { proxyCommand: _proxyCommand, ...host } = summary
  return host
}

/** Forward to the existing engine so consumers share one Host store and connection pool. */
export function createService(engine: SshEngine): DshSshService {
  return {
    apiVersion: DSH_SSH_API_VERSION,
    hosts: {
      list: () => engine.list().map(toServiceHost),
      find: (alias) => {
        const summary = engine.find(alias)
        return summary === undefined ? undefined : toServiceHost(summary)
      },
    },
    exec: (alias, command, options) => engine.exec(alias, command, options?.timeoutMs, options?.signal),
    openChannel: (alias, command, options) => engine.openExecChannel(alias, command, options),
    // The service is single-file only; refuse directories rather than silently walking them.
    upload: (alias, localPath, remotePath) => engine.upload(alias, localPath, remotePath, false),
    download: (alias, remotePath, localPath) => engine.download(alias, remotePath, localPath),
  }
}






export function createApply(createStore: () => HostStore = () => new HostStore()) {
  return mountOnce('@linxin666/dsh-ssh', (ctx: Context, config?: ResolvedConfig) => { applyImpl(ctx, config, createStore()) })
}

export const apply = createApply()

function applyImpl(ctx: Context, config: ResolvedConfig | undefined, store: HostStore): void {
  const engine = new SshEngine(store, { connectTimeoutMs: readConfigField(config?.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS) })
  ctx.effect(() => () => { engine.dispose() }, 'dsh-ssh: engine')

  const resolve = (): { announceToAgent: boolean; enabled: boolean } => {
    let enabled = readConfigField(config?.enabled, DEFAULT_ENABLED)
    // Keep an inherited disabled seed enabled when the profile never set the switch and stored hosts still exist.
    if (enabled === false && profileConfig(ctx)?.enabled === undefined && store.hasStoredHosts()) {
      enabled = true
    }
    return {
      announceToAgent: readConfigField(config?.announceToAgent, DEFAULT_ANNOUNCE),
      enabled,
    }
  }

  // Capture connection trust in a scope that injects both halves before routes use it.
  const connection = captureConnection(ctx, 'dsh-ssh: connection trust')


  const { routes, upgrade, projectsUpgrade, closeProjectsStream, terminalSessions, remoteProjects, mirror } = makeRoutes({ store, engine, connection, ctx })
  ctx.effect(() => () => { mirror?.dispose(); remoteProjects.dispose() }, 'dsh-ssh: remote projects')
  let disposeRoutes: (() => void) | undefined


  const overflowStore = new OverflowStore({ labelPrefix: 'dsh-ssh' })
  ctx.effect(() => () => { overflowStore.dispose() }, 'dsh-ssh: overflow store')
  const tools = [
    sshListTool(engine),
    sshExecTool(engine, { overflowStore }),
    sshUploadTool(engine),
    sshDownloadTool(engine),
    sshTunnelTool(engine),
    sshClusterTool(engine, { overflowStore }),
  ]
  let disposeTools: (() => void) | undefined


  let disposeSection: (() => void) | undefined

  // Publish the service only while enabled; a context without a registry still serves the plugin's own surfaces.
  let disposeService: (() => void) | undefined
  let hostTurnServer: HostTurnServerHandle | undefined
  ctx.effect(() => () => {
    hostTurnServer?.close()
    hostTurnServer = undefined
  }, 'dsh-ssh: host turn server')

  // Re-derive surfaces independently so unrelated volatile edits cannot tear down routes and live sessions.
  const sync = (): void => {
    // Apply the connection ceiling before deriving surfaces so the next request uses the new value.
    engine.setConnectTimeout(readConfigField(config?.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS))
    const value = resolve()
    const wantSection = value.enabled && value.announceToAgent
    if (!wantSection && disposeSection !== undefined) {
      disposeSection()
      disposeSection = undefined
    }
    if (!value.enabled) {
      hostTurnServer?.close()
      hostTurnServer = undefined
      if (disposeRoutes !== undefined) {
        disposeRoutes()
        disposeRoutes = undefined
      }
      if (disposeTools !== undefined) {
        disposeTools()
        disposeTools = undefined
      }
      // Leave the service and dependent inject scopes untouched unless the master switch changes.
      if (disposeService !== undefined) {
        // Withdrawing the service releases every dependent fiber that injected it.
        disposeService()
        disposeService = undefined
      }
      return
    }
    if (wantSection && disposeSection === undefined) {
      disposeSection = ctx.systemPrompt.section({
        name: 'plugin:dsh-ssh',
        order: SECTION_ORDER,
        // Render guidance only while at least one named tool is reachable in this scope.
        text: visibleToolText(ctx.tools, SSH_TOOL_NAMES, SSH_GUIDANCE),
      })
    }
    if (disposeRoutes === undefined) {
      disposeRoutes = ctx.effect(
        () => {
          const disposers = routes.map(route => ctx.webServer.register(route))
          const upgradeDisposer = ctx.webServer.registerUpgrade(upgrade)
          const projectsUpgradeDisposer = ctx.webServer.registerUpgrade(projectsUpgrade)
          return () => {
            for (const dispose of disposers) dispose()
            upgradeDisposer()
            projectsUpgradeDisposer()
            // Ending routes must also end the terminal sessions and remote watchers they exposed.
            terminalSessions.dispose()
            remoteProjects.stopAllStreams()
            closeProjectsStream()
          }
        },
        'dsh-ssh: routes',
      )
    }
    if (hostTurnServer === undefined) {
      try { hostTurnServer = startHostTurnServer(ctx) } catch { /* host turn bridge stays unavailable */ }
    }
    if (disposeTools === undefined) {
      disposeTools = ctx.effect(
        () => {
          const disposers = tools.map(tool => ctx.tools.register(tool))
          return () => { for (const dispose of disposers) dispose() }
        },
        'dsh-ssh: tools',
      )
    }
    if (disposeService === undefined && typeof (ctx as { provide?: unknown }).provide === 'function') {
      disposeService = ctx.provide(DSH_SSH_SERVICE, createService(engine))
    }
  }

  // Volatile edits update this instance in place, so re-derive surfaces from the new references.
  ctx.on('loader/volatile-update', () => { sync() })


  sync()
}
