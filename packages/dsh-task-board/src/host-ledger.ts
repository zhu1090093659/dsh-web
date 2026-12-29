import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHome } from './dsh-home.ts'
import { isValidCron, isValidTimeZone, nextRunAtMs, resolveHostTimeZone } from './core/schedule.ts'
import { isTaskRecord, parseLedgerRows } from './core/store.ts'
import { DEFAULT_SPEND_BUDGET_TOKENS, spendCapMessage, spendCapReached } from './core/spend-budget.ts'
import { usedTokensToday } from './host-spend.ts'
import { chatStopHoldStatus, chatStopReviewStatus, normalizeLastReply, normalizeParallel, placeTaskInColumn } from './core/board-rules.ts'
import { type GatherPlanItem } from './core/gather.ts'
import { canMoveManually, createTask, hasOpenExecution, normalizeTaskStatus, retainRecentExecutions, scheduleExhausted, scheduleRunBudget, settleExecution, settledStatus, startExecution, withSchedule, withStatus, type ExecutionOutcome, type ExecutionRecord, type ExecutionRework, type ExecutionSummary, type ScheduleMode, type ScheduleStopReason, type TaskRecord } from './core/tasks.ts'
import {
  DEFAULT_SUBTASK_DEPTH,
  ancestorChain,
  cascadeTargets,
  combineCascadeOutcome,
  hasOutstandingDescendants,
  normalizeSubtaskDepth,
  openGroupExecution,
  outstandingDescendants as lineageOutstandingDescendants,
  pendingCascadeChildren,
  resolveExecutionTargets,
  subtreeTasks,
} from './core/subtask.ts'
import { applyArchiveTask, applyRestoreTask } from './core/use-cases/task-archive.ts'
import { applyCreateTask } from './core/use-cases/task-create.ts'
import type { CardDefaults } from './core/card-defaults.ts'
import { applyDeleteTask } from './core/use-cases/task-delete.ts'
import { applySetSchedule, applyScheduleProgress, applyScheduleRefund, type ScheduleProgress } from './core/use-cases/task-schedule.ts'
import { applySetParent } from './core/use-cases/task-parent.ts'
import { applyDeleteTag, applyRenameTag } from './core/use-cases/task-tag.ts'
import { applyUpdateTask, canEditTaskAttachments, canEditTaskContent, hasContentPatch } from './core/use-cases/task-update.ts'
import { TASK_BOARD_MIGRATABLE_SCHEMA_VERSIONS, TASK_BOARD_SCHEMA_VERSION, TASK_BOARD_ZONE_STAMP_SCHEMA_VERSION, type TaskBoardAction, type TaskBoardSchedulerSnapshot } from './protocol.ts'
import { DEFAULT_SESSION_PERMISSION, requiresPermissionConfirmation, type TaskPermission } from './core/handover.ts'
import type { TaskBoardLaunchDecision, TaskBoardLaunchHandler, TaskBoardLaunchTrigger } from './core/extension.ts'

interface PersistedScheduler extends TaskBoardSchedulerSnapshot {
  importedSources?: string[]
}

interface PersistedRequest {
  requestId: string
  fingerprint: string
}

type ParsedLedgerDocument = Omit<Partial<LedgerDocument>, 'schemaVersion'> & { schemaVersion?: unknown }

interface LedgerDocument {
  schemaVersion: typeof TASK_BOARD_SCHEMA_VERSION
  revision: number
  parallel?: number
  tasks: TaskRecord[]
  scheduler: PersistedScheduler
  recentRequests: PersistedRequest[]
}

export interface LedgerState {
  revision: number
  tasks: TaskRecord[]
  scheduler: TaskBoardSchedulerSnapshot
}

function bindingRefusalMessage(
  refusal: { kind: 'root' | 'inherited'; title: string },
  sessionDefault: TaskPermission,
  surface: 'run' | 'schedule',
): string {
  if (surface === 'schedule') return `task "${refusal.title}" has an unconfirmed above-default permission`
  if (refusal.kind === 'root') {
    return `confirmation-required: the effective permission is above the session default (${sessionDefault}); confirm the card's permission binding first`
  }
  return `confirmation-required: subtask "${refusal.title}" inherits an above-default permission; confirm that card's permission binding first`
}

export interface OpenedRun {
  task: TaskRecord
  execution: ExecutionRecord
  promptPreamble?: string
}

interface StartRunOutcome {
  runs: OpenedRun[]
  committed: boolean
}

export const PARENT_RUN_INITIATOR_PREFIX = 'parent-run:'

export interface OpenExecutionReference {
  readonly taskId: string
  readonly executionId: string
  readonly sessionId: string | undefined
  readonly startedAt: number
  readonly teamMember: boolean
}

export interface DueScheduleReference {
  readonly taskId: string
  readonly mode: ScheduleMode
  readonly cron?: string
  readonly timeZone: string
  readonly nextRunAt: number
}

export interface LedgerRuntimeView {
  readonly armedSchedules: number
  readonly openExecutions: readonly OpenExecutionReference[]
  readonly openSessionIds: readonly string[]
  readonly needsSessionState: boolean
}

const MAX_REQUEST_CACHE = 256

interface CachedRequest {
  fingerprint: string
}

function timeZone(): string {
  return resolveHostTimeZone()
}

function scheduleZone(schedule: { timeZone?: string }): string {
  return schedule.timeZone ?? timeZone()
}

function tasksForRead(tasks: readonly TaskRecord[]): TaskRecord[] {
  return [...tasks]
}

const DEAD_STATES = new Set(['Z', 'X'])

export function processState(pid: number): string | undefined {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const end = stat.lastIndexOf(')')
      if (end === -1) return undefined
      return stat.slice(end + 2).split(' ')[0] || undefined
    } catch {
      return undefined
    }
  }
  if (process.platform === 'win32') return undefined
  try {
    const probe = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { timeout: PROCESS_PROBE_TIMEOUT_MS })
    if (probe.status !== 0 || probe.stdout.length === 0) return undefined
    const state = probe.stdout.toString('utf8').trim()
    return state.length > 0 ? state[0] : undefined
  } catch {
    return undefined
  }
}

export function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  const state = processState(pid)
  if (state !== undefined && DEAD_STATES.has(state)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

const PROCESS_PROBE_TIMEOUT_MS = 3000
const CIM_PROBE_TIMEOUT_MS = 8000

let ownStartTime: number | undefined
let ownStartTimeResolved = false
let cachedLinuxBootTimeSec: number | undefined

function linuxBootTimeSec(): number | undefined {
  if (cachedLinuxBootTimeSec !== undefined) return cachedLinuxBootTimeSec
  const bootMatch = /^btime\s+(\d+)/m.exec(readFileSync('/proc/stat', 'utf8'))
  if (bootMatch === null) return undefined
  const btime = Number(bootMatch[1])
  if (!Number.isFinite(btime)) return undefined
  cachedLinuxBootTimeSec = btime
  return btime
}

function linuxStartTimeMs(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const end = stat.lastIndexOf(')')
    if (end === -1) return undefined
    const ticks = Number(stat.slice(end + 2).split(' ')[19])
    if (!Number.isFinite(ticks)) return undefined
    const btime = linuxBootTimeSec()
    if (btime === undefined) return undefined
    return btime * 1000 + (ticks * 1000) / 100
  } catch {
    return undefined
  }
}

export type PowerShellProbe = (script: string, timeoutMs: number) => string | undefined

const runPowerShellProbe: PowerShellProbe = (script, timeoutMs) => {
  const probe = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeout: timeoutMs,
    windowsHide: true,
  })
  if (probe.status !== 0 || probe.stdout.length === 0) return undefined
  return probe.stdout.toString('utf8').trim()
}

function parseProbeEpochMs(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const started = Number(raw.trim())
  return Number.isFinite(started) ? started : undefined
}

function getProcessStartScript(pid: number): string {
  return '[DateTimeOffset]::FromFileTime((Get-Process -Id ' + String(pid)
    + ' -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().ToFileTime()).ToUnixTimeMilliseconds()'
}

function cimStartScript(pid: number): string {
  return '$p=Get-CimInstance Win32_Process -Filter "ProcessId=' + String(pid)
    + '" -ErrorAction SilentlyContinue;if($p -ne $null){[DateTimeOffset]::FromFileTime($p.CreationDate.ToUniversalTime().ToFileTime()).ToUnixTimeMilliseconds()}'
}

export function win32StartTimeMs(pid: number, probe: PowerShellProbe = runPowerShellProbe): number | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  const direct = parseProbeEpochMs(probe(getProcessStartScript(pid), PROCESS_PROBE_TIMEOUT_MS))
  if (direct !== undefined) return direct
  return parseProbeEpochMs(probe(cimStartScript(pid), CIM_PROBE_TIMEOUT_MS))
}

function processStartTimeMs(pid: number): number | undefined {
  if (process.platform === 'linux') return linuxStartTimeMs(pid)
  if (process.platform === 'win32') return win32StartTimeMs(pid)
  const env = { ...process.env, LC_ALL: 'C' }
  const probe = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: PROCESS_PROBE_TIMEOUT_MS, env })
  if (probe.status === 0 && probe.stdout.length > 0) {
    const started = Date.parse(probe.stdout.toString('utf8').trim())
    if (Number.isFinite(started)) return started
  }
  const elapsed = spawnSync('ps', ['-o', 'etimes=', '-p', String(pid)], { timeout: PROCESS_PROBE_TIMEOUT_MS, env })
  if (elapsed.status !== 0 || elapsed.stdout.length === 0) return undefined
  const seconds = Number(elapsed.stdout.toString('utf8').trim())
  if (!Number.isFinite(seconds)) return undefined
  return Date.now() - seconds * 1000
}

function ownProcessStartTimeMs(): number | undefined {
  if (!ownStartTimeResolved) {
    ownStartTimeResolved = true
    // On Linux /proc/self/stat is sub-millisecond and exact. On freshly booted Windows/macOS processes
    // (uptime < 60s), avoid spawning powershell/ps (~800ms); fall back to OS probe on long-running hosts
    // where sleep or NTP jumps could push Date.now() - uptime past the 2000ms legacy tolerance.
    const uptimeSec = process.uptime()
    ownStartTime = process.platform === 'linux'
      ? linuxStartTimeMs(process.pid)
      : uptimeSec < 60
        ? Math.round(Date.now() - uptimeSec * 1000)
        : (processStartTimeMs(process.pid) ?? Math.round(Date.now() - uptimeSec * 1000))
  }
  return ownStartTime
}

const LEGACY_START_TOLERANCE_MS = 2000

const UNREADABLE_LOCK_GRACE_MS = 60_000

const LOCK_HEARTBEAT_MS = 30_000

export interface LockProcessProbe {
  isAlive(pid: number): boolean
  startTimeMs(pid: number): number | undefined
}

const defaultLockProcessProbe: LockProcessProbe = { isAlive: processIsAlive, startTimeMs: processStartTimeMs }

function startTimeMismatch(recorded: number, actual: number, exact: boolean): boolean {
  return exact ? recorded !== actual : Math.abs(recorded - actual) > LEGACY_START_TOLERANCE_MS
}

function betterExecution(a: ExecutionRecord, b: ExecutionRecord): ExecutionRecord {
  if (a.endedAt === undefined && b.endedAt !== undefined) return b
  if (b.endedAt === undefined && a.endedAt !== undefined) return a
  return (b.endedAt ?? b.startedAt) >= (a.endedAt ?? a.startedAt) ? b : a
}

function mergeTask(a: TaskRecord, b: TaskRecord): TaskRecord {
  // Existing Host state wins ties so an equally old browser backup cannot
  // roll authoritative fields back during multi-browser v1 migration.
  const newer = b.updatedAt > a.updatedAt ? b : a
  const byId = new Map<string, ExecutionRecord>()
  for (const entry of [...a.executions, ...b.executions]) {
    const previous = byId.get(entry.id)
    byId.set(entry.id, previous === undefined ? entry : betterExecution(previous, entry))
  }
  const executions = [...byId.values()].sort((x, y) => x.startedAt - y.startedAt)
  return { ...newer, executions: retainRecentExecutions(executions) }
}

export function repairParentLinks(tasks: readonly TaskRecord[]): TaskRecord[] {
  const byId = new Map(tasks.map(task => [task.id, task]))
  // 0 = visiting, 1 = acyclic chain reaching root/missing, 2 = reaches cycle
  const state = new Map<string, number>()
  const reachesCycle = (startId: string): boolean => {
    const cached = state.get(startId)
    if (cached !== undefined) return cached === 2
    const path: string[] = []
    let cur: string | undefined = startId
    let cyclic = false
    while (cur !== undefined) {
      const s = state.get(cur)
      if (s !== undefined) {
        cyclic = s === 0 || s === 2
        break
      }
      state.set(cur, 0)
      path.push(cur)
      const node = byId.get(cur)
      cur = node?.parentId
    }
    const mark = cyclic ? 2 : 1
    for (const id of path) state.set(id, mark)
    return cyclic
  }
  return tasks.map(task => {
    if (task.parentId === undefined) return task
    const parent = byId.get(task.parentId)
    if (parent === undefined) return { ...task, parentId: undefined }
    if (parent.archivedAt !== undefined && task.archivedAt === undefined) {
      return { ...task, parentId: undefined }
    }
    return reachesCycle(task.id) ? { ...task, parentId: undefined } : task
  })
}

function parseHostTasks(values: readonly unknown[]): TaskRecord[] {
  const rawById = new Map<string, Record<string, unknown>>()
  for (const value of values) {
    if (typeof value !== 'object' || value === null) continue
    const raw = value as Record<string, unknown>
    if (typeof raw.id === 'string') rawById.set(raw.id, raw)
  }
  return repairParentLinks(parseLedgerRows(values)).map(task => {
    const rawSchedule = rawById.get(task.id)?.schedule
    if (typeof rawSchedule !== 'object' || rawSchedule === null) return task
    const schedule = rawSchedule as Record<string, unknown>
    if (schedule.mode === 'once') return task
    if (typeof schedule.cron !== 'string' || isValidCron(schedule.cron)) return task
    return {
      ...task,
      schedule: {
        enabled: false,
        mode: 'cron',
        cron: schedule.cron,
        ...(typeof schedule.timeZone === 'string' && isValidTimeZone(schedule.timeZone) ? { timeZone: schedule.timeZone } : {}),
        nextRunAt: undefined,
        lastTriggeredAt: typeof schedule.lastTriggeredAt === 'number' && Number.isFinite(schedule.lastTriggeredAt)
          ? schedule.lastTriggeredAt
          : undefined,
        runCount: typeof schedule.runCount === 'number' && Number.isInteger(schedule.runCount) && schedule.runCount >= 0
          ? schedule.runCount
          : 0,
      },
    }
  })
}

export class HostTaskLedger {
  private document: LedgerDocument
  private readonly listeners = new Set<() => void>()
  private readonly requestCache = new Map<string, CachedRequest>()
  private readonly lockToken = crypto.randomUUID()
  private lockFd: number | undefined
  private lockLost = false
  private lockHeartbeat: ReturnType<typeof setInterval> | undefined
  private readonly processProbe: LockProcessProbe
  private readonly warn: (message: string) => void
  readonly file: string
  readonly lockFile: string
  readonly schedulerFile: string

  private readonly sessionDefault: () => TaskPermission

  get sessionDefaultPermission(): TaskPermission {
    return this.sessionDefault()
  }

  private depthLimit: number

  private readonly cardDefaults: () => CardDefaults

  private readonly spendBudget: () => number

  private readonly spendUsed: (now: number) => number | undefined

  private launchGate: TaskBoardLaunchHandler | undefined

  constructor(dir: string = join(dshHome(), 'task-board'), private readonly now: () => number = Date.now, options: { sessionDefaultPermission?: TaskPermission | (() => TaskPermission); maxSubtaskDepth?: number; cardDefaults?: () => CardDefaults; spendBudgetTokens?: () => number; spendUsedToday?: (now: number) => number | undefined; processProbe?: LockProcessProbe; warn?: (message: string) => void; launchGate?: TaskBoardLaunchHandler } = {}) {
    const baseline = options.sessionDefaultPermission
    this.sessionDefault = typeof baseline === 'function' ? baseline : () => baseline ?? DEFAULT_SESSION_PERMISSION
    this.depthLimit = normalizeSubtaskDepth(options.maxSubtaskDepth ?? DEFAULT_SUBTASK_DEPTH)
    this.cardDefaults = options.cardDefaults ?? (() => ({}))
    this.spendBudget = options.spendBudgetTokens ?? (() => DEFAULT_SPEND_BUDGET_TOKENS)
    this.spendUsed = options.spendUsedToday ?? (now => usedTokensToday(now))
    this.launchGate = options.launchGate
    this.processProbe = options.processProbe ?? defaultLockProcessProbe
    this.warn = options.warn ?? ((message) => { console.warn(message) })
    mkdirSync(dir, { recursive: true })
    this.file = join(dir, 'ledger-v2.json')
    this.lockFile = join(dir, 'ledger-v2.lock')
    this.schedulerFile = join(dir, 'scheduler-v2.json')
    this.lockFd = this.acquireLock()
    this.startLockHeartbeat()
    try {
      this.cleanStaleTemporaryFiles(dir)
      this.document = this.load(dir)
      for (const request of this.document.recentRequests) {
        this.requestCache.set(request.requestId, { fingerprint: request.fingerprint })
      }
      this.repairSchedules(true)
      this.reconcileInterruptedStarts()
      // Boot recovery also folds every already-decided run: a team run whose
      // Lead recorded its verdict in an earlier process, and a lineage whose
      // last settle never reached its parent, both leave the running column here.
      this.finalizeReadyRuns(false)
      this.commit(false)
    } catch (error) {
      this.dispose()
      throw error
    }
  }

  get maxSubtaskDepth(): number {
    return this.depthLimit
  }

  get parallel(): number {
    return this.document.parallel ?? 0
  }

  setMaxSubtaskDepth(depth: number): void {
    const next = normalizeSubtaskDepth(depth)
    if (next === this.depthLimit) return
    this.depthLimit = next
    this.notify()
  }

  setLaunchGate(gate: TaskBoardLaunchHandler | undefined): void {
    this.launchGate = gate
  }

  private cleanStaleTemporaryFiles(dir: string): void {
    try {
      const entries = readdirSync(dir)
      for (const entry of entries) {
        if (entry.includes('.tmp-')) {
          try {
            unlinkSync(join(dir, entry))
          } catch {
            // Best-effort cleanup
          }
        }
      }
    } catch {
      // Directory may not exist yet or cannot be read
    }
  }

  summary(): { revision: number; scheduler: TaskBoardSchedulerSnapshot } {
    const { importedSources: _imports, ...scheduler } = this.document.scheduler
    return { revision: this.document.revision, scheduler: { ...scheduler } }
  }

  state(): LedgerState {
    const { revision, scheduler } = this.summary()
    return { revision, tasks: tasksForRead(this.document.tasks), scheduler }
  }

  runtimeView(): LedgerRuntimeView {
    let armedSchedules = 0
    let runningCards = 0
    // Stored run groups a team-mode card opened before team runs were retired:
    // every other member of those groups ran as a teammate inside that card's
    // Lead session, which is why its turn is read even while its session runs.
    const teamGroups = new Set<string>()
    for (const task of this.document.tasks) {
      if (task.teamRun !== true) continue
      for (const execution of task.executions) {
        if (execution.runGroupId !== undefined) teamGroups.add(execution.runGroupId)
      }
    }
    const openExecutions: OpenExecutionReference[] = []
    const openSessionIds: string[] = []
    let trackedFollowing = 0
    for (const task of this.document.tasks) {
      if (task.archivedAt === undefined && task.schedule?.enabled === true) armedSchedules += 1
      if (task.status === 'running') runningCards += 1
      if (task.trackedSessionId !== undefined && task.archivedAt === undefined && (task.status === 'running' || task.status === 'done')) trackedFollowing += 1
      for (const execution of task.executions) {
        if (execution.endedAt !== undefined) continue
        if (execution.sessionId !== undefined) openSessionIds.push(execution.sessionId)
        if (execution.ownResult !== undefined) continue
        openExecutions.push({
          taskId: task.id,
          executionId: execution.id,
          sessionId: execution.sessionId,
          startedAt: execution.startedAt,
          teamMember: task.teamRun !== true
            && execution.runGroupId !== undefined
            && teamGroups.has(execution.runGroupId),
        })
      }
    }
    return {
      armedSchedules,
      openExecutions,
      openSessionIds,
      needsSessionState: openExecutions.length > 0 || runningCards > 0 || trackedFollowing > 0,
    }
  }

  armedScheduleCount(): number {
    let count = 0
    for (const task of this.document.tasks) {
      if (task.archivedAt === undefined && task.schedule?.enabled === true) count += 1
    }
    return count
  }

  /** Returns the nearest future trigger so the Host arms one timer instead of polling. */
  nextArmedRunAt(now: number): number | undefined {
    let nearest: number | undefined
    for (const task of this.document.tasks) {
      if (task.archivedAt !== undefined) continue
      const schedule = task.schedule
      if (schedule === undefined || !schedule.enabled || schedule.nextRunAt === undefined) continue
      if (schedule.nextRunAt <= now) continue
      if (nearest === undefined || schedule.nextRunAt < nearest) nearest = schedule.nextRunAt
    }
    return nearest
  }

  dueSchedules(now: number): DueScheduleReference[] {
    const due: DueScheduleReference[] = []
    for (const task of this.document.tasks) {
      if (task.archivedAt !== undefined) continue
      const schedule = task.schedule
      if (schedule === undefined || !schedule.enabled || schedule.nextRunAt === undefined || schedule.nextRunAt > now) continue
      due.push({
        taskId: task.id,
        mode: schedule.mode,
        ...(schedule.cron === undefined ? {} : { cron: schedule.cron }),
        timeZone: scheduleZone(schedule),
        nextRunAt: schedule.nextRunAt,
      })
    }
    return due
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  renewLock(): void {
    if (this.lockFd === undefined) return
    try {
      const owner = JSON.parse(readFileSync(this.lockFile, 'utf8')) as { token?: unknown }
      if (owner.token !== this.lockToken) {
        // Another start took the ledger over. Refuse future writes and stop renewing so two hosts cannot split-brain.
        this.lockLost = true
        this.warn(`[task-board] lost the ledger lock to another owner; this instance stops renewing ${this.lockFile}`)
        this.stopLockHeartbeat()
        return
      }
      const seconds = this.now() / 1000
      utimesSync(this.lockFile, seconds, seconds)
    } catch {
      // A missing or unreadable lock is not ours to refresh.
    }
  }

  private startLockHeartbeat(): void {
    const timer = setInterval(() => { this.renewLock() }, LOCK_HEARTBEAT_MS)
    timer.unref?.()
    this.lockHeartbeat = timer
  }

  private stopLockHeartbeat(): void {
    if (this.lockHeartbeat === undefined) return
    clearInterval(this.lockHeartbeat)
    this.lockHeartbeat = undefined
  }

  dispose(): void {
    this.stopLockHeartbeat()
    const fd = this.lockFd
    if (fd === undefined) return
    this.lockFd = undefined
    closeSync(fd)
    try {
      const owner = JSON.parse(readFileSync(this.lockFile, 'utf8')) as { token?: unknown }
      if (owner.token === this.lockToken) unlinkSync(this.lockFile)
    } catch {
      // A missing or externally replaced lock must not be removed blindly.
    }
  }

  applyRequest(
    requestId: string,
    action: TaskBoardAction,
    initiator?: string,
    trigger?: TaskBoardLaunchTrigger,
  ): { state: LedgerState; runs?: OpenedRun[] } {
    const fingerprint = createHash('sha256').update(JSON.stringify(action)).digest('hex')
    const cached = this.requestCache.get(requestId)
    if (cached !== undefined) {
      if (cached.fingerprint !== fingerprint) throw new Error('request id was reused with a different action')
      return { state: this.state() }
    }

    // Add the fingerprint before apply(): successful actions persist it in the
    // same atomic ledger write as their state transition.
    this.requestCache.set(requestId, { fingerprint })
    while (this.requestCache.size > MAX_REQUEST_CACHE) this.requestCache.delete(this.requestCache.keys().next().value as string)
    this.syncRecentRequests()
    try {
      return this.apply(action, initiator, trigger)
    } catch (error) {
      this.requestCache.delete(requestId)
      this.syncRecentRequests()
      throw error
    }
  }

  /** Commits occurrence progress atomically with any opened run; intercepted launches still consume budget. */
  private scheduledRun(task: TaskRecord, triggeredAt: number, progress: ScheduleProgress): OpenedRun[] {
    const started = this.startRun(task, triggeredAt, undefined, false, progress, undefined, 'schedule')
    if (!started.committed) this.commit()
    return started.runs
  }

  /** Enforces run budget inside the single ledger writer so restarts and repeated fires cannot overrun it. */
  openScheduled(taskId: string, triggeredAt: number): OpenedRun[] {
    const task = this.document.tasks.find(item => item.id === taskId)
    if (task === undefined || task.archivedAt !== undefined) return []
    const schedule = task.schedule
    if (schedule === undefined || !schedule.enabled) return []

    // A rule that has spent its budget never opens another run. The stop is
    // recorded here rather than trusted to the firing timer, so a rule that
    // was hand-edited into an exhausted state still terminates visibly.
    if (scheduleExhausted(schedule)) {
      this.progressSchedule(taskId, {
        consumed: 0,
        endedReason: schedule.mode === 'once' ? 'fired' : 'limit',
      }, triggeredAt)
      return []
    }

    const refusal = this.bindingRefusal(task)
    if (refusal !== undefined) {
      // An unconfirmed above-default permission must never run unattended: the
      // whole tree is refused and the occurrence is skipped without consuming
      // the run budget, exactly like the already-running refusal.
      this.document.scheduler.error = `scheduled run refused for task ${taskId}: ${bindingRefusalMessage(refusal, this.sessionDefaultPermission, 'schedule')}`
      this.skipOccurrence(taskId, 'permission', triggeredAt)
      return []
    }
    if (hasOpenExecution(task) || task.status === 'running') {
      this.skipOccurrence(taskId, 'busy', triggeredAt)
      return []
    }

    const spendRefusal = this.spendRefusal(triggeredAt)
    if (spendRefusal !== undefined) {
      // A scheduled occurrence has no client to throw at, so the refusal lands
      // on the board's own scheduler error and the occurrence is skipped without
      // consuming the rule's run budget: raising the cap, or the day rolling
      // over, admits the next trigger instead of leaving a spent rule behind.
      this.document.scheduler.error = `scheduled run refused for task ${taskId}: ${spendRefusal}`
      this.skipOccurrence(taskId, 'limit', triggeredAt)
      return []
    }

    if (schedule.mode === 'once') {
      // The single planned instant is due: open its one run and stop the rule
      // in the same commit, so the budget can never produce a second one.
      return this.scheduledRun(task, triggeredAt, {
        consumed: 1,
        lastTriggeredAt: triggeredAt,
        endedReason: 'fired',
      })
    }

    const next = nextRunAtMs(schedule.cron ?? '', schedule.nextRunAt ?? triggeredAt, scheduleZone(schedule))
    if (next === undefined) {
      this.progressSchedule(taskId, { consumed: 0, endedReason: 'no-target' }, triggeredAt)
      return []
    }
    const consumed = schedule.runCount + 1
    const budget = scheduleRunBudget(schedule)
    const spent = budget !== undefined && consumed >= budget
    return this.scheduledRun(task, triggeredAt, {
      consumed: 1,
      nextRunAt: spent ? undefined : next,
      lastTriggeredAt: triggeredAt,
      ...(spent ? { endedReason: 'limit' as const } : {}),
    })
  }

  private spendRefusal(now: number): string | undefined {
    const cap = this.spendBudget()
    if (!(cap > 0)) return undefined
    const used = this.spendUsed(now)
    if (used === undefined || !spendCapReached(used, cap)) return undefined
    return spendCapMessage(used, cap)
  }

  private skipOccurrence(taskId: string, reason: ScheduleStopReason, now: number): void {
    const task = this.document.tasks.find(item => item.id === taskId)
    const schedule = task?.schedule
    if (schedule === undefined) return
    if (schedule.mode === 'once') {
      this.progressSchedule(taskId, { consumed: 0, endedReason: reason }, now)
      return
    }
    const next = nextRunAtMs(schedule.cron ?? '', schedule.nextRunAt ?? now, scheduleZone(schedule))
    if (next === undefined) this.progressSchedule(taskId, { consumed: 0, endedReason: 'no-target' }, now)
    else this.progressSchedule(taskId, { consumed: 0, nextRunAt: next, skippedReason: reason }, now)
  }

  private progressSchedule(taskId: string, progress: ScheduleProgress, now: number): void {
    this.document.tasks = [...applyScheduleProgress(this.document.tasks, taskId, progress, now)]
    this.commit()
  }

  /** Refunds only scheduled launches that failed before creating a session. */
  refundScheduledOccurrence(taskId: string, now: number): void {
    const before = this.document.tasks.find(item => item.id === taskId)?.schedule
    if (before === undefined) return
    const next = applyScheduleRefund(this.document.tasks, taskId, now, timeZone())
    const after = next.find(item => item.id === taskId)?.schedule
    if (JSON.stringify(before) === JSON.stringify(after)) return
    this.document.tasks = [...next]
    this.commit()
  }

  skipMissed(now: number): void {
    let changed = false
    this.document.tasks = this.document.tasks.map(task => {
      const schedule = task.schedule
      if (schedule === undefined || !schedule.enabled || schedule.nextRunAt === undefined || schedule.nextRunAt > now) return task
      changed = true
      if (schedule.mode === 'once') {
        return withSchedule(task, { enabled: false, nextRunAt: undefined, endedAt: now, endedReason: 'missed' }, now)
      }
      const next = nextRunAtMs(schedule.cron ?? '', now, scheduleZone(schedule))
      if (next === undefined) {
        return withSchedule(task, { enabled: false, nextRunAt: undefined, endedAt: now, endedReason: 'no-target' }, now)
      }
      return withSchedule(task, { nextRunAt: next, skippedAt: now, skippedReason: 'missed' }, now)
    })
    if (changed) this.commit()
  }

  setScheduler(patch: Partial<TaskBoardSchedulerSnapshot>): void {
    this.document.scheduler = { ...this.document.scheduler, ...patch }
    // The 30 s heartbeat only moves lastTickAt; rewriting the whole ledger
    // for it made idle idle cost O(ledger bytes) every tick. Persist it to a
    // tiny sidecar instead; any other patch still goes through the full
    // atomic commit.
    if (patch.lastTickAt !== undefined && Object.keys(patch).every(key => key === 'lastTickAt')) {
      try {
        this.writeSchedulerSidecar()
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') {
          // Disk is full; sidecar persistence fails, but in-memory heartbeat
          // remains updated. Swallow to prevent unhandled log cascade crashes.
          return
        }
        throw error
      }
      return
    }
    this.commit(false)
  }

  /** Settles new single-member runs directly and folds historical groups after every member settles. */
  settle(taskId: string, executionId: string, outcome: ExecutionOutcome, error?: string, summary?: ExecutionSummary, errorCode?: string): void {
    const now = this.now()
    const task = this.document.tasks.find(item => item.id === taskId)
    const execution = task?.executions.find(entry => entry.id === executionId)
    if (task === undefined || execution === undefined || execution.endedAt !== undefined) return
    const groupId = execution.runGroupId
    if (groupId === undefined) {
      this.document.tasks = this.document.tasks.map(item => item.id === taskId
        ? settleExecution(item, executionId, outcome, now, error, summary, undefined, errorCode)
        : item)
      this.commit()
      return
    }
    let changed = false
    if (execution.ownResult === undefined) {
      // A stored run-group parent records its own turn's closing text with its
      // own outcome; the fold that finalizes the card carries no session of its
      // own and leaves what is already here in place.
      this.document.tasks = this.document.tasks.map(item => item.id !== taskId ? item : {
        ...item,
        updatedAt: now,
        executions: item.executions.map(entry => entry.id === executionId
          ? { ...entry, ownResult: outcome, ownError: error, ...(summary === undefined ? {} : { summary }) }
          : entry),
      })
      changed = true
    }
    if (task.teamRun === true
      && this.closeTeamMembers(taskId, groupId, execution.ownResult ?? outcome, execution.ownError ?? error, now)) changed = true
    if (this.settleCascade(taskId, groupId, now)) changed = true
    if (this.inheritVerdictForDescendants(taskId, executionId, groupId, now)) changed = true
    if (outcome === 'failed' && errorCode !== undefined) {
      this.document.tasks = this.document.tasks.map(item => item.id !== taskId
        ? item
        : {
            ...item,
            executions: item.executions.map(entry => entry.id === executionId && entry.endedAt !== undefined
              ? { ...entry, errorCode }
              : entry),
          })
      changed = true
    }
    if (changed) this.commit()
  }

  /** Inherits a decisive root verdict for descendants the root did not execute, idempotently. */
  private inheritVerdictForDescendants(taskId: string, executionId: string, groupId: string, now: number, chatStop = false): boolean {
    const root = this.document.tasks.find(item => item.id === taskId)
    if (root === undefined) return false
    const execution = root.executions.find(entry => entry.id === executionId)
    if (execution?.endedAt === undefined || execution.result === undefined) return false
    if (execution.result !== 'succeeded' && execution.result !== 'failed') return false
    const verdict: ExecutionOutcome = execution.result
    // Only the card this run opened settles a tree it did not run itself: a
    // member of a historical multi-member group must not hand its own verdict
    // down to its siblings.
    if (ancestorChain(this.document.tasks, root).some(ancestor =>
      ancestor.executions.some(entry => entry.runGroupId === groupId))) return false
    const descendants = new Set(lineageOutstandingDescendants(this.document.tasks, root.id, this.maxSubtaskDepth).map(task => task.id))
    if (descendants.size === 0) return false
    const note = `本次执行由父卡「${root.title}」统一判定，本卡未单独开会话执行；结论继承自父卡运行`
    let changed = false
    this.document.tasks = this.document.tasks.map(task => {
      if (!descendants.has(task.id)) return task
      if (task.executions.some(entry => entry.runGroupId === groupId)) return task
      if (task.executions.some(entry => entry.endedAt === undefined)) return task
      if (task.executions.some(entry => entry.endedAt !== undefined && entry.startedAt >= execution.startedAt)) return task
      changed = true
      const inherited: ExecutionRecord = {
        id: crypto.randomUUID(),
        sessionId: undefined,
        startedAt: now,
        endedAt: now,
        result: verdict,
        error: note,
        initiatedBy: PARENT_RUN_INITIATOR_PREFIX + root.id,
        external: true,
        runGroupId: groupId,
      }
      return {
        ...task,
        status: chatStop ? chatStopReviewStatus(verdict) : settledStatus(task, verdict),
        updatedAt: now,
        executions: retainRecentExecutions([...task.executions, inherited]),
      }
    })
    return changed
  }

  settleChatStop(taskId: string, executionId: string, outcome: ExecutionOutcome, error?: string, summary?: ExecutionSummary): void {
    const now = this.now()
    const task = this.document.tasks.find(item => item.id === taskId)
    const execution = task?.executions.find(entry => entry.id === executionId)
    if (task === undefined || execution === undefined || execution.endedAt !== undefined) return
    if (outcome === 'failed') {
      this.settle(taskId, executionId, outcome, error, summary)
      return
    }
    const groupId = execution.runGroupId
    if (groupId === undefined) {
      this.document.tasks = this.document.tasks.map(item => item.id === taskId
        ? { ...settleExecution(item, executionId, outcome, now, error, summary, 'running'), needsYou: undefined }
        : item)
      this.commit()
      return
    }
    let changed = false
    if (execution.ownResult === undefined) {
      this.document.tasks = this.document.tasks.map(item => item.id !== taskId ? item : {
        ...item,
        updatedAt: now,
        executions: item.executions.map(entry => entry.id === executionId
          ? { ...entry, ownResult: outcome, ownError: error, ...(summary === undefined ? {} : { summary }) }
          : entry),
      })
      changed = true
    }
    if (this.settleCascade(taskId, groupId, now, true)) changed = true
    if (this.inheritVerdictForDescendants(taskId, executionId, groupId, now, true)) changed = true
    if (changed) this.commit()
  }

  settleChatBlocked(taskId: string, executionId: string, reasonText: string, summary?: ExecutionSummary): boolean {
    const now = this.now()
    const task = this.document.tasks.find(item => item.id === taskId)
    const execution = task?.executions.find(entry => entry.id === executionId)
    if (task === undefined || execution === undefined || execution.endedAt !== undefined || task.archivedAt !== undefined) return false
    this.document.tasks = this.document.tasks.map(item => {
      if (item.id !== taskId) return item
      return {
        ...item,
        status: 'running',
        updatedAt: now,
        needsYou: true,
        ...(execution.sessionId === undefined ? {} : { trackedSessionId: execution.sessionId }),
        executions: item.executions.map(entry => entry.id === executionId
          ? {
            ...entry,
            endedAt: now,
            result: 'cancelled',
            error: reasonText,
            ...(entry.runGroupId === undefined ? {} : { ownResult: 'cancelled' }),
            ...(summary === undefined ? {} : { summary }),
          }
          : entry),
      }
    })
    this.commit()
    return true
  }

  setTaskNeedsYou(taskId: string, value: boolean): boolean {
    const task = this.document.tasks.find(item => item.id === taskId)
    if (task === undefined || task.archivedAt !== undefined) return false
    const next = value ? true : undefined
    if (task.needsYou === next) return false
    this.document.tasks = this.document.tasks.map(item => item.id === taskId ? { ...item, needsYou: next } : item)
    this.commit()
    return true
  }

  moveTrackedToDoing(taskId: string, needsYou: boolean): boolean {
    const task = this.document.tasks.find(item => item.id === taskId)
    if (task === undefined || task.archivedAt !== undefined || hasOpenExecution(task)) return false
    if (task.status === 'running' && task.needsYou === (needsYou ? true : undefined)) return false
    const now = this.now()
    const placed = task.status === 'running'
      ? this.document.tasks.map(item => item.id === taskId ? { ...item, needsYou: needsYou ? true : undefined } : item)
      : placeTaskInColumn(this.document.tasks, taskId, 'running', now).map(item => item.id === taskId ? { ...item, needsYou: needsYou ? true : undefined } : item)
    this.document.tasks = placed
    this.commit()
    return true
  }

  applyReviewMove(taskId: string, lastReply: string | undefined): boolean {
    const task = this.document.tasks.find(item => item.id === taskId)
    if (task === undefined || task.archivedAt !== undefined || task.status !== 'running' || hasOpenExecution(task)) return false
    const placed = placeTaskInColumn(this.document.tasks, taskId, 'done', this.now())
    const normalizedReply = normalizeLastReply(lastReply)
    this.document.tasks = placed.map(item => item.id === taskId
      ? { ...item, ...(normalizedReply === undefined ? {} : { lastReply: normalizedReply }), needsYou: undefined }
      : item)
    this.commit()
    return true
  }

  setTaskError(taskId: string, message: string | undefined): boolean {
    const task = this.document.tasks.find(item => item.id === taskId)
    if (task === undefined || task.archivedAt !== undefined) return false
    const trimmed = message?.trim()
    const next = trimmed === undefined || trimmed === '' ? undefined : trimmed.slice(0, 500)
    if (task.error === next) return false
    this.document.tasks = this.document.tasks.map(item => item.id === taskId ? { ...item, error: next } : item)
    this.commit()
    return true
  }

  applySharedMerge(tasks: readonly TaskRecord[]): readonly TaskRecord[] {
    const next = repairParentLinks(parseHostTasks(tasks as readonly unknown[])).map(task => ({
      ...task,
      executions: retainRecentExecutions(task.executions),
    }))
    this.document.tasks = next
    this.commit()
    return this.document.tasks
  }

  attachSession(taskId: string, executionId: string, sessionId: string): void {
    const now = this.now()
    const task = this.document.tasks.find(item => item.id === taskId)
    if (task?.executions.find(entry => entry.id === executionId)?.endedAt !== undefined) return
    this.document.tasks = this.document.tasks.map(item => item.id !== taskId ? item : {
      ...item,
      updatedAt: now,
      executions: item.executions.map(entry => entry.id === executionId ? { ...entry, sessionId } : entry),
    })
    this.commit()
  }

  allTasks(): readonly TaskRecord[] {
    return this.document.tasks
  }

  getTask(id: string): TaskRecord | undefined {
    return this.document.tasks.find(item => item.id === id)
  }

  createGatheredTasks(plans: readonly GatherPlanItem[]): TaskRecord[] {
    if (plans.length === 0) return []
    const now = this.now()
    const created = plans.map(plan => {
      const base = createTask({ title: plan.title, description: '', prompt: '', status: plan.status }, now, crypto.randomUUID())
      return {
        ...base,
        trackedSessionId: plan.sessionId,
        tracked: true,
        ...(plan.needsYou === true ? { needsYou: true } : {}),
        ...(plan.lastReply === undefined ? {} : { lastReply: plan.lastReply }),
      }
    })
    this.document.tasks = [...this.document.tasks, ...created]
    this.commit()
    return created
  }

  saveTaskRecord(task: TaskRecord): void {
    const exists = this.document.tasks.some(item => item.id === task.id)
    if (exists) {
      this.document.tasks = this.document.tasks.map(item => item.id === task.id ? task : item)
    } else {
      this.document.tasks = [...this.document.tasks, task]
    }
    this.commit()
  }

  private apply(action: TaskBoardAction, initiator?: string, trigger?: TaskBoardLaunchTrigger): { state: LedgerState; runs?: OpenedRun[] } {
    const now = this.now()
    let runs: OpenedRun[] | undefined
    let startCommitted = false
    switch (action.kind) {
      case 'import': {
        const sources = new Set(this.document.scheduler.importedSources ?? [])
        if (sources.has(action.sourceId)) return { state: this.state() }
        const invalidScheduleIds = action.tasks
          .filter(task => task.schedule !== undefined
            && task.schedule.mode !== 'once'
            && !isValidCron(task.schedule.cron ?? ''))
          .map(task => task.id)
        const incoming = parseHostTasks(action.tasks)
        const merged = new Map(this.document.tasks.map(task => [task.id, task]))
        for (const task of incoming) merged.set(task.id, merged.has(task.id) ? mergeTask(merged.get(task.id)!, task) : task)
        this.document.tasks = repairParentLinks([...merged.values()])
        this.document.scheduler.importedSources = [...sources, action.sourceId]
        this.document.scheduler.error = invalidScheduleIds.length === 0
          ? undefined
          : `invalid cron disabled for task(s): ${invalidScheduleIds.join(', ')}`
        this.repairSchedules(true, false)
        this.reconcileInterruptedStarts(false)
        // Fold a decided-but-open imported run in the same action so apply commits once.
        this.finalizeReadyRuns(false)
        break
      }
      case 'create': {
        if (this.document.tasks.some(task => task.id === action.id)) throw new Error('task id already exists')
        const requested = action.input.schedule
        if (requested?.enabled === true && !this.validScheduleRequest(requested, now)) {
          throw new Error('invalid schedule')
        }
        const input = action.input.freeze === undefined || initiator === undefined || initiator === ''
          ? action.input
          : { ...action.input, freeze: { ...action.input.freeze, frozenBy: initiator } }
        const result = applyCreateTask(this.document.tasks, input, now, action.id, this.maxSubtaskDepth, timeZone(), this.cardDefaults())
        if (result.task === undefined) throw new Error(result.error ?? 'invalid task')
        this.document.tasks = [...result.tasks]
        break
      }
      case 'update': {
        const task = this.document.tasks.find(task => task.id === action.taskId)
        if (task === undefined) throw new Error('task not found')
        if (task.archivedAt !== undefined) throw new Error('archived task is read-only')
        // Attachments are not snapshotted on executions, so they freeze after the first run.
        if ('attachments' in action.patch && !canEditTaskAttachments(task)) {
          throw new Error('task has already been executed')
        }
        // Content may change between runs through execution snapshots, but never under an open execution; targets affect only future runs.
        if (hasContentPatch(action.patch) && !canEditTaskContent(task)) {
          throw new Error('task has already been executed')
        }
        if ('title' in action.patch && action.patch.title?.trim() === '') throw new Error('title is required')
        // Restamp a replaced freeze with the updating session so it cannot retain the old author.
        const patch = action.patch.freeze === null || action.patch.freeze === undefined || initiator === undefined || initiator === ''
          ? action.patch
          : { ...action.patch, freeze: { ...action.patch.freeze, frozenBy: initiator } }
        this.document.tasks = [...applyUpdateTask(this.document.tasks, action.taskId, patch, now)]
        if (hasContentPatch(action.patch)) {
          this.document.tasks = this.document.tasks.map(item => item.id === action.taskId && item.error !== undefined ? { ...item, error: undefined } : item)
        }
        break
      }
      case 'delete': {
        const task = this.document.tasks.find(task => task.id === action.taskId)
        if (task === undefined) throw new Error('task not found')
        // External runners cancel and clean up remote state on delete, so only open host executions block removal.
        if (hasOpenExecution(task)) throw new Error('running task cannot be deleted')
        if (this.document.tasks.some(item => item.parentId === action.taskId)) {
          throw new Error('task has subtasks; detach or delete them first')
        }
        this.document.tasks = [...applyDeleteTask(this.document.tasks, undefined, action.taskId).tasks]
        break
      }
      case 'set-parent': {
        const result = applySetParent(this.document.tasks, action.taskId, action.parentId, now, this.maxSubtaskDepth)
        if (!result.applied) throw new Error(result.error ?? 'parent link refused')
        this.document.tasks = [...result.tasks]
        break
      }
      case 'set-parallel': {
        const next = normalizeParallel(action.parallel)
        if (next === 0) delete this.document.parallel
        else this.document.parallel = next
        break
      }
      case 'move': {
        const rawStatus: unknown = action.status
        const target = normalizeTaskStatus(rawStatus)
        if (target === undefined) throw new Error('invalid manual status')
        const task = this.document.tasks.find(item => item.id === action.taskId)
        if (task === undefined) throw new Error('task not found')
        if (task.archivedAt !== undefined) throw new Error('archived task is read-only')
        if (hasOpenExecution(task)) throw new Error('running task cannot be moved')
        if ((rawStatus === 'backlog' || rawStatus === 'review') && task.status === target) {
          return { state: this.state() }
        }
        if (!canMoveManually(task.status, target)) throw new Error('invalid manual status')
        const placed = placeTaskInColumn(this.document.tasks, action.taskId, target, now)
        this.document.tasks = placed.map(item => item.id === action.taskId
          ? { ...item, tracked: undefined, trackedSessionId: undefined }
          : item)
        break
      }
      case 'archive': {
        if (this.subtreeHasOpenExecution(action.taskId)) throw new Error('running task cannot be archived')
        const result = applyArchiveTask(this.document.tasks, action.taskId, now, this.maxSubtaskDepth)
        if (!result.archived) throw new Error('task cannot be archived')
        this.document.tasks = [...result.tasks]
        break
      }
      case 'record-external-outcome': {
        const task = this.document.tasks.find(item => item.id === action.taskId)
        if (task === undefined) throw new Error('task not found')
        if (task.archivedAt !== undefined) throw new Error('archived task is read-only')
        if (hasOpenExecution(task)) throw new Error('running task cannot receive an external outcome')
        if (action.executionId !== undefined && task.executions.some(entry => entry.id === action.executionId)) {
          throw new Error('execution id already recorded')
        }
        const succeeded = action.result === 'succeeded'
        const execution: ExecutionRecord = {
          id: action.executionId ?? crypto.randomUUID(),
          sessionId: undefined,
          startedAt: action.startedAt === undefined ? now : Math.min(action.startedAt, now),
          endedAt: now,
          result: action.result,
          error: succeeded ? undefined : action.summary,
          ...(succeeded || action.errorCode === undefined ? {} : { errorCode: action.errorCode }),
          ...(succeeded || action.retryHint === undefined ? {} : { retryHint: action.retryHint }),
          ...(succeeded && action.summary !== undefined ? { summary: { text: action.summary } } : {}),
          initiatedBy: action.initiatedBy,
          external: true,
        }
        this.document.tasks = this.document.tasks.map(item => item.id !== action.taskId
          ? item
          : {
            ...item,
            status: settledStatus(item, action.result),
            updatedAt: now,
            executions: retainRecentExecutions([...item.executions, execution]),
          })
        break
      }
      case 'settle': {
        const task = this.document.tasks.find(item => item.id === action.taskId)
        if (task === undefined) throw new Error('task not found')
        if (task.archivedAt !== undefined) throw new Error('archived task is read-only')
        if (!task.executions.some(entry => entry.endedAt === undefined)) throw new Error('task has no open execution')
        const reason = 'execution closed manually by '
          + (initiator === undefined || initiator === '' ? 'the operator' : initiator)
          + ': no verdict was recorded'
        for (const member of subtreeTasks(this.document.tasks, action.taskId, this.maxSubtaskDepth)) {
          for (const execution of member.executions) {
            if (execution.endedAt !== undefined) continue
            this.document.tasks = this.document.tasks.map(item => item.id !== member.id
              ? item
              : settleExecution(item, execution.id, 'cancelled', now, reason))
          }
        }
        // Fold any ancestor made ready by the same settlement before committing.
        this.finalizeReadyRuns(false)
        break
      }
      case 'restore': {
        if (this.subtreeHasOpenExecution(action.taskId)) throw new Error('running task cannot be restored')
        const result = applyRestoreTask(this.document.tasks, action.taskId, now, this.maxSubtaskDepth)
        if (!result.archived) throw new Error('task is not archived')
        this.document.tasks = [...result.tasks]
        break
      }
      case 'confirm-permission': {
        const task = this.document.tasks.find(item => item.id === action.taskId)
        if (task === undefined) throw new Error('task not found')
        if (task.permissionConfirmedAt !== undefined) break
        this.document.tasks = this.document.tasks.map(item => item.id === action.taskId
          ? { ...item, permissionConfirmedAt: now, updatedAt: now }
          : item)
        break
      }
      case 'rename-tag': {
        const result = applyRenameTag(this.document.tasks, action.from, action.to, now)
        if (result.error !== undefined) throw new Error(result.error)
        if (result.changed) this.document.tasks = [...result.tasks]
        break
      }
      case 'delete-tag': {
        const result = applyDeleteTag(this.document.tasks, action.name, now)
        if (result.error !== undefined) throw new Error(result.error)
        if (result.changed) this.document.tasks = [...result.tasks]
        break
      }
      case 'set-schedule': {
        const task = this.document.tasks.find(task => task.id === action.taskId)
        if (task?.archivedAt !== undefined) throw new Error('archived task is read-only')
        const result = applySetSchedule(this.document.tasks, action.taskId, action.patch, now, timeZone())
        if (!result.applied) throw new Error('invalid schedule')
        this.document.tasks = [...result.tasks]
        break
      }
      case 'rework':
      case 'rerun':
      case 'run': {
        const task = this.document.tasks.find(item => item.id === action.taskId)
        if (task?.archivedAt !== undefined) throw new Error('archived task is read-only')
        if (task === undefined || hasOpenExecution(task)) throw new Error('task is already running or missing')
        const rework = action.kind === 'rework' ? this.reworkInput(task, action.instructions) : undefined
        // The confirmation gate judges the resolved binding, including permission inherited from an ancestor.
        const refusal = this.bindingRefusal(task)
        if (refusal !== undefined) throw new Error(bindingRefusalMessage(refusal, this.sessionDefaultPermission, 'run'))
        const started = this.startRun(
          task,
          now,
          initiator,
          action.kind !== 'run',
          undefined,
          rework,
          action.kind === 'run' ? trigger ?? 'manual' : action.kind === 'rerun' ? 'rerun' : 'manual',
        )
        runs = started.runs
        startCommitted = started.committed
        break
      }
      default: {
        throw new Error(`unknown task board action kind: ${String((action as { kind?: unknown }).kind)}`)
      }
    }
    // The run path already committed its execution or intercepted running state, so applying again would double-bump the revision.
    if (runs === undefined || !startCommitted) this.commit()
    return { state: this.state(), ...(runs === undefined ? {} : { runs }) }
  }

  private validScheduleRequest(request: {
    readonly enabled: boolean
    readonly mode?: ScheduleMode
    readonly cron?: string
    readonly at?: number
    readonly timeZone?: string
    readonly maxRuns?: number
  }, now: number): boolean {
    if (request.timeZone !== undefined && !isValidTimeZone(request.timeZone)) return false
    if (request.mode === 'once') {
      return typeof request.at === 'number' && Number.isInteger(request.at) && request.at > now
    }
    const cron = (request.cron ?? '').trim()
    if (cron === '' || !isValidCron(cron)) return false
    if (request.maxRuns !== undefined && (!Number.isInteger(request.maxRuns) || request.maxRuns < 1)) return false
    return nextRunAtMs(cron, now, request.timeZone ?? timeZone()) !== undefined
  }

  private bindingRefusal(root: TaskRecord): { kind: 'root' | 'inherited'; title: string } | undefined {
    const resolved = resolveExecutionTargets(root, this.document.tasks, this.maxSubtaskDepth)
    if (!requiresPermissionConfirmation(resolved, this.sessionDefaultPermission)) return undefined
    return { kind: root.parentId === undefined ? 'root' : 'inherited', title: root.title }
  }

  /** Builds the rework block only when the ledger proves the card has a recorded session to continue. */
  private reworkInput(task: TaskRecord, instructions: string): ExecutionRework {
    if (task.executions.length === 0) throw new Error('task ' + task.id + ' has never executed; there is no run to rework')
    const settled = [...task.executions].reverse().find(entry => entry.endedAt !== undefined && entry.sessionId !== undefined)
    if (settled?.sessionId === undefined) throw new Error('task ' + task.id + ' records no execution session to continue')
    return { instructions }
  }

  private subtreeHasOpenExecution(id: string): boolean {
    return subtreeTasks(this.document.tasks, id, this.maxSubtaskDepth)
      .some(task => hasOpenExecution(task))
  }

  outstandingDescendants(taskId: string): TaskRecord[] {
    return lineageOutstandingDescendants(this.document.tasks, taskId, this.maxSubtaskDepth)
  }

  hasOutstandingDescendants(taskId: string): boolean {
    return hasOutstandingDescendants(this.document.tasks, taskId, this.maxSubtaskDepth)
  }

  /** Opens one execution for the requested card and consults the single pre-session launch gate for every trigger. External launches write only the running column. */
  private startRun(
    root: TaskRecord,
    now: number,
    initiator?: string,
    rerun = false,
    progress?: ScheduleProgress,
    rework?: ExecutionRework,
    trigger: TaskBoardLaunchTrigger = 'manual',
  ): StartRunOutcome {
    const before = this.document.tasks
    const [participant] = cascadeTargets(before, root.id)
    if (participant === undefined || participant.archivedAt !== undefined) return { runs: [], committed: false }
    if (hasOpenExecution(participant)) return { runs: [], committed: false }
    // The launch gate can reserve and start an external run, so a card already in the
    // running column must be refused here instead of being handed to that gate again.
    if (!rerun && participant.status === 'running') {
      if (progress !== undefined) return { runs: [], committed: false }
      throw new Error(`run-active: task ${participant.id} is already running; wait for it to settle or cancel it before running again`)
    }
    // Consult the gate before touching the document so an external hand-off needs no rollback.
    const decision: TaskBoardLaunchDecision | undefined = this.launchGate?.(participant, { trigger })
    if (decision?.kind === 'refuse') {
      // Scheduled occurrences skip a provider refusal; other triggers receive the provider error.
      if (progress !== undefined) return { runs: [], committed: false }
      throw new Error(`${decision.code}: ${decision.reason}`)
    }
    if (decision?.kind === 'external') {
      // External launches create no execution record; the provider closes the card with record-external-outcome.
      let handed: readonly TaskRecord[] = before.map(task => task.id === participant.id
        ? withStatus(participant, 'running', now)
        : task)
      if (progress !== undefined) handed = applyScheduleProgress(handed, root.id, progress, now)
      this.document.tasks = [...handed]
      this.commit()
      return { runs: [], committed: true }
    }
    const groupId = crypto.randomUUID()
    const base = rerun ? withStatus(participant, 'todo', now) : participant
    const opened = startExecution(base, now, crypto.randomUUID(), initiator, groupId, rework)
    let tasks: readonly TaskRecord[] = before.map(task => task.id === participant.id ? opened.task : task)
    if (progress !== undefined) tasks = applyScheduleProgress(tasks, root.id, progress, now)
    this.document.tasks = [...tasks]
    this.commit()
    const preamble = decision?.kind === 'local' ? decision.promptPreamble : undefined
    return {
      runs: [{
        task: resolveExecutionTargets(opened.task, before, this.maxSubtaskDepth),
        execution: opened.execution,
        ...(preamble === undefined ? {} : { promptPreamble: preamble }),
      }],
      committed: true,
    }
  }

  /** Finalizes ready historical run-group parents, folding child outcomes with failure before cancellation. */
  private settleCascade(taskId: string, groupId: string, now: number, chatStop = false): boolean {
    let changed = false
    const visited = new Set<string>()
    let current: string | undefined = taskId
    while (current !== undefined && !visited.has(current)) {
      visited.add(current)
      const task: TaskRecord | undefined = this.document.tasks.find(item => item.id === current)
      if (task === undefined) break
      const execution = openGroupExecution(task, groupId)
      if (execution === undefined || execution.ownResult === undefined) break
      if (pendingCascadeChildren(this.document.tasks, current, groupId).length > 0) break
      const entries: Array<{ result: ExecutionOutcome; error?: string }> = [
        { result: execution.ownResult, ...(execution.ownError === undefined ? {} : { error: execution.ownError }) },
      ]
      for (const child of this.document.tasks) {
        if (child.parentId !== current) continue
        const childExecution = child.executions.find(entry => entry.runGroupId === groupId && entry.result !== undefined)
        if (childExecution?.result === undefined) continue
        entries.push({ result: childExecution.result, ...(childExecution.error === undefined ? {} : { error: childExecution.error }) })
      }
      const combined = combineCascadeOutcome(entries)
      this.document.tasks = this.document.tasks.map(item => item.id === current
        ? (chatStop
          ? { ...settleExecution(item, execution.id, combined.result, now, combined.error, undefined, chatStopHoldStatus(combined.result)), needsYou: undefined }
          : settleExecution(item, execution.id, combined.result, now, combined.error))
        : item)
      changed = true
      current = task.parentId
    }
    return changed
  }

  /** Idempotently closes already-decided historical team runs and fully settled lineages. */
  finalizeReadyRuns(persist = true): boolean {
    const now = this.now()
    let changed = false
    const groups = new Set<string>()
    for (const task of this.document.tasks) {
      for (const execution of task.executions) {
        if (execution.endedAt === undefined && execution.runGroupId !== undefined) groups.add(execution.runGroupId)
      }
    }
    for (const groupId of groups) {
      const lead = this.document.tasks.find(task => task.teamRun === true
        && task.executions.some(entry => entry.runGroupId === groupId))
      const verdict = lead === undefined ? undefined : this.leadVerdict(lead, groupId)
      if (lead !== undefined && verdict !== undefined
        && this.closeTeamMembers(lead.id, groupId, verdict.result, verdict.error, now)) changed = true
      for (const task of this.document.tasks) {
        if (this.settleCascade(task.id, groupId, now)) changed = true
      }
    }
    if (changed && persist) this.commit()
    return changed
  }

  private leadVerdict(lead: TaskRecord, groupId: string): { result: ExecutionOutcome; error: string | undefined } | undefined {
    const execution = lead.executions.find(entry => entry.runGroupId === groupId)
    const result = execution?.ownResult ?? execution?.result
    if (result === undefined) return undefined
    return { result, error: execution?.ownError ?? execution?.error }
  }

  private closeTeamMembers(leadId: string, groupId: string, verdict: ExecutionOutcome, error: string | undefined, now: number): boolean {
    const members: string[] = []
    let recorded = false
    this.document.tasks = this.document.tasks.map(task => {
      if (task.id === leadId) return task
      const execution = openGroupExecution(task, groupId)
      if (execution === undefined) return task
      members.push(task.id)
      if (execution.ownResult !== undefined) return task
      recorded = true
      return {
        ...task,
        updatedAt: now,
        executions: task.executions.map(entry => entry.id === execution.id
          ? { ...entry, ownResult: verdict, ownError: error }
          : entry),
      }
    })
    let changed = recorded
    for (const memberId of members) {
      if (this.settleCascade(memberId, groupId, now)) changed = true
    }
    return changed
  }

  /** Re-aligns armed schedules on load or import, stopping missed one-shots and recording skipped recurring occurrences. */
  private repairSchedules(skipPast: boolean, persist = true): void {
    const now = this.now()
    let changed = false
    this.document.tasks = this.document.tasks.map(task => {
      const schedule = task.schedule
      if (schedule === undefined || !schedule.enabled) return task
      if (!skipPast && schedule.nextRunAt !== undefined) return task
      if (schedule.mode === 'once') {
        const at = schedule.at
        if (at === undefined) {
          changed = true
          return withSchedule(task, { enabled: false, nextRunAt: undefined, endedAt: now, endedReason: 'no-target' }, now)
        }
        if (at <= now) {
          changed = true
          return withSchedule(task, { enabled: false, nextRunAt: undefined, endedAt: now, endedReason: 'missed' }, now)
        }
        if (schedule.nextRunAt === at) return task
        changed = true
        return withSchedule(task, { nextRunAt: at }, now)
      }
      const next = nextRunAtMs(schedule.cron ?? '', now, scheduleZone(schedule))
      if (next === undefined) {
        changed = true
        this.document.scheduler.error = `invalid cron disabled for task: ${task.id}`
        return withSchedule(task, { enabled: false, nextRunAt: undefined, endedAt: now, endedReason: 'no-target' }, now)
      }
      const passed = schedule.nextRunAt !== undefined && schedule.nextRunAt <= now
      if (schedule.nextRunAt === next && !passed) return task
      changed = true
      return withSchedule(task, passed
        ? { nextRunAt: next, skippedAt: now, skippedReason: 'missed' }
        : { nextRunAt: next }, now)
    })
    if (changed && persist) this.commit()
  }

  private reconcileInterruptedStarts(persist = true): void {
    const now = this.now()
    let changed = false
    const interrupted: Array<{ taskId: string; runGroupId: string | undefined }> = []
    this.document.tasks = this.document.tasks.map(task => {
      const execution = task.executions.at(-1)
      if (execution === undefined || execution.endedAt !== undefined || execution.sessionId !== undefined) return task
      changed = true
      interrupted.push({ taskId: task.id, runGroupId: execution.runGroupId })
      return settleExecution(task, execution.id, 'cancelled', now, 'host restarted before the execution session was recorded')
    })
    for (const entry of interrupted) {
      if (entry.runGroupId === undefined) continue
      const parentId = this.document.tasks.find(task => task.id === entry.taskId)?.parentId
      if (parentId !== undefined && this.settleCascade(parentId, entry.runGroupId, now)) changed = true
    }
    if (changed && persist) this.commit()
  }

  /** Validates every legacy row before normalization, stamps Host zones onto pre-v4 rules, and fails loudly instead of dropping rows. */
  private migrateLegacyDocument(parsed: ParsedLedgerDocument): LedgerDocument {
    const migratedTasks = Array.isArray(parsed.tasks)
      ? parsed.tasks.map((value: unknown) => {
          if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
          const row = value as Record<string, unknown>
          const status = normalizeTaskStatus(row.status)
          return status === undefined ? value : { ...row, status }
        })
      : parsed.tasks
    if (!Array.isArray(migratedTasks) || !migratedTasks.every(row => isTaskRecord(row))) {
      throw new Error(`v${String(parsed.schemaVersion)} document contains structurally invalid task rows`)
    }
    const stampZone = typeof parsed.schemaVersion === 'number'
      && parsed.schemaVersion <= TASK_BOARD_ZONE_STAMP_SCHEMA_VERSION
    const rows = stampZone
      ? (migratedTasks as readonly unknown[]).map((value) => {
          const row = value as { schedule?: unknown }
          const schedule = row.schedule
          if (typeof schedule !== 'object' || schedule === null) return value
          if (typeof (schedule as { timeZone?: unknown }).timeZone === 'string') return value
          return { ...(value as object), schedule: { ...(schedule as object), timeZone: timeZone() } }
        })
      : migratedTasks
    return this.normalizeDocument({ ...parsed, tasks: rows as TaskRecord[] })
  }

  private load(dir: string): LedgerDocument {
    const existed = existsSync(this.file)
    // Keep schemaVersion unknown until the migration branches classify the on-disk generation.
    let parsed: ParsedLedgerDocument
    try {
      parsed = JSON.parse(readFileSync(this.file, 'utf8')) as ParsedLedgerDocument
    } catch (error) {
      return this.recoverCorrupt(dir, existed, error)
    }
    if (typeof parsed.schemaVersion === 'number'
      && TASK_BOARD_MIGRATABLE_SCHEMA_VERSIONS.includes(parsed.schemaVersion)) {
      try {
        return this.migrateLegacyDocument(parsed)
      } catch (error) {
        // Migration failure preserves the original file and prevents ledger startup.
        throw new Error(`ledger v${String(parsed.schemaVersion)} to v${TASK_BOARD_SCHEMA_VERSION} migration failed; original file kept at ${this.file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }
    }
    try {
      if (parsed.schemaVersion !== TASK_BOARD_SCHEMA_VERSION || !Array.isArray(parsed.tasks)) throw new Error('unsupported ledger schema')
      return this.normalizeDocument(parsed)
    } catch (error) {
      return this.recoverCorrupt(dir, existed, error)
    }
  }

  private normalizeDocument(parsed: ParsedLedgerDocument): LedgerDocument {
    const tasks = parseHostTasks(parsed.tasks as readonly unknown[]).map(task => ({ ...task, executions: retainRecentExecutions(task.executions) }))
    const invalidScheduleIds = (parsed.tasks as unknown[]).flatMap(value => {
      if (typeof value !== 'object' || value === null) return []
      const row = value as { id?: unknown; schedule?: unknown }
      if (typeof row.schedule !== 'object' || row.schedule === null) return []
      const rule = row.schedule as { cron?: unknown; mode?: unknown; at?: unknown }
      if (rule.mode === 'once') {
        return typeof rule.at === 'number' && Number.isFinite(rule.at)
          ? []
          : [typeof row.id === 'string' ? row.id : 'unknown']
      }
      return typeof rule.cron !== 'string' || !isValidCron(rule.cron)
        ? [typeof row.id === 'string' ? row.id : 'unknown']
        : []
    })
    const documentLastTickAt = typeof parsed.scheduler?.lastTickAt === 'number' ? parsed.scheduler.lastTickAt : undefined
    const sidecarLastTickAt = this.readSchedulerSidecar()
    // A sidecar write can be newer than the last full commit (crash between
    // the two); lastTickAt only ever moves forward, so take the greater.
    const lastTickAt = sidecarLastTickAt === undefined || (documentLastTickAt !== undefined && documentLastTickAt >= sidecarLastTickAt)
      ? documentLastTickAt
      : sidecarLastTickAt
    return {
      schemaVersion: TASK_BOARD_SCHEMA_VERSION,
      revision: Number.isSafeInteger(parsed.revision) && (parsed.revision as number) >= 0 ? parsed.revision as number : 0,
      tasks,
      ...(normalizeParallel(parsed.parallel) > 0 ? { parallel: normalizeParallel(parsed.parallel) } : {}),
      scheduler: {
        timeZone: timeZone(),
        ledgerId: typeof parsed.scheduler?.ledgerId === 'string' && parsed.scheduler.ledgerId !== '' ? parsed.scheduler.ledgerId : crypto.randomUUID(),
        ...(lastTickAt === undefined ? {} : { lastTickAt }),
        ...(typeof parsed.scheduler?.error === 'string' ? { error: parsed.scheduler.error } : {}),
        ...(invalidScheduleIds.length > 0 ? { error: `invalid cron disabled for task(s): ${invalidScheduleIds.join(', ')}` } : {}),
        ...(Array.isArray(parsed.scheduler?.importedSources) ? { importedSources: parsed.scheduler.importedSources.filter(x => typeof x === 'string') } : {}),
      },
      recentRequests: Array.isArray(parsed.recentRequests)
        ? parsed.recentRequests.flatMap((entry) => {
            if (typeof entry !== 'object' || entry === null) return []
            const request = entry as { requestId?: unknown; fingerprint?: unknown }
            return typeof request.requestId === 'string' && request.requestId !== '' && typeof request.fingerprint === 'string'
              ? [{ requestId: request.requestId, fingerprint: request.fingerprint }]
              : []
          }).slice(-MAX_REQUEST_CACHE)
        : [],
    }
  }

  /** Quarantines an unreadable ledger and starts empty. */
  private recoverCorrupt(dir: string, existed: boolean, error: unknown): LedgerDocument {
    if (existed) renameSync(this.file, `${this.file}.corrupt-${this.now()}-${process.pid}-${crypto.randomUUID()}`)
    mkdirSync(dir, { recursive: true })
    return {
      schemaVersion: TASK_BOARD_SCHEMA_VERSION,
      revision: 0,
      tasks: [],
      scheduler: { timeZone: timeZone(), ledgerId: crypto.randomUUID(), ...(existed ? { error: `corrupt ledger was quarantined: ${error instanceof Error ? error.message : String(error)}` } : {}) },
      recentRequests: [],
    }
  }

  private syncRecentRequests(): void {
    this.document.recentRequests = [...this.requestCache].map(([requestId, request]) => ({
      requestId,
      fingerprint: request.fingerprint,
    }))
  }

  private readSchedulerSidecar(): number | undefined {
    try {
      const parsed = JSON.parse(readFileSync(this.schedulerFile, 'utf8')) as { lastTickAt?: unknown }
      return typeof parsed.lastTickAt === 'number' && Number.isFinite(parsed.lastTickAt) ? parsed.lastTickAt : undefined
    } catch {
      return undefined
    }
  }

  /** Writes the heartbeat sidecar atomically. */
  private writeSchedulerSidecar(): void {
    const payload = JSON.stringify({ lastTickAt: this.document.scheduler.lastTickAt })
    mkdirSync(dirname(this.schedulerFile), { recursive: true })
    const tmp = `${this.schedulerFile}.tmp-${process.pid}`
    let fd: number | undefined
    try {
      fd = openSync(tmp, 'w', 0o600)
      writeFileSync(fd, payload, { encoding: 'utf8' })
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      try { chmodSync(tmp, 0o600) } catch { /* Windows ACLs own access */ }
      renameSync(tmp, this.schedulerFile)
      try {
        const dirFd = openSync(dirname(this.schedulerFile), 'r')
        try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
      } catch {
        // Windows does not permit fsync on a directory handle; rename remains atomic.
      }
    } catch (error) {
      if (fd !== undefined) closeSync(fd)
      try { unlinkSync(tmp) } catch { /* best-effort temporary cleanup */ }
      throw error
    }
    this.notify()
  }

  private commit(bumpRevision = true): void {
    if (this.lockLost) {
      throw new Error(`refusing to write ${this.file}: ledger lock was lost to another owner`)
    }
    const prevRevision = this.document.revision
    if (bumpRevision) this.document.revision += 1
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`
    let fd: number | undefined
    try {
      fd = openSync(tmp, 'w', 0o600)
      writeFileSync(fd, JSON.stringify(this.document, null, 2), { encoding: 'utf8' })
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      try { chmodSync(tmp, 0o600) } catch { /* Windows ACLs own access */ }
      renameSync(tmp, this.file)
      try {
        const dirFd = openSync(dirname(this.file), 'r')
        try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
      } catch {
        // Windows does not permit fsync on a directory handle; rename remains atomic.
      }
    } catch (error) {
      this.document.revision = prevRevision
      if (fd !== undefined) closeSync(fd)
      try { unlinkSync(tmp) } catch { /* best-effort temporary cleanup */ }
      throw error
    }
    this.notify()
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  /** Quarantines an unidentifiable aged lock for audit, falling back to removal if rename is refused. */
  private quarantineOrphanLock(pid: number, age: number): void {
    const orphan = `${this.lockFile}.orphan-${this.now()}`
    let kept = true
    try {
      renameSync(this.lockFile, orphan)
    } catch {
      kept = false
      try { unlinkSync(this.lockFile) } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError
      }
    }
    const seconds = Number.isFinite(age) ? `${Math.round(age / 1000)}s` : 'an unreadable age'
    this.warn(`[task-board] reclaimed the ledger lock of process ${pid}: its identity could not be probed and its heartbeat is ${seconds} old${kept ? `; the record was kept as ${orphan}` : ''}`)
  }

  /** Serializes stale-lock removal behind a short-lived .reclaim file and rechecks observed bytes/mtime so a concurrent winner's fresh lock is never unlinked. */
  private reclaimStaleLock(
    expected: { kind: 'raw'; raw: string } | { kind: 'unreadable'; mtimeMs: number },
    onRemove?: () => void,
  ): boolean {
    const reclaimFile = `${this.lockFile}.reclaim`
    let reclaimFd: number | undefined
    for (let retry = 0; retry < 2; retry += 1) {
      try {
        reclaimFd = openSync(reclaimFile, 'wx', 0o600)
        break
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        const age = (() => {
          try { return this.now() - statSync(reclaimFile).mtimeMs } catch { return Number.POSITIVE_INFINITY }
        })()
        if (age < UNREADABLE_LOCK_GRACE_MS) return false
        try { unlinkSync(reclaimFile) } catch (unlinkErr) {
          if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') return false
        }
      }
    }
    if (reclaimFd === undefined) return false
    try {
      if (expected.kind === 'raw') {
        let currentRaw: string
        try {
          currentRaw = readFileSync(this.lockFile, 'utf8')
        } catch (readErr) {
          return (readErr as NodeJS.ErrnoException).code === 'ENOENT'
        }
        if (currentRaw !== expected.raw) return false
      } else {
        let currentMtime: number
        try {
          currentMtime = statSync(this.lockFile).mtimeMs
        } catch (statErr) {
          return (statErr as NodeJS.ErrnoException).code === 'ENOENT'
        }
        if (currentMtime !== expected.mtimeMs) return false
      }
      if (onRemove !== undefined) {
        onRemove()
        return true
      }
      try { unlinkSync(this.lockFile) } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError
      }
      return true
    } finally {
      closeSync(reclaimFd)
      try { unlinkSync(reclaimFile) } catch { /* best-effort reclaim lock cleanup */ }
    }
  }

  private acquireLock(): number {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(this.lockFile, 'wx', 0o600)
        const startedAt = ownProcessStartTimeMs()
        // Linux /proc and Windows PowerShell probes are ms-precise; locks they
        // write are compared strictly. Other POSIX probes (ps) stay
        // second-granularity, so their records are compared with the bounded
        // legacy tolerance.
        const probe = process.platform === 'linux' ? 'exact' : 'legacy'
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token: this.lockToken, startedAt, probe }), { encoding: 'utf8' })
        fsyncSync(fd)
        try { chmodSync(this.lockFile, 0o600) } catch { }
        return fd
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EEXIST') throw error
        let rawLock: string | undefined
        let pid: number | undefined
        let ownerStartedAt: number | undefined
        let ownerExact = false
        try {
          rawLock = readFileSync(this.lockFile, 'utf8')
          const owner = JSON.parse(rawLock) as { pid?: unknown; startedAt?: unknown; probe?: unknown }
          if (typeof owner.pid === 'number') pid = owner.pid
          if (typeof owner.startedAt === 'number') ownerStartedAt = owner.startedAt
          ownerExact = owner.probe === 'exact'
        } catch {
          // A power-loss mid-write can leave an empty or truncated lock. Such a
// lock still fails closed while it is fresh (a live owner may be
// mid-write); once it is older than the grace window nothing can be
// writing it, so the leftover is reclaimed instead of blocking every
// later start until someone deletes it by hand.
          let unreadableMtime: number | undefined
          try { unreadableMtime = statSync(this.lockFile).mtimeMs } catch { unreadableMtime = undefined }
          const age = unreadableMtime === undefined ? Number.POSITIVE_INFINITY : this.now() - unreadableMtime
          if (age < UNREADABLE_LOCK_GRACE_MS) {
            throw new Error(`task-board ledger lock is unreadable: ${this.lockFile}; if this is a leftover from an unclean shutdown and no other DSH host is running, remove it manually and retry`)
          }
          if (unreadableMtime !== undefined) {
            this.reclaimStaleLock({ kind: 'unreadable', mtimeMs: unreadableMtime })
          }
          continue
        }
        let quarantineAge: number | undefined
        if (pid !== undefined && this.processProbe.isAlive(pid)) {
          const actualStartedAt = pid === process.pid ? ownProcessStartTimeMs() : this.processProbe.startTimeMs(pid)
          // A reused PID is exposed when the live process identity no longer
          // matches the recorded one: either the recorded start time differs
          // beyond the probe's resolution (strict for ms-precise 'exact'
          // records, a bounded legacy tolerance for old second-granularity
          // records written by ps), or (legacy locks without a start time)
          // the lock file predates the live process and therefore cannot
          // have been written by it. Takeover is safe in both cases — the
          // original owner is gone.
          const staleReuse = actualStartedAt !== undefined && (
            ownerStartedAt !== undefined
              ? startTimeMismatch(ownerStartedAt, actualStartedAt, ownerExact)
              : (() => {
                try { return statSync(this.lockFile).mtimeMs < actualStartedAt } catch { return true }
              })()
          )
          // A live PID whose identity cannot be read at all (a protected
// process, a WMI/CIM timeout) used to fail closed forever, so a
// hard-kill leftover whose PID was reused kept the Host half, and
// every cron card with it, unmounted until someone deleted the lock
// by hand. The owner's heartbeat is the second identity
// source: a lock untouched for longer than two beats cannot belong to
// a running owner, so it is quarantined and taken over. A fresh lock
// still fails closed, and a confirmed live owner is never stolen from
// however old its lock looks.
          const lockAge = (() => {
            try { return this.now() - statSync(this.lockFile).mtimeMs } catch { return Number.POSITIVE_INFINITY }
          })()
          const staleHeartbeat = actualStartedAt === undefined && lockAge >= UNREADABLE_LOCK_GRACE_MS
          if (!staleReuse && !staleHeartbeat) {
            const confirmedOwner = ownerStartedAt !== undefined && actualStartedAt !== undefined && !startTimeMismatch(ownerStartedAt, actualStartedAt, ownerExact)
            const hint = confirmedOwner
              ? ''
              : `; if this PID was reused after a crash and no other DSH host is running, remove ${this.lockFile} manually and retry`
            throw new Error(`task-board ledger is already owned by process ${pid}${hint}`, { cause: error })
          }
          if (staleHeartbeat && !staleReuse) quarantineAge = lockAge
        }
        const reclaimed = this.reclaimStaleLock(
          { kind: 'raw', raw: rawLock },
          quarantineAge !== undefined && pid !== undefined
            ? () => this.quarantineOrphanLock(pid, quarantineAge)
            : undefined,
        )
        if (!reclaimed) {
          throw new Error(`task-board ledger lock could not be acquired: ${this.lockFile}`, { cause: error })
        }
      }
    }
    throw new Error(`task-board ledger lock could not be acquired: ${this.lockFile}`)
  }
}
