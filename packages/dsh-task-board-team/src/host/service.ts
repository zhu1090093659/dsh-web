/**
 * The hub owns issue state; this Host owns execution and stores attempt credentials on the mirror card.
 * Reclaims present those credentials so reconnects restore one attempt without duplicating cards or runs.
 */
import {
  type HubAgentDefinition,
  type HubClaim,
  type HubComment,
  type HubIssue,
  type HubIssueStatus,
  HOST_CLIENT_VERSION,
  LEASE_RENEW_INTERVAL_MS,
  HEARTBEAT_INTERVAL_MS,
  RECONNECT_BASE_MS,
  RECONNECT_MAX_MS,
  SWEEP_INTERVAL_MS,
  readServerFrame,
  type HubServerFrame,
} from '../core/hub-protocol.ts'
import type { TaskBoardExtensionHost, TaskBoardCapabilities, TaskBoardLinkedTask } from '../core/contract.ts'
import {
  findLinkedTask,
  readTaskIssueLink,
  readTeamIssueLink,
  toPayload,
  type TeamIssueLink,
} from '../core/identity.ts'
import { buildMirrorDraft, type MirrorAgent } from '../core/mirror.ts'
import { buildSettleRequest, type SettleRequestBody } from '../core/settlement.ts'
import type { TaskRecord } from '../core/task-record.ts'
import type { HostTimerFace } from '../core/timers.ts'
import type { BoundAgent, TeamAgentBinding } from './bindings.ts'
import { HubError, type HubClient } from './hub-client.ts'
import { QuestionRouter, type PendingQuestionView } from './questions.ts'
import type { SocketHandlers, SocketLike } from './channel.ts'

export interface TeamRuntimeSettings {
  enabled: boolean
  hostname: string
  bindings: readonly TeamAgentBinding[]
  workspaceId?: string
  questionWaitMinutes?: number
}

export interface TeamCommentView {
  id: string
  author: string
  content: string
  createdAt: number
}

export interface TeamActivityView {
  id: string
  type: string
  text: string
  createdAt: number
}

export interface TeamCardView {
  issueId: string
  issueNumber?: number
  hubStatus?: HubIssueStatus
  assignee?: string
  reviewer?: string
  assigneeMemberId?: string
  reviewerMemberId?: string
  agentName?: string
  comments: TeamCommentView[]
  activity: TeamActivityView[]
  lastError?: string
}

export type TeamConnectionState = 'idle' | 'connecting' | 'online' | 'reconnecting' | 'error'

export interface TeamExtensionSummary {
  connection: {
    state: TeamConnectionState
    hostId?: string
    lastHeartbeatAt?: number
    reconnects: number
    lastError?: string
  }
  capabilities: TaskBoardCapabilities
  agents: Array<{ memberId: string; name: string; preset?: string; hubAgentId?: string }>
  problems: string[]
  /** Unknown until a created card proves whether the board preserved the requested execution targets. */
  presetPin: 'unknown' | 'supported' | 'missing'
  cards: Record<string, TeamCardView>
  pendingQuestions: PendingQuestionView[]
  configuration?: {
    hubUrl?: string
    teamId?: string
    hostname?: string
    tokenConfigured?: boolean
    questionWaitMinutes?: number
  }
}

export const DRAFT_PIN_PROBLEM = 'this board revision cannot pin an agent preset, model or reasoning effort on a new card, so a claimed issue becomes a mirror card that is left for a human to start'

export const WORKSPACE_PROBLEM = 'no run workspace is bound to this Host, so no team issue is claimed: a mirror card without a workspace cannot be started, and the hub would keep its issue running'

const VIEW_TEXT_LIMIT = 2_000
const VIEW_ENTRY_LIMIT = 20

export interface TeamSyncServiceOptions {
  host: TaskBoardExtensionHost
  hub: HubClient
  settings: () => TeamRuntimeSettings
  resolveAgents: () => Promise<{ agents: BoundAgent[]; problems: string[] }>
  /** Undefined means this deployment cannot open the team channel. */
  connect: (sinceSeq: number, handlers: SocketHandlers) => Promise<SocketLike | undefined>
  capabilities: TaskBoardCapabilities
  /** Absent means this Host cannot start executions. */
  requestRun?: (taskId: string) => void
  timers: HostTimerFace
  now: () => number
  uuid: () => string
  log?: (message: string, detail?: unknown) => void
}

function clip(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= VIEW_TEXT_LIMIT ? trimmed : trimmed.slice(0, VIEW_TEXT_LIMIT - 3) + '...'
}

export class TeamSyncService {
  readonly #options: TeamSyncServiceOptions
  readonly #questions: QuestionRouter
  readonly #leases = new Map<string, () => void>()
  readonly #cards = new Map<string, TeamCardView>()
  readonly #hubAgents = new Map<string, BoundAgent>()
  #agents: BoundAgent[] = []
  #problems: string[] = []
  #hostId: string | undefined
  #seq = 0
  #socket: SocketLike | undefined
  #stopHeartbeat: (() => void) | undefined
  #stopReconnect: (() => void) | undefined
  #started = false
  #connection: TeamConnectionState = 'idle'
  #lastError: string | undefined
  #lastHeartbeatAt: number | undefined
  #reconnects = 0
  #reconnectAttempt = 0
  #starting: Promise<void> | undefined
  #presetPin: 'unknown' | 'supported' | 'missing' = 'unknown'
  #lastSweepAt: number | undefined
  #pendingSweep: (() => void) | undefined
  #sweepInFlight = false
  readonly #claiming = new Set<string>()
  readonly #agentConflicts = new Map<string, string>()
  readonly #settledThisPass = new Set<string>()

  constructor(options: TeamSyncServiceOptions) {
    this.#options = options
    this.#questions = new QuestionRouter({
      hub: options.hub,
      host: options.host,
      linked: () => this.#linked(),
      timers: options.timers,
      now: options.now,
      uuid: options.uuid,
      onChange: () => { this.#publish() },
      fallbackWaitMs: () => {
        const minutes = options.settings().questionWaitMinutes ?? 0
        return minutes > 0 ? minutes * 60_000 : undefined
      },
      ...(options.log === undefined ? {} : { log: options.log }),
    })
  }

  publishNow(): void {
    this.#publish()
  }

  handleTaskDeleted(taskId: string): void {
    this.#releaseLease(taskId)
    this.#cards.delete(taskId)
    this.#publish()
  }

  get questions(): QuestionRouter {
    return this.#questions
  }

  async start(): Promise<void> {
    if (this.#started) return
    this.#started = true
    this.#starting = this.#bootstrap()
    await this.#starting
  }

  /** Wait for registration so an early sweep cannot silently claim nothing. */
  async whenStarted(): Promise<void> {
    await this.#starting
  }

  stop(): void {
    this.#started = false
    this.#stopHeartbeat?.()
    this.#stopHeartbeat = undefined
    this.#stopReconnect?.()
    this.#stopReconnect = undefined
    this.#pendingSweep?.()
    this.#pendingSweep = undefined
    this.#socket?.close()
    this.#socket = undefined
    for (const cancel of this.#leases.values()) cancel()
    this.#leases.clear()
    this.#questions.dispose()
    this.#connection = 'idle'
  }

  summary(): TeamExtensionSummary {
    const cards: Record<string, TeamCardView> = {}
    for (const [taskId, view] of this.#cards) cards[taskId] = { ...view }
    for (const entry of this.#linked()) {
      const link = readTaskIssueLink(entry.task)
      if (link === undefined) continue
      const existing = cards[entry.task.id]
      cards[entry.task.id] = {
        issueId: link.issueId,
        ...(link.issueNumber === undefined ? {} : { issueNumber: link.issueNumber }),
        ...(link.hubStatus === undefined ? {} : { hubStatus: link.hubStatus }),
        ...(link.assignee === undefined ? {} : { assignee: link.assignee }),
        ...(link.reviewer === undefined ? {} : { reviewer: link.reviewer }),
        comments: existing?.comments ?? [],
        activity: existing?.activity ?? [],
        ...(link.lastError === undefined ? {} : { lastError: link.lastError }),
        ...(existing?.agentName === undefined ? {} : { agentName: existing.agentName }),
      }
    }
    const agents = this.#agents.map(agent => {
      const hubAgentId = this.#hubAgentIdOf(agent.memberId)
      return {
        memberId: agent.memberId,
        name: agent.name,
        ...(agent.preset === undefined ? {} : { preset: agent.preset }),
        ...(hubAgentId === undefined ? {} : { hubAgentId }),
      }
    })
    return {
      connection: {
        state: this.#connection,
        ...(this.#hostId === undefined ? {} : { hostId: this.#hostId }),
        ...(this.#lastHeartbeatAt === undefined ? {} : { lastHeartbeatAt: this.#lastHeartbeatAt }),
        reconnects: this.#reconnects,
        ...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
      },
      capabilities: this.#options.capabilities,
      agents,
      problems: [...this.#problems, ...this.#conflictProblems()],
      presetPin: this.#presetPin,
      cards,
      pendingQuestions: [...this.#questions.pending()],
    }
  }

  async handleExecutionSettled(event: {
    taskId: string
    executionId: string
    outcome: 'succeeded' | 'failed' | 'cancelled'
    error?: string
  }): Promise<void> {
    const task = this.#options.host.tasks.get(event.taskId)
    if (task === undefined) return
    const link = readTaskIssueLink(task)
    if (link === undefined) return
    this.#releaseLease(task.id)
    const attemptId = link.attemptId
    if (attemptId === undefined) {
      // Settlements must name the card's attempt; otherwise a late result could land under the hub's current attempt.
      this.#recordError(task.id, new Error(
        'this card carries no execution attempt, so its outcome cannot be attributed and was not written back',
      ))
      return
    }
    const body = buildSettleRequest({
      task,
      executionId: event.executionId,
      outcome: event.outcome,
      ...(event.error === undefined ? {} : { error: event.error }),
      attemptId,
    })
    // Persist the settlement before sending it so a retryable refusal cannot lose the result.
    this.#writeLink(task.id, { pendingSettle: body })
    await this.#writeSettlement(task.id, link.issueId, body)
    this.#publish()
  }

  /** After the hub accepts a settlement, release its attempt and lease so later claims start fresh. */
  async #writeSettlement(taskId: string, issueId: string, body: SettleRequestBody): Promise<void> {
    const attemptId = body.execution_attempt_id
    if (attemptId === undefined) {
      this.#writeLink(taskId, { pendingSettle: undefined })
      this.#recordError(taskId, new Error('a settlement without an execution attempt is never sent to the hub'))
      return
    }
    try {
      const settled = await this.#options.hub.settle(issueId, body)
      this.#writeLink(taskId, {
        pendingSettle: undefined,
        attemptId: undefined,
        leaseToken: undefined,
        hubStatus: readStatus(settled.status),
      })
    } catch (error) {
      if (!isSettlementFinal(error)) {
        // Retryable refusals keep the settlement on the card for the next sweep or reconnect.
        this.#recordError(taskId, error)
        return
      }
      // A final refusal can never succeed, so stop retrying and forget the settlement.
      const card = this.#options.host.tasks.get(taskId)
      const current = card === undefined ? undefined : readTaskIssueLink(card)
      if (current?.attemptId !== undefined && current.attemptId !== attemptId) {
        // A settlement from a replaced attempt is obsolete; drop it without reporting an error for the newer run.
        this.#writeLink(taskId, { pendingSettle: undefined })
        this.#options.log?.('dropped the settlement of a replaced attempt for ' + issueId, error)
        return
      }
      this.#writeLink(taskId, { pendingSettle: undefined, attemptId: undefined, leaseToken: undefined })
      this.#recordError(taskId, new Error(
        'the hub refused this settlement for good (' + describe(error) + '); it was dropped instead of retried, '
        + 'so start the card again to report a new outcome',
      ))
    }
  }

  async #retryPendingSettlements(linked: readonly TaskBoardLinkedTask[]): Promise<void> {
    for (const entry of linked) {
      const link = readTeamIssueLink(entry.payload)
      const pending = link?.pendingSettle
      if (link === undefined || pending === undefined) continue
      this.#settledThisPass.add(link.issueId)
      await this.#writeSettlement(entry.task.id, link.issueId, pending)
    }
  }

  async sweep(): Promise<number> {
    if (!this.#started) return 0
    await this.whenStarted()
    return await this.#runSweep()
  }

  /** Coalesce event bursts into one pass per cadence window to respect the hub request budget. */
  requestSweep(): void {
    if (!this.#started) return
    if (this.#pendingSweep !== undefined) return
    const now = this.#options.now()
    const last = this.#lastSweepAt
    if (last === undefined || now - last >= SWEEP_INTERVAL_MS) {
      void this.#runSweep()
      return
    }
    this.#pendingSweep = this.#options.timers.timeout(() => {
      this.#pendingSweep = undefined
      void this.#runSweep()
    }, SWEEP_INTERVAL_MS - (now - last))
  }

  async #runSweep(): Promise<number> {
    if (!this.#started || this.#hostId === undefined || this.#sweepInFlight) return 0
    this.#sweepInFlight = true
    try {
      this.#lastSweepAt = this.#options.now()
      this.#settledThisPass.clear()
      const linked = this.#linked()
      await this.#retryPendingSettlements(linked)
      if (!this.#started) return 0
      // Without any runnable workspace, claim nothing rather than hold hub leases for cards that cannot start.
      if (this.#agents.length > 0 && !this.#agents.some(agent => this.#workspaceFor(agent) !== '')) {
        this.#raiseProblem(WORKSPACE_PROBLEM)
        this.#publish()
        return 0
      }
      this.#dropProblem(WORKSPACE_PROBLEM)
      let issues: readonly HubIssue[]
      try {
        issues = await this.#options.hub.listClaimableIssues(this.#hostId)
      } catch (error) {
        this.#lastError = describe(error)
        this.#publish()
        return 0
      }
      if (!this.#started) return 0
      let claimed = 0
      // Resolve every claim against one sweep-local index instead of rebuilding and
      // re-validating the whole linked card list for each issue.
      const linkedIndex = new Map<string, string>()
      for (const entry of linked) {
        const link = readTeamIssueLink(entry.payload)
        if (link !== undefined) linkedIndex.set(link.issueId, entry.task.id)
      }
      for (const issue of issues) {
        if (!this.#started) break
        // Recheck the bound agent locally; the hub filter alone must not move work to the wrong machine.
        const agent = this.#agentFor(issue)
        if (agent === undefined) continue
        if (this.#workspaceFor(agent) === '') continue
        try {
          if (await this.#claimIssue(issue, agent, linkedIndex)) claimed += 1
        } catch (error) {
          this.#lastError = describe(error)
          this.#options.log?.('claim failed for ' + issue.id, error)
        }
      }
      this.#publish()
      return claimed
    } finally {
      this.#sweepInFlight = false
    }
  }

  boundAgents(): readonly BoundAgent[] {
    return this.#agents
  }

  async #bootstrap(): Promise<void> {
    const resolved = await this.#options.resolveAgents()
    if (!this.#started) return
    // Members without a preset stay unregistered so execution cannot fall back to a deployment default.
    const runnable = resolved.agents.filter(agent => agent.preset !== undefined && agent.preset !== '')
    const skipped = resolved.agents
      .filter(agent => agent.preset === undefined || agent.preset === '')
      .map(agent => agent.name + ' is not registered: its dsh-agents definition pins no agent preset, so this Host '
        + 'would have to run it under the deployment default')
    this.#agents = runnable
    this.#problems = [...resolved.problems, ...skipped]
    if (this.#agents.length === 0) {
      this.#problems = [...this.#problems, 'no dsh-agents member is bound to this Host, so no issue is claimed']
      this.#publish()
      return
    }
    await this.#register()
    if (!this.#started) return
    if (this.#hostId === undefined) {
      this.#scheduleReconnect()
      this.#publish()
      return
    }
    this.#startHeartbeat()
    await this.#openChannel()
    if (!this.#started) return
    await this.#runSweep()
  }

  async #register(): Promise<void> {
    this.#connection = 'connecting'
    const definitions: HubAgentDefinition[] = this.#agents.map(agent => ({
      name: agent.name,
      preset_id: agent.preset ?? '',
      ...(agent.model === undefined ? {} : { model: agent.model }),
      ...(agent.reasoningEffort === undefined ? {} : { reasoning_effort: agent.reasoningEffort }),
    }))
    try {
      const registered = await this.#options.hub.register({
        hostname: this.#options.settings().hostname,
        client_version: HOST_CLIENT_VERSION,
        agents: definitions,
      })
      this.#hostId = registered.host_id
      this.#connection = 'online'
      this.#lastError = undefined
      this.#hubAgents.clear()
      for (const record of readAgentRecords(registered)) {
        const local = this.#agents.find(agent => agent.name === record.name)
        if (local !== undefined) this.#hubAgents.set(record.id, local)
      }
      // Names owned by another Host stay unregistered and surface as summary problems.
      this.#agentConflicts.clear()
      for (const conflict of readAgentConflicts(registered)) {
        this.#agentConflicts.set(conflict.name, conflict.reason)
      }
    } catch (error) {
      this.#hostId = undefined
      this.#connection = 'error'
      this.#lastError = describe(error)
      this.#options.log?.('host registration failed', error)
    }
    this.#publish()
  }

  #startHeartbeat(): void {
    this.#stopHeartbeat?.()
    const beat = (): void => {
      const hostId = this.#hostId
      if (hostId === undefined) return
      void this.#options.hub.heartbeat(hostId).then(() => {
        if (!this.#started) return
        this.#lastHeartbeatAt = this.#options.now()
        if (this.#connection === 'reconnecting') this.#connection = 'online'
        this.#publish()
      }).catch((error: unknown) => {
        if (!this.#started) return
        this.#lastError = describe(error)
        this.#options.log?.('heartbeat failed', error)
        this.#publish()
      })
    }
    this.#stopHeartbeat = this.#options.timers.interval(beat, HEARTBEAT_INTERVAL_MS)
    beat()
  }

  async #openChannel(): Promise<void> {
    this.#stopReconnect?.()
    this.#stopReconnect = undefined
    let socket: SocketLike | undefined
    try {
      socket = await this.#options.connect(this.#seq, {
        message: data => { this.#onFrame(data) },
        closed: reason => { this.#onClosed(reason) },
      })
    } catch (error) {
      this.#options.log?.('team channel could not open', error)
      socket = undefined
    }
    if (!this.#started) {
      socket?.close()
      return
    }
    if (socket === undefined) {
      this.#lastError = 'the team channel is unavailable; reconnecting'
      this.#scheduleReconnect()
      this.#publish()
      return
    }
    this.#socket = socket
    this.#connection = 'online'
    this.#reconnectAttempt = 0
    this.#publish()
  }

  #scheduleReconnect(): void {
    if (!this.#started) return
    this.#stopReconnect?.()
    this.#connection = 'reconnecting'
    this.#reconnects += 1
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.#reconnectAttempt, RECONNECT_MAX_MS)
    this.#reconnectAttempt += 1
    this.#stopReconnect = this.#options.timers.timeout(() => {
      this.#stopReconnect = undefined
      if (!this.#started) return
      // Re-register before opening the channel because a restarted hub no longer knows this Host.
      void this.#register().then(async () => {
        if (!this.#started) return
        if (this.#hostId === undefined) {
          this.#scheduleReconnect()
          return
        }
        if (this.#stopHeartbeat === undefined) this.#startHeartbeat()
        await this.#openChannel()
        if (!this.#started) return
        await this.#runSweep()
      }).catch((error: unknown) => {
        this.#options.log?.('reconnect failed', error)
        if (this.#started) this.#scheduleReconnect()
      })
    }, delay)
  }

  #onClosed(reason?: string): void {
    if (!this.#started) return
    this.#socket = undefined
    if (reason !== undefined && reason !== '') this.#lastError = reason
    this.#publish()
    this.#scheduleReconnect()
  }

  #onFrame(data: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      return
    }
    const frame = readServerFrame(parsed)
    if (frame === undefined) return
    if (frame.t === 'pong') return
    if (frame.t === 'resync_required') {
      // If replay cannot recover missed events, reset the cursor and rebuild state with a fresh sweep.
      this.#seq = 0
      this.requestSweep()
      return
    }
    this.#onEvent(frame)
  }

  #onEvent(frame: Extract<HubServerFrame, { t: 'event' }>): void {
    // Drop replayed frames so sequence numbers are applied once.
    if (frame.seq <= this.#seq && this.#seq !== 0) return
    this.#seq = frame.seq
    const payload = frame.payload
    switch (frame.event) {
      case 'question.answered':
        this.#questions.answered(payload)
        return
      case 'question.expired':
        this.#questions.expired(payload)
        return
      case 'question.withdrawn':
        this.#questions.withdrawn(payload)
        return
      case 'comment.created':
        this.#recordComment(payload)
        return
      case 'comment.mentioned':
        void this.#deliverMention(payload)
        return
      case 'issue.rework':
        void this.#rework(payload)
        return
      case 'issue.status_changed':
        this.#recordStatus(payload)
        return
      case 'issue.created':
      case 'issue.updated':
        this.requestSweep()
        return
      default:
        return
    }
  }

  async #claimIssue(issue: HubIssue, agent: BoundAgent, linkedIndex: Map<string, string>): Promise<boolean> {
    return await this.#claimExclusively(issue.id, () => this.#claimOnce({ issueId: issue.id, issue, agent, linkedIndex }))
  }

  async #claimExclusively(issueId: string, claim: () => Promise<boolean>): Promise<boolean> {
    if (this.#claiming.has(issueId)) return false
    this.#claiming.add(issueId)
    try {
      return await claim()
    } finally {
      this.#claiming.delete(issueId)
    }
  }

  /**
   * Reuse the existing mirror card, never re-claim an unsettled finished run, and start only the path granted by the claim.
   * A reconnect restores the current attempt; pending rework or a human retry starts the next run.
   */
  async #claimOnce(input: {
    issueId: string
    issue?: HubIssue
    agent?: BoundAgent
    rework?: string
    linkedIndex?: Map<string, string>
  }): Promise<boolean> {
    let existing: TaskRecord | undefined
    if (input.linkedIndex === undefined) {
      existing = findLinkedTask(this.#linked(), input.issueId)
    } else {
      const taskId = input.linkedIndex.get(input.issueId)
      existing = taskId === undefined ? undefined : this.#options.host.tasks.get(taskId)
      if (taskId !== undefined && existing === undefined) input.linkedIndex.delete(input.issueId)
    }
    const previous = existing === undefined ? undefined : readTaskIssueLink(existing)
    const agent = input.agent
    const issue = input.issue
    if (existing === undefined && (agent === undefined || issue === undefined)) return false
    const instructions = input.rework
      ?? (typeof issue?.rework_instructions === 'string' ? issue.rework_instructions.trim() : '')
    // Do not re-claim a card with an unsettled result; a new attempt would make the owed settlement impossible to retry.
    if (existing !== undefined && previous?.pendingSettle !== undefined && instructions === '') {
      if (!this.#settledThisPass.has(input.issueId)) {
        this.#settledThisPass.add(input.issueId)
        await this.#writeSettlement(existing.id, input.issueId, previous.pendingSettle)
      }
      if (this.#pendingSettleOf(existing.id) !== undefined) return false
    }
    const claim = await this.#claimFromHub(input.issueId, existing, previous)
    if (claim === undefined) return false

    if (existing !== undefined) {
      // A recognized reconnect restores credentials without starting a duplicate execution or consuming pending rework.
      this.#writeLink(existing.id, {
        attemptId: claim.execution_attempt_id,
        leaseToken: claim.lease_token,
        leaseExpiresAt: claim.lease_expires_at,
        hubStatus: 'running',
      })
      this.#ensureLease(existing, input.issueId, claim.lease_token)
      // Drop settlements from an attempt the hub replaced; they can never land under the new credentials.
      if (previous?.pendingSettle !== undefined
        && previous.pendingSettle.execution_attempt_id !== claim.execution_attempt_id) {
        this.#writeLink(existing.id, { pendingSettle: undefined })
      }
      if (this.#localExecutionRunning(existing)) return false
      // Apply pending rework only after the hub grants the claim.
      if (instructions !== '') {
        this.#applyRework(existing.id, instructions)
        return false
      }
      // A human retry leaves the finished card assigned; this claim is the path that starts it again.
      this.#requestRun(existing.id)
      return false
    }

    if (agent === undefined || issue === undefined) return false
    const workspaceId = this.#workspaceFor(agent)
    const mirror: MirrorAgent = {
      agentId: this.#hubAgentIdOf(agent.memberId) ?? agent.memberId,
      memberId: agent.memberId,
      name: agent.name,
      ...(agent.preset === undefined ? {} : { preset: agent.preset }),
      ...(agent.model === undefined ? {} : { model: agent.model }),
      ...(agent.reasoningEffort === undefined ? {} : { reasoningEffort: agent.reasoningEffort }),
      ...(workspaceId === '' ? {} : { workspaceId }),
    }
    const draft = buildMirrorDraft(issue, mirror)
    const payload = toPayload({
      issueId: issue.id,
      issueNumber: issue.issue_number,
      attemptId: claim.execution_attempt_id,
      leaseToken: claim.lease_token,
      leaseExpiresAt: claim.lease_expires_at,
      agentId: mirror.agentId,
      agentMemberId: agent.memberId,
      ...(agent.preset === undefined ? {} : { preset: agent.preset }),
      hubStatus: 'running',
    })
    let task: TaskRecord
    try {
      task = this.#options.host.tasks.create(draft, { payload })
    } catch (error) {
      this.#options.log?.('mirror card refused for ' + issue.id, error)
      this.#lastError = describe(error)
      return false
    }
    this.#cards.set(task.id, {
      issueId: issue.id,
      issueNumber: issue.issue_number,
      hubStatus: 'running',
      agentName: agent.name,
      comments: [],
      activity: [],
    })
    input.linkedIndex?.set(issue.id, task.id)
    this.#ensureLease(task, issue.id, claim.lease_token)
    // Read the card back before starting; a board that dropped the pinned targets must leave it for a human.
    if (!this.#verifyDraftPin(task.id, agent)) {
      this.#recordError(task.id, new Error(
        'this board revision cannot pin an agent preset on a new card, so the mirror card was created without '
        + agent.name + "'s own preset and was not started; start it by hand once the board supports draft targets",
      ))
      return true
    }
    this.#requestRun(task.id)
    return true
  }

  #pendingSettleOf(taskId: string): SettleRequestBody | undefined {
    const task = this.#options.host.tasks.get(taskId)
    if (task === undefined) return undefined
    return readTaskIssueLink(task)?.pendingSettle
  }

  /** Present stored attempt credentials only while a local execution still owns the lease; every other claim is fresh. */
  async #claimFromHub(
    issueId: string,
    task: TaskRecord | undefined,
    link: TeamIssueLink | undefined,
  ): Promise<HubClaim | undefined> {
    try {
      return await this.#options.hub.claim(issueId, this.#reconnectCredentials(task, link))
    } catch (error) {
      // Losing a claim race is expected and must not surface as an operator error.
      if (isClaimHeldElsewhere(error)) return undefined
      throw error
    }
  }

  #reconnectCredentials(task: TaskRecord | undefined, link: TeamIssueLink | undefined): {
    execution_attempt_id?: string
    lease_token?: string
  } {
    if (task === undefined || link === undefined) return {}
    if (link.attemptId === undefined || link.leaseToken === undefined) return {}
    if (!this.#localExecutionRunning(task)) return {}
    return { execution_attempt_id: link.attemptId, lease_token: link.leaseToken }
  }

  /** An execution is local and open until the board stamps endedAt; the task column alone is insufficient. */
  #localExecutionRunning(task: TaskRecord): boolean {
    return task.executions.some(execution => execution.endedAt === undefined)
  }

  #verifyDraftPin(taskId: string, agent: BoundAgent): boolean {
    if (agent.preset === undefined || agent.preset === '') {
      this.#presetPin = 'supported'
      return true
    }
    const created = this.#options.host.tasks.get(taskId)
    if (created !== undefined && created.mode === agent.preset) {
      this.#presetPin = 'supported'
      return true
    }
    this.#presetPin = 'missing'
    this.#raiseProblem(DRAFT_PIN_PROBLEM)
    return false
  }

  /** Derive the author from the card's registered hub agent, never from model-provided identity. */
  async postComment(input: { taskId?: string; issueId?: string; text: string }): Promise<{ issueId: string; commentId: string }> {
    const linked = this.#linked()
    const task = input.taskId === undefined
      ? (input.issueId === undefined ? undefined : findLinkedTask(linked, input.issueId))
      : this.#options.host.tasks.get(input.taskId)
    if (task === undefined) throw new Error('no team card matches this comment')
    const link = readTaskIssueLink(task)
    if (link === undefined) throw new Error('that card does not mirror a team issue')
    const agentId = link.agentId ?? this.#hubAgentIdOf(link.agentMemberId ?? '')
    if (agentId === undefined) throw new Error('no hub agent record is bound to that card yet')
    const comment = await this.#options.hub.createComment(link.issueId, {
      content: input.text,
      author_type: 'agent',
      author_agent_id: agentId,
    })
    this.#recordComment({ comment })
    return { issueId: link.issueId, commentId: comment.id }
  }

  #requestRun(taskId: string): void {
    const run = this.#options.requestRun
    if (run === undefined) {
      this.#recordError(taskId, new Error('this board revision serves no way to start an execution; open the card and run it from the board'))
      return
    }
    try {
      run(taskId)
    } catch (error) {
      this.#recordError(taskId, error)
    }
  }

  #ensureLease(task: TaskRecord, issueId: string, leaseToken: string): void {
    this.#releaseLease(task.id)
    const renew = (): void => {
      if (!this.#started || this.#leases.get(task.id) !== cancel) return
      void this.#options.hub.renewLease(issueId, leaseToken).then(renewed => {
        if (!this.#started || this.#leases.get(task.id) !== cancel) return
        this.#writeLink(task.id, { leaseExpiresAt: renewed.lease_expires_at })
      }).catch((error: unknown) => {
        if (!this.#started || this.#leases.get(task.id) !== cancel) return
        // Stop renewing when the hub reports the lease expired.
        if (error instanceof HubError && error.code === 'LEASE_EXPIRED') {
          this.#releaseLease(task.id)
          this.#recordError(task.id, error)
          return
        }
        this.#options.log?.('lease renewal failed for ' + issueId, error)
      })
    }
    const cancel = this.#options.timers.interval(renew, LEASE_RENEW_INTERVAL_MS)
    this.#leases.set(task.id, cancel)
    renew()
  }

  #releaseLease(taskId: string): void {
    const cancel = this.#leases.get(taskId)
    if (cancel === undefined) return
    cancel()
    this.#leases.delete(taskId)
  }

  async #deliverMention(payload: Record<string, unknown>): Promise<void> {
    const issueId = typeof payload.issue_id === 'string' ? payload.issue_id : undefined
    const content = typeof payload.content === 'string' ? payload.content : ''
    if (issueId === undefined || content.trim() === '') return
    const author = typeof payload.author === 'string' && payload.author !== '' ? payload.author : 'a team member'
    const task = findLinkedTask(this.#linked(), issueId)
    if (task === undefined) return
    this.#pushActivity(task.id, issueId, 'comment.mentioned', clip(author + ': ' + content))
    const sessions = this.#options.host.sessions
    const deliver = sessions?.followUp
    if (sessions === undefined || deliver === undefined) {
      // Keep an undeliverable mention visible on the card and in settings instead of dropping it.
      this.#recordError(task.id, new Error('this board revision serves no follow-up delivery, so a mention could not reach the session'))
      return
    }
    try {
      await deliver.call(sessions, task.id, clip(author + ' mentioned this task: ' + content))
    } catch (error) {
      this.#recordError(task.id, error)
    }
  }

  async #rework(payload: Record<string, unknown>): Promise<void> {
    const issueId = typeof payload.issue_id === 'string' ? payload.issue_id : undefined
    if (issueId === undefined) return
    const instructions = typeof payload.instructions === 'string' ? payload.instructions.trim() : ''
    const task = findLinkedTask(this.#linked(), issueId)
    if (task === undefined) {
      this.#options.log?.('rework requested for an issue this Host does not mirror: ' + issueId)
      return
    }
    if (instructions === '') {
      // Reject rework without instructions instead of claiming work this Host cannot perform.
      this.#recordError(task.id, new Error('the rework request carried no instructions, so nothing was re-run'))
      return
    }
    try {
      await this.#claimExclusively(issueId, () => this.#claimOnce({ issueId, rework: instructions }))
    } catch (error) {
      // A failed claim authorizes no rework, so leave the card untouched.
      this.#recordError(task.id, error)
      return
    }
    this.#publish()
  }

  #applyRework(taskId: string, instructions: string): void {
    const rework = this.#options.host.tasks.rework
    if (rework === undefined) {
      this.#recordError(taskId, new Error('this board revision serves no rework, so the review instructions could not be applied'))
      return
    }
    try {
      rework.call(this.#options.host.tasks, taskId, instructions, 'team-hub')
    } catch (error) {
      this.#recordError(taskId, error)
    }
  }

  #recordComment(payload: Record<string, unknown>): void {
    const comment = payload.comment
    if (typeof comment !== 'object' || comment === null) return
    const row = comment as HubComment
    if (typeof row.issue_id !== 'string') return
    const task = findLinkedTask(this.#linked(), row.issue_id)
    if (task === undefined) return
    const view = this.#view(task.id, row.issue_id)
    const author = this.#authorLabel(row)
    const entry: TeamCommentView = {
      id: typeof row.id === 'string' ? row.id : this.#options.uuid(),
      author,
      content: clip(typeof row.content === 'string' ? row.content : ''),
      createdAt: typeof row.created_at === 'number' ? row.created_at : this.#options.now(),
    }
    view.comments = [...view.comments, entry].slice(-VIEW_ENTRY_LIMIT)
    this.#pushActivity(task.id, row.issue_id, 'comment.created', entry.content)
    this.#publish()
  }

  /** Resolve authors to readable names; unknown member ids fall back to "team member". */
  #authorLabel(comment: HubComment): string {
    const agentId = typeof comment.author_agent_id === 'string' ? comment.author_agent_id : undefined
    if (agentId !== undefined) {
      const agent = this.#hubAgents.get(agentId)
      if (agent !== undefined) return agent.name
      return 'team agent'
    }
    const memberId = typeof comment.author_member_id === 'string' ? comment.author_member_id : undefined
    if (memberId !== undefined) {
      for (const view of this.#cards.values()) {
        if (view.reviewerMemberId === memberId && view.reviewer !== undefined) return view.reviewer
        if (view.assigneeMemberId === memberId && view.assignee !== undefined) return view.assignee
      }
    }
    return 'team member'
  }

  #recordStatus(payload: Record<string, unknown>): void {
    const issueId = typeof payload.issue_id === 'string' ? payload.issue_id : undefined
    const status = readStatus(payload.new_status)
    if (issueId === undefined || status === undefined) return
    const task = findLinkedTask(this.#linked(), issueId)
    if (task === undefined) return
    const view = this.#view(task.id, issueId)
    view.hubStatus = status
    this.#pushActivity(task.id, issueId, 'issue.status_changed', status)
    this.#writeLink(task.id, { hubStatus: status })
    // Reclaim assigned issues after a lapsed lease; release local leases for terminal statuses.
    if (status === 'assigned' || status === 'waiting_host') this.requestSweep()
    if (status === 'done' || status === 'canceled' || status === 'failed') this.#releaseLease(task.id)
    this.#publish()
  }

  #pushActivity(taskId: string, issueId: string, type: string, text: string): void {
    const view = this.#view(taskId, issueId)
    view.activity = [...view.activity, {
      id: this.#options.uuid(),
      type,
      text: clip(text),
      createdAt: this.#options.now(),
    }].slice(-VIEW_ENTRY_LIMIT)
  }

  #view(taskId: string, issueId: string): TeamCardView {
    const existing = this.#cards.get(taskId)
    if (existing !== undefined) {
      existing.issueId = issueId
      return existing
    }
    const created: TeamCardView = { issueId, comments: [], activity: [] }
    this.#cards.set(taskId, created)
    return created
  }

  #recordError(taskId: string, error: unknown): void {
    const message = describe(error)
    this.#lastError = message
    const view = this.#cards.get(taskId)
    if (view !== undefined) view.lastError = message
    if (this.#options.host.tasks.get(taskId) !== undefined) this.#writeLink(taskId, { lastError: message })
    this.#options.log?.(message)
    this.#publish()
  }

  #writeLink(taskId: string, patch: Partial<TeamIssueLink>): void {
    const task = this.#options.host.tasks.get(taskId)
    if (task === undefined) return
    const current = readTaskIssueLink(task)
    if (current === undefined) return
    const merged: TeamIssueLink = { ...current, ...patch }
    const payload = toPayload(merged)
    // Undefined members must be deleted explicitly because toPayload omits them from merges.
    for (const key of Object.keys(patch) as Array<keyof TeamIssueLink>) {
      if (patch[key] === undefined) payload[key] = undefined
    }
    try {
      this.#options.host.integration.write(taskId, payload)
    } catch (error) {
      this.#options.log?.('integration write failed for ' + taskId, error)
      return
    }
    const view = this.#cards.get(taskId)
    if (view !== undefined && merged.hubStatus !== undefined) view.hubStatus = merged.hubStatus
  }

  #linked(): readonly TaskBoardLinkedTask[] {
    try {
      return this.#options.host.tasks.linked()
    } catch {
      return []
    }
  }

  /** Prefer the mount workspace, then the member team's workspace; empty means the card cannot start. */
  #workspaceFor(agent: BoundAgent): string {
    const configured = (this.#options.settings().workspaceId ?? '').trim()
    if (configured !== '') return configured
    return (agent.workspaceId ?? '').trim()
  }

  #agentFor(issue: HubIssue): BoundAgent | undefined {
    const hubAgentId = issue.assignee_agent_id
    if (hubAgentId === undefined) return undefined
    // Execute only hub agent records learned at registration; unresolved ids may belong to another machine.
    return this.#hubAgents.get(hubAgentId)
  }

  #hubAgentIdOf(memberId: string): string | undefined {
    for (const [hubId, agent] of this.#hubAgents) {
      if (agent.memberId === memberId) return hubId
    }
    return undefined
  }

  #conflictProblems(): string[] {
    return [...this.#agentConflicts].map(([name, reason]) => name + ' is not registered: ' + reason)
  }

  /** Add a problem once so repeated sweeps cannot bury other problems. */
  #raiseProblem(line: string): void {
    if (this.#problems.includes(line)) return
    this.#problems = [...this.#problems, line]
  }

  #dropProblem(line: string): void {
    if (!this.#problems.includes(line)) return
    this.#problems = this.#problems.filter(problem => problem !== line)
  }

  #publish(): void {
    try {
      this.#options.host.publish(this.summary() as unknown as Record<string, unknown>)
    } catch (error) {
      this.#options.log?.('summary publish failed', error)
    }
  }
}

function readStatus(raw: unknown): HubIssueStatus | undefined {
  switch (raw) {
    case 'todo':
    case 'assigned':
    case 'waiting_host':
    case 'running':
    case 'in_review':
    case 'done':
    case 'canceled':
    case 'failed':
      return raw
    default:
      return undefined
  }
}

function readAgentRecords(registered: unknown): Array<{ id: string; name: string }> {
  if (typeof registered !== 'object' || registered === null) return []
  const agents = (registered as { agents?: unknown }).agents
  if (!Array.isArray(agents)) return []
  const records: Array<{ id: string; name: string }> = []
  for (const entry of agents) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    if (typeof record.id === 'string' && typeof record.name === 'string') {
      records.push({ id: record.id, name: record.name })
    }
  }
  return records
}

function readAgentConflicts(answer: unknown): Array<{ name: string; reason: string }> {
  if (typeof answer !== 'object' || answer === null) return []
  const conflicts = (answer as { conflicts?: unknown }).conflicts
  if (!Array.isArray(conflicts)) return []
  const rows: Array<{ name: string; reason: string }> = []
  for (const entry of conflicts) {
    if (typeof entry !== 'object' || entry === null) continue
    const row = entry as Record<string, unknown>
    if (typeof row.name !== 'string' || row.name === '') continue
    rows.push({ name: row.name, reason: typeof row.reason === 'string' ? row.reason : 'the hub reported a conflict' })
  }
  return rows
}

/** Final refusals are 412 LEASE_EXPIRED and deterministic 4xx except 408/429; transport failures and 5xx stay retryable. */
function isSettlementFinal(error: unknown): boolean {
  if (!(error instanceof HubError)) return false
  if (error.code === 'LEASE_EXPIRED') return true
  if (error.status < 400 || error.status >= 500) return false
  // A 401 is fixed by replacing the token; an envelope-less 4xx came from a proxy, not the hub gates.
  if (error.status === 401 || error.code === 'HTTP_' + String(error.status)) return false
  return error.status !== 408 && error.status !== 429
}

function isClaimHeldElsewhere(error: unknown): boolean {
  return error instanceof HubError && (error.status === 409 || error.code === 'LEASE_HELD_BY_OTHER')
}

function describe(error: unknown): string {
  if (error instanceof HubError) return error.code + ': ' + error.message
  if (error instanceof Error) return error.message
  return String(error)
}
