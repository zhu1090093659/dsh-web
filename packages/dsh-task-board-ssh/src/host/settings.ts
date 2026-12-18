/**
 * Volatile config references are read at use time, so this module keeps no cache and
 * settings writes reach the next admission, run or tool call.
 */
import { validateCustomTemplate, type SshCustomTemplates } from '../core/adapters/index.ts'
import { SSH_AGENT_KINDS, type SshAgentKind, type SshExecutionMode } from '../core/target.ts'
import { DEFAULT_PER_HOST_CAP, normalizePerHostCap } from './queue.ts'

export const DEFAULT_AGENT_KIND: SshAgentKind = 'dsh'

export const DEFAULT_EXECUTION_MODE: SshExecutionMode = 'direct'

/**
 * Profile entry ids in fallback order.
 */
export const SSH_ENTRY_IDS: readonly string[] = ['web-ui-task-board-ssh', 'ui-task-board-ssh', 'dsh-task-board-ssh']

/**
 * Host alias grammar restated for settings writes.
 */
const HOST_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export interface SshProviderSettings {
  enabled: boolean
  defaultHost: string
  defaultAgent: SshAgentKind
  defaultMode: SshExecutionMode
  perHostCap: number
  agentCommands: Partial<Record<SshAgentKind, SshCustomTemplates>>
}

export const DEFAULT_SSH_SETTINGS: SshProviderSettings = {
  enabled: true,
  defaultHost: '',
  defaultAgent: DEFAULT_AGENT_KIND,
  defaultMode: DEFAULT_EXECUTION_MODE,
  perHostCap: DEFAULT_PER_HOST_CAP,
  agentCommands: {},
}

/**
 * Volatile fields arrive as live references, so each read unwraps the current value.
 */
export function readConfigField<T>(field: unknown, fallback: T): T {
  if (field === undefined || field === null) return fallback
  if (typeof field === 'object' && typeof (field as { get?: unknown }).get === 'function') {
    return (field as { get: () => unknown }).get() as T
  }
  return field as T
}

function readAgentCommandRow(row: unknown): { kind: SshAgentKind; templates: SshCustomTemplates } | undefined {
  if (typeof row !== 'object' || row === null) return undefined
  const record = row as Record<string, unknown>
  const kind = (SSH_AGENT_KINDS as readonly string[]).includes(String(record.kind))
    ? String(record.kind) as SshAgentKind
    : undefined
  const command = typeof record.command === 'string' ? record.command : ''
  const resumeCommand = typeof record.resumeCommand === 'string' ? record.resumeCommand : ''
  if (kind === undefined || command.trim() === '') return undefined
  if (validateCustomTemplate(command) !== undefined) return undefined
  if (resumeCommand.trim() !== '' && validateCustomTemplate(resumeCommand) !== undefined) return undefined
  return {
    kind,
    templates: {
      command,
      ...(resumeCommand.trim() === '' ? {} : { resumeCommand }),
    },
  }
}

export function parseSshSettings(config: unknown): SshProviderSettings {
  const source = typeof config === 'object' && config !== null ? config as Record<string, unknown> : {}
  const agent = readConfigField<unknown>(source.defaultAgent, DEFAULT_AGENT_KIND)
  const mode = readConfigField<unknown>(source.defaultMode, DEFAULT_EXECUTION_MODE)
  const host = readConfigField<unknown>(source.defaultHost, '')
  const rows = readConfigField<unknown>(source.agentCommands, [])
  const agentCommands: Partial<Record<SshAgentKind, SshCustomTemplates>> = {}
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const parsed = readAgentCommandRow(row)
      if (parsed !== undefined) agentCommands[parsed.kind] = parsed.templates
    }
  }
  return {
    enabled: readConfigField<unknown>(source.enabled, true) !== false,
    defaultHost: typeof host === 'string' && HOST_ALIAS_RE.test(host.trim()) ? host.trim() : '',
    defaultAgent: (SSH_AGENT_KINDS as readonly string[]).includes(String(agent)) ? String(agent) as SshAgentKind : DEFAULT_AGENT_KIND,
    defaultMode: mode === 'proxy' ? 'proxy' : DEFAULT_EXECUTION_MODE,
    perHostCap: normalizePerHostCap(readConfigField<unknown>(source.perHostCap, DEFAULT_PER_HOST_CAP)),
    agentCommands,
  }
}

export type SettingsPathOp =
  | { op: 'set'; path: readonly string[]; value: unknown }
  | { op: 'unset'; path: readonly string[] }

export interface SettingsDescriptor {
  ns?: unknown
  revision?: unknown
}

export interface SettingsFace {
  readonly writable: boolean
  describe(options?: { redactSecrets?: boolean }): SettingsDescriptor[]
  mutate(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void>
}

export class SshSettingsError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(`task-board-ssh settings [${code}]: ${message}`)
    this.name = 'SshSettingsError'
    this.code = code
  }
}

export function readSettingsFace(value: unknown): SettingsFace | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const face = value as { describe?: unknown; mutate?: unknown }
  if (typeof face.describe !== 'function' || typeof face.mutate !== 'function') return undefined
  return value as SettingsFace
}

export function findSshSettingsEntry(face: SettingsFace): { ns: string; revision: number } | undefined {
  let descriptors: SettingsDescriptor[]
  try {
    descriptors = face.describe({ redactSecrets: true })
  } catch {
    return undefined
  }
  for (const wanted of SSH_ENTRY_IDS) {
    const hit = descriptors.find(descriptor => descriptor.ns === wanted)
    if (hit !== undefined) {
      return { ns: wanted, revision: typeof hit.revision === 'number' ? hit.revision : 0 }
    }
  }
  return undefined
}

export interface SshSettingsPatch {
  enabled?: boolean
  defaultHost?: string
  defaultAgent?: SshAgentKind
  defaultMode?: SshExecutionMode
  perHostCap?: number
  agentCommands?: ReadonlyArray<{ kind: SshAgentKind; command: string; resumeCommand?: string }>
}

export interface SshSettingsWriteResult {
  entry: string
  fields: string[]
}

/**
 * Every configuration caller funnels through this single `settings.mutate` path.
 */
export class SshSettingsWriter {
  private readonly face: () => SettingsFace | undefined

  constructor(face: () => SettingsFace | undefined) {
    this.face = face
  }

  available(): boolean {
    return this.face() !== undefined
  }

  async save(patch: SshSettingsPatch): Promise<SshSettingsWriteResult> {
    const ops: SettingsPathOp[] = []
    if (patch.enabled !== undefined) ops.push({ op: 'set', path: ['enabled'], value: patch.enabled })
    if (patch.defaultHost !== undefined) {
      const host = patch.defaultHost.trim()
      if (host !== '' && !HOST_ALIAS_RE.test(host)) {
        throw new SshSettingsError('invalid-host', 'the default host must be a dshSsh host alias of letters, digits, dots, hyphens and underscores')
      }
      ops.push({ op: 'set', path: ['defaultHost'], value: host })
    }
    if (patch.defaultAgent !== undefined) {
      if (!(SSH_AGENT_KINDS as readonly string[]).includes(patch.defaultAgent)) {
        throw new SshSettingsError('invalid-agent', `the default agent must be one of: ${SSH_AGENT_KINDS.join(', ')}`)
      }
      ops.push({ op: 'set', path: ['defaultAgent'], value: patch.defaultAgent })
    }
    if (patch.defaultMode !== undefined) {
      if (patch.defaultMode !== 'direct' && patch.defaultMode !== 'proxy') {
        throw new SshSettingsError('invalid-mode', 'the default mode must be "direct" or "proxy"')
      }
      ops.push({ op: 'set', path: ['defaultMode'], value: patch.defaultMode })
    }
    if (patch.perHostCap !== undefined) {
      if (typeof patch.perHostCap !== 'number' || !Number.isFinite(patch.perHostCap)) {
        throw new SshSettingsError('invalid-cap', 'the per-host cap must be a number')
      }
      ops.push({ op: 'set', path: ['perHostCap'], value: normalizePerHostCap(patch.perHostCap) })
    }
    if (patch.agentCommands !== undefined) {
      const rows: Array<{ kind: string; command: string; resumeCommand: string }> = []
      for (const row of patch.agentCommands) {
        if (!(SSH_AGENT_KINDS as readonly string[]).includes(row.kind)) {
          throw new SshSettingsError('invalid-agent', `a command override names an unknown agent: ${String(row.kind)}`)
        }
        const problem = validateCustomTemplate(row.command)
        if (problem !== undefined) throw new SshSettingsError('invalid-command', `the ${row.kind} command override: ${problem}`)
        const resumeCommand = row.resumeCommand?.trim() ?? ''
        if (resumeCommand !== '') {
          const resumeProblem = validateCustomTemplate(resumeCommand)
          if (resumeProblem !== undefined) throw new SshSettingsError('invalid-command', `the ${row.kind} resume override: ${resumeProblem}`)
        }
        rows.push({ kind: row.kind, command: row.command, resumeCommand })
      }
      ops.push({ op: 'set', path: ['agentCommands'], value: rows })
    }
    if (ops.length === 0) throw new SshSettingsError('empty-patch', 'the patch addresses no configuration field')
    const face = this.face()
    if (face === undefined) throw new SshSettingsError('settings-unavailable', 'this deployment serves no settings surface')
    if (face.writable === false) throw new SshSettingsError('settings-readonly', 'this deployment serves configuration read-only')
    const entry = findSshSettingsEntry(face)
    if (entry === undefined) throw new SshSettingsError('settings-entry-missing', 'this deployment exposes no settings form for the SSH extension')
    await face.mutate(entry.ns, ops, entry.revision)
    return { entry: entry.ns, fields: ops.map(op => op.path.join('.')) }
  }
}
