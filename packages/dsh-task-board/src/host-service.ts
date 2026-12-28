import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'
import { DEFAULT_RUN_LAUNCH_WIDTH, normalizeRunLaunchWidth } from './core/launch-width.ts'
import { DEFAULT_SPEND_BUDGET_TOKENS, spendCapMessage, spendCapReached } from './core/spend-budget.ts'
import { usedTokensToday } from './host-spend.ts'
import { DEFAULT_SESSION_POLL_SECONDS, normalizeSessionPollSeconds, sessionPollMs } from './core/poll-cadence.ts'
import { newestSettledSessionId, reusableSessionId } from './core/session-reuse.ts'
import { LaunchAdmissionQueue, type QueuedLaunch } from './host/launch-admission.ts'
import { HostTaskLedger, type OpenedRun, type OpenExecutionReference } from './host-ledger.ts'
import { HostExecutionRunner, SessionLaunchError, findModelSelectionError, type GatewayPeer, type SessionCommandDispatcher, type SessionSummary, type TaskBoardWorkspaceRegistry } from './host-runner.ts'
import { DEFAULT_PARENT_DISPATCH_PRESET, resolveParentDispatchPreset } from './core/subtask.ts'
import { workspaceOwningSession } from './core/workspace-target.ts'
import { PowerInhibitor } from './power-inhibitor.ts'
import { TASK_BOARD_SCHEMA_VERSION, type TaskBoardAction, type TaskBoardEventPayload, type TaskBoardSnapshot } from './protocol.ts'
import { projectSnapshotForWire } from './core/wire-projection.ts'
import type { CardDefaults } from './core/card-defaults.ts'
import { TaskBoardExtensionRegistry, type TaskBoardExtensionLogger } from './host/extension-registry.ts'
import type { TaskBoardExtension, TaskBoardLaunchTrigger } from './core/extension.ts'
import { hasOpenExecution, isTaskPermission, normalizeTargetId, type ExecutionOutcome, type ExecutionSummary, type ScheduleMode, type TaskRecord, type TaskStatus } from './core/tasks.ts'
import type { ModelCatalogView } from './core/model-catalog.ts'
import type { TaskPermission } from './core/handover.ts'
import type { TaskAttachment } from './core/attachment.ts'
import {
  TaskBoardAttachmentError,
  publishedAttachmentLimits,
  verifyAttachments,
  type ModelInfoResolver,
  type TaskBoardAttachmentStore,
} from './host/attachments.ts'
import { BOARD_REVIEW_HOLD_MS, planParallelTopUp } from './core/board-rules.ts'
import { AttachmentStagingRegistry } from './host/attachment-staging.ts'
import { SharedBoardCoordinator } from './host/shared-board-store.ts'
import { heldSessionIds, planGatherSessions, type GatherSessionCandidate } from './core/gather.ts'

const POLL_FAILURE_MAX_BACKOFF_MS = 60_000
const RECOVERY_TOLERANCE_MS = 60_000
const MAX_TIMER_DELAY_MS = 2_147_483_647
const UNREADABLE_SETTLE_POLLS = 24
const SHARED_BOARD_SYNC_MS = 5_000

const ABANDONED_LAUNCH_REASON = 'host stopped before this execution started'

const REWORK_SESSION_REASON = 'rework: the card\'s previous execution session could not be confirmed as present and idle in the host session roster, so there is no conversation to send the rework instructions into'

const reworkArchivedReason = (sessionId: string): string =>
  'rework: the card\'s previous execution session ' + sessionId
  + ' is archived, so the Host will not run a turn in it; unarchive that session and start the rework again'

interface ReuseDecision {
  sessionId?: string
  archivedSessionId?: string
}

interface FrozenRunCatalog {
  catalog: ModelCatalogView | undefined
}

type RunCatalogFreezer = () => Promise<FrozenRunCatalog>

export interface ScheduledRunContext {
  triggeredAt: number
  timeZone: string
  mode: ScheduleMode
  cron?: string
}

const SCHEDULE_WRITE_ACTIONS: ReadonlySet<TaskBoardAction['kind']> = new Set(['create', 'import', 'set-schedule', 'delete', 'archive'])

export interface HostTimerFace {
  timeout(callback: () => void, delay: number): () => void
  interval(callback: () => void, delay: number): () => void
}

const PROCESS_TIMERS: HostTimerFace = {
  timeout(callback: () => void, delay: number): () => void {
    const handle = setTimeout(callback, delay)
    return () => { clearTimeout(handle) }
  },
  interval(callback: () => void, delay: number): () => void {
    const handle = setInterval(callback, delay)
    return () => { clearInterval(handle) }
  },
}

function cardDefaultsOf(defaults: CardDefaults): TaskBoardSnapshot['cardDefaults'] {
  const mode = normalizeTargetId(defaults.mode)
  const permission = normalizeTargetId(defaults.permission)
  const model = normalizeTargetId(defaults.model)
  const reasoningEffort = normalizeTargetId(defaults.reasoningEffort)
  const published: NonNullable<TaskBoardSnapshot['cardDefaults']> = {
    ...(mode === undefined ? {} : { mode }),
    ...(isTaskPermission(permission) ? { permission } : {}),
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
  return Object.keys(published).length === 0 ? undefined : published
}

const ACTION_KINDS: Readonly<Record<TaskBoardAction['kind'], true>> = {
  import: true,
  create: true,
  update: true,
  delete: true,
  move: true,
  archive: true,
  restore: true,
  settle: true,
  'record-external-outcome': true,
  'set-schedule': true,
  'set-parallel': true,
  run: true,
  rerun: true,
  rework: true,
  'confirm-permission': true,
  'set-parent': true,
  'rename-tag': true,
  'delete-tag': true,
  'extension-action': true,
}

function attachmentsOfAction(action: Exclude<TaskBoardAction, { kind: 'extension-action' }>): TaskAttachment[] | undefined {
  if (action.kind === 'create') return action.input.attachments
  if (action.kind === 'update') return action.patch.attachments ?? undefined
  return undefined
}

function attachIdsOfAction(action: Exclude<TaskBoardAction, { kind: 'extension-action' }>): string[] | undefined {
  if (action.kind === 'create') return action.input.attach
  if (action.kind === 'update') return action.patch.attach
  return undefined
}

export class TaskBoardHostService {
  readonly ledger: HostTaskLedger
  readonly runner: HostExecutionRunner
  readonly power: PowerInhibitor
  private readonly attachmentStore: () => TaskBoardAttachmentStore | undefined
  private readonly listeners = new Set<() => void>()
  private pollTimer: (() => void) | undefined
  private sessionPollSeconds = DEFAULT_SESSION_POLL_SECONDS
  private pollBackoffTimer: (() => void) | undefined
  private consecutivePollFailures = 0
  private scheduleTimer: (() => void) | undefined
  private scheduleTarget: number | undefined
  private disposed = false
  private pollInFlight = false
  private active = true
  private readonly launches: LaunchAdmissionQueue
  private readonly unreadablePolls = new Map<string, number>()
  private readonly queueResumeInFlight = new Set<string>()
  private readonly queueResumeAttempted = new Set<string>()
  private preventIdleSleep = false
  private readonly modelCatalog: () => Promise<ModelCatalogView | undefined>
  private readonly timers: HostTimerFace
  private readonly reviewHoldMs: number
  private readonly stagingRegistry: AttachmentStagingRegistry
  private sharedCoordinator?: SharedBoardCoordinator
  private sharedTimer: (() => void) | undefined
  private readonly reviewHolds = new Map<string, { dueAt: number; sessionId?: string; reply?: string; timer?: () => void }>()
  private autoFilling = false
  private readonly cardDefaults: () => CardDefaults
  private readonly parentDispatchPreset: () => string
  private readonly runLaunchWidth: () => number
  private readonly spendBudgetTokens: () => number
  private readonly spendUsedToday: (now: number) => number | undefined
  private lastPowerJson = ''
  private readonly now: () => number
  private readonly workspaceRegistry: TaskBoardWorkspaceRegistry | undefined
  private readonly runTask: <T>(callback: () => Promise<T>) => Promise<T | undefined>
  readonly extensions: TaskBoardExtensionRegistry

  constructor(gateway: TypertGateway, options: {
    ledger?: HostTaskLedger
    power?: PowerInhibitor
    now?: () => number
    commandDispatcher?: SessionCommandDispatcher
    workspaceRegistry?: TaskBoardWorkspaceRegistry
    ownerPeer?: GatewayPeer
    sessionDefaultPermission?: TaskPermission | (() => TaskPermission)
    maxSubtaskDepth?: number
    cardDefaults?: () => CardDefaults
    parentDispatchPreset?: () => string
    timers?: HostTimerFace
    /** Absent catalog means no capability evidence, so pinned effort is not sent. */
    modelCatalog?: () => Promise<ModelCatalogView | undefined>
    runLaunchWidth?: () => number
    spendBudgetTokens?: () => number
    spendUsedToday?: (now: number) => number | undefined
    attachments?: () => TaskBoardAttachmentStore | undefined
    modelInfo?: () => ModelInfoResolver | undefined
    /** Only a positive legacy fingerprint refuses forced liangshen dispatcher runs. */
    legacyAgentTeams?: () => boolean
    extensionLogger?: TaskBoardExtensionLogger
    reviewHoldMs?: number
    staging?: AttachmentStagingRegistry
    sharedBoardProjectDir?: string
    runTask?: <T>(callback: () => Promise<T>) => Promise<T | undefined>
  } = {}) {
    this.ledger = options.ledger ?? new HostTaskLedger(undefined, undefined, {
      sessionDefaultPermission: options.sessionDefaultPermission,
      maxSubtaskDepth: options.maxSubtaskDepth,
      cardDefaults: options.cardDefaults,
      spendBudgetTokens: options.spendBudgetTokens,
      spendUsedToday: options.spendUsedToday,
    })
    this.attachmentStore = options.attachments ?? (() => undefined)
    this.runner = new HostExecutionRunner(gateway, options.commandDispatcher, options.workspaceRegistry, undefined, options.ownerPeer, {
      attachments: this.attachmentStore,
      llm: options.modelInfo,
      ...(options.legacyAgentTeams === undefined ? {} : { legacyAgentTeams: options.legacyAgentTeams }),
    })
    this.workspaceRegistry = options.workspaceRegistry
    this.timers = options.timers ?? PROCESS_TIMERS
    this.runTask = options.runTask ?? (callback => callback())
    this.reviewHoldMs = options.reviewHoldMs ?? BOARD_REVIEW_HOLD_MS
    this.stagingRegistry = options.staging ?? new AttachmentStagingRegistry({ now: options.now })
    this.power = options.power ?? new PowerInhibitor()
    this.now = options.now ?? Date.now
    this.cardDefaults = options.cardDefaults ?? (() => ({}))
    this.parentDispatchPreset = options.parentDispatchPreset ?? (() => DEFAULT_PARENT_DISPATCH_PRESET)
    this.runLaunchWidth = options.runLaunchWidth ?? (() => DEFAULT_RUN_LAUNCH_WIDTH)
    this.spendBudgetTokens = options.spendBudgetTokens ?? (() => DEFAULT_SPEND_BUDGET_TOKENS)
    this.spendUsedToday = options.spendUsedToday ?? (now => usedTokensToday(now))
    this.launches = new LaunchAdmissionQueue(() => normalizeRunLaunchWidth(this.runLaunchWidth()))
    this.modelCatalog = options.modelCatalog ?? (async () => undefined)
    this.extensions = new TaskBoardExtensionRegistry({
      ledger: this.ledger,
      apply: (action, initiator) => this.applyBoardAction(crypto.randomUUID(), action, initiator),
      followUp: (sessionId, text) => this.runner.followUp(sessionId, text),
      rework: (taskId, instructions, initiator) => {
        this.applyBoardAction(crypto.randomUUID(), { kind: 'rework', taskId, instructions }, initiator)
      },
      now: this.now,
      onPublished: () => { this.emit() },
      ...(options.extensionLogger === undefined ? {} : { logger: options.extensionLogger }),
    })
    // The board's single launch gate. Every run — manual, rerun, rework, a due
    // schedule, the run tool — is opened by the ledger, so attaching the gate
    // there is what makes one point cover all of them, before a session exists
    // and before an execution record is written.
    this.ledger.setLaunchGate((task, context) => this.extensions.interceptLaunch(task, context))
    installStreamErrorGuards()
    this.ledger.subscribe(() => {
      this.syncPowerReasons()
      this.emit()
    })
    if (options.sharedBoardProjectDir !== undefined && options.sharedBoardProjectDir.trim() !== '') {
      this.sharedCoordinator = new SharedBoardCoordinator(options.sharedBoardProjectDir.trim(), {
        now: this.now,
        warn: (message) => { safeConsoleWarn(message) },
      })
    }
    this.power.subscribe(() => {
      // updateReasons emits on every poll tick even when nothing changed;
      // gate on the actual snapshot so the 5 s heartbeat does not push an
      // empty SSE frame per tab forever.
      const json = JSON.stringify(this.power.snapshot())
      if (json === this.lastPowerJson) return
      this.lastPowerJson = json
      this.emit()
    })
  }

  start(): void {
    if (this.disposed || this.pollTimer !== undefined) return
    this.syncPowerReasons()
    this.pollTimer = this.timers.interval(() => { this.schedulePoll() }, sessionPollMs(this.sessionPollSeconds))
    this.schedulePoll()
    // Boot is a recovery point: an occurrence armed while the Host was down is
    // not replayed, and each schedule rolls to its next future target. A
    // schedule the Board should have served while running is then armed
    // normally by the timer below.
    this.recoverSchedule()
    if (this.sharedCoordinator !== undefined && this.sharedTimer === undefined) {
      this.sharedTimer = this.timers.interval(() => { this.syncSharedBoard() }, SHARED_BOARD_SYNC_MS)
      this.syncSharedBoard()
    }
  }

  syncSharedBoard(): void {
    if (this.sharedCoordinator === undefined || this.disposed) return
    try {
      const before = this.statusMap()
      this.sharedCoordinator.sync(
        () => this.ledger.allTasks(),
        merged => this.ledger.applySharedMerge(merged),
      )
      this.emitStatusChanges(before)
    } catch (error) {
      safeConsoleError('[dsh-task-board] shared board sync failed', error)
    }
  }

  setConfiguration(active: boolean, preventIdleSleep: boolean, sessionPollSeconds?: number): void {
    const resumed = !this.active && active
    this.active = active
    this.preventIdleSleep = preventIdleSleep
    const cadence = normalizeSessionPollSeconds(sessionPollSeconds)
    const retimed = this.pollTimer !== undefined && cadence !== this.sessionPollSeconds
    this.sessionPollSeconds = cadence
    if (retimed) {
      this.pollTimer?.()
      this.pollTimer = this.timers.interval(() => { this.schedulePoll() }, sessionPollMs(this.sessionPollSeconds))
      this.clearPollBackoff()
      this.schedulePoll()
    }
    if (resumed) {
      const current = this.power.snapshot()
      this.power.updateReasons({
        runningSessions: current.runningSessions,
        armedSchedules: this.armedSchedules(),
        sessionStateKnown: false,
      })
    }
    this.power.setEnabled(active && preventIdleSleep)
    this.extensions.setEnabled(active)
    if (resumed) {
      this.schedulePoll()
      this.recoverSchedule()
    } else if (!active) {
      // A disabled board holds no timer: its schedules must not fire while the
      // master switch is off.
      this.clearScheduleTimer()
      this.sharedTimer?.()
      this.sharedTimer = undefined
    } else if (active && this.sharedCoordinator !== undefined && this.sharedTimer === undefined) {
      this.sharedTimer = this.timers.interval(() => { this.syncSharedBoard() }, SHARED_BOARD_SYNC_MS)
    }
    this.emit()
  }

  /** Every outbound read projects once here so integration credentials never leave the Host. */
  snapshot(): TaskBoardSnapshot {
    const state = this.ledger.state()
    const published = this.extensions.published()
    const cardDefaults = cardDefaultsOf(this.cardDefaults())
    return projectSnapshotForWire({
      schemaVersion: TASK_BOARD_SCHEMA_VERSION,
      revision: state.revision,
      tasks: this.visibleSharedTasks(state.tasks),
      scheduler: state.scheduler,
      power: this.power.snapshot(),
      ...(this.ledger.parallel > 0 ? { parallel: this.ledger.parallel } : {}),
      sessionDefaultPermission: this.ledger.sessionDefaultPermission,
      maxSubtaskDepth: this.ledger.maxSubtaskDepth,
      ...(cardDefaults === undefined ? {} : { cardDefaults }),
      // The attachment limits travel with the snapshot so the browser can
      // refuse an oversized selection before it uploads anything.
      ...(this.attachmentStore() === undefined ? {} : { attachmentLimits: publishedAttachmentLimits(this.attachmentStore()) }),
      ...(Object.keys(published).length === 0 ? {} : { extensions: published }),
      extensionsRevision: this.extensions.publishedRevision,
    })
  }

  /** Registration is idempotent and releasing it preserves stored data. */
  registerExtension(extension: TaskBoardExtension): () => void {
    return this.extensions.registerExtension(extension)
  }

  describeTask(task: TaskRecord): Record<string, Record<string, unknown>> | undefined {
    return this.extensions.describeTask(task)
  }

  describeRun(taskId: string): Record<string, Record<string, unknown>> | undefined {
    return this.extensions.describeRun(taskId)
  }

  /** Resolves as soon as the execution has a session id, settles, or the bounded wait expires. */
  waitForSession(taskId: string, executionId: string, timeoutMs: number): Promise<{ sessionId?: string; settled: boolean }> {
    const read = (): { sessionId?: string; settled: boolean } | undefined => {
      const execution = this.ledger.getTask(taskId)?.executions.find(entry => entry.id === executionId)
      if (execution === undefined) return undefined
      return {
        ...(typeof execution.sessionId === 'string' && execution.sessionId !== '' ? { sessionId: execution.sessionId } : {}),
        settled: execution.endedAt !== undefined,
      }
    }
    const current = read()
    if (current === undefined || current.sessionId !== undefined || current.settled || timeoutMs <= 0) {
      return Promise.resolve(current ?? { settled: true })
    }
    return new Promise(resolve => {
      let finished = false
      let unsubscribe = (): void => {}
      let cancelTimer = (): void => {}
      const finish = (): void => {
        if (finished) return
        finished = true
        unsubscribe()
        cancelTimer()
        resolve(read() ?? { settled: true })
      }
      unsubscribe = this.ledger.subscribe(() => {
        const next = read()
        if (next === undefined || next.sessionId !== undefined || next.settled) finish()
      })
      cancelTimer = this.timers.timeout(finish, timeoutMs)
    })
  }

  async modelCatalogOptions(): Promise<{ catalog: ModelCatalogView }> {
    const catalog = await this.modelCatalog()
    return { catalog: catalog ?? { groups: [] } }
  }

  eventPayload(): TaskBoardEventPayload {
    const { revision, scheduler } = this.ledger.summary()
    return {
      revision,
      extensionsRevision: this.extensions.publishedRevision,
      scheduler,
      power: this.power.snapshot(),
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Inherits a root creator's known workspace without trusting it to register or reach unknown workspaces. */
  private withInheritedWorkspace(action: TaskBoardAction, initiator?: string): TaskBoardAction {
    if (action.kind !== 'create' || initiator === undefined || initiator === '') return action
    const input = action.input
    if ((input.parentId ?? '').trim() !== '') return action
    if ((input.workspaceId ?? '').trim() !== '') return action
    const workspaceId = workspaceOwningSession(this.workspaceRegistry?.list() ?? [], initiator)
    if (workspaceId === undefined) return action
    return { ...action, input: { ...input, workspaceId } }
  }

  /** Verifies client-asserted attachment metadata against storage before ledger commit. */
  stageAttachment(attachment: TaskAttachment): { stagedId: string; attachment: TaskAttachment } {
    const ticket = this.stagingRegistry.stage(attachment)
    return { stagedId: ticket.stagedId, attachment: ticket.attachment }
  }

  async applyVerified(requestId: string, action: TaskBoardAction, initiator?: string): Promise<TaskBoardSnapshot> {
    if (!this.active) throw new Error('task board is disabled')
    if (action.kind === 'extension-action') return await this.apply(requestId, action, initiator)
    if (action.kind !== 'create' && action.kind !== 'update') {
      await this.verifyActionAttachments(action)
      return projectSnapshotForWire(this.applyBoardAction(requestId, action, initiator, true))
    }
    const attach = attachIdsOfAction(action)
    const directAttachments = attachmentsOfAction(action)
    if (attach === undefined || attach.length === 0) {
      await this.verifyActionAttachments(action)
      return projectSnapshotForWire(this.applyBoardAction(requestId, action, initiator, true))
    }
    const taskId = action.kind === 'create' ? action.id : action.taskId
    const baseAttachments = directAttachments
      ?? (action.kind === 'update' ? (this.ledger.getTask(action.taskId)?.attachments ?? []) : [])
    const pre = this.stagingRegistry.planClaim({ taskId, attach, baseAttachments })
    if (!pre.ok) throw new TaskBoardAttachmentError(pre.code, pre.error)
    if (pre.attachments.length > 0) await this.verifyAttachmentList(pre.attachments)
    // No await between final plan, ledger commit and markClaimed: the claim is atomic.
    const finalPlan = this.stagingRegistry.planClaim({ taskId, attach, baseAttachments })
    if (!finalPlan.ok) throw new TaskBoardAttachmentError(finalPlan.code, finalPlan.error)
    const current = action.kind === 'update' ? (this.ledger.getTask(action.taskId)?.attachments ?? []) : []
    const sameAsCurrent = current.length === finalPlan.attachments.length
      && current.every((item, index) => item.attachmentId === finalPlan.attachments[index]?.attachmentId)
    const resolved = this.withResolvedAttachments(action, finalPlan.attachments, directAttachments !== undefined || !sameAsCurrent)
    const snapshot = this.applyBoardAction(requestId, resolved, initiator, true)
    this.stagingRegistry.markClaimed(taskId, finalPlan.claimedIds)
    return projectSnapshotForWire(snapshot)
  }

  private withResolvedAttachments(
    action: Exclude<TaskBoardAction, { kind: 'extension-action' }>,
    attachments: readonly TaskAttachment[],
    includeList: boolean,
  ): Exclude<TaskBoardAction, { kind: 'extension-action' }> {
    if (action.kind === 'create') {
      const { attach: _attach, ...input } = action.input
      return { ...action, input: includeList && attachments.length > 0 ? { ...input, attachments: [...attachments] } : input }
    }
    if (action.kind === 'update') {
      const { attach: _attach, ...patch } = action.patch
      return { ...action, patch: includeList ? { ...patch, attachments: attachments.length > 0 ? [...attachments] : null } : patch }
    }
    return action
  }

  private async verifyAttachmentList(attachments: readonly TaskAttachment[]): Promise<void> {
    const store = this.attachmentStore()
    if (store === undefined) throw new Error('this deployment serves no attachment storage')
    await verifyAttachments(store, attachments)
  }

  private async verifyActionAttachments(action: Exclude<TaskBoardAction, { kind: 'extension-action' }>): Promise<void> {
    const attachments = attachmentsOfAction(action)
    if (attachments === undefined || attachments.length === 0) return
    await this.verifyAttachmentList(attachments)
  }

  apply(requestId: string, action: Extract<TaskBoardAction, { kind: 'extension-action' }>, initiator?: string, trigger?: TaskBoardLaunchTrigger): Promise<TaskBoardSnapshot>
  apply(requestId: string, action: Exclude<TaskBoardAction, { kind: 'extension-action' }>, initiator?: string, trigger?: TaskBoardLaunchTrigger): TaskBoardSnapshot
  apply(requestId: string, action: TaskBoardAction, initiator?: string, trigger?: TaskBoardLaunchTrigger): TaskBoardSnapshot | Promise<TaskBoardSnapshot>
  apply(requestId: string, action: TaskBoardAction, initiator?: string, trigger?: TaskBoardLaunchTrigger): TaskBoardSnapshot | Promise<TaskBoardSnapshot> {
    if (!this.active) throw new Error('task board is disabled')
    // A caller that never met the HTTP envelope parser can name a kind this build
    // does not implement. It is refused here, in the board's own vocabulary: the
    // ledger has no case for it, and letting it through committed an unchanged
    // document under a fresh revision — which every connected client then reloads
    // a whole snapshot for.
    const kind = (action as { kind?: unknown } | null | undefined)?.kind
    if (typeof kind !== 'string' || !Object.hasOwn(ACTION_KINDS, kind)) {
      throw new Error(`unknown task board action kind: ${String(kind)}`)
    }
    // Provider actions never touch the ledger directly: the registry routes the
    // action to the owning extension, whose own capability calls come back
    // through applyBoardAction and every board gate below.
    if (action.kind === 'extension-action') {
      return this.handleExtensionAction(action)
    }
    // The answer to a write is a read like any other — it crosses the same wire
    // (the HTTP action route and the remote bridge's board.apply) — so it leaves
    // through the same projection as snapshot().
    return projectSnapshotForWire(this.applyBoardAction(requestId, action, initiator, false, trigger))
  }

  private applyBoardAction(
    requestId: string,
    action: Exclude<TaskBoardAction, { kind: 'extension-action' }>,
    initiator?: string,
    attachmentVerified = false,
    trigger?: TaskBoardLaunchTrigger,
  ): TaskBoardSnapshot {
    // Attachments reach the ledger only through the VERIFIED action path: the
    // in-process capability face, the agent tools and the legacy import never
    // carry them, and an action that does is refused here rather than
    // committed without the storage proof.
    if (!attachmentVerified && (attachmentsOfAction(action) !== undefined || attachIdsOfAction(action) !== undefined)) {
      throw new Error('attachments must be applied through the verified attachment action route')
    }
    if (attachIdsOfAction(action) !== undefined) {
      throw new Error('attach claims must be resolved through the verified attachment action route')
    }
    if ('taskId' in action && (action.kind === 'run' || action.kind === 'rerun' || action.kind === 'rework' || action.kind === 'move' || action.kind === 'archive' || action.kind === 'delete')) {
      this.cancelReviewHold(action.taskId)
    }
    const before = this.statusMap()
    if (action.kind === 'run' || action.kind === 'rerun' || action.kind === 'rework') this.assertSpendCap()
    const result = this.ledger.applyRequest(requestId, this.withInheritedWorkspace(action, initiator), initiator, trigger)
    if (result.runs !== undefined) this.dispatchRuns(result.runs)
    // A committed write that can move a rule moves the nearest trigger;
    // re-arm from the ledger so a created or edited schedule fires at its own
    // instant instead of waiting out whatever target was armed before it. The
    // re-arm is derived from the ledger, so a write that moved nothing leaves
    // the pending fire exactly as it was.
    if (SCHEDULE_WRITE_ACTIONS.has(action.kind)) this.refreshSchedule()
    this.emitStatusChanges(before, initiator)
    if (action.kind === 'delete') {
      this.stagingRegistry.releaseCard(action.taskId)
      this.extensions.emitTaskDeleted({ taskId: action.taskId })
    }
    if (!this.autoFilling) this.autoFillParallel()
    const state = this.ledger.state()
    return {
      schemaVersion: TASK_BOARD_SCHEMA_VERSION,
      revision: state.revision,
      tasks: this.visibleSharedTasks(state.tasks),
      scheduler: state.scheduler,
      ...(this.ledger.parallel > 0 ? { parallel: this.ledger.parallel } : {}),
      power: this.power.snapshot(),
    }
  }

  private assertSpendCap(): void {
    const cap = this.spendBudgetTokens()
    if (!(cap > 0)) return
    const used = this.spendUsedToday(this.now())
    if (used === undefined || !spendCapReached(used, cap)) return
    throw new Error(spendCapMessage(used, cap))
  }

  private async handleExtensionAction(action: Extract<TaskBoardAction, { kind: 'extension-action' }>): Promise<TaskBoardSnapshot> {
    const answer = await this.extensions.handleAction({
      extensionId: action.extensionId,
      action: action.action,
      ...(action.taskId === undefined ? {} : { taskId: action.taskId }),
      ...(action.payload === undefined ? {} : { payload: action.payload }),
    })
    if (typeof answer === 'object' && answer !== null && (answer as { ok?: unknown }).ok === false) {
      const reason = (answer as { error?: unknown }).error
      throw new Error(typeof reason === 'string' && reason.trim() !== '' ? reason : `extension "${action.extensionId}" refused action "${action.action}"`)
    }
    return this.snapshot()
  }

  private statusMap(): Map<string, TaskStatus> {
    return new Map(this.ledger.allTasks().map(task => [task.id, task.status]))
  }

  private emitStatusChanges(before: Map<string, TaskStatus>, initiator?: string): void {
    for (const task of this.ledger.allTasks()) {
      const previous = before.get(task.id)
      if (previous === undefined || previous === task.status) continue
      this.extensions.emitStatusChanged({
        taskId: task.id,
        status: task.status,
        previous,
        ...(initiator === undefined || initiator === '' ? {} : { initiator }),
      })
    }
  }

  dispose(): void {
    this.disposed = true
    this.queueResumeInFlight.clear()
    this.queueResumeAttempted.clear()
    for (const hold of this.reviewHolds.values()) hold.timer?.()
    this.reviewHolds.clear()
    this.sharedTimer?.()
    this.sharedTimer = undefined
    // Launches still waiting for a slot can never start now: settle them so
    // their cards leave the running column here, instead of waiting for the
    // next Host start's interrupted-start recovery. Launches already in flight
    // are left to finish — their session may already exist.
    const abandoned = this.launches.drain()
    if (abandoned.length > 0) {
      safeConsoleError(`[dsh-task-board] ${abandoned.length} run member(s) were still waiting for a launch slot when the Host stopped; each is settled as cancelled`)
    }
    this.extensions.dispose()
    this.clearScheduleTimer()
    this.clearPollBackoff()
    this.pollTimer?.()
    this.pollTimer = undefined
    this.power.dispose()
    this.ledger.dispose()
    this.listeners.clear()
  }

  private async launch(opened: OpenedRun, schedule?: ScheduledRunContext, freezeCatalog?: RunCatalogFreezer): Promise<void> {
    let attached: string | undefined
    try {
      // One run opens ONE session: the card's own. Its unfinished subtasks are
      // dispatched from inside that session, so a card that carries them is
      // forced under the dispatcher preset and told which cards to pick up. The
      // force is applied here, per execution; the card's stored `mode` is
      // never rewritten by it.
      const forcedPreset = this.ledger.hasOutstandingDescendants(opened.task.id) ? resolveParentDispatchPreset(this.parentDispatchPreset()) : undefined
      const descendants = forcedPreset === undefined ? [] : this.ledger.outstandingDescendants(opened.task.id)
      const rework = opened.execution.rework
      // A forced preset is not the card's own composition, so continuing a
      // session composed from another preset would be refused anyway: mint a
      // fresh one and run the tree the way this execution requires. A rework
      // has no such freedom — its whole point is the conversation the reviewer
      // read — so it fails instead of quietly opening a new one.
      let reuseSessionId: string | undefined
      if (rework === undefined) {
        reuseSessionId = forcedPreset === undefined ? await this.reuseSessionFor(opened.task) : undefined
      } else {
        if (forcedPreset !== undefined) throw new Error(REWORK_SESSION_REASON)
        reuseSessionId = await this.reworkSessionFor(opened.task)
      }
      // A cron-triggered run additionally states its own firing instant and
      // rule zone, so a scheduled job can resolve "today" without guessing.
      const contextParts = {
        // The launch gate's preamble opens the prompt: a provider that keeps the
        // run local states its own context once, ahead of everything the board
        // would have said on this run.
        ...(opened.promptPreamble === undefined ? {} : { launchPreamble: opened.promptPreamble }),
        ...(descendants.length === 0 ? {} : {
          descendants: descendants.map(descendant => ({
            id: descendant.id,
            title: descendant.title,
            status: descendant.status,
          })),
        }),
        ...(schedule === undefined ? {} : { schedule }),
        ...(rework === undefined ? {} : { rework }),
        boardContext: {
          siblings: this.ledger.allTasks().filter(item => item.archivedAt === undefined),
        },
      }
      const promptContext = contextParts
      // Freeze one catalog per run group before prompting any member so queued
      // launches cannot observe different capabilities.
      const { catalog } = await (freezeCatalog ?? (() => this.readRunCatalog()))()
      const sessionId = await this.runner.launch(opened.task, {
        ...(reuseSessionId === undefined ? {} : { reuseSessionId }),
        ...(forcedPreset === undefined ? {} : { agentPreset: forcedPreset }),
        ...(promptContext === undefined ? {} : { promptContext }),
        catalog,
        onSession: (id) => {
          attached = id
          this.ledger.attachSession(opened.task.id, opened.execution.id, id)
        },
      })
      if (attached === undefined) this.ledger.attachSession(opened.task.id, opened.execution.id, sessionId)
    } catch (error) {
      const launchedSession = error instanceof SessionLaunchError ? error.sessionId : undefined
      if (launchedSession !== undefined) {
        this.ledger.attachSession(opened.task.id, opened.execution.id, launchedSession)
      }
      // A scheduled occurrence that failed before any session existed created
      // no real execution: refund the run it consumed and record why, so a
      // failed launch can never silently spend the user's run budget. A manual
      // run, and a launch that DID reach a session, are never refunded.
      if (schedule !== undefined && attached === undefined && launchedSession === undefined) {
        this.refundUnstartedSchedule(opened.task.id)
      }
      const modelFailure = findModelSelectionError(error)
      this.settleAndNotify(
        opened.task.id,
        opened.execution.id,
        'failed',
        error instanceof Error ? error.message : String(error),
        undefined,
        false,
        modelFailure?.code,
      )
    }
  }

  private async readRunCatalog(): Promise<FrozenRunCatalog> {
    return { catalog: await this.modelCatalog() }
  }

  private catalogFreezerForRunGroup(): RunCatalogFreezer {
    let pending: Promise<FrozenRunCatalog> | undefined
    return () => {
      pending ??= this.readRunCatalog().catch((error: unknown) => {
        pending = undefined
        throw error
      })
      return pending
    }
  }

  private refundUnstartedSchedule(taskId: string): void {
    this.ledger.refundScheduledOccurrence(taskId, this.now())
    // The refund runs after the fire already armed the next target, and a
    // refunded occurrence can restore one the fire had just cleared (a rule
    // that spent its last run). Re-arm so the restored occurrence is served
    // at its own instant rather than lost until some unrelated write.
    this.refreshSchedule()
  }

  /** Reads the roster only while it can decide open work; idle boards do not poll. */
  private async pollSessions(): Promise<boolean> {
    if (this.disposed) return true
    const runtime = this.ledger.runtimeView()
    if (!this.active) {
      // A disabled board still settles the runs it opened before it was
      // switched off, and re-reads the roster while a card sits in the running
      // column. With neither, the poll is a no-op.
      if (runtime.openExecutions.length === 0 && runtime.armedSchedules === 0) return true
    } else if (!runtime.needsSessionState) {
      // Idle board: nothing to reconcile and nothing to count. Keep the last
      // power reading (a stale count only delays the release of the idle-sleep
      // assertion, never starts one) and stand down.
      return true
    }
    const running = await this.runner.listRunning()
    const previous = this.power.snapshot()
    if (!running.known) {
      this.power.updateReasons({
        runningSessions: previous.runningSessions,
        armedSchedules: runtime.armedSchedules,
        sessionStateKnown: false,
      })
      return false
    }
    // Fold whatever the board can already decide before spending inspection
    // RPCs: a team run whose Lead recorded its verdict, and any lineage whose
    // members are all settled. Idempotent, so an already folded board is free.
    const foldedBefore = this.statusMap()
    this.ledger.finalizeReadyRuns()
    this.emitStatusChanges(foldedBefore)
    const current = this.ledger.runtimeView()
    this.power.updateReasons({
      runningSessions: running.count,
      armedSchedules: current.armedSchedules,
      sessionStateKnown: true,
    })
    const stateCache = new Map<string, Promise<{ known: boolean; running?: boolean; blocked?: boolean }>>()
    await this.reconcileExecutions(running.items, current.openExecutions, stateCache)
    await this.reconcileTrackedSessions(running.items, stateCache)
    await this.checkReviewHolds(stateCache)
    this.autoFillParallel()
    return true
  }

  /** Reuse evidence is read for this launch because idle boards no longer maintain a fresh roster. */
  private async reuseSessionFor(task: TaskRecord): Promise<string | undefined> {
    if (task.reuseSession !== true) return undefined
    const decision = await this.reuseDecision(task, false)
    if (decision.sessionId !== undefined) return decision.sessionId
    if (decision.archivedSessionId !== undefined) {
      safeConsoleWarn(`[dsh-task-board] session reuse skipped for task ${task.id}: session ${decision.archivedSessionId} is archived, starting a fresh conversation`)
    }
    return undefined
  }

  /** Archived sessions are never reused; only a fresh conversation can run. */
  private async reuseDecision(task: TaskRecord, force: boolean): Promise<ReuseDecision> {
    let running: Awaited<ReturnType<HostExecutionRunner['listRunning']>>
    try {
      running = await this.runner.listRunning()
    } catch (error) {
      this.notePollFailure()
      safeConsoleError('[dsh-task-board] the session reuse probe failed; reuse is skipped for this launch', error)
      return {}
    }
    if (!running.known) return {}
    const archived = this.archivedSessionIds()
    const sessionId = reusableSessionId(
      task,
      new Set(running.items.filter(item => !item.running).map(item => item.sessionId)),
      {
        ...(force ? { force: true } : {}),
        ...(archived === undefined ? {} : { archivedSessionIds: archived }),
      },
    )
    if (sessionId !== undefined) return { sessionId }
    const archivedSessionId = this.archivedReuseTarget(task, archived)
    return archivedSessionId === undefined ? {} : { archivedSessionId }
  }

  private archivedReuseTarget(task: TaskRecord, archived: ReadonlySet<string> | undefined): string | undefined {
    if (archived === undefined) return undefined
    const newest = newestSettledSessionId(task)
    return newest !== undefined && archived.has(newest) ? newest : undefined
  }

  /** Reads the archive set for each launch; an unreportable set stays unknown and never becomes an empty set. */
  private archivedSessionIds(): ReadonlySet<string> | undefined {
    try {
      const archived = this.workspaceRegistry?.archivedSessionIds
      return archived === undefined ? undefined : new Set(archived)
    } catch {
      // An archive probe that throws is unknown evidence and must not fail the launch.
      return undefined
    }
  }

  /** Rework requires a reachable prior session and never falls back to a fresh conversation. */
  private async reworkSessionFor(task: TaskRecord): Promise<string> {
    const decision = await this.reuseDecision(task, true)
    if (decision.sessionId !== undefined) return decision.sessionId
    throw new Error(decision.archivedSessionId === undefined
      ? REWORK_SESSION_REASON
      : reworkArchivedReason(decision.archivedSessionId))
  }

  private async reconcileExecutions(
    sessions: readonly SessionSummary[],
    executions: readonly OpenExecutionReference[],
    stateCache: Map<string, Promise<{ known: boolean; running?: boolean; blocked?: boolean }>> = new Map(),
  ): Promise<void> {
    for (const execution of executions) {
      if (execution.sessionId === undefined) continue
      const summary = sessions.find(item => item.sessionId === execution.sessionId)
      if (summary !== undefined && summary.running) this.queueResumeAttempted.delete(execution.executionId)
      try {
        // Durable historical teammates may expose their completed turn while the roster still reports running.
        const result = await this.runner.inspect(execution.sessionId, execution.startedAt, sessions, {
          whileRunning: execution.teamMember,
        })
        if (result.outcome !== 'pending') {
          this.queueResumeAttempted.delete(execution.executionId)
          this.unreadablePolls.delete(execution.executionId)
          if (result.outcome === 'blocked') {
            this.cancelReviewHold(execution.taskId)
            const reasonText = 'agent turn ended blocked; waiting for user input'
            if (this.ledger.settleChatBlocked(execution.taskId, execution.executionId, reasonText, result.summary)) {
              this.extensions.emitExecutionSettled({
                taskId: execution.taskId,
                executionId: execution.executionId,
                outcome: 'cancelled',
                error: reasonText,
              })
            }
          } else {
            this.settleAndNotify(execution.taskId, execution.executionId, result.outcome, 'error' in result ? result.error : undefined, result.summary, this.active)
          }
          continue
        }
        if (result.unreadable === true) {
          this.noteUnreadableInspection(execution, result.reason)
          continue
        }
        this.unreadablePolls.delete(execution.executionId)
        const flags = await this.readSessionFlagsCached(execution.sessionId, stateCache)
        if (flags.known && flags.blocked === true) {
          this.cancelReviewHold(execution.taskId)
          this.ledger.setTaskNeedsYou(execution.taskId, true)
          continue
        }
        if (flags.known) this.ledger.setTaskNeedsYou(execution.taskId, false)
        await this.reconcileStalledQueue(execution, sessions, summary)
      } catch {
        // A transient inspection or queue-resume failure never settles a running execution.
      }
    }
    const open = new Set(executions.map(execution => execution.executionId))
    for (const executionId of [...this.unreadablePolls.keys()]) {
      if (!open.has(executionId)) this.unreadablePolls.delete(executionId)
    }
    for (const executionId of [...this.queueResumeAttempted.keys()]) {
      if (!open.has(executionId)) this.queueResumeAttempted.delete(executionId)
    }
  }

  /**
   * Wake an idle session's already-pending inbox once per stall episode. `inspect`
   * has already ruled out a settleable `turn/end`, and unreadable history never
   * reaches here. Once a wake succeeded or was refused by the host, polls only
   * re-read the inbox projection to re-arm after a drain, never repeating the wake
   * RPC every cadence. Precheck failures and an absent `session/resumeQueue`
   * endpoint never mark `attempted`: the runner caches endpoint absence itself and
   * short-circuits later polls, while transient precheck failures retry next poll.
   */
  private async reconcileStalledQueue(
    execution: OpenExecutionReference,
    sessions: readonly SessionSummary[],
    summary: SessionSummary | undefined,
  ): Promise<void> {
    const sessionId = execution.sessionId
    if (sessionId === undefined || this.disposed) return
    if (summary === undefined || summary.running !== false) return
    const executionId = execution.executionId
    if (this.queueResumeInFlight.has(executionId)) return
    const alreadyAttempted = this.queueResumeAttempted.has(executionId)
    this.queueResumeInFlight.add(executionId)
    try {
      const outcome = await this.runner.resumeQueue(sessionId, alreadyAttempted ? { sessions, wake: false } : { sessions })
      if (this.disposed) return
      if (outcome.resumed) {
        this.queueResumeAttempted.add(executionId)
        return
      }
      if (outcome.reason === 'inbox-pending' && alreadyAttempted) return
      if (outcome.reason === 'queue-empty' || outcome.reason === 'running' || outcome.reason === 'unsupported') {
        this.queueResumeAttempted.delete(executionId)
        return
      }
      if (!alreadyAttempted) this.queueResumeAttempted.delete(executionId)
    } catch (error) {
      if (this.disposed) return
      this.queueResumeAttempted.add(executionId)
      if (!alreadyAttempted) {
        safeConsoleError('[dsh-task-board] queue resume failed for session ' + sessionId + '; execution stays pending until session state changes', error)
      }
    } finally {
      this.queueResumeInFlight.delete(executionId)
    }
  }

  /** Counts unreadable idle-session history and fails the execution after the bounded streak. */
  private settleAndNotify(taskId: string, executionId: string, outcome: ExecutionOutcome, error?: string, summary?: ExecutionSummary, automaticChat = false, errorCode?: string): void {
    const before = this.ledger.getTask(taskId)
    if (before?.executions.find(entry => entry.id === executionId)?.endedAt !== undefined) {
      this.ledger.settle(taskId, executionId, outcome, error, summary, errorCode)
      return
    }
    // Compare the whole board because one settlement can also write inherited descendant verdicts.
    const statuses = this.statusMap()
    if (automaticChat) {
      this.ledger.settleChatStop(taskId, executionId, outcome, error, summary)
      this.emitStatusChanges(statuses)
      const after = this.ledger.getTask(taskId)
      const execution = after?.executions.find(entry => entry.id === executionId)
      if (outcome !== 'failed' && after !== undefined && after.status === 'running' && !hasOpenExecution(after) && !this.disposed) {
        this.armReviewHold(taskId, execution?.sessionId, summary?.text)
      }
      this.extensions.emitExecutionSettled({
        taskId,
        executionId,
        outcome,
        ...(error === undefined ? {} : { error }),
      })
      return
    }
    this.ledger.settle(taskId, executionId, outcome, error, summary, errorCode)
    this.emitStatusChanges(statuses)
    this.extensions.emitExecutionSettled({
      taskId,
      executionId,
      outcome,
      ...(error === undefined ? {} : { error }),
    })
  }

  private readSessionFlagsCached(
    sessionId: string,
    cache: Map<string, Promise<{ known: boolean; running?: boolean; blocked?: boolean }>>,
  ): Promise<{ known: boolean; running?: boolean; blocked?: boolean }> {
    const hit = cache.get(sessionId)
    if (hit !== undefined) return hit
    const pending = this.runner.readSessionState(sessionId)
    cache.set(sessionId, pending)
    return pending
  }

  private cancelReviewHold(taskId: string): void {
    const hold = this.reviewHolds.get(taskId)
    if (hold?.timer !== undefined) hold.timer()
    this.reviewHolds.delete(taskId)
  }

  private armReviewHold(taskId: string, sessionId: string | undefined, reply?: string): void {
    this.cancelReviewHold(taskId)
    const entry: { dueAt: number; sessionId?: string; reply?: string; timer?: () => void } = {
      dueAt: this.now() + this.reviewHoldMs,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(reply === undefined ? {} : { reply }),
    }
    entry.timer = this.timers.timeout(() => {
      entry.timer = undefined
      void this.flushReviewHold(taskId)
    }, this.reviewHoldMs)
    this.reviewHolds.set(taskId, entry)
  }

  async flushReviewHold(
    taskId: string,
    stateCache: Map<string, Promise<{ known: boolean; running?: boolean; blocked?: boolean }>> = new Map(),
  ): Promise<void> {
    const hold = this.reviewHolds.get(taskId)
    if (hold === undefined) return
    if (this.now() < hold.dueAt) {
      if (hold.timer !== undefined) return
      hold.timer = this.timers.timeout(() => {
        hold.timer = undefined
        void this.flushReviewHold(taskId)
      }, Math.max(1, hold.dueAt - this.now()))
      return
    }
    hold.timer?.()
    hold.timer = undefined
    const task = this.ledger.getTask(taskId)
    if (task === undefined || task.archivedAt !== undefined || task.status !== 'running' || hasOpenExecution(task)) {
      this.reviewHolds.delete(taskId)
      return
    }
    let stillStopped = true
    let blockedNow = false
    let knownNow = true
    if (hold.sessionId !== undefined) {
      const flags = await this.readSessionFlagsCached(hold.sessionId, stateCache)
      if (flags.known) {
        stillStopped = flags.running !== true && flags.blocked !== true
        blockedNow = flags.blocked === true
      } else {
        const roster = await this.runner.listRunning()
        if (roster.known) {
          const summary = roster.items.find(item => item.sessionId === hold.sessionId)
          stillStopped = summary === undefined || summary.running !== true
        } else {
          knownNow = false
        }
      }
    }
    const current = this.ledger.getTask(taskId)
    if (current === undefined || current.archivedAt !== undefined || current.status !== 'running' || hasOpenExecution(current)) {
      this.reviewHolds.delete(taskId)
      return
    }
    if (!knownNow) return
    if (!stillStopped) {
      this.reviewHolds.delete(taskId)
      this.ledger.setTaskNeedsYou(taskId, blockedNow)
      return
    }
    this.reviewHolds.delete(taskId)
    const reply = hold.reply ?? (hold.sessionId === undefined ? undefined : await this.runner.readSessionLastReply(hold.sessionId))
    const latest = this.ledger.getTask(taskId)
    if (latest === undefined || latest.status !== 'running' || hasOpenExecution(latest) || latest.archivedAt !== undefined) return
    const statuses = this.statusMap()
    if (this.ledger.applyReviewMove(taskId, reply)) {
      this.emitStatusChanges(statuses)
      this.autoFillParallel()
    }
  }

  private async checkReviewHolds(
    stateCache: Map<string, Promise<{ known: boolean; running?: boolean; blocked?: boolean }>>,
  ): Promise<void> {
    for (const taskId of [...this.reviewHolds.keys()]) {
      await this.flushReviewHold(taskId, stateCache)
    }
  }

  private async reconcileTrackedSessions(
    sessions: readonly SessionSummary[],
    stateCache: Map<string, Promise<{ known: boolean; running?: boolean; blocked?: boolean }>>,
  ): Promise<void> {
    const tracked = this.ledger.allTasks().filter(task => task.trackedSessionId !== undefined
      && task.archivedAt === undefined
      && !hasOpenExecution(task)
      && (task.status === 'running' || task.status === 'done')
      && !this.reviewHolds.has(task.id))
    if (tracked.length === 0) return
    const statuses = this.statusMap()
    for (const task of tracked) {
      const sessionId = task.trackedSessionId as string
      const summary = sessions.find(item => item.sessionId === sessionId)
      if (summary === undefined) {
        if (task.needsYou === true) this.ledger.setTaskNeedsYou(task.id, false)
        continue
      }
      const flags = await this.readSessionFlagsCached(sessionId, stateCache)
      const working = flags.known ? flags.running === true : summary.running
      const blocked = flags.known ? flags.blocked === true : false
      if (working || blocked) {
        this.ledger.moveTrackedToDoing(task.id, blocked)
      } else if (task.status === 'running' && task.needsYou !== true) {
        if (!this.reviewHolds.has(task.id)) this.armReviewHold(task.id, sessionId, undefined)
      } else if (task.status === 'done' && task.needsYou === true) {
        this.ledger.setTaskNeedsYou(task.id, false)
      }
    }
    this.emitStatusChanges(statuses)
  }

  async gatherSessions(): Promise<{ added: number; taskIds: string[] }> {
    if (!this.active) throw new Error('task board is disabled')
    if (this.disposed) throw new Error('task board is disposed')
    const roster = await this.runner.listRunning()
    if (!roster.known) throw new Error('session roster is unavailable')
    const held = heldSessionIds(this.ledger.allTasks())
    const candidates: GatherSessionCandidate[] = []
    for (const summary of roster.items) {
      const sessionId = String(summary.sessionId)
      if (held.has(sessionId) || summary.blank === true || summary.parentSessionId !== undefined) continue
      const state = await this.runner.readSessionState(sessionId)
      const blocked = state.known ? state.blocked === true : false
      const running = state.known ? state.running === true : summary.running
      const lastReply = running || blocked ? undefined : await this.runner.readSessionLastReply(sessionId)
      const rawTitle = (summary.projections?.values as { title?: unknown } | undefined)?.title
      candidates.push({
        sessionId,
        ...(typeof rawTitle === 'string' && rawTitle.trim() !== '' ? { title: rawTitle } : {}),
        ...(summary.cwd === undefined ? {} : { cwd: summary.cwd }),
        running,
        ...(blocked ? { blocked: true } : {}),
        blank: summary.blank,
        ...(summary.parentSessionId === undefined ? {} : { parentSessionId: String(summary.parentSessionId) }),
        ...(lastReply === undefined ? {} : { lastReply }),
      })
    }
    const plan = planGatherSessions(candidates, this.ledger.allTasks())
    const created = this.ledger.createGatheredTasks(plan)
    this.autoFillParallel()
    return { added: created.length, taskIds: created.map(task => task.id) }
  }

  autoFillParallel(): void {
    if (!this.active || this.disposed || this.autoFilling) return
    const parallel = this.ledger.parallel
    if (parallel <= 0) return
    this.autoFilling = true
    try {
      const maxSteps = parallel + this.ledger.allTasks().length
      for (let step = 0; step < maxSteps; step += 1) {
        if (this.spendCapBlocksLaunch()) return
        const next = planParallelTopUp(this.ledger.allTasks(), parallel)
        if (next.length === 0) return
        const taskId = next[0] as string
        try {
          this.applyBoardAction(crypto.randomUUID(), { kind: 'run', taskId }, undefined, false, 'manual')
        } catch (error) {
          this.ledger.setTaskError(taskId, error instanceof Error ? error.message : String(error))
        }
      }
    } finally {
      this.autoFilling = false
    }
  }

  private spendCapBlocksLaunch(): boolean {
    const cap = this.spendBudgetTokens()
    if (!(cap > 0)) return false
    const used = this.spendUsedToday(this.now())
    return used !== undefined && spendCapReached(used, cap)
  }

  private visibleSharedTasks(tasks: readonly TaskRecord[]): TaskRecord[] {
    if (this.sharedCoordinator === undefined) return [...tasks]
    const hidden = this.sharedCoordinator.hiddenTaskIds()
    return hidden.size === 0 ? [...tasks] : tasks.filter(task => !hidden.has(task.id))
  }

  private noteUnreadableInspection(execution: OpenExecutionReference, reason: string | undefined): void {
    const polls = (this.unreadablePolls.get(execution.executionId) ?? 0) + 1
    this.unreadablePolls.set(execution.executionId, polls)
    const detail = reason ?? 'no reason reported'
    if (polls === 1) {
      safeConsoleError('[dsh-task-board] execution session ' + (execution.sessionId ?? 'unknown')
        + ' history is unreadable; it stays pending for up to ' + UNREADABLE_SETTLE_POLLS + ' polls: ' + detail)
    }
    if (polls < UNREADABLE_SETTLE_POLLS) return
    this.unreadablePolls.delete(execution.executionId)
    this.settleAndNotify(
      execution.taskId,
      execution.executionId,
      'failed',
      'execution session history is unreadable (' + UNREADABLE_SETTLE_POLLS + ' consecutive polls); the outcome cannot be determined: ' + detail,
    )
  }

  private clearScheduleTimer(): void {
    this.scheduleTimer?.()
    this.scheduleTimer = undefined
    this.scheduleTarget = undefined
  }

  private recoverSchedule(): void {
    if (this.disposed) return
    this.clearScheduleTimer()
    const now = this.now()
    this.ledger.setScheduler({ lastTickAt: now })
    this.ledger.skipMissed(now)
    this.armSchedule()
  }

  /** Arms one timer at the nearest trigger, segments platform-ceiling delays, and recovers targets already past. */
  private armSchedule(): void {
    if (this.disposed || !this.active) return
    this.clearScheduleTimer()
    const target = this.ledger.nextArmedRunAt(this.now())
    if (target === undefined) return
    this.scheduleTarget = target
    const delay = Math.max(0, Math.min(target - this.now(), MAX_TIMER_DELAY_MS))
    this.scheduleTimer = this.timers.timeout(() => {
      this.scheduleTimer = undefined
      this.onScheduleFire(target)
    }, delay)
  }

  private onScheduleFire(target: number): void {
    if (this.disposed || !this.active) return
    // Cover the armed instant so an early timer callback cannot strand a due rule.
    const now = Math.max(this.now(), target)
    this.scheduleTarget = undefined
    this.ledger.setScheduler({ lastTickAt: now })
    if (now - target > RECOVERY_TOLERANCE_MS) {
      this.recoverSchedule()
      return
    }
    const before = this.statusMap()
    for (const schedule of this.ledger.dueSchedules(now)) {
      // The ledger owns budget enforcement and one-shot termination for every due fire.
      this.dispatchRuns(
        this.ledger.openScheduled(schedule.taskId, now),
        {
          triggeredAt: now,
          timeZone: schedule.timeZone,
          mode: schedule.mode,
          ...(schedule.cron === undefined ? {} : { cron: schedule.cron }),
        },
      )
    }
    this.emitStatusChanges(before)
    this.armSchedule()
  }

  private armedSchedules(): number {
    return this.ledger.armedScheduleCount()
  }

  private dispatchRuns(runs: readonly OpenedRun[], schedule?: ScheduledRunContext): void {
    const root = runs[0]
    if (root === undefined) return
    this.scheduleLaunch(root, schedule, this.catalogFreezerForRunGroup())
  }

  private scheduleLaunch(opened: OpenedRun, schedule?: ScheduledRunContext, freezeCatalog?: RunCatalogFreezer): void {
    this.enqueueLaunch(opened, () => this.launch(opened, schedule, freezeCatalog).catch(error => {
      safeConsoleError('[dsh-task-board] execution launch settlement failed', error)
    }), schedule)
  }

  private enqueueLaunch(opened: OpenedRun, start: () => Promise<void>, schedule?: ScheduledRunContext): void {
    const launch: QueuedLaunch = {
      groupId: opened.execution.runGroupId ?? opened.task.id,
      start: async () => {
        // Drop a queued launch whose execution settled before it received a slot.
        if (!this.isExecutionOpen(opened)) return
        await start()
      },
      abandon: () => this.abandonQueuedRun(opened, schedule),
    }
    if (this.disposed) {
      launch.abandon()
      return
    }
    this.launches.enqueue(launch)
  }

  private isExecutionOpen(opened: OpenedRun): boolean {
    const execution = this.ledger.getTask(opened.task.id)?.executions.find(entry => entry.id === opened.execution.id)
    return execution !== undefined && execution.endedAt === undefined
  }

  /** Cancels a launch that never started and refunds a scheduled occurrence that never reached a session. */
  private abandonQueuedRun(opened: OpenedRun, schedule?: ScheduledRunContext): void {
    if (schedule !== undefined) this.refundUnstartedSchedule(opened.task.id)
    this.settleAndNotify(opened.task.id, opened.execution.id, 'cancelled', ABANDONED_LAUNCH_REASON)
  }

  private schedulePoll(): void {
    if (this.pollInFlight || this.disposed) return
    this.pollInFlight = true
    void this.runTask(() => this.pollSessions()).then((rosterReadable) => {
      if (rosterReadable === undefined) return
      // A poll that cannot read the roster is a failed pass even if it resolved.
      if (rosterReadable) this.consecutivePollFailures = 0
      else this.notePollFailure()
    }).catch(error => {
      this.notePollFailure()
      safeConsoleError('[dsh-task-board] session polling failed', error)
    }).finally(() => { this.pollInFlight = false })
  }

  /** Doubles retry delay after failed roster passes up to the configured ceiling. */
  private notePollFailure(): void {
    this.consecutivePollFailures += 1
    this.armPollBackoff()
  }

  private armPollBackoff(): void {
    if (this.disposed) return
    this.pollBackoffTimer?.()
    const delay = Math.min(sessionPollMs(this.sessionPollSeconds) * 2 ** Math.min(this.consecutivePollFailures, 8), POLL_FAILURE_MAX_BACKOFF_MS)
    this.pollBackoffTimer = this.timers.timeout(() => {
      this.pollBackoffTimer = undefined
      this.schedulePoll()
    }, delay)
  }

  private clearPollBackoff(): void {
    this.pollBackoffTimer?.()
    this.pollBackoffTimer = undefined
  }

  refreshSchedule(): void {
    if (this.disposed) return
    if (!this.active) {
      this.clearScheduleTimer()
      return
    }
    this.armSchedule()
  }

  private syncPowerReasons(): void {
    const current = this.power.snapshot()
    this.power.updateReasons({
      runningSessions: current.runningSessions,
      armedSchedules: this.armedSchedules(),
      sessionStateKnown: current.sessionStateKnown,
    })
    this.power.setEnabled(this.active && this.preventIdleSleep)
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

export function installStreamErrorGuards(): void {
  for (const stream of [process.stderr, process.stdout]) {
    if (stream && typeof stream.on === 'function') {
      const hasErrorListener = typeof stream.listenerCount === 'function' && stream.listenerCount('error') > 0
      if (!hasErrorListener) {
        stream.on('error', () => {
          // Swallow write stream errors to keep the host process alive
        })
      }
    }
  }
}

export function safeConsoleError(message: string, ...args: unknown[]): void {
  try {
    console.error(message, ...args)
  } catch {
    // Best-effort stderr write; ignore write errors when stderr stream fails
  }
}

function safeConsoleWarn(message: string, ...args: unknown[]): void {
  try {
    console.warn(message, ...args)
  } catch {
    // Best-effort stderr write; ignore write errors when stderr stream fails
  }
}
