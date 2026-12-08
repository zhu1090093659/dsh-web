/**
 * The harness mounts the production board and extension, injecting only deployment-owned seats.
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { DshSshService, TaskBoardExtension, TaskBoardExtensionHost } from '../../src/core/contract.ts'
import { readBoardActionSeat } from '../../src/host/board.ts'
import { createSshExtension } from '../../src/host/extension.ts'
import {
  DEFAULT_SSH_SETTINGS,
  SshSettingsWriter,
  type SettingsFace,
  type SshProviderSettings,
} from '../../src/host/settings.ts'
import type { SshWorkspaceStrategyResolver } from '../../src/host/workspace-seam.ts'
import type { BoardHarness } from './board.ts'
import { createManualTimers, flush, type ManualTimers } from './timers.ts'

export interface MountOptions {
  board: BoardHarness
  ssh: DshSshService
  settings?: Partial<SshProviderSettings>
  workspaces?: SshWorkspaceStrategyResolver
  localRepository?: (workspaceId: string) => string | undefined
  timers?: ManualTimers
  settingsFace?: SettingsFace
  now?: () => number
  uuid?: () => string
  pollIntervalMs?: number
  toolRegistry?: { names: Set<string> }
  log?: (message: string, detail?: unknown) => void
}

export interface Mounted {
  extension: TaskBoardExtension
  settings: SshProviderSettings
  timers: ManualTimers
  tools: Map<string, ToolDefinition>
  registered: Set<string>
  published(): Record<string, unknown> | undefined
  tick(ms?: number): Promise<void>
  release(): void
}

export const TICK_MS = 1_000

export async function runTool(mounted: Mounted, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = mounted.tools.get(name)
  if (tool === undefined) throw new Error('the extension registered no tool named ' + name)
  return await tool.execute(args as never, {} as never) as Record<string, unknown>
}

export function mountEngine(options: MountOptions): Mounted {
  const timers = options.timers ?? createManualTimers(0)
  const settings: SshProviderSettings = { ...DEFAULT_SSH_SETTINGS, ...options.settings }
  const settingsWriter = new SshSettingsWriter(() => options.settingsFace)
  const tools = new Map<string, ToolDefinition>()
  const registered = options.toolRegistry?.names ?? new Set<string>()
  let published: Record<string, unknown> | undefined
  let sequence = 0
  const extension = createSshExtension({
    ssh: options.ssh,
    settings: () => settings,
    settingsWriter,
    timers: timers.face,
    seat: () => readBoardActionSeat(options.board.board),
    ...(options.workspaces === undefined ? {} : { workspaces: options.workspaces }),
    ...(options.localRepository === undefined ? {} : { localRepository: options.localRepository }),
    ...(options.now === undefined ? {} : { now: options.now }),
    uuid: options.uuid ?? (() => { sequence += 1; return 'id-' + String(sequence) }),
    pollIntervalMs: options.pollIntervalMs ?? TICK_MS,
    // Blocking status advances the poll clock and pauses briefly so a local run can progress.
    sleep: async (ms: number) => {
      timers.advance(ms)
      await flush()
      await new Promise<void>(resolve => { setTimeout(resolve, 25) })
      await flush()
    },
    log: options.log ?? (() => {  }),
  })
  const decorated: TaskBoardExtension = {
    ...extension,
    start(host: TaskBoardExtensionHost) {
      const face: TaskBoardExtensionHost = {
        ...host,
        registerTool: definition => {
          tools.set(definition.name, definition)
          const dispose = host.registerTool(definition)
          return () => {
            tools.delete(definition.name)
            dispose()
          }
        },
        publish: summary => {
          published = summary
          host.publish(summary)
        },
      }
      extension.start?.(face)
    },
  }
  if (options.toolRegistry !== undefined) {
    options.board.board.extensions.setToolRegistry(() => ({
      register: (definition: ToolDefinition) => {
        registered.add(definition.name)
        return () => { registered.delete(definition.name) }
      },
    }))
  }
  const release = options.board.board.registerExtension(decorated)
  return {
    extension,
    settings,
    timers,
    tools,
    registered,
    published: () => published,
    async tick(ms = TICK_MS) {
      timers.advance(ms)
      await flush()
      await flush()
    },
    release() {
      release()
      timers.dispose()
    },
  }
}
