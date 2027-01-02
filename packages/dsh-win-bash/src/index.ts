import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-tools'
import { Config, resolveConfig, type WinBashConfig, type WinBashConfigInput } from './config.ts'
import { installPwshReplacement } from './pwsh-replacement.ts'
import { prepareRuntime, type RuntimeReady, type HostPlatform } from './runtime.ts'
import { ShellRegistry, sweepOrphanShellTempDirs } from './shell.ts'
import { buildWinBashTool } from './tool.ts'

export { BACKGROUND_JOB_KIND, startBackgroundJob } from './background.ts'
export type {
  BackgroundCommand,
  JobHandleLike,
  JobHooksLike,
  JobOutcomeLike,
  JobOutputSourceLike,
  JobRegistryLike,
  JobSourceReadLike,
} from './background.ts'

export { Config }
export type { WinBashConfig, WinBashConfigInput }
export {
  CONFIG_DEFAULTS,
  DEFAULT_DESCRIPTION,
  DEFAULT_ENABLE_RUN_IN_BACKGROUND,
  DEFAULT_REPLACE_PWSH,
  validateConfig,
} from './config.ts'
export {
  HOST_PWSH_TOOL,
  SERVING_MODE,
  installPwshReplacement,
  type PwshReplacementOptions,
  type ScopedRestrictor,
  type SessionPolicyReader,
} from './pwsh-replacement.ts'
export { WIN_BASH_TOOL, renderResult, readJobRegistry, stripTerminalEscapes, truncationNotice } from './tool.ts'
export type { RenderFacts } from './tool.ts'
export {
  createRemoteWinBashRunner,
  remoteBashOutcomeValidator,
  remoteEnvironmentBash,
  type EnvironmentRegistryLike,
  type RemoteBashOutcome,
  type RemoteBashRequest,
  type RemoteEnvironmentContextLike,
  type RemoteForegroundResult,
  type RemoteWinBashRunner,
} from './environment.ts'
export {
  SHELL_TEMP_PREFIX,
  ShellRegistry,
  ShellUnavailableError,
  removeShellTempDir,
  shellArgv,
  shellEnvironment,
  shellTempDir,
  type ShellRegistryOptions,
  sweepOrphanShellTempDirs,
  type ShellTempSweep,
  type ShellTempSweepOptions,
} from './shell.ts'
export { buildFrame, markerFor, parseFrame } from './protocol.ts'
export {
  CACHE_DIR_PARTS,
  CACHE_STAGING_PREFIX,
  ISOLATED_CACHE_DIR_PARTS,
  RUNTIME_ROOT_ENV,
  bashIn,
  bashPath,
  binIn,
  cacheRoot,
  isolatedCacheRoot,
  parseChecksums,
  payloadKey,
  prepareRuntime,
  resolveRuntime,
  runtimeRoot,
  shIn,
  shPath,
  verifyPayload,
  verifyPayloadRoot,
  type CopyTree,
  type PrepareRuntimeOptions,
} from './runtime.ts'

/** Also the loader row id; loader id collisions are resolved silently. */
export const name = 'dsh-win-bash'

export const inject = ['tools', 'subprocess']

/** Install pwsh replacement only here so a rejected mount never changes the host shell surface. */
export function registerWinBash(ctx: Context, config: WinBashConfig, runtime: RuntimeReady): void {
  const shells = new ShellRegistry(ctx.subprocess, () => Date.now(), { idleTimeoutMs: config.idleTimeoutMs })
  const tool = buildWinBashTool(ctx, config, runtime, shells)

  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return async () => {
      unregister()
      // Unload must terminate every shell process.
      await shells.disposeAll('the dsh-win-bash plugin was unloaded')
    }
  }, 'dsh-win-bash: win_bash tool and its persistent shells')

  // The agent object keys the shell so every session-ending path disposes it.
  ctx.on('agent/disposed', ({ agent }) => {
    void shells.dispose(agent, 'the owning agent was disposed')
  })

  const agentForSession = (session: unknown): object | undefined => {
    if (session === null || typeof session !== 'object') return undefined
    const id = (session as { readonly id?: unknown }).id
    if (typeof id !== 'string' || id === '') return undefined
    try {
      const registry = (ctx as { get?: (name: string) => unknown }).get?.('agents') as { get?: (sid: string) => unknown } | undefined
      const found = registry?.get?.(id)
      return found !== null && typeof found === 'object' ? found : undefined
    } catch {
      return undefined
    }
  }

  const modeOfEvent = (event: unknown): string | undefined => {
    if (event === null || typeof event !== 'object') return undefined
    const record = event as { readonly type?: unknown; readonly data?: unknown }
    if (record.type !== 'sandbox/mode') return undefined
    const data = record.data as { readonly mode?: unknown } | undefined
    return typeof data?.mode === 'string' ? data.mode : undefined
  }

  // DSH 0.4.1-alpha.2+: synchronously refuse downgrading sandbox mode mid-command, and dispose idle unconfined shells.
  const onBeforeAppend = (session: unknown, event: unknown): Error | undefined => {
    const mode = modeOfEvent(event)
    if (mode === undefined || mode === 'danger-full-access') return undefined
    const owner = agentForSession(session)
    if (owner === undefined) return undefined
    const state = shells.stateOf(owner)
    if (state === 'busy') {
      return new Error('cannot switch sandbox mode while a win_bash command is still running; wait for it to finish or cancel it first')
    }
    if (state === 'idle') {
      void shells.dispose(owner, 'sandbox mode changed away from danger-full-access')
    }
    return undefined
  }
  ctx.on('session/before-append' as never, onBeforeAppend as never, { global: true })

  // DSH 0.4.0-rc.2 fallback: dispose idle unconfined shells after sandbox/mode commits.
  ctx.on('internal/dispatch', (_dispatchMode, eventName, args) => {
    if (eventName !== 'session/event' || !Array.isArray(args)) return
    const [session, event] = args as [unknown, unknown]
    const mode = modeOfEvent(event)
    if (mode === undefined || mode === 'danger-full-access') return
    queueMicrotask(() => {
      const owner = agentForSession(session)
      if (owner === undefined || shells.stateOf(owner) !== 'idle') return
      void shells.dispose(owner, 'sandbox mode changed away from danger-full-access')
    })
  }, { global: true })

  if (config.replacePwsh) installPwshReplacement(ctx)
}

export function apply(ctx: Context, config?: WinBashConfigInput): void {
  const host: HostPlatform = { platform: process.platform, arch: process.arch }
  // Publish outside the package: Windows cannot rename a directory while its shell executable runs.
  const runtime = prepareRuntime({
    host,
    warn: (message: string) => { ctx.logger?.warn?.('dsh-win-bash: ' + message) },
  })
  if ('code' in runtime) {
    // No PATH fallback exists, so a failed payload must leave the tool absent.
    ctx.logger?.warn?.('dsh-win-bash: win_bash was not mounted (' + runtime.code + '): ' + runtime.message)
    return
  }
  let resolved: WinBashConfig
  try {
    resolved = resolveConfig(config)
  } catch (error) {
    ctx.logger?.error?.('dsh-win-bash: ' + (error instanceof Error ? error.message : String(error)))
    throw error
  }
  /**
   * Temp directory names carry their owning pid, so startup can reclaim only directories whose owner is gone.
   * The sweep is detached because leftover temp data must not block mounting.
   */
  void sweepOrphanShellTempDirs().then((sweep) => {
    if (sweep.removed.length > 0) {
      ctx.logger?.info?.('dsh-win-bash: reclaimed ' + sweep.removed.length.toString()
        + ' orphaned shell temp directories left by earlier runs')
    }
    if (sweep.failed.length > 0) {
      ctx.logger?.warn?.('dsh-win-bash: ' + sweep.failed.length.toString()
        + ' orphaned shell temp directories could not be reclaimed and will be retried on the next start: '
        + sweep.failed.join(', '))
    }
  }, (error: unknown) => {
    ctx.logger?.warn?.('dsh-win-bash: the orphaned shell temp directory sweep failed: '
      + (error instanceof Error ? error.message : String(error)))
  })
  // A registry refusal must not escape apply and abort host boot.
  try {
    registerWinBash(ctx, resolved, runtime)
  } catch (error) {
    ctx.logger?.error?.('dsh-win-bash: win_bash could not be registered: '
      + (error instanceof Error ? error.message : String(error)))
  }
}
