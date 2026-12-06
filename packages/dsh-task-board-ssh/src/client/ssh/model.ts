/**
 * Card derivation is pure and lenient: one unreadable field from a newer host payload does not hide the card.
 */
import { SSH_INTEGRATION_KEY } from '../../core/ledger.ts'
import { parseSshRunRecord, parseSshTarget } from '../../core/target.ts'
import type {
  SshAgentKind,
  SshExecutionMode,
  SshRunPhase,
  SshRunRecord,
  SshTarget,
  SshValidationIssue,
  SshWorkspaceKind,
} from '../../core/target.ts'
import type { TaskRecord } from '../../core/task-record.ts'

export type SshCardPhase = 'idle' | SshRunPhase

export interface SshCardView {
  target?: SshTarget
  activeRun?: SshRunRecord
  lastRun?: SshRunRecord
  phase: SshCardPhase
  runId?: string
  pending?: 'follow-up' | 'rework'
}

const READABLE_PAYLOAD_VERSIONS = new Set([1])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const NO_VIEW: SshCardView = { phase: 'idle' }

/**
 * Unknown payload versions are refused whole; inside a known version, one corrupt run
 * is dropped without hiding the target or other runs.
 */
export function readSshLedger(task: TaskRecord): { target?: SshTarget, activeRun?: SshRunRecord, history: SshRunRecord[], pending?: 'follow-up' | 'rework' } | undefined {
  const raw = task.integrations?.[SSH_INTEGRATION_KEY]
  if (!isPlainObject(raw)) return undefined
  if (typeof raw.version === 'number' && !READABLE_PAYLOAD_VERSIONS.has(raw.version)) return undefined
  const target = parseSshTarget(raw.target)
  const activeRun = parseSshRunRecord(raw.activeRun)
  const history: SshRunRecord[] = []
  if (Array.isArray(raw.history)) {
    for (const entry of raw.history) {
      const parsed = parseSshRunRecord(entry)
      if (parsed.ok) history.push(parsed.value)
    }
  }
  const pendingKind = isPlainObject(raw.pending) && (raw.pending.kind === 'follow-up' || raw.pending.kind === 'rework')
    ? raw.pending.kind
    : undefined
  return {
    ...(target.ok ? { target: target.value } : {}),
    ...(activeRun.ok ? { activeRun: activeRun.value } : {}),
    ...(pendingKind === undefined ? {} : { pending: pendingKind }),
    history,
  }
}

export function sshCardView(task: TaskRecord): SshCardView {
  const ledger = readSshLedger(task)
  if (ledger === undefined) return NO_VIEW
  const lastRun = ledger.history.length > 0 ? ledger.history[ledger.history.length - 1] : undefined
  const from = ledger.activeRun ?? lastRun
  const view: SshCardView = { phase: from?.phase ?? 'idle' }
  if (ledger.target !== undefined) view.target = ledger.target
  if (ledger.activeRun !== undefined) view.activeRun = ledger.activeRun
  if (lastRun !== undefined) view.lastRun = lastRun
  if (from !== undefined) view.runId = from.runId
  if (ledger.pending !== undefined) view.pending = ledger.pending
  return view
}

export function isSshTargeted(task: TaskRecord): boolean {
  return sshCardView(task).target !== undefined
}

export function isSshRunActive(phase: SshCardPhase): boolean {
  return phase === 'queued' || phase === 'running'
}

export type SshDraftField =
  | 'mode'
  | 'host'
  | 'agent'
  | 'agentCommand'
  | 'agentResumeCommand'
  | 'workspaceKind'
  | 'workspacePath'
  | 'gitSource'
  | 'repositoryUrl'
  | 'baseBranch'
  | 'workspaceId'

export interface SshTargetDraft {
  mode: SshExecutionMode
  host: string
  agent: SshAgentKind
  agentCommand: string
  agentResumeCommand: string
  workspaceKind: SshWorkspaceKind
  gitSource: 'url' | 'workspace'
  workspacePath: string
  repositoryUrl: string
  baseBranch: string
  workspaceId: string
}

export interface SshDraftValidation {
  target?: SshTarget
  errors: Partial<Record<SshDraftField, SshValidationIssue>>
  issues: readonly SshValidationIssue[]
}

function fieldOfIssue(path: string): SshDraftField | undefined {
  if (path === 'mode') return 'mode'
  if (path === 'host') return 'host'
  if (path === 'agent' || path === 'agent.kind') return 'agent'
  if (path === 'agent.command') return 'agentCommand'
  if (path === 'agent.resumeCommand') return 'agentResumeCommand'
  if (path === 'workspace' || path === 'workspace.kind') return 'workspaceKind'
  if (path === 'workspace.path') return 'workspacePath'
  if (path === 'workspace.source' || path === 'workspace.source.kind') return 'gitSource'
  if (path === 'workspace.source.url') return 'repositoryUrl'
  if (path === 'workspace.source.base') return 'baseBranch'
  if (path === 'workspace.source.workspaceId') return 'workspaceId'
  return undefined
}

/**
 * Omit fields hidden by the selected mode so the parser judges exactly what the form shows.
 */
export function draftToTarget(draft: SshTargetDraft): Record<string, unknown> {
  // Proxy mode runs no remote agent or workspace bundle, so normalize hidden fields
  // instead of validating or storing them.
  const agent: Record<string, unknown> = draft.mode === 'proxy' ? { kind: 'dsh' } : { kind: draft.agent }
  if (draft.mode !== 'proxy' && draft.agent === 'custom') {
    agent.command = draft.agentCommand
    if (draft.agentResumeCommand.trim() !== '') agent.resumeCommand = draft.agentResumeCommand
  }
  let workspace: Record<string, unknown>
  if (draft.workspaceKind === 'in-place') {
    workspace = { kind: 'in-place', path: draft.workspacePath }
  } else if (draft.mode === 'proxy' || draft.gitSource === 'url') {
    const source: Record<string, unknown> = { kind: 'url', url: draft.repositoryUrl }
    if (draft.baseBranch.trim() !== '') source.base = draft.baseBranch
    workspace = { kind: 'git', source }
  } else {
    workspace = { kind: 'git', source: { kind: 'workspace', workspaceId: draft.workspaceId } }
  }
  return { mode: draft.mode, host: draft.host, agent, workspace }
}

export function validateDraft(
  draft: SshTargetDraft,
  parse: (value: unknown) => { ok: true, value: SshTarget } | { ok: false, errors: readonly SshValidationIssue[] } = parseSshTarget,
): SshDraftValidation {
  const parsed = parse(draftToTarget(draft))
  if (parsed.ok) return { target: parsed.value, errors: {}, issues: [] }
  const errors: Partial<Record<SshDraftField, SshValidationIssue>> = {}
  for (const issue of parsed.errors) {
    const field = fieldOfIssue(issue.path)
    if (field !== undefined && errors[field] === undefined) errors[field] = issue
  }
  return { errors, issues: parsed.errors }
}

export function draftOf(target: SshTarget | undefined, defaults?: { host?: string, mode?: SshExecutionMode, agent?: SshAgentKind, workspace?: SshWorkspaceKind }): SshTargetDraft {
  const draft: SshTargetDraft = {
    mode: defaults?.mode ?? 'direct',
    host: defaults?.host ?? '',
    agent: defaults?.agent ?? 'dsh',
    agentCommand: '',
    agentResumeCommand: '',
    workspaceKind: defaults?.workspace ?? 'in-place',
    gitSource: 'url',
    workspacePath: '',
    repositoryUrl: '',
    baseBranch: '',
    workspaceId: '',
  }
  if (target === undefined) return draft
  draft.mode = target.mode
  draft.host = target.host
  draft.agent = target.agent.kind
  if (target.agent.command !== undefined) draft.agentCommand = target.agent.command
  if (target.agent.resumeCommand !== undefined) draft.agentResumeCommand = target.agent.resumeCommand
  draft.workspaceKind = target.workspace.kind
  if (target.workspace.kind === 'in-place') {
    draft.workspacePath = target.workspace.path
    return draft
  }
  if (target.workspace.source.kind === 'url') {
    draft.gitSource = 'url'
    draft.repositoryUrl = target.workspace.source.url
    draft.baseBranch = target.workspace.source.base ?? ''
    return draft
  }
  draft.gitSource = 'workspace'
  draft.workspaceId = target.workspace.source.workspaceId
  return draft
}

export function targetSummaryParts(target: SshTarget): { host: string, agent: SshAgentKind, workspace: string } {
  const workspace = target.workspace.kind === 'in-place'
    ? target.workspace.path
    : target.workspace.source.kind === 'url'
      ? target.workspace.source.url
      : target.workspace.source.workspaceId
  return { host: target.host, agent: target.agent.kind, workspace }
}
