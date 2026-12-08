/**
 * The provider mounts only while both taskBoard and dshSsh are served; the dependency scope registers nothing before then and unloads when either leaves.
 */
import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { resolveDshSshService, resolveTaskBoardHostFace } from './core/contract.ts'
import { SSH_AGENT_KINDS, type SshAgentKind, type SshExecutionMode } from './core/target.ts'
import { resolveBoardActionSeat } from './host/board.ts'
import { SSH_EXTENSION_ID, createSshExtension } from './host/extension.ts'
import { mountOnce } from './mount-once.ts'
import {
  parseSshSettings,
  readSettingsFace,
  SshSettingsWriter,
  type SettingsFace,
  type SshProviderSettings,
} from './host/settings.ts'
import { processTimers } from './host/timers.ts'
import { createSshWorkspaceStrategy } from './host/workspace/index.ts'
import {
  readWorkspaceDirectory,
  resolveWorkspaceRegistry,
  type SshWorkspaceStrategyResolver,
} from './host/workspace-seam.ts'

export { SSH_EXTENSION_ID }

/**
 * Package identity used by the host single-instance guard.
 */
export const PACKAGE_NAME = '@linxin666/dsh-client-ui-task-board-ssh'

export interface SshAgentCommandInput {
  kind: SshAgentKind
  /**
   * Start template; `{prompt_file}` is required.
   */
  command: string
  /**
   * Omission makes a follow-up start fresh.
   */
  resumeCommand?: string
}

export interface Config {
  enabled?: Volatile<boolean>
  defaultHost?: Volatile<string>
  defaultAgent?: Volatile<SshAgentKind>
  defaultMode?: Volatile<SshExecutionMode>
  perHostCap?: Volatile<number>
  /**
   * Per-agent templates replace the built-in command line.
   */
  agentCommands?: Volatile<SshAgentCommandInput[]>
}

export interface ConfigInput {
  enabled?: boolean
  defaultHost?: string
  defaultAgent?: SshAgentKind
  defaultMode?: SshExecutionMode
  perHostCap?: number
  agentCommands?: SshAgentCommandInput[]
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** @mode emit */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}

const AgentCommandSchema = z.object({
  kind: z.union(SSH_AGENT_KINDS).default('dsh'),
  command: z.string().default(''),
  resumeCommand: z.string().default(''),
})

/**
 * Every field is volatile, so consumers read it at use time without a remount.
 */
export const Config: z<ConfigInput, Config> = z.object({
  enabled: z.boolean().default(true).volatile(),
  defaultHost: z.string().default('').volatile(),
  defaultAgent: z.union(SSH_AGENT_KINDS).default('dsh').volatile(),
  defaultMode: z.union(['direct', 'proxy'] as const).default('direct').volatile(),
  perHostCap: z.number().min(1).max(16).default(2).volatile(),
  agentCommands: z.array(AgentCommandSchema).default([]).volatile(),
})

/**
 * Activation waits for both services in one dependency scope; a volatile settings update tears down or rebuilds the provider.
 */
function applyImpl(ctx: Context, config?: Config): void {
  const settings = (): SshProviderSettings => parseSshSettings(config)

  // A missing settings surface only disables configuration writes.
  let settingsFace: SettingsFace | undefined
  ctx.inject(['settings'], (scope: Context) => {
    scope.effect(() => {
      const face = readSettingsFace((scope as unknown as { settings?: unknown }).settings)
      if (face === undefined) return () => {}
      settingsFace = face
      return () => { settingsFace = undefined }
    }, 'task-board-ssh: settings surface')
  })

  const settingsWriter = new SshSettingsWriter(() => settingsFace)

  let injection: ReturnType<Context['inject']> | undefined
  let notifySettings: (() => void) | undefined
  let disposed = false

  /**
   * Releasing the provider preserves every card's data.
   */
  const teardownProvider = async (): Promise<void> => {
    const current = injection
    injection = undefined
    if (current !== undefined) await current.dispose()
  }

  const mountProvider = (): void => {
    if (disposed || injection !== undefined) return
    injection = ctx.inject(['taskBoard', 'dshSsh'], (scope: Context) => {
      scope.effect(() => {
        const board = resolveTaskBoardHostFace(scope)
        const ssh = resolveDshSshService(scope)
        if (board === undefined || ssh === undefined) return () => {}
        const workspaces: SshWorkspaceStrategyResolver = target => createSshWorkspaceStrategy(target)
        const localRepository = (workspaceId: string): string | undefined =>
          readWorkspaceDirectory(resolveWorkspaceRegistry(scope), workspaceId)
        const dispose = board.registerExtension(createSshExtension({
          ssh,
          settings,
          settingsWriter,
          timers: processTimers,
          seat: () => resolveBoardActionSeat(scope),
          workspaces,
          localRepository,
          onSettingsHook: hook => { notifySettings = hook },
        }))
        return () => { dispose() }
      }, 'task-board-ssh: provider registration')
    })
  }

  const sync = async (): Promise<void> => {
    if (disposed) return
    if (!settings().enabled) {
      await teardownProvider()
      return
    }
    if (injection === undefined) {
      mountProvider()
    } else {
      notifySettings?.()
    }
  }

  // Serialize settings writes and lifecycle steps so remounts cannot race unloads.
  let chain: Promise<void> = Promise.resolve()
  const requestSync = (): void => {
    chain = chain.then(() => sync()).catch(error => {
      console.error('[dsh-task-board-ssh] the provider could not be re-derived from its settings', error)
    })
  }

  ctx.on('loader/volatile-update', () => { requestSync() })

  ctx.effect(() => {
    requestSync()
    return () => {
      disposed = true
      void teardownProvider()
    }
  }, 'task-board-ssh: provider lifecycle')
}

export const apply = mountOnce(PACKAGE_NAME, applyImpl)
