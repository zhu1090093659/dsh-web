/**
 * The factory probes optional board seams so a board without them still mounts; tools answer, polling stops, and the reason is logged.
 */
import { parseSshActionRequest, type SshActionReply } from '../core/action.ts'
import {
  TASK_BOARD_API_VERSION,
  type DshSshService,
  type TaskBoardExtension,
  type TaskBoardExtensionActionRequest,
  type TaskBoardExtensionHost,
} from '../core/contract.ts'
import { SSH_AGENT_KINDS, type SshAgentKind, type SshExecutionMode } from '../core/target.ts'
import type { TaskRecord } from '../core/task-record.ts'
import type { BoardActionSeat } from './board.ts'
import { SshRunEngine, type SshEngineReply, type SshLogPage } from './engine.ts'
import {
  SshSettingsError,
  type SshProviderSettings,
  type SshSettingsPatch,
  type SshSettingsWriter,
} from './settings.ts'
import type { HostTimerFace } from './timers.ts'
import { buildSshTools } from './tools.ts'
import type { SshWorkspaceStrategyResolver } from './workspace-seam.ts'

export const SSH_EXTENSION_ID = 'ssh'

/**
 * Host actions add byte-offset log paging without an HTTP route and settings access.
 */
export const SSH_HOST_ACTIONS = {
  readLog: 'read-log',
  setupStatus: 'setup-status',
  setupSave: 'setup-save',
} as const

export interface SshExtensionOptions {
  ssh: DshSshService
  settings: () => SshProviderSettings
  settingsWriter: SshSettingsWriter
  timers: HostTimerFace
  /**
   * Resolve the optional action seat per call so a late board revision is honored.
   */
  seat?: () => BoardActionSeat | undefined
  workspaces?: SshWorkspaceStrategyResolver
  localRepository?: (workspaceId: string) => string | undefined
  now?: () => number
  uuid?: () => string
  sleep?: (ms: number) => Promise<void>
  pollIntervalMs?: number
  commandTimeoutMs?: number
  log?: (message: string, detail?: unknown) => void
  onSettingsHook?: (notify: (() => void) | undefined) => void
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined
}

function readLogOptions(payload: Record<string, unknown>): { runId?: string; offset?: number; limit?: number } {
  const options: { runId?: string; offset?: number; limit?: number } = {}
  if (typeof payload.runId === 'string' && payload.runId !== '') options.runId = payload.runId
  const offset = optionalNumber(payload.offset)
  if (offset !== undefined) options.offset = offset
  const limit = optionalNumber(payload.limit)
  if (limit !== undefined) options.limit = limit
  return options
}

type SettingsPatchResult = { ok: true; patch: SshSettingsPatch } | { ok: false; error: string }

function readSettingsPatch(payload: Record<string, unknown>): SettingsPatchResult {
  const patch: SshSettingsPatch = {}
  if (payload.enabled !== undefined) {
    if (typeof payload.enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean' }
    patch.enabled = payload.enabled
  }
  if (payload.defaultHost !== undefined) {
    if (typeof payload.defaultHost !== 'string') return { ok: false, error: 'defaultHost must be a string' }
    patch.defaultHost = payload.defaultHost
  }
  if (payload.defaultAgent !== undefined) {
    if (!(SSH_AGENT_KINDS as readonly string[]).includes(String(payload.defaultAgent))) {
      return { ok: false, error: `defaultAgent must be one of: ${SSH_AGENT_KINDS.join(', ')}` }
    }
    patch.defaultAgent = String(payload.defaultAgent) as SshAgentKind
  }
  if (payload.defaultMode !== undefined) {
    if (payload.defaultMode !== 'direct' && payload.defaultMode !== 'proxy') {
      return { ok: false, error: 'defaultMode must be "direct" or "proxy"' }
    }
    patch.defaultMode = payload.defaultMode as SshExecutionMode
  }
  if (payload.perHostCap !== undefined) {
    if (typeof payload.perHostCap !== 'number' || !Number.isFinite(payload.perHostCap)) {
      return { ok: false, error: 'perHostCap must be a number' }
    }
    patch.perHostCap = payload.perHostCap
  }
  if (payload.agentCommands !== undefined) {
    if (!Array.isArray(payload.agentCommands)) return { ok: false, error: 'agentCommands must be an array' }
    const rows: Array<{ kind: SshAgentKind; command: string; resumeCommand?: string }> = []
    for (const entry of payload.agentCommands) {
      const row = recordOf(entry)
      const kind = (SSH_AGENT_KINDS as readonly string[]).includes(String(row.kind)) ? String(row.kind) as SshAgentKind : undefined
      if (kind === undefined) return { ok: false, error: `an agentCommands row names an unknown agent: ${String(row.kind)}` }
      if (typeof row.command !== 'string') return { ok: false, error: 'an agentCommands row needs a command template' }
      rows.push({
        kind,
        command: row.command,
        ...(typeof row.resumeCommand === 'string' ? { resumeCommand: row.resumeCommand } : {}),
      })
    }
    patch.agentCommands = rows
  }
  return { ok: true, patch }
}

async function routeAction(
  request: TaskBoardExtensionActionRequest,
  engine: SshRunEngine | undefined,
  writer: SshSettingsWriter,
): Promise<unknown> {
  const payload = recordOf(request.payload)
  switch (request.action) {
    case SSH_HOST_ACTIONS.readLog: {
      if (engine === undefined) return { ok: false, error: 'the SSH extension is not running' }
      if (typeof request.taskId !== 'string' || request.taskId === '') return { ok: false, error: 'read-log needs a taskId' }
      const page: SshLogPage = await engine.readLog(request.taskId, readLogOptions(payload))
      return page
    }
    case SSH_HOST_ACTIONS.setupStatus: {
      return {
        ok: true,
        writable: writer.available(),
        settings: engine === undefined ? null : engine.summary().defaults,
      }
    }
    case SSH_HOST_ACTIONS.setupSave: {
      const parsed = readSettingsPatch(payload)
      if (!parsed.ok) return { ok: false, error: parsed.error }
      try {
        const result = await writer.save(parsed.patch)
        return { ok: true, entry: result.entry, fields: result.fields }
      } catch (error) {
        return {
          ok: false,
          code: error instanceof SshSettingsError ? error.code : 'settings-write-failed',
          error: messageOf(error),
        }
      }
    }
    default:
      break
  }
  if (engine === undefined) return { ok: false, error: 'the SSH extension is not running' }
  const parsed = parseSshActionRequest(request)
  if (!parsed.ok) {
    const reply: SshActionReply = { ok: false, error: 'the request was refused', issues: parsed.errors }
    return reply
  }
  const action = parsed.value
  let reply: SshEngineReply
  switch (action.action) {
    case 'run':
      reply = engine.runNow(action.taskId)
      break
    case 'cancel':
      reply = engine.cancel(action.taskId)
      break
    case 'follow-up':
      reply = await engine.instruct(action.taskId, action.text, 'follow-up')
      break
    case 'rework':
      reply = await engine.instruct(action.taskId, action.instructions, 'rework')
      break
    case 'set-target':
      reply = engine.setTarget(action.taskId, action.target)
      break
    default:
      reply = await engine.refresh(action.taskId, action.runId, action.offset)
      break
  }
  const answer: SshActionReply = reply.ok
    ? {
        ok: true,
        taskId: reply.taskId,
        ...(reply.runId === undefined ? {} : { runId: reply.runId }),
        ...(reply.message === undefined ? {} : { message: reply.message }),
      }
    : { ok: false, error: reply.error }
  return answer
}

export function createSshExtension(options: SshExtensionOptions): TaskBoardExtension {
  let engine: SshRunEngine | undefined
  const toolDisposers: Array<() => void> = []
  const log = options.log ?? ((message: string, detail?: unknown) => {
    if (detail === undefined) console.error('[dsh-task-board-ssh] ' + message)
    else console.error('[dsh-task-board-ssh] ' + message, detail)
  })

  return {
    id: SSH_EXTENSION_ID,
    apiVersion: TASK_BOARD_API_VERSION,
    enabled: () => options.settings().enabled,
    start(host: TaskBoardExtensionHost): void {
      const live = new SshRunEngine({
        host,
        ssh: options.ssh,
        timers: options.timers,
        settings: options.settings,
        ...(options.seat === undefined ? {} : { seat: options.seat }),
        ...(options.workspaces === undefined ? {} : { workspaces: options.workspaces }),
        ...(options.localRepository === undefined ? {} : { localRepository: options.localRepository }),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.uuid === undefined ? {} : { uuid: options.uuid }),
        ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
        ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
        ...(options.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: options.commandTimeoutMs }),
        log,
      })
      engine = live
      options.onSettingsHook?.(() => { live.onSettingsUpdated() })
      live.start()
      for (const tool of buildSshTools(live)) {
        try {
          toolDisposers.push(host.registerTool(tool))
        } catch (error) {
          // A missing tool registry removes the tools without unmounting the provider.
          log(`the tool ${tool.name} could not register`, error)
        }
      }
      try {
        host.publish(live.summary())
      } catch (error) {
        log('the initial summary was refused', error)
      }
    },
    stop(): void {
      options.onSettingsHook?.(undefined)
      for (const dispose of toolDisposers.splice(0)) {
        try { dispose() } catch {  }
      }
      engine?.stop()
      engine = undefined
    },
    describeTask: (task: TaskRecord) => engine?.describeTask(task),
    describeRun: (taskId: string) => engine?.describeRun(taskId),
    async handleAction(request: TaskBoardExtensionActionRequest): Promise<unknown> {
      return await routeAction(request, engine, options.settingsWriter)
    },
  }
}
