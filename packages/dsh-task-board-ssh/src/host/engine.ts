/**
 * Card payloads hold the complete run state, so a restarted Host reconciles remote runs after the local process was offline.
 */
import {
  buildAgentCommandLine,
  customAgentCommand,
  customResumeSupported,
  readAgentOutput,
  type SshAgentCommand,
  type SshAgentRunInput,
  type SshCustomTemplates,
} from '../core/adapters/index.ts'
import type { DshSshHost, DshSshService, TaskBoardExtensionHost, TaskBoardLaunchContext, TaskBoardLaunchDecision, TaskBoardStatusChangedEvent, TaskBoardTaskDeletedEvent } from '../core/contract.ts'
import { SSH_ERROR_MAX_LENGTH, SSH_LEDGER_VERSION, SSH_SUMMARY_MAX_LENGTH } from '../core/ledger.ts'
import { REMOTE_STATE_SUFFIX, runFilePath, type LauncherStatus } from '../core/launcher.ts'
import { isTerminalRunPhase, type SshAgentKind, type SshAgentTarget, type SshRunPhase, type SshRunRecord, type SshTarget } from '../core/target.ts'
import type { TaskRecord } from '../core/task-record.ts'
import type { SshWorkspaceCollection, SshWorkspaceRun, SshWorkspaceStrategy } from '../core/workspace.ts'
import { SSH_INITIATOR_PREFIX, alreadyRecorded, type BoardActionSeat } from './board.ts'
import {
  SSH_INTEGRATION_KEY,
  findRun,
  latestSessionId,
  liveRunOf,
  readHostPayload,
  withActiveRun,
  withSettledRun,
  writeHostPayload,
  type HostSshPayload,
  type SshPendingInstruction,
} from './payload.ts'
import { LOG_WINDOW_BUDGET_BYTES, PUBLISH_BODY_LIMIT_BYTES, SshLogWindows, byteLength, sliceFromByte, takeWithinBudget } from './logs.ts'
import { SSH_DEGRADED_SUMMARY_MARKER, proxyPreamble, runPrompt } from './prompt.ts'
import { admitRuns, type SshQueueEntry } from './queue.ts'
import { SshRemote, type SshRemoteRef, type SshStatusAndTail, type SshTailPage } from './remote.ts'
import {
  agentProgram,
  lastActivity,
  logCommand,
  preflightCommand,
  readLogAnswer,
  readPreflight,
  tailStart,
  type SshActivity,
  type SshLogQuery,
  type SshLogStats,
  type SshPreflightFailure,
} from './inspect.ts'
import type { SshProviderSettings } from './settings.ts'
import type { HostTimerFace } from './timers.ts'
import { readUntrackedFiles, untrackedNote, type SshWorkspaceStrategyResolver } from './workspace-seam.ts'

export const DEFAULT_POLL_INTERVAL_MS = 2_000

export const DEFAULT_POLL_CONCURRENCY = 4

export const LOST_AFTER_FAILURES = 3

export const DEFAULT_ESTIMATED_DURATION_MS = 180_000

/**
 * Trailing parse window in characters; reading only the tail keeps the final
 * JSONL event within dsh-ssh's 2 MiB output cap.
 */
const PARSE_WINDOW = 256 * 1024

export interface SshRunEngineOptions {
  host: TaskBoardExtensionHost
  ssh: DshSshService
  timers: HostTimerFace
  settings: () => SshProviderSettings
  seat?: () => BoardActionSeat | undefined
  workspaces?: SshWorkspaceStrategyResolver
  localRepository?: (workspaceId: string) => string | undefined
  /**
   * Millisecond epoch clock.
   */
  now?: () => number
  uuid?: () => string
  pollIntervalMs?: number
  pollConcurrency?: number
  sleep?: (ms: number) => Promise<void>
  commandTimeoutMs?: number
  log?: (message: string, detail?: unknown) => void
}

interface SshJob {
  taskId: string
  runId: string
  alias: string
  /**
   * The target is immutable for the life of the run.
   */
  target: SshTarget
  workspaceRunId: string
  abort: AbortController
  failures: number
  degraded: boolean
  /**
   * The slot is reserved before the remote directory exists so concurrent admission
   * sees it; polls in that window must not classify the run as lost.
   */
  starting: boolean
}

/**
 * Remote runs and git targets remembered per card for deletion cleanup.
 */
interface KnownTaskRuns {
  alias: string
  target?: SshTarget
  runIds: Set<string>
}

export type SshEngineReply =
  | { ok: true; taskId: string; runId?: string; phase?: SshRunPhase; message?: string }
  | { ok: false; code: string; error: string }

export interface SshRunStatusView {
  taskId: string
  target?: SshTarget
  phase?: SshRunPhase
  runId?: string
  exitCode?: number
  bytes?: number
  followUps?: number
  sessionId?: string
  summary?: string
  error?: string
  history: SshRunRecord[]
  pending?: 'follow-up' | 'rework'
}

export interface SshTargetView {
  host: string
  agent: SshAgentKind
  mode: 'direct' | 'proxy'
  workspaceKind: 'in-place' | 'git'
  workspacePath?: string
}

export interface SshStatusView {
  taskId: string
  target: SshTargetView | null
  phase: SshRunPhase | 'none'
  settled: boolean
  runId: string | null
  executionId: string | null
  exitCode: number | null
  result: SshRunPhase | null
  summary: string | null
  error: { code: string; message: string; retryHint: string } | null
  durationMs: number | null
  remoteSessionId: string | null
  lastActivityAt: number | null
  bytes: number | null
  pendingInstruction: 'follow-up' | 'rework' | null
}

export type SshLogReply =
  | {
      ok: true
      runId: string
      filtered: boolean
      stats: SshLogStats
      from: number
      lines: number
      nextSince: number
      more: boolean
      text: string
    }
  | { ok: false; code: string; error: string }

function targetView(target: SshTarget): SshTargetView {
  return {
    host: target.host,
    agent: target.agent.kind,
    mode: target.mode,
    workspaceKind: target.workspace.kind,
    ...(target.workspace.kind === 'in-place' ? { workspacePath: target.workspace.path } : {}),
  }
}

export type SshLogPage =
  | { ok: true; taskId: string; runId: string; offset: number; nextOffset: number; bytes: number; eof: boolean; text: string }
  | { ok: false; code: string; error: string }

function bound(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max)
}

function parseWindow(text: string): string {
  return text.length <= PARSE_WINDOW ? text : text.slice(text.length - PARSE_WINDOW)
}

type EngineRemote = Omit<SshRemote, 'statusAndTail'> & {
  statusAndTail?: (ref: SshRemoteRef, offset: number, limit?: number) => Promise<SshStatusAndTail>
}

function payloadBodyKey(value: unknown): string | undefined {
  const candidate = value !== null && typeof value === 'object' && !('version' in value)
    ? { ...(value as Record<string, unknown>), version: SSH_LEDGER_VERSION }
    : value
  const parsed = readHostPayload(candidate)
  if (parsed === undefined) return undefined
  return JSON.stringify(writeHostPayload(parsed, 0))
}

/**
 * A deployment override replaces every built-in command template.
 */
export function agentTemplates(agent: SshAgentTarget, settings: SshProviderSettings): SshCustomTemplates | undefined {
  const override = settings.agentCommands[agent.kind]
  if (override !== undefined) return override
  if (agent.kind !== 'custom' || agent.command === undefined) return undefined
  return { command: agent.command, ...(agent.resumeCommand === undefined ? {} : { resumeCommand: agent.resumeCommand }) }
}

export function agentResumeSupported(kind: SshAgentKind, templates: SshCustomTemplates | undefined): boolean {
  if (templates !== undefined) return customResumeSupported(templates)
  return kind !== 'custom'
}

export function agentCommandLine(input: SshAgentRunInput, templates: SshCustomTemplates | undefined): SshAgentCommand {
  return templates === undefined ? buildAgentCommandLine(input) : customAgentCommand(input, templates)
}

function failureCode(phase: SshRunPhase, status: LauncherStatus, collection: boolean, thrown: boolean): string {
  if (thrown) return 'run-error'
  if (collection) return 'collection-failed'
  if (phase === 'lost') return 'run-lost'
  if (status.exitCode !== undefined && status.exitCode !== 0) return 'agent-exit'
  return 'agent-error'
}

function retryHintFor(code: string): string {
  switch (code) {
    case 'agent-exit': return 'Read the log tail (task_board_ssh action "log"), fix the cause, then run again; a follow-up resumes the same remote session.'
    case 'run-lost': return 'The remote process vanished (host restart or kill); running again starts a fresh run.'
    case 'collection-failed': return 'The agent finished but its result could not be brought back; the remote branch or directory still holds the work.'
    case 'run-error': return 'The run could not be driven (see the error text); retry once the host is reachable.'
    default: return 'Read the log tail for the agent error, then run again or send a follow-up.'
  }
}

export class SshRunEngine {
  private readonly host: TaskBoardExtensionHost
  private readonly ssh: DshSshService
  private readonly timers: HostTimerFace
  private readonly settings: () => SshProviderSettings
  private readonly seat: (() => BoardActionSeat | undefined) | undefined
  private readonly workspaces: SshWorkspaceStrategyResolver | undefined
  private readonly localRepository: ((workspaceId: string) => string | undefined) | undefined
  private readonly now: () => number
  private readonly uuid: () => string
  private readonly pollIntervalMs: number
  private readonly pollConcurrency: number
  private readonly sleep: (ms: number) => Promise<void>
  /**
   * Launch ids remain reserved until the run record takes ownership.
   */
  private readonly reserved = new Map<string, { runId: string; executionId: string; startedAt: number }>()
  private readonly log: (message: string, detail?: unknown) => void
  private readonly remote: EngineRemote
  private readonly jobs = new Map<string, SshJob>()
  private readonly known = new Map<string, KnownTaskRuns>()
  private readonly pumping = new Set<string>()
  private readonly pumpAgain = new Set<string>()
  /**
   * Settling cards are excluded from board-echo cancellation.
   */
  private readonly settling = new Set<string>()
  private readonly cancelRequests = new Set<string>()
  private readonly logs = new SshLogWindows()
  /**
   * Untracked-file counts live only until settlement because the frozen run record has
   * no member for them; a restart loses this workspace detail.
   */
  private readonly untracked = new Map<string, { runId: string; files: number }>()
  private readonly disposers: Array<() => void> = []
  private pollCanceller: (() => void) | undefined
  private polling = false
  private disposed = false

  constructor(options: SshRunEngineOptions) {
    this.host = options.host
    this.ssh = options.ssh
    this.timers = options.timers
    this.settings = options.settings
    this.seat = options.seat
    this.workspaces = options.workspaces
    this.localRepository = options.localRepository
    this.now = options.now ?? (() => Date.now())
    this.uuid = options.uuid ?? (() => crypto.randomUUID())
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    const concurrency = options.pollConcurrency ?? DEFAULT_POLL_CONCURRENCY
    this.pollConcurrency = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : DEFAULT_POLL_CONCURRENCY
    this.sleep = options.sleep ?? (ms => new Promise<void>(resolve => { setTimeout(resolve, ms) }))
    this.log = options.log ?? ((message, detail) => {
      if (detail === undefined) console.error('[dsh-task-board-ssh] ' + message)
      else console.error('[dsh-task-board-ssh] ' + message, detail)
    })
    this.remote = new SshRemote(options.ssh, {
      ...(options.commandTimeoutMs === undefined ? {} : { timeoutMs: options.commandTimeoutMs }),
    })
  }

  enabled(): boolean {
    return this.settings().enabled
  }

  start(): void {
    if (this.disposed) return
    const launch = this.host.launch
    if (launch === undefined) {
      this.log('this board revision serves no launch interception, so a remote card cannot start; the tools still answer')
    } else {
      try {
        this.disposers.push(launch.intercept((task, context) => this.intercept(task, context)))
      } catch (error) {
        this.log('the launch handler could not be registered', error)
      }
    }
    this.disposers.push(this.host.events.onStatusChanged(event => { void this.onStatusChanged(event) }))
    this.disposers.push(this.host.events.onTaskDeleted(event => { void this.onTaskDeleted(event) }))
    this.pollCanceller = this.timers.interval(() => { void this.poll() }, this.pollIntervalMs)
    void this.reconcile().catch(error => { this.log('the reconciliation pass failed', error) })
  }

  stop(): void {
    this.disposed = true
    this.pollCanceller?.()
    this.pollCanceller = undefined
    for (const dispose of this.disposers.splice(0)) {
      try { dispose() } catch {  }
    }
    for (const job of this.jobs.values()) job.abort.abort()
    this.jobs.clear()
    this.known.clear()
    this.pumping.clear()
    this.pumpAgain.clear()
    this.settling.clear()
    this.reserved.clear()
    this.untracked.clear()
    this.logs.clear()
    this.remote.forget()
  }

  /**
   * Volatile settings updates wake queued runs and republish the summary.
   */
  onSettingsUpdated(): void {
    if (this.disposed || !this.enabled()) return
    for (const alias of this.aliasesInFlight()) {
      void this.pump(alias).catch(error => { this.log(`admission pump after settings update failed for ${alias}`, error) })
    }
    this.publishSummary()
  }

  hosts(): DshSshHost[] {
    try {
      return this.ssh.hosts.list()
    } catch (error) {
      this.log('the host inventory could not be read', error)
      return []
    }
  }

  hostByAlias(alias: string): DshSshHost | undefined {
    try {
      return this.ssh.hosts.find(alias)
    } catch {
      return undefined
    }
  }

  payloadOf(taskId: string): HostSshPayload | undefined {
    try {
      return readHostPayload(this.host.integration.read(taskId))
    } catch {
      return undefined
    }
  }

  targetOf(taskId: string): SshTarget | undefined {
    return this.payloadOf(taskId)?.target
  }


  /**
   * The active run wins, otherwise the newest settled run answers; absent facts stay
   * null so callers read one shape before and after settlement.
   */
  statusView(taskId: string): SshStatusView {
    const payload = this.payloadOf(taskId)
    const target = payload?.target
    const empty: SshStatusView = {
      taskId,
      target: target === undefined ? null : targetView(target),
      phase: 'none',
      settled: false,
      runId: null,
      executionId: null,
      exitCode: null,
      result: null,
      summary: null,
      error: null,
      durationMs: null,
      remoteSessionId: null,
      lastActivityAt: null,
      bytes: null,
      pendingInstruction: payload?.pending?.kind ?? null,
    }
    if (payload === undefined) return empty
    const reservation = this.reserved.get(taskId)
    if (reservation !== undefined && payload.activeRun === undefined) {
      return { ...empty, phase: 'queued', runId: reservation.runId, executionId: reservation.executionId, durationMs: this.now() - reservation.startedAt, lastActivityAt: reservation.startedAt }
    }
    const run = payload.activeRun ?? payload.history[payload.history.length - 1]
    if (run === undefined) return empty
    const settled = isTerminalRunPhase(run.phase) && !this.settling.has(taskId)
    const phase: SshRunPhase | 'settling' = !settled && isTerminalRunPhase(run.phase) ? 'running' : run.phase
    return {
      ...empty,
      phase,
      settled,
      runId: run.runId,
      executionId: run.executionId ?? null,
      exitCode: run.exitCode ?? null,
      result: settled ? run.phase : null,
      summary: run.summary ?? null,
      error: run.error === undefined
        ? null
        : { code: run.errorCode ?? 'agent-error', message: run.error, retryHint: retryHintFor(run.errorCode ?? 'agent-error') },
      durationMs: (run.finishedAt ?? this.now()) - run.startedAt,
      remoteSessionId: run.sessionId ?? null,
      lastActivityAt: run.lastActivityAt ?? run.finishedAt ?? run.startedAt,
      bytes: run.bytes ?? null,
    }
  }

  async waitStatus(taskId: string, timeoutMs = 120_000): Promise<{ view: SshStatusView; timedOut: boolean }> {
    const limit = Math.max(0, Math.min(Math.trunc(timeoutMs), 10 * 60_000))
    const deadline = this.now() + limit
    for (;;) {
      const view = this.statusView(taskId)
      if (view.settled || view.phase === 'none') return { view, timedOut: false }
      const left = deadline - this.now()
      if (left <= 0 || this.disposed) return { view, timedOut: true }
      await this.sleep(Math.min(1_000, left))
    }
  }

  async activityOf(taskId: string): Promise<SshActivity | undefined> {
    const page = await this.queryLog(taskId, { tail: 30, maxBytes: 48 * 1024 })
    return page.ok ? lastActivity(page.text) : undefined
  }

  /**
   * Filtering, line selection and byte capping run on the host so a large stream-json
   * log costs one bounded reply with its counts.
   */
  async queryLog(
    taskId: string,
    options: { runId?: string; tail?: number; since?: number; raw?: boolean; maxBytes?: number; statsOnly?: boolean } = {},
  ): Promise<SshLogReply> {
    const payload = this.payloadOf(taskId)
    const target = payload?.target
    if (payload === undefined || target === undefined) {
      return { ok: false, code: 'no-target', error: `task ${taskId} pins no SSH target` }
    }
    if (options.runId !== undefined && findRun(payload, options.runId) === undefined) {
      return { ok: false, code: 'unknown-run', error: `task ${taskId} has no run ${options.runId}` }
    }
    const runId = options.runId ?? payload.activeRun?.runId ?? this.reserved.get(taskId)?.runId ?? payload.history[payload.history.length - 1]?.runId
    if (runId === undefined) return { ok: false, code: 'no-run', error: `task ${taskId} has never run remotely` }
    let stateDir: string
    try {
      stateDir = await this.remote.stateDir(target.host)
    } catch (error) {
      return { ok: false, code: 'host-unreachable', error: error instanceof Error ? error.message : String(error) }
    }
    const query: SshLogQuery = {
      file: runFilePath(stateDir, runId, 'stdout.log'),
      ...(options.tail === undefined ? {} : { tail: options.tail }),
      ...(options.since === undefined ? {} : { since: options.since }),
      ...(options.raw === true ? { raw: true } : {}),
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      ...(options.statsOnly === true ? { statsOnly: true } : {}),
    }
    const result = await this.remote.probe(target.host, logCommand(query))
    if (!result.success) {
      return { ok: false, code: 'log-unavailable', error: result.error ?? (result.stderr.trim() || 'the log could not be read') }
    }
    const answer = readLogAnswer(result.stdout, query)
    if (answer.stats === undefined) return { ok: false, code: 'no-log-yet', error: `run ${runId} has not written a log yet` }
    const from = query.since ?? tailStart(answer.stats, options.tail ?? 40)
    return {
      ok: true,
      runId,
      filtered: options.raw !== true,
      stats: answer.stats,
      from,
      lines: answer.lines,
      nextSince: from + answer.lines,
      more: answer.more,
      text: answer.text,
    }
  }

  async preflight(target: SshTarget): Promise<SshPreflightFailure | undefined> {
    if (this.hostByAlias(target.host) === undefined) {
      const known = this.hosts().slice(0, 20).map(host => host.alias)
      return {
        code: 'host-unreachable',
        message: `dsh-ssh has no host with alias "${target.host}"${known.length === 0 ? ' (no host is configured at all)' : `; configured aliases: ${known.join(', ')}`}`,
        hint: 'Use one of the configured aliases, or add the host in the dsh-ssh settings first.',
      }
    }
    const overridden = this.settings().agentCommands[target.agent.kind] !== undefined
    const program = overridden ? undefined : agentProgram(target.agent)
    const result = await this.remote.probe(target.host, preflightCommand(target, program), 15_000)
    return readPreflight(target, program, result)
  }

  describeTask(task: TaskRecord): Record<string, unknown> | undefined {
    const payload = readHostPayload(task.integrations?.[SSH_INTEGRATION_KEY])
    const target = payload?.target
    if (payload === undefined || target === undefined) return undefined
    const live = liveRunOf(payload)
    const last = payload.activeRun ?? payload.history[payload.history.length - 1]
    const canFollowUp = target.mode === 'direct' && task.archivedAt === undefined && payload.pending === undefined
    return {
      kind: 'ssh',
      host: target.host,
      agent: target.agent.kind,
      mode: target.mode,
      workspace: target.workspace.kind,
      canFollowUp,
      ...(canFollowUp ? {} : { followUpBlockedBy: target.mode !== 'direct' ? 'proxy cards take follow-ups in their local session' : task.archivedAt !== undefined ? 'archived' : 'an instruction is already queued' }),
      ...(last === undefined ? {} : { phase: this.reserved.has(task.id) ? 'queued' : last.phase, runId: last.runId }),
      ...(live === undefined && !this.reserved.has(task.id) ? {} : { runActive: true }),
      // Direct runs bypass the board's local-session permission gate.
      localPermission: target.mode !== 'direct',
    }
  }

  describeRun(taskId: string): Record<string, unknown> | undefined {
    const payload = this.payloadOf(taskId)
    const target = payload?.target
    if (target === undefined || target.mode !== 'direct') return undefined
    const reservation = this.reserved.get(taskId)
    const run = payload?.activeRun
    const runId = run?.runId ?? reservation?.runId
    if (runId === undefined) return undefined
    const stateDir = this.remote.cachedStateDir(target.host) ?? `~/${REMOTE_STATE_SUFFIX}`
    const estimate = this.estimateDuration(taskId, target)
    return {
      kind: 'ssh',
      executionId: run?.executionId ?? reservation?.executionId ?? null,
      runId,
      logPath: `${target.host}:${runFilePath(stateDir, runId, 'stdout.log')}`,
      target: targetView(target),
      estimatedDurationMs: estimate.ms,
      estimateBasis: estimate.basis,
      next: `The run is remote and has no board execution until it settles. Block on it with task_board_ssh {action:"status", taskId:"${taskId}", wait:true}; read its filtered log with {action:"log", taskId:"${taskId}"}.`,
    }
  }

  private estimateDuration(taskId: string, target: SshTarget): { ms: number; basis: 'card-history' | 'host-history' | 'default' } {
    const durations = (records: readonly SshRunRecord[]): number[] => records
      .filter(record => record.phase === 'succeeded' && record.finishedAt !== undefined)
      .map(record => (record.finishedAt as number) - record.startedAt)
    const median = (values: number[]): number => {
      const sorted = [...values].sort((a, b) => a - b)
      return sorted[Math.floor(sorted.length / 2)] as number
    }
    const own = durations(this.payloadOf(taskId)?.history ?? [])
    if (own.length > 0) return { ms: median(own), basis: 'card-history' }
    const shared = this.linkedEntries()
      .filter(entry => entry.payload?.target?.host === target.host && entry.payload.target.agent.kind === target.agent.kind)
      .flatMap(entry => durations(entry.payload?.history ?? []))
    if (shared.length > 0) return { ms: median(shared), basis: 'host-history' }
    return { ms: DEFAULT_ESTIMATED_DURATION_MS, basis: 'default' }
  }

  status(taskId: string): SshRunStatusView {
    const payload = this.payloadOf(taskId)
    const view: SshRunStatusView = { taskId, history: payload?.history ?? [] }
    if (payload === undefined) return view
    if (payload.target !== undefined) view.target = payload.target
    if (payload.pending !== undefined) view.pending = payload.pending.kind
    const run = payload.activeRun
    if (run === undefined) return view
    view.phase = run.phase
    view.runId = run.runId
    if (run.exitCode !== undefined) view.exitCode = run.exitCode
    if (run.bytes !== undefined) view.bytes = run.bytes
    if (run.followUps !== undefined) view.followUps = run.followUps
    if (run.sessionId !== undefined) view.sessionId = run.sessionId
    if (run.summary !== undefined) view.summary = run.summary
    if (run.error !== undefined) view.error = run.error
    return view
  }

  /**
   * An unknown host is refused before the card can fail later with an unplaceable connection error.
   */
  setTarget(taskId: string, target: SshTarget): SshEngineReply {
    const task = this.host.tasks.get(taskId)
    if (task === undefined) return { ok: false, code: 'task-not-found', error: `no task with id ${taskId}` }
    if (task.archivedAt !== undefined) return { ok: false, code: 'task-archived', error: `task ${taskId} is archived` }
    if (this.hostByAlias(target.host) === undefined) {
      return { ok: false, code: 'host-not-configured', error: `dsh-ssh has no host with alias "${target.host}"` }
    }
    const payload = this.payloadOf(taskId)
    if (payload !== undefined && liveRunOf(payload) !== undefined) {
      return { ok: false, code: 'run-active', error: `cannot change the SSH target of task ${taskId} while a run is queued or running` }
    }
    const next: HostSshPayload = payload === undefined
      ? { updatedAt: this.now(), history: [], target }
      : { ...payload, target }
    if (!this.writePayload(taskId, next)) {
      return { ok: false, code: 'payload-refused', error: 'the board refused the target' }
    }
    this.publishSummary()
    return { ok: true, taskId, message: 'target pinned' }
  }

  /**
   * Preflight precedes creation and the target is stored in the same write, so a
   * refusal leaves no unbound or half-created card.
   */
  async createBound(
    draft: { title: string; prompt: string; description?: string; workspaceId?: string; parentId?: string },
    target: SshTarget,
    options: { preflight?: boolean } = {},
  ): Promise<SshEngineReply> {
    if (options.preflight !== false) {
      const failure = await this.preflight(target)
      if (failure !== undefined) return { ok: false, code: failure.code, error: `${failure.message}. ${failure.hint}` }
    } else if (this.hostByAlias(target.host) === undefined) {
      return { ok: false, code: 'host-unreachable', error: `dsh-ssh has no host with alias "${target.host}"` }
    }
    try {
      const task = this.host.tasks.create({
        title: draft.title,
        description: draft.description ?? '',
        prompt: draft.prompt,
        ...(draft.workspaceId === undefined ? {} : { workspaceId: draft.workspaceId }),
        ...(draft.parentId === undefined ? {} : { parentId: draft.parentId }),
      }, { payload: writeHostPayload({ updatedAt: this.now(), history: [], target }, this.now()) })
      this.publishSummary()
      return { ok: true, taskId: task.id, message: 'card created with its target' }
    } catch (error) {
      return { ok: false, code: 'create-refused', error: error instanceof Error ? error.message : String(error) }
    }
  }

  async runCard(taskId: string): Promise<SshEngineReply> {
    const target = this.targetOf(taskId)
    if (target === undefined) return { ok: false, code: 'no-target', error: `task ${taskId} pins no SSH target` }
    if (target.mode !== 'direct') {
      return { ok: false, code: 'proxy-mode', error: 'a proxy card runs in a local session: start it from the board with task_board_run' }
    }
    const seat = this.seat?.()
    if (seat === undefined) return { ok: false, code: 'board-unavailable', error: 'this board revision serves no action applier' }
    try {
      await seat.apply(this.uuid(), { kind: 'run', taskId }, 'ssh')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const coded = /^([a-z][a-z0-9-]*): ([\s\S]+)$/.exec(message)
      return coded === null ? { ok: false, code: 'run-refused', error: message } : { ok: false, code: coded[1] as string, error: coded[2] as string }
    }
    return { ok: true, taskId, ...(this.reserved.get(taskId) === undefined ? {} : { runId: this.reserved.get(taskId)?.runId }), message: 'run started' }
  }

  runNow(taskId: string): SshEngineReply {
    const target = this.targetOf(taskId)
    if (target === undefined) return { ok: false, code: 'no-target', error: `task ${taskId} pins no SSH target` }
    if (target.mode !== 'direct') {
      return { ok: false, code: 'proxy-mode', error: 'a proxy card runs in a local session: start it from the board, not from this tool' }
    }
    const seat = this.seat?.()
    if (seat === undefined) return { ok: false, code: 'board-unavailable', error: 'this board revision serves no action applier' }
    try {
      seat.apply(this.uuid(), { kind: 'run', taskId }, 'ssh')
    } catch (error) {
      return { ok: false, code: 'run-refused', error: error instanceof Error ? error.message : String(error) }
    }
    return { ok: true, taskId, message: 'run requested' }
  }

  /**
   * An in-flight instruction waits for settlement; a settled card re-enters the board
   * rerun gate so the adapter chooses resume or a fresh run.
   */
  async instruct(taskId: string, text: string, kind: 'follow-up' | 'rework'): Promise<SshEngineReply> {
    const task = this.host.tasks.get(taskId)
    if (task === undefined) return { ok: false, code: 'task-not-found', error: `no task with id ${taskId}` }
    if (task.archivedAt !== undefined) return { ok: false, code: 'task-archived', error: `task ${taskId} is archived` }
    const payload = this.payloadOf(taskId)
    if (payload === undefined || payload.target === undefined) {
      return { ok: false, code: 'no-target', error: `task ${taskId} pins no SSH target` }
    }
    if (payload.target.mode !== 'direct') {
      return { ok: false, code: 'proxy-mode', error: 'a proxy card runs in a local session: send follow-ups to that session instead' }
    }
    const trimmed = text.trim()
    if (trimmed === '') return { ok: false, code: 'empty-instruction', error: 'an instruction must not be blank' }
    if (payload.pending !== undefined) {
      return { ok: false, code: 'instruction-already-queued', error: 'an instruction is already queued for this card' }
    }
    const live = liveRunOf(payload)
    // Only an immediate settled run snapshots the resume session; an in-flight run
    // resolves the fresh session id after settlement.
    const previous = live === undefined ? latestSessionId(payload) : undefined
    const pending: SshPendingInstruction = {
      kind,
      text: trimmed,
      queuedAt: this.now(),
      ...(previous === undefined ? {} : { resumeSessionId: previous }),
    }
    const next: HostSshPayload = live === undefined
      ? { ...payload, pending }
      : { ...payload, pending, activeRun: { ...live, followUps: (live.followUps ?? 0) + 1 } }
    if (!this.writePayload(taskId, next)) {
      return { ok: false, code: 'payload-refused', error: 'the board refused the queued instruction' }
    }
    if (live !== undefined) {
      this.publishSummary()
      return { ok: true, taskId, runId: live.runId, phase: live.phase, message: 'queued behind the run in flight' }
    }
    const reentered = this.reenter(taskId, 'ssh-' + kind)
    if (!reentered.ok) {
      // Roll back a queued instruction when rerun is refused so it cannot hijack a later run.
      const latest = this.payloadOf(taskId)
      if (latest !== undefined && latest.pending?.queuedAt === pending.queuedAt) {
        const rolledBack: HostSshPayload = { ...latest }
        delete rolledBack.pending
        this.writePayload(taskId, rolledBack)
      }
      return reentered
    }
    return { ok: true, taskId, message: kind === 'rework' ? 'rework requested' : 'follow-up requested' }
  }

  cancel(taskId: string): SshEngineReply {
    const payload = this.payloadOf(taskId)
    const run = payload?.activeRun
    const target = payload?.target
    if (payload === undefined || run === undefined || target === undefined) {
      return { ok: false, code: 'no-run', error: `task ${taskId} has no remote run` }
    }
    if (isTerminalRunPhase(run.phase)) return { ok: false, code: 'no-run', error: `the run of task ${taskId} already settled` }
    // A cancelled run returns to todo without a verdict, matching a card dragged out of running.
    void this.stopRun(taskId, payload, target, run, { restore: true }).catch(error => { this.log('the cancel request failed', error) })
    return { ok: true, taskId, runId: run.runId, phase: 'cancelled', message: 'cancel requested' }
  }

  async refresh(taskId?: string, runId?: string, offset?: number): Promise<SshEngineReply> {
    if (runId !== undefined && taskId === undefined) {
      return { ok: false, code: 'task-required', error: 'a run is named inside its card: pass the taskId with the runId' }
    }
    if (taskId !== undefined) {
      if (runId !== undefined && findRun(this.payloadOf(taskId), runId) === undefined) {
        return { ok: false, code: 'unknown-run', error: `task ${taskId} has no run ${runId}` }
      }
      await this.replayLog(taskId, runId, offset ?? 0)
      const job = this.jobs.get(taskId)
      if (offset === undefined && job !== undefined && !this.polling && !this.settling.has(taskId)) {
        await this.pollJob(job)
      }
      this.publishSummary()
      return { ok: true, taskId, message: 'refreshed' }
    }
    await this.poll()
    for (const alias of this.aliasesInFlight()) await this.pump(alias)
    this.publishSummary()
    return { ok: true, taskId: '', message: 'refreshed every followed card' }
  }

  private async replayLog(taskId: string, runId?: string, offset = 0): Promise<void> {
    const payload = this.payloadOf(taskId)
    const target = payload?.target
    if (payload === undefined || target === undefined) return
    const run = (runId === undefined ? undefined : findRun(payload, runId))
      ?? payload.activeRun
      ?? payload.history[payload.history.length - 1]
    if (run === undefined) return
    try {
      const stateDir = await this.remote.stateDir(target.host)
      const page = await this.remote.tail({ alias: target.host, stateDir, runId: run.runId }, offset, LOG_WINDOW_BUDGET_BYTES + 1)
      const hasMore = byteLength(page.text) > LOG_WINDOW_BUDGET_BYTES
      this.logs.replay(taskId, run.runId, offset, page.text, hasMore)
    } catch (error) {
      this.log(`the log of run ${run.runId} could not be replayed`, error)
    }
  }

  async readLog(taskId: string, options: { runId?: string; offset?: number; limit?: number } = {}): Promise<SshLogPage> {
    const payload = this.payloadOf(taskId)
    const target = payload?.target
    if (payload === undefined || target === undefined) {
      return { ok: false, code: 'no-target', error: `task ${taskId} pins no SSH target` }
    }
    if (options.runId !== undefined && findRun(payload, options.runId) === undefined) {
      return { ok: false, code: 'unknown-run', error: `task ${taskId} has no run ${options.runId}` }
    }
    const runId = options.runId
      ?? payload.activeRun?.runId
      ?? payload.history[payload.history.length - 1]?.runId
    if (runId === undefined) return { ok: false, code: 'no-run', error: `task ${taskId} has never run remotely` }
    const offset = options.offset !== undefined && Number.isFinite(options.offset) && options.offset >= 0
      ? Math.trunc(options.offset)
      : 0
    const limit = options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
      ? Math.min(Math.trunc(options.limit), 128 * 1024)
      : 64 * 1024
    try {
      const stateDir = await this.remote.stateDir(target.host)
      const page = await this.remote.tail({ alias: target.host, stateDir, runId }, offset, limit + 1)
      const taken = takeWithinBudget(page.text, limit)
      const bytes = offset + taken.bytes
      return {
        ok: true,
        taskId,
        runId,
        offset,
        nextOffset: bytes,
        bytes,
        eof: byteLength(page.text) <= limit,
        text: taken.text,
      }
    } catch (error) {
      return { ok: false, code: 'log-unavailable', error: error instanceof Error ? error.message : String(error) }
    }
  }

  summary(): Record<string, unknown> {
    return this.buildSummary().document
  }

  /**
   * If the bounded document still exceeds its body budget, drop the log section so
   * every window waits for the next publish instead of overrunning the board ceiling.
   */
  private buildSummary(): { document: Record<string, unknown>; delivered: string[] } {
    const settings = this.settings()
    let running = 0
    let queued = 0
    let targets = 0
    const runs: Array<Record<string, unknown>> = []
    let linked: readonly { task: TaskRecord; payload: Record<string, unknown> }[] = []
    try {
      linked = this.host.tasks.linked() as readonly { task: TaskRecord; payload: Record<string, unknown> }[]
    } catch {
      linked = []
    }
    for (const entry of linked) {
      const payload = readHostPayload(entry.payload)
      if (payload?.target === undefined) continue
      targets += 1
      const run = payload.activeRun
      if (run?.phase === 'running') running += 1
      if (run?.phase === 'queued') queued += 1
      if (run !== undefined && runs.length < 20) {
        const untracked = this.untracked.get(entry.task.id)
        const files = untracked !== undefined && untracked.runId === run.runId ? untracked.files : undefined
        runs.push({
          taskId: entry.task.id,
          runId: run.runId,
          phase: run.phase,
          host: payload.target.host,
          ...(run.bytes === undefined ? {} : { bytes: run.bytes }),
          ...(files === undefined ? {} : { untrackedFiles: files }),
        })
      }
    }
    const delivery = this.logs.take()
    const document: Record<string, unknown> = {
      defaults: {
        host: settings.defaultHost,
        agent: settings.defaultAgent,
        mode: settings.defaultMode,
        perHostCap: settings.perHostCap,
      },
      targets,
      running,
      queued,
      runs,
      hosts: this.hosts().slice(0, 50).map(host => ({ alias: host.alias, host: host.host, user: host.user })),
      ...(Object.keys(delivery.logs).length === 0 ? {} : { logs: delivery.logs }),
    }
    if (byteLength(JSON.stringify(document)) > PUBLISH_BODY_LIMIT_BYTES) {
      delete document.logs
      return { document, delivered: [] }
    }
    return { document, delivered: delivery.delivered }
  }


  /**
   * The synchronous gate records the run and starts it on the next microtask because
   * the ledger commits the running column only after the handler returns.
   */
  private intercept(task: TaskRecord, _context: TaskBoardLaunchContext): TaskBoardLaunchDecision | undefined {
    if (this.disposed || !this.enabled()) return undefined
    const payload = readHostPayload(task.integrations?.[SSH_INTEGRATION_KEY])
    const target = payload?.target
    if (payload === undefined || target === undefined) return undefined
    const seat = this.seat?.()
    if (target.mode === 'proxy') return { kind: 'local', promptPreamble: proxyPreamble(task, target) }
    if (this.host.launch === undefined || seat === undefined) {
      // Fail closed: returning undefined would launch a remote-pinned card locally.
      this.log(`task ${task.id} pins a remote host but this board revision serves no launch interception or action applier, so it cannot run remotely`)
      return { kind: 'external' }
    }
    const live = liveRunOf(payload)
    // One run owns a card: refuse a second launch instead of overwriting the first.
    if (live !== undefined || this.reserved.has(task.id)) {
      return {
        kind: 'refuse',
        code: 'run-active',
        reason: `task ${task.id} already has a remote run in flight (${live?.runId ?? this.reserved.get(task.id)?.runId ?? 'starting'}); wait for it with task_board_ssh status (wait: true), or cancel it before running again`,
      }
    }
    // Reserve ids synchronously so the run tool can return them before remote work starts.
    this.reserved.set(task.id, { runId: this.newRunId(), executionId: this.uuid(), startedAt: this.now() })
    void this.openRun(task.id, target.host).catch(error => { this.log(`the remote run of task ${task.id} could not be opened`, error) })
    return { kind: 'external' }
  }

  private async openRun(taskId: string, alias: string): Promise<void> {
    await Promise.resolve()
    if (this.disposed) return
    const task = this.host.tasks.get(taskId)
    if (task === undefined || task.archivedAt !== undefined || task.status !== 'running') {
      this.reserved.delete(taskId)
      return
    }
    const payload = this.payloadOf(taskId)
    if (payload?.target === undefined) {
      this.reserved.delete(taskId)
      return
    }
    const live = liveRunOf(payload)
    if (live !== undefined) return
    const reservation = this.reserved.get(taskId)
    this.reserved.delete(taskId)
    const run: SshRunRecord = reservation === undefined
      ? { runId: this.newRunId(), phase: 'queued', startedAt: this.now() }
      : { runId: reservation.runId, phase: 'queued', startedAt: reservation.startedAt, executionId: reservation.executionId }
    this.rememberRun(taskId, alias, run.runId, payload.target)
    if (!this.writePayload(taskId, { ...payload, activeRun: run })) return
    await this.pump(alias)
    this.publishSummary()
  }

  private rememberRun(taskId: string, alias: string, runId: string, target?: SshTarget): void {
    const existing = this.known.get(taskId)
    if (existing !== undefined) {
      existing.alias = alias
      if (target !== undefined) existing.target = target
      existing.runIds.add(runId)
      return
    }
    this.known.set(taskId, {
      alias,
      ...(target === undefined ? {} : { target }),
      runIds: new Set([runId]),
    })
  }

  private priorWorktreeRunId(payload: HostSshPayload): string | undefined {
    for (let index = payload.history.length - 1; index >= 0; index -= 1) {
      const record = payload.history[index]
      if (record === undefined) continue
      if (record.branch !== undefined && record.branch.startsWith('dsh-task/')) {
        return record.branch.slice('dsh-task/'.length)
      }
      if (record.phase === 'succeeded' || record.phase === 'failed') {
        return record.runId
      }
    }
    return undefined
  }


  private aliasesInFlight(): string[] {
    const aliases = new Set<string>()
    for (const entry of this.linkedEntries()) {
      const target = entry.payload?.target
      if (target === undefined) continue
      if (liveRunOf(entry.payload as HostSshPayload) === undefined) continue
      aliases.add(target.host)
    }
    return [...aliases]
  }

  private linkedEntries(): Array<{ task: TaskRecord; payload: HostSshPayload | undefined }> {
    let linked: readonly { task: TaskRecord; payload: Record<string, unknown> }[] = []
    try {
      linked = this.host.tasks.linked() as readonly { task: TaskRecord; payload: Record<string, unknown> }[]
    } catch (error) {
      this.log('the linked cards could not be read', error)
      return []
    }
    return linked.map(entry => ({ task: entry.task, payload: readHostPayload(entry.payload) }))
  }

  private async pump(alias: string): Promise<void> {
    if (this.disposed || !this.enabled()) return
    if (this.pumping.has(alias)) {
      this.pumpAgain.add(alias)
      return
    }
    this.pumping.add(alias)
    try {
      do {
        this.pumpAgain.delete(alias)
        await this.admit(alias)
      } while (this.pumpAgain.has(alias) && !this.disposed)
    } finally {
      this.pumping.delete(alias)
    }
  }

  private async admit(alias: string): Promise<void> {
    const cap = this.settings().perHostCap
    const queued: SshQueueEntry[] = []
    let running = 0
    for (const entry of this.linkedEntries()) {
      const target = entry.payload?.target
      const run = entry.payload?.activeRun
      if (target === undefined || run === undefined || target.host !== alias) continue
      this.rememberRun(entry.task.id, alias, run.runId, target)
      if (run.phase === 'running') {
        running += 1
        this.logs.adopt(entry.task.id, run.runId, run.bytes ?? 0)
        if (!this.jobs.has(entry.task.id)) {
          this.jobs.set(entry.task.id, {
            taskId: entry.task.id,
            runId: run.runId,
            alias,
            target,
            workspaceRunId: run.runId,
            abort: new AbortController(),
            failures: 0,
            degraded: false,
            starting: false,
          })
        }
        continue
      }
      if (run.phase === 'queued') queued.push({ taskId: entry.task.id, runId: run.runId, startedAt: run.startedAt })
    }
    const admission = admitRuns(queued, running, cap)
    for (const entry of admission.start) {
      void this.startRun(alias, entry.taskId, entry.runId).catch(error => {
        this.log(`the run ${entry.runId} of task ${entry.taskId} could not be started`, error)
      })
    }
  }

  private async startRun(alias: string, taskId: string, runId: string): Promise<void> {
    if (this.disposed || !this.enabled()) return
    const task = this.host.tasks.get(taskId)
    const payload = this.payloadOf(taskId)
    const run = payload?.activeRun
    const target = payload?.target
    if (task === undefined || task.archivedAt !== undefined || task.status !== 'running') return
    if (payload === undefined || run === undefined || target === undefined) return
    if (run.runId !== runId || run.phase !== 'queued') return
    const settings = this.settings()
    const pending = payload.pending
    const reusedWorktree = pending !== undefined && target.workspace.kind === 'git'
      ? this.priorWorktreeRunId(payload)
      : undefined
    const workspaceRunId = reusedWorktree ?? runId
    const abort = new AbortController()
    const job: SshJob = {
      taskId,
      runId,
      alias,
      target,
      workspaceRunId,
      abort,
      failures: 0,
      degraded: false,
      starting: true,
    }
    this.jobs.set(taskId, job)
    this.rememberRun(taskId, alias, runId, target)
    this.logs.adopt(taskId, runId, run.bytes ?? 0)
    this.writePayload(taskId, withActiveRun(payload, { ...run, phase: 'running' }))
    const templates = agentTemplates(target.agent, settings)
    const resumeSession = pending === undefined ? undefined : pending.resumeSessionId ?? latestSessionId(payload)
    const resumed = pending !== undefined && resumeSession !== undefined && agentResumeSupported(target.agent.kind, templates)
    job.degraded = pending !== undefined && !resumed
    const isCancelledOrSuperseded = (): boolean => (
      this.disposed
      || abort.signal.aborted
      || this.cancelRequested(alias, runId)
      || this.payloadOf(taskId)?.activeRun?.runId !== runId
    )
    try {
      const stateDir = await this.remote.stateDir(alias)
      if (isCancelledOrSuperseded()) { this.jobs.delete(taskId); return }
      await this.remote.installLauncher({ alias, stateDir })
      if (isCancelledOrSuperseded()) { this.jobs.delete(taskId); return }
      const prepared = await this.prepareWorkspace(target, runId, {
        signal: abort.signal,
        ...(reusedWorktree === undefined ? {} : { reuseWorktreeRunId: reusedWorktree }),
      })
      if (isCancelledOrSuperseded()) { this.jobs.delete(taskId); return }
      if (prepared.untrackedFiles !== undefined) {
        this.untracked.set(taskId, { runId, files: prepared.untrackedFiles })
      }
      const promptFile = runFilePath(stateDir, runId, 'prompt.txt')
      const input: SshAgentRunInput = {
        agent: target.agent.kind,
        promptFile,
        cwd: prepared.cwd,
        ...(resumed && resumeSession !== undefined ? { resumeSessionId: resumeSession } : {}),
      }
      const command = agentCommandLine(input, templates)
      const prompt = runPrompt(task, pending, this.previousSummary(payload), resumed)
      await this.remote.writeRunFiles({ alias, stateDir, runId }, {
        prompt,
        command,
        cwd: prepared.cwd,
        spec: {
          runId,
          taskId,
          host: alias,
          mode: target.mode,
          agent: target.agent.kind,
          workspace: target.workspace.kind,
          workspaceRunId,
          resumed,
          degraded: job.degraded,
          startedAt: run.startedAt,
        },
      })
      if (isCancelledOrSuperseded()) {
        this.jobs.delete(taskId)
        return
      }
      let status = await this.remote.start({ alias, stateDir, runId })
      job.starting = false
      // Cancellation can race remote.start; stop the new process instead of leaving an orphan.
      if (isCancelledOrSuperseded()) {
        this.jobs.delete(taskId)
        try {
          await this.remote.cancel({ alias, stateDir, runId })
        } catch (cancelError) {
          this.log(`late cancel of run ${runId} on ${alias} failed`, cancelError)
        }
        return
      }
      if (status.state !== 'running' && status.state !== 'exited') {
        try {
          status = await this.remote.status({ alias, stateDir, runId })
        } catch (error) {
          this.log(`the state of run ${runId} could not be confirmed after an inconclusive start`, error)
        }
      }
      const current = this.payloadOf(taskId)
      if (isCancelledOrSuperseded() || current?.activeRun?.runId !== runId) {
        this.jobs.delete(taskId)
        try {
          await this.remote.cancel({ alias, stateDir, runId })
        } catch {  }
        return
      }
      if (status.state === 'running' || status.state === 'exited') {
        this.writePayload(taskId, {
          ...current,
          activeRun: { ...(current.activeRun as SshRunRecord), phase: 'running', ...(status.bytes === undefined ? {} : { bytes: status.bytes }) },
          pending: undefined,
        })
      } else {
        await this.settle(taskId, job, status)
      }
    } catch (error) {
      if (isCancelledOrSuperseded()) {
        this.jobs.delete(taskId)
        return
      }
      this.log(`the run ${runId} of task ${taskId} could not be prepared on ${alias}`, error)
      await this.settle(taskId, job, { state: 'lost' }, error)
    }
    this.publishSummary()
  }

  private async prepareWorkspace(
    target: SshTarget,
    runId: string,
    options: { signal?: AbortSignal; reuseWorktreeRunId?: string } = {},
  ): Promise<{ cwd: string; untrackedFiles?: number }> {
    const strategy = this.strategyFor(target)
    const prepared = await strategy.prepare(await this.workspaceRun(target, runId, options))
    if (typeof prepared.cwd !== 'string' || !prepared.cwd.startsWith('/')) {
      throw new Error(`the ${target.workspace.kind} workspace strategy returned no absolute working directory`)
    }
    const untrackedFiles = readUntrackedFiles(prepared)
    return untrackedFiles === undefined ? { cwd: prepared.cwd } : { cwd: prepared.cwd, untrackedFiles }
  }

  private strategyFor(target: SshTarget): SshWorkspaceStrategy {
    const strategy = this.workspaces?.(target.workspace)
    if (strategy === undefined) {
      throw new Error(`this deployment serves no workspace strategy for "${target.workspace.kind}", so the run has nowhere to work`)
    }
    return strategy
  }

  private async workspaceRun(
    target: SshTarget,
    runId: string,
    options: { signal?: AbortSignal; reuseWorktreeRunId?: string } = {},
  ): Promise<SshWorkspaceRun> {
    const run: SshWorkspaceRun = {
      runId,
      host: target.host,
      stateDir: await this.remote.stateDir(target.host),
      ssh: this.ssh,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.reuseWorktreeRunId === undefined ? {} : { reuseWorktreeRunId: options.reuseWorktreeRunId }),
    }
    if (target.workspace.kind === 'git') {
      const source = target.workspace.source
      run.source = source
      if (source.kind === 'workspace') {
        const repository = this.localRepository?.(source.workspaceId)
        if (repository !== undefined && repository !== '') run.localRepository = repository
      }
    }
    return run
  }


  private async poll(): Promise<void> {
    // Read the live switch every pass so settings delivered without unloading stop polling at once.
    if (this.disposed || this.polling || !this.enabled()) return
    this.polling = true
    try {
      const jobs = [...this.jobs.values()]
      let cursor = 0
      const worker = async (): Promise<void> => {
        while (!this.disposed) {
          const index = cursor
          cursor += 1
          const job = jobs[index]
          if (job === undefined) return
          try {
            await this.pollJob(job)
          } catch (error) {
            this.log(`polling run ${job.runId} of task ${job.taskId} failed`, error)
          }
        }
      }
      const workers = Array.from({ length: Math.min(this.pollConcurrency, jobs.length) }, () => worker())
      await Promise.all(workers)
    } finally {
      this.polling = false
      this.publishSummary()
    }
  }

  private async pollJob(job: SshJob): Promise<void> {
    if (this.settling.has(job.taskId)) return
    const task = this.host.tasks.get(job.taskId)
    const payload = task === undefined ? undefined : this.payloadOf(job.taskId)
    const run = payload?.activeRun
    const target = job.target
    if (task === undefined || payload === undefined || run === undefined || run.runId !== job.runId) {
      this.jobs.delete(job.taskId)
      return
    }
    let status: LauncherStatus
    let page: SshTailPage | undefined
    const cursor = this.logs.cursor(job.taskId, run.runId) ?? run.bytes ?? 0
    try {
      const stateDir = await this.remote.stateDir(job.alias)
      const ref = { alias: job.alias, stateDir, runId: run.runId }
      if (typeof this.remote.statusAndTail === 'function') {
        const merged = await this.remote.statusAndTail(ref, cursor, LOG_WINDOW_BUDGET_BYTES)
        status = merged.status
        page = merged.page
      } else {
        status = await this.remote.status(ref)
      }
    } catch (error) {
      job.failures += 1
      this.log(`the state of run ${run.runId} could not be read (${String(job.failures)} in a row)`, error)
      if (job.failures >= LOST_AFTER_FAILURES) await this.settle(job.taskId, job, { state: 'lost' })
      return
    }
    job.failures = 0
    if (job.starting && (status.state === 'missing' || status.state === 'lost')) {
      return
    }
    if (status.state === 'running') {
      const bytes = status.bytes ?? run.bytes
      if (bytes !== undefined && bytes !== run.bytes) {
        const current = this.payloadOf(job.taskId)
        if (current?.activeRun?.runId === run.runId) this.writePayload(job.taskId, withActiveRun(current, { ...run, bytes, lastActivityAt: this.now() }))
      }
      if (page !== undefined) {
        if ((bytes ?? 0) > cursor && page.text !== '') this.logs.push(job.taskId, run.runId, cursor, page.text, bytes ?? 0)
      } else {
        await this.readLogIncrement(job.taskId, target, run, bytes ?? 0)
      }
      return
    }
    if (status.state === 'unknown') {
      job.failures += 1
      this.log(`the launcher answered run ${run.runId} with something this build does not read`)
      if (job.failures >= LOST_AFTER_FAILURES) await this.settle(job.taskId, job, { state: 'lost' })
      return
    }
    await this.settle(job.taskId, job, status)
  }

  private async readLogIncrement(taskId: string, target: SshTarget, run: SshRunRecord, remoteBytes: number): Promise<void> {
    const cursor = this.logs.cursor(taskId, run.runId) ?? run.bytes ?? 0
    if (remoteBytes <= cursor) return
    try {
      const stateDir = await this.remote.stateDir(target.host)
      const page = await this.remote.tail({ alias: target.host, stateDir, runId: run.runId }, cursor, LOG_WINDOW_BUDGET_BYTES)
      if (page.text !== '') this.logs.push(taskId, run.runId, cursor, page.text, remoteBytes)
    } catch (error) {
      this.log(`the log of run ${run.runId} could not be read`, error)
    }
  }


  private async settle(taskId: string, job: SshJob, status: LauncherStatus, failure?: unknown): Promise<void> {
    if (this.settling.has(taskId)) return
    this.jobs.delete(taskId)
    this.settling.add(taskId)
    try {
      const task = this.host.tasks.get(taskId)
      const payload = this.payloadOf(taskId)
      const run = payload?.activeRun
      const target = job.target
      const runAlias = job.alias
      if (task === undefined || payload === undefined || run === undefined || run.runId !== job.runId) return
      let cancelled = this.cancelRequested(runAlias, run.runId) || status.state === 'cancelled'
      let text = ''
      let tailOffset = 0
      let bytes = status.bytes ?? run.bytes ?? 0
      try {
        const stateDir = await this.remote.stateDir(runAlias)
        tailOffset = Math.max(0, bytes - PARSE_WINDOW)
        const page = await this.remote.tail({ alias: runAlias, stateDir, runId: run.runId }, tailOffset, PARSE_WINDOW)
        text = page.text
        bytes = Math.max(bytes, page.bytes)
        const cursor = this.logs.cursor(taskId, run.runId) ?? 0
        if (bytes > cursor) {
          if (cursor >= tailOffset && text !== '') {
            this.logs.push(taskId, run.runId, cursor, sliceFromByte(text, cursor - tailOffset), bytes)
          } else {
            try {
              const inc = await this.remote.tail({ alias: runAlias, stateDir, runId: run.runId }, cursor, LOG_WINDOW_BUDGET_BYTES)
              if (inc.text !== '') this.logs.push(taskId, run.runId, cursor, inc.text, bytes)
            } catch {  }
          }
        }
      } catch (error) {
        this.log(`the log of run ${run.runId} could not be read`, error)
      }
      const parsed = readAgentOutput({ agent: target.agent.kind, promptFile: '', cwd: '' }, parseWindow(text))
      cancelled = cancelled || this.cancelRequested(runAlias, run.runId) || this.disposed
      const collection = cancelled
        ? {}
        : await this.collectWorkspace(target, run.runId, job.workspaceRunId)
      cancelled = cancelled || this.cancelRequested(runAlias, run.runId)
      if (this.disposed) return
      // Re-check ownership after every await so slow collection cannot overwrite a cancel,
      // manual move, archive or newer run.
      const taskAfterAwait = this.host.tasks.get(taskId)
      const currentAfterAwait = this.payloadOf(taskId)
      if (taskAfterAwait === undefined || currentAfterAwait === undefined || currentAfterAwait.activeRun?.runId !== run.runId) return
      if (cancelled || taskAfterAwait.archivedAt !== undefined || taskAfterAwait.status !== 'running') {
        if (!cancelled) {
          const stopped: SshRunRecord = {
            runId: run.runId,
            phase: 'cancelled',
            startedAt: run.startedAt,
            finishedAt: this.now(),
            ...(bytes > 0 ? { bytes } : {}),
            ...(status.exitCode === undefined ? {} : { exitCode: status.exitCode }),
          }
          const nextCancelled = withSettledRun(currentAfterAwait, stopped)
          delete nextCancelled.pending
          this.writePayload(taskId, nextCancelled)
        }
        return
      }

      const collectionError = collection.error
      const basePhase = this.phaseOf(cancelled, status, parsed.outcome)
      const phase: SshRunPhase = collectionError !== undefined && basePhase === 'succeeded' ? 'failed' : basePhase
      const rawSummary = parsed.outcome?.ok === true ? bound(parsed.outcome.text, SSH_SUMMARY_MAX_LENGTH) : undefined
      const summary = rawSummary !== undefined && rawSummary !== '' ? rawSummary : undefined
      let rawError: string | undefined
      if (failure !== undefined) {
        rawError = bound(failure instanceof Error ? failure.message : String(failure), SSH_ERROR_MAX_LENGTH)
      } else if (collectionError !== undefined) {
        rawError = bound(collectionError, SSH_ERROR_MAX_LENGTH)
      } else if ((parsed.outcome !== undefined && !parsed.outcome.ok) || phase === 'failed') {
        let stderrHint = ''
        if (status.exitCode !== undefined && status.exitCode !== 0) {
          try {
            const stateDir = await this.remote.stateDir(runAlias)
            stderrHint = await this.remote.stderr({ alias: runAlias, stateDir, runId: run.runId }, 512)
          } catch {  }
        }
        const baseMessage = parsed.outcome !== undefined && !parsed.outcome.ok
          ? parsed.outcome.error
          : `the remote agent exited with code ${String(status.exitCode ?? 'none')}`
        const detail = stderrHint !== ''
          ? `${baseMessage} (exit ${String(status.exitCode)}: ${stderrHint})`
          : baseMessage
        rawError = bound(detail, SSH_ERROR_MAX_LENGTH)
      } else if (status.state === 'lost' || status.state === 'missing') {
        rawError = 'the remote run disappeared: its process and its exit record were both gone'
      }
      const errorText = rawError !== undefined && rawError !== '' ? rawError : undefined
      const sessionId = parsed.sessionId !== undefined && parsed.sessionId !== '' ? parsed.sessionId : undefined
      const branch = collection.branch !== undefined && collection.branch !== '' ? collection.branch : undefined
      const settled: SshRunRecord = {
        runId: run.runId,
        phase,
        startedAt: run.startedAt,
        finishedAt: this.now(),
        bytes,
        ...(status.exitCode === undefined ? {} : { exitCode: status.exitCode }),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(branch === undefined ? {} : { branch }),
        ...(run.followUps === undefined ? {} : { followUps: run.followUps }),
        ...(summary === undefined ? {} : { summary }),
        ...(errorText === undefined ? {} : { error: errorText }),
        ...(run.executionId === undefined ? {} : { executionId: run.executionId }),
        ...(run.lastActivityAt === undefined ? {} : { lastActivityAt: run.lastActivityAt }),
        ...(errorText === undefined || phase === 'succeeded' ? {} : { errorCode: failureCode(phase, status, collectionError !== undefined, failure !== undefined) }),
      }
      const untracked = this.untracked.get(taskId)
      const note = untrackedNote(untracked !== undefined && untracked.runId === run.runId ? untracked.files : undefined)
      this.recordOutcome(task, settled, job.degraded, note)
      this.untracked.delete(taskId)
      const current = this.payloadOf(taskId)
      if (current !== undefined) this.writePayload(taskId, withSettledRun(current, settled))
      if (current?.pending !== undefined) this.reenter(taskId, 'ssh-follow-up')
      await this.pump(runAlias)
    } finally {
      this.settling.delete(taskId)
      this.publishSummary()
    }
  }

  private phaseOf(cancelled: boolean, status: LauncherStatus, outcome: { ok: boolean } | undefined): SshRunPhase {
    if (cancelled) return 'cancelled'
    if (status.state === 'lost' || status.state === 'missing' || status.state === 'not-running' || status.state === 'unknown') return 'lost'
    if (outcome !== undefined && !outcome.ok) return 'failed'
    if (status.state === 'exited' && status.exitCode === 0) return 'succeeded'
    return 'failed'
  }

  private recordOutcome(task: TaskRecord, run: SshRunRecord, degraded: boolean, note = ''): void {
    if (run.phase === 'cancelled') return
    if (alreadyRecorded(task, run.runId)) return
    const seat = this.seat?.()
    if (seat === undefined) {
      this.log(`the verdict of run ${run.runId} has nowhere to go: this board revision serves no action applier`)
      return
    }
    const marker = degraded ? SSH_DEGRADED_SUMMARY_MARKER + ' ' : ''
    // Reserve the workspace note before cutting agent text so a long summary cannot push it out.
    const room = Math.max(0, SSH_SUMMARY_MAX_LENGTH - marker.length - (note === '' ? 0 : note.length + 1))
    const text = run.phase === 'succeeded' ? run.summary : (run.error ?? run.summary)
    const body = text === undefined ? '' : bound(text, room)
    const composed = [marker + body, note].filter(part => part !== '').join(' ')
    const summary = composed === '' ? undefined : bound(composed, SSH_SUMMARY_MAX_LENGTH)
    try {
      seat.apply(this.uuid(), {
        kind: 'record-external-outcome',
        taskId: task.id,
        result: run.phase === 'succeeded' ? 'succeeded' : 'failed',
        initiatedBy: SSH_INITIATOR_PREFIX + run.runId,
        ...(summary === undefined ? {} : { summary }),
        startedAt: run.startedAt,
        ...(run.executionId === undefined ? {} : { executionId: run.executionId }),
        ...(run.phase === 'succeeded' || run.errorCode === undefined ? {} : { errorCode: run.errorCode, retryHint: retryHintFor(run.errorCode) }),
      }, 'ssh')
    } catch (error) {
      this.log(`the board refused the verdict of run ${run.runId}`, error)
    }
  }

  private async collectWorkspace(
    target: SshTarget,
    runId: string,
    workspaceRunId: string = runId,
  ): Promise<{ branch?: string; error?: string }> {
    const strategy = this.workspaces?.(target.workspace)
    if (strategy === undefined) return {}
    try {
      const collection: SshWorkspaceCollection = await strategy.collect(
        await this.workspaceRun(target, runId, {
          ...(workspaceRunId === runId ? {} : { reuseWorktreeRunId: workspaceRunId }),
        }),
      )
      return collection.branch === undefined ? {} : { branch: collection.branch }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.log(`the result of run ${runId} could not be collected`, error)
      const branchHint = target.workspace.kind === 'git' ? ` (remote branch dsh-task/${workspaceRunId} on ${target.host})` : ''
      return { error: `workspace collection failed${branchHint}: ${reason}` }
    }
  }

  private previousSummary(payload: HostSshPayload): string | undefined {
    for (let index = payload.history.length - 1; index >= 0; index -= 1) {
      const record = payload.history[index]
      const text = record?.summary ?? record?.error
      if (text !== undefined && text !== '') return text
    }
    return undefined
  }


  private async onStatusChanged(event: TaskBoardStatusChangedEvent): Promise<void> {
    if (this.disposed || event.previous !== 'running') return
    const task = this.host.tasks.get(event.taskId)
    if (task === undefined) return
    const payload = this.payloadOf(event.taskId)
    const run = payload?.activeRun
    const target = payload?.target
    if (payload === undefined || run === undefined || target === undefined) return
    if (isTerminalRunPhase(run.phase)) return
    if (alreadyRecorded(task, run.runId)) return
    await this.stopRun(event.taskId, payload, target, run, { restore: false })
  }

  private async stopRun(
    taskId: string,
    payload: HostSshPayload,
    target: SshTarget,
    run: SshRunRecord,
    options: { restore: boolean },
  ): Promise<void> {
    const activeJob = this.jobs.get(taskId)
    activeJob?.abort.abort()
    this.jobs.delete(taskId)
    const cancelAlias = activeJob?.alias ?? target.host
    this.cancelRequests.add(cancelAlias + '/' + run.runId)
    const cancelled: SshRunRecord = {
      runId: run.runId,
      phase: 'cancelled',
      startedAt: run.startedAt,
      finishedAt: this.now(),
      ...(run.exitCode === undefined ? {} : { exitCode: run.exitCode }),
      ...(run.bytes === undefined ? {} : { bytes: run.bytes }),
      ...(run.sessionId === undefined ? {} : { sessionId: run.sessionId }),
    }
    const next = withSettledRun(payload, cancelled)
    delete next.pending
    this.writePayload(taskId, next)
    if (run.phase === 'running') {
      try {
        const stateDir = await this.remote.stateDir(cancelAlias)
        await this.remote.cancel({ alias: cancelAlias, stateDir, runId: run.runId })
      } catch (error) {
        this.log(`the remote run ${run.runId} could not be cancelled`, error)
      }
    }
    // A provider-initiated cancel returns the card to todo; a board-driven move already chose its column.
    if (options.restore) this.restoreToTodo(taskId, run.runId)
    await this.pump(cancelAlias)
    this.publishSummary()
  }

  private restoreToTodo(taskId: string, runId: string): void {
    // Restore only while the stopped run still owns the running card; a manual move or newer run wins.
    const task = this.host.tasks.get(taskId)
    if (task === undefined || task.archivedAt !== undefined || task.status !== 'running') return
    const latest = this.payloadOf(taskId)
    if (latest !== undefined && liveRunOf(latest) !== undefined) return
    try {
      this.host.tasks.setStatus(taskId, 'todo', SSH_INITIATOR_PREFIX + runId)
    } catch (error) {
      this.log(`task ${taskId} could not be put back in the todo column after its run was cancelled`, error)
    }
  }

  private async onTaskDeleted(event: TaskBoardTaskDeletedEvent): Promise<void> {
    if (this.disposed) return
    const job = this.jobs.get(event.taskId)
    job?.abort.abort()
    this.jobs.delete(event.taskId)
    this.logs.remove(event.taskId)
    this.untracked.delete(event.taskId)
    const known = this.known.get(event.taskId)
    this.known.delete(event.taskId)
    const alias = known?.alias ?? job?.alias
    const target = known?.target ?? job?.target
    const runIds = new Set<string>(known?.runIds ?? [])
    if (job !== undefined) {
      runIds.add(job.runId)
      runIds.add(job.workspaceRunId)
    }
    if (alias === undefined || runIds.size === 0) return
    try {
      const stateDir = await this.remote.stateDir(alias)
      const strategy = target !== undefined && target.workspace.kind === 'git' ? this.workspaces?.(target.workspace) : undefined
      for (const runId of runIds) {
        try {
          await this.remote.cancel({ alias, stateDir, runId })
        } catch (error) {
          this.log(`the run ${runId} of the deleted task ${event.taskId} could not be cancelled`, error)
        }
        try {
          await this.remote.removeRun({ alias, stateDir, runId })
        } catch (error) {
          this.log(`the remote run directory ${runId} of the deleted task ${event.taskId} could not be removed`, error)
        }
        if (strategy?.cleanup !== undefined && target !== undefined) {
          try {
            await strategy.cleanup(await this.workspaceRun(target, runId))
          } catch (error) {
            this.log(`the remote workspace ${runId} of the deleted task ${event.taskId} could not be removed`, error)
          }
        }
      }
      await this.pump(alias)
    } catch (error) {
      this.log(`the remote run directory of the deleted task ${event.taskId} could not be removed`, error)
    }
  }

  private reenter(taskId: string, initiator: string): SshEngineReply {
    const seat = this.seat?.()
    if (seat === undefined) return { ok: false, code: 'board-unavailable', error: 'this board revision serves no action applier' }
    try {
      seat.apply(this.uuid(), { kind: 'rerun', taskId }, initiator)
      return { ok: true, taskId, message: 'run requested' }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.log(`task ${taskId} could not be sent back into its intercepting run`, error)
      return { ok: false, code: 'rerun-refused', error: message }
    }
  }


  /**
   * Records unfinished verdicts first, polls live runs, then serves queued runs in order.
   */
  private async reconcile(): Promise<void> {
    if (this.disposed) return
    const aliases = new Set<string>()
    for (const entry of this.linkedEntries()) {
      const target = entry.payload?.target
      if (entry.payload === undefined || target === undefined) continue
      for (const historic of entry.payload.history) {
        this.rememberRun(entry.task.id, target.host, historic.runId, target)
      }
      const run = entry.payload.activeRun
      if (run === undefined) continue
      aliases.add(target.host)
      this.rememberRun(entry.task.id, target.host, run.runId, target)
      if (run.phase === 'queued') continue
      if (!isTerminalRunPhase(run.phase)) {
        this.jobs.set(entry.task.id, {
          taskId: entry.task.id,
          runId: run.runId,
          alias: target.host,
          target,
          workspaceRunId: run.runId,
          abort: new AbortController(),
          failures: 0,
          degraded: false,
          starting: false,
        })
        this.logs.adopt(entry.task.id, run.runId, run.bytes ?? 0)
        continue
      }
      this.recordOutcome(entry.task, run, false)
      this.writePayload(entry.task.id, withSettledRun(entry.payload, run))
    }
    await this.poll()
    for (const alias of aliases) await this.pump(alias)
  }


  private writePayload(taskId: string, next: HostSshPayload): boolean {
    try {
      if (typeof this.host.integration.read === 'function') {
        const current = this.host.integration.read(taskId)
        if (current !== undefined && payloadBodyKey(current) === payloadBodyKey(next)) return true
      }
    } catch {  }
    try {
      this.host.integration.write(taskId, writeHostPayload(next, this.now()))
      return true
    } catch (error) {
      this.log(`the payload of task ${taskId} was refused`, error)
      return false
    }
  }

  private publishSummary(): void {
    if (this.disposed) return
    const { document, delivered } = this.buildSummary()
    // Mark windows delivered only after publish succeeds; a refusal keeps them for the next pass.
    try {
      this.host.publish(document)
    } catch (error) {
      this.log('the summary was refused', error)
      return
    }
    this.logs.markDelivered(delivered)
  }

  private newRunId(): string {
    return 'run-' + this.now().toString(36) + '-' + this.uuid().replace(/[^A-Za-z0-9]/g, '').slice(0, 12)
  }

  private cancelRequested(alias: string, runId: string): boolean {
    return this.cancelRequests.has(alias + '/' + runId)
  }
}
