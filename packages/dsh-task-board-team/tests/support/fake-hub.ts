/**
 * Contract-conforming in-process hub: enforce protocol state gates and error codes, build events from the frozen catalogue, and use injected transports only.
 */
import {
  compareRequest,
  compareResponse,
  loadContractSamples,
  loadEventCatalogue,
  sampleForCall,
  type ContractSample,
  type ContractSet,
  type EventSample,
} from './contract.ts'
import type { HubFetch, HubResponse } from '../../src/host/hub-client.ts'
import type { SocketHandlers, SocketLike } from '../../src/host/channel.ts'
import type { BoundAgent } from '../../src/host/bindings.ts'

interface FakeIssue {
  id: string
  issueNumber: number
  title: string
  description: string
  status: 'todo' | 'assigned' | 'waiting_host' | 'running' | 'in_review' | 'done' | 'failed' | 'canceled'
  assigneeAgentId: string
  reviewer?: string
  attemptId?: string
  leaseToken?: string
  leaseExpiresAt?: number
  reworkInstructions?: string
}

interface FakeQuestion {
  id: string
  askId: string
  askVersion: number
  issueId: string
  text: string
  options: Array<{ label: string; description?: string }>
  multiSelect: boolean
  status: 'pending' | 'answered' | 'dismissed' | 'expired'
  answer: { selected: string[]; custom?: string } | null
}

type SettleFailure = { status: number; code: string } | 'network' | 'lose-response'

interface FakeComment {
  id: string
  team_id: string
  issue_id: string
  author_type: 'human' | 'agent'
  author_member_id: string | null
  author_agent_id: string | null
  content: string
  created_at: number
  updated_at: number
}

export interface HubCall {
  method: string
  path: string
  body?: unknown
  protocolVersion?: string
  authorization?: string
}

const JSON_HEADERS = { 'content-type': 'application/json' }

function respond(status: number, body: unknown): HubResponse {
  const text = JSON.stringify(body)
  return { ok: status >= 200 && status < 300, status, text: async () => text }
}

function failure(status: number, code: string, message: string): HubResponse {
  return respond(status, { error: { code, message, details: {} } })
}

export class FakeHub {
  readonly calls: HubCall[] = []
  readonly issues = new Map<string, FakeIssue>()
  readonly questions = new Map<string, FakeQuestion>()
  readonly comments: FakeComment[] = []
  hostId = 'host_1'
  registered: Array<{ id: string; name: string; preset_id: string }> = []
  readonly nameConflicts = new Map<string, string>()
  failNextClaim: string | undefined
  failNextQuestion = false
  /** Queued settlement failures: hub refusal, pre-store transport error, or lost response after storage. */
  readonly settleFailures: SettleFailure[] = []
  readonly contract: ContractSet = loadContractSamples()
  readonly events: Map<string, EventSample> = loadEventCatalogue()
  readonly contractProblems: string[] = []
  handlers: SocketHandlers | undefined
  sockets = 0
  private claimGate: Promise<void> | undefined
  private openClaimGate: (() => void) | undefined
  private seq = 0
  private attempt = 0
  private lease = 0
  private question = 0

  private answerChecked(sample: ContractSample | undefined, status: number, body: Record<string, unknown>): HubResponse {
    if (sample !== undefined) {
      for (const problem of compareResponse(sample, body)) this.contractProblems.push(problem)
    }
    return respond(status, body)
  }

  readonly fetch: HubFetch = async (url, init) => {
    const parsed = new URL(url)
    const path = parsed.pathname
    const version = init.headers['X-Team-Hub-Protocol-Version'] ?? init.headers['x-team-hub-protocol-version']
    this.calls.push({
      method: init.method,
      path,
      ...(init.body === undefined ? {} : { body: JSON.parse(init.body) as unknown }),
      ...(version === undefined ? {} : { protocolVersion: version }),
      ...(init.headers.authorization === undefined ? {} : { authorization: init.headers.authorization }),
    })
    if (version === undefined) return failure(400, 'UNSUPPORTED_PROTOCOL_VERSION', 'missing protocol version header')
    const body = init.body === undefined ? {} : JSON.parse(init.body) as Record<string, unknown>
    // Validate every Host request against its frozen sample before answering.
    const sample = sampleForCall(this.contract, init.method, path)
    if (sample !== undefined) {
      for (const problem of compareRequest(sample, {
        headers: init.headers,
        query: Object.fromEntries(parsed.searchParams.entries()),
        body,
        method: init.method,
        path,
      })) {
        this.contractProblems.push(sample.file + ': ' + problem)
      }
    }
    const segments = path.split('/').filter(segment => segment !== '')
    const tail = segments.slice(4)
    if (init.method === 'POST' && tail[0] === 'hosts' && tail[1] === 'register') {
      const agents = Array.isArray(body.agents) ? body.agents as Array<Record<string, unknown>> : []
      return this.answerChecked(sample, 200, this.registeredAnswer(agents))
    }
    if (init.method === 'POST' && tail[0] === 'hosts' && tail[2] === 'heartbeat') {
      return this.answerChecked(sample, 200, { ok: true, server_time: Date.now() })
    }
    if (init.method === 'GET' && tail[0] === 'issues' && tail.length === 1) {
      const status = parsed.searchParams.get('status') ?? ''
      const wanted = new Set(status.split(',').filter(entry => entry !== ''))
      const issues = [...this.issues.values()]
        .filter(issue => wanted.size === 0 || wanted.has(issue.status))
        .map(issue => this.project(issue))
      return this.answerChecked(sample, 200, { issues })
    }
    if (init.method === 'POST' && tail[0] === 'issues' && tail[2] === 'claim') {
      return this.claim(String(tail[1]), body, sample)
    }
    if (init.method === 'POST' && tail[0] === 'issues' && tail[2] === 'renew-lease') {
      const issue = this.issues.get(String(tail[1]))
      if (issue === undefined) return failure(404, 'NOT_FOUND', 'issue not found')
      if (issue.leaseToken === undefined || issue.leaseToken !== body.lease_token) {
        return failure(412, 'LEASE_EXPIRED', 'the lease is no longer held by this attempt')
      }
      issue.leaseExpiresAt = Date.now() + 60_000
      return this.answerChecked(sample, 200, { lease_expires_at: issue.leaseExpiresAt })
    }
    if (init.method === 'POST' && tail[0] === 'issues' && tail[2] === 'settle') {
      return this.settle(String(tail[1]), body, sample)
    }
    if (init.method === 'POST' && tail[0] === 'issues' && tail[2] === 'questions') {
      if (this.failNextQuestion) {
        this.failNextQuestion = false
        return failure(400, 'VALIDATION_FAILED', 'the hub cannot store this question')
      }
      if (body.ask_id !== undefined && (typeof body.ask_id !== 'string' || body.ask_id.trim() === '')) {
        return failure(400, 'VALIDATION_FAILED', 'ask_id must be a non-empty string')
      }
      if (body.ask_version !== undefined && (typeof body.ask_version !== 'number' || !Number.isInteger(body.ask_version) || body.ask_version < 1)) {
        return failure(400, 'VALIDATION_FAILED', 'ask_version must be a positive integer')
      }
      this.question += 1
      const storedId = 'ques_' + String(this.question)
      const options = Array.isArray(body.options)
        ? (body.options as Array<Record<string, unknown>>).flatMap(option => typeof option.label === 'string'
          ? [{ label: option.label, ...(typeof option.description === 'string' ? { description: option.description } : {}) }]
          : [])
        : []
      const stored: FakeQuestion = {
        id: storedId,
        askId: typeof body.ask_id === 'string' ? body.ask_id : storedId,
        askVersion: typeof body.ask_version === 'number' ? body.ask_version : 1,
        issueId: String(tail[1]),
        text: String(body.question_text ?? ''),
        options,
        multiSelect: body.multi_select === true,
        status: 'pending',
        answer: null,
      }
      this.questions.set(stored.id, stored)
      return this.answerChecked(sample, 201, { question: this.projectQuestion(stored) })
    }
    if (init.method === 'POST' && tail[0] === 'questions' && tail[2] === 'withdraw') {
      const question = this.questions.get(String(tail[1]))
      if (question === undefined) return failure(404, 'NOT_FOUND', 'question not found')
      if (question.status !== 'pending') return failure(409, 'QUESTION_NOT_PENDING', 'the question is no longer pending')
      question.status = 'dismissed'
      return this.answerChecked(sample, 200, { ok: true, status: 'dismissed' })
    }
    if (init.method === 'GET' && tail[0] === 'issues' && tail[2] === 'comments') {
      const issueId = String(tail[1])
      return this.answerChecked(sample, 200, { comments: this.comments.filter(row => row.issue_id === issueId) })
    }
    if (init.method === 'POST' && tail[0] === 'issues' && tail[2] === 'comments') {
      this.comments.push({
        id: 'comm_' + String(this.comments.length + 1),
        team_id: 'team_1',
        issue_id: String(tail[1]),
        author_type: 'agent',
        author_member_id: null,
        author_agent_id: typeof body.author_agent_id === 'string' ? body.author_agent_id : '',
        content: String(body.content ?? ''),
        created_at: Date.now(),
        updated_at: Date.now(),
      })
      return this.answerChecked(sample, 201, { comment: this.comments[this.comments.length - 1] })
    }
    return failure(404, 'NOT_FOUND', 'no such route: ' + init.method + ' ' + path)
  }

  /** A clashing agent name is skipped and reported while the rest of registration succeeds. */
  private registeredAnswer(agents: readonly Record<string, unknown>[]): Record<string, unknown> {
    const accepted: Array<{ id: string; name: string; preset_id: string }> = []
    const conflicts: Array<{ name: string; reason: string }> = []
    for (const agent of agents) {
      const name = String(agent.name ?? '')
      const presetId = String(agent.preset_id ?? '')
      // An empty preset_id is contract drift and must never be stored.
      if (presetId === '') this.contractProblems.push('register: agent "' + name + '" has an empty preset_id')
      const reason = this.nameConflicts.get(name)
      if (reason !== undefined) {
        conflicts.push({ name, reason })
        continue
      }
      accepted.push({ id: 'agent_' + String(accepted.length + 1), name, preset_id: presetId })
    }
    this.registered = accepted
    return {
      host_id: this.hostId,
      status: 'online',
      agents: accepted.map(agent => ({ id: agent.id, name: agent.name })),
      conflicts,
    }
  }

  /** Fresh claims mint an attempt; reconnects require both matching attempt and lease; all other states are refused. */
  private async claim(issueId: string, body: Record<string, unknown>, sample: ContractSample | undefined): Promise<HubResponse> {
    const issue = this.issues.get(issueId)
    if (issue === undefined) return failure(404, 'NOT_FOUND', 'issue not found')
    if (this.failNextClaim !== undefined) {
      const code = this.failNextClaim
      this.failNextClaim = undefined
      return failure(403, code, 'the hub refused this claim')
    }
    const presentedAttempt = typeof body.execution_attempt_id === 'string' ? body.execution_attempt_id : undefined
    const presentedLease = typeof body.lease_token === 'string' ? body.lease_token : undefined
    const reconnecting = presentedAttempt !== undefined && presentedAttempt !== ''
      && presentedLease !== undefined && presentedLease === issue.leaseToken
      && presentedAttempt === issue.attemptId
    if (issue.status === 'assigned' || issue.status === 'waiting_host') {
      // A matching attempt and lease reconnect even after expiry because the hub keeps both on the issue.
      if (!reconnecting) {
        this.attempt += 1
        this.lease += 1
        issue.attemptId = 'attempt_' + String(this.attempt)
        issue.leaseToken = 'lease_' + String(this.lease)
      }
      issue.status = 'running'
      issue.leaseExpiresAt = Date.now() + 60_000
      return await this.held(this.answerChecked(sample, 200, {
        lease_token: issue.leaseToken,
        lease_expires_at: issue.leaseExpiresAt,
        execution_attempt_id: issue.attemptId,
      }))
    }
    if (reconnecting && issue.status === 'running') {
      issue.leaseExpiresAt = Date.now() + 60_000
      return await this.held(this.answerChecked(sample, 200, {
        lease_token: issue.leaseToken,
        lease_expires_at: issue.leaseExpiresAt,
        execution_attempt_id: issue.attemptId,
      }))
    }
    if (issue.status === 'running') {
      return failure(409, 'LEASE_HELD_BY_OTHER', 'another execution attempt holds the active lease')
    }
    return failure(422, 'INVALID_STATE_TRANSITION', 'the issue is ' + issue.status + ' and cannot be claimed')
  }

  private settle(issueId: string, body: Record<string, unknown>, sample: ContractSample | undefined): HubResponse {
    const issue = this.issues.get(issueId)
    if (issue === undefined) return failure(404, 'NOT_FOUND', 'issue not found')
    const scripted = this.settleFailures.shift()
    if (scripted === 'network') {
      throw new Error('the connection to the hub dropped before the settlement arrived')
    }
    if (scripted !== undefined && scripted !== 'lose-response') {
      return failure(scripted.status, scripted.code, 'the hub refused this settlement')
    }
    const answer = this.applySettlement(issue, body, sample)
    if (scripted === 'lose-response') {
      throw new Error('the settlement answer was lost on the way back')
    }
    return answer
  }

  private applySettlement(issue: FakeIssue, body: Record<string, unknown>, sample: ContractSample | undefined): HubResponse {
    const outcome = body.outcome === 'succeeded' || body.outcome === 'failed' ? body.outcome : undefined
    if (outcome === undefined) return failure(400, 'VALIDATION_FAILED', "outcome must be 'succeeded' or 'failed'")
    const presentedAttempt = typeof body.execution_attempt_id === 'string' ? body.execution_attempt_id : undefined
    const attemptMatches = presentedAttempt !== undefined && presentedAttempt === issue.attemptId
    // A settlement naming another attempt is stale regardless of its body.
    if (presentedAttempt !== undefined && !attemptMatches) {
      return failure(412, 'LEASE_EXPIRED', 'this execution attempt is not the one running the issue')
    }
    // An already settled issue returns its current status instead of failing.
    if (issue.status === 'in_review' || issue.status === 'failed') {
      return this.answerChecked(sample, 200, { ok: true, status: issue.status })
    }
    const reconnectWriteBack = issue.status === 'waiting_host' && attemptMatches
    if (issue.status !== 'running' && !reconnectWriteBack) {
      return failure(412, 'LEASE_EXPIRED', 'the issue is not running under this host')
    }
    issue.leaseToken = undefined
    // Clear pending rework once the reworked run settles.
    issue.reworkInstructions = undefined
    issue.status = outcome === 'succeeded' ? 'in_review' : 'failed'
    return this.answerChecked(sample, 200, { ok: true, status: issue.status })
  }

  connect = async (_sinceSeq: number, handlers: SocketHandlers): Promise<SocketLike | undefined> => {
    this.sockets += 1
    this.handlers = handlers
    return {
      send: () => {},
      close: () => { this.handlers = undefined },
    }
  }

  drop(): void {
    const handlers = this.handlers
    this.handlers = undefined
    handlers?.closed('network down')
  }

  /** Push only catalogue events so tests cannot invent event or payload shapes. */
  push(event: string, overrides: Record<string, unknown> = {}): void {
    const sample = this.events.get(event)
    if (sample === undefined) {
      this.contractProblems.push('the event catalogue has no ' + event + ' event')
      return
    }
    this.seq += 1
    const payload = { ...sample.payload, ...overrides }
    this.handlers?.message(JSON.stringify({ t: 'event', seq: this.seq, event, payload, ts: Date.now() }))
  }

  /** Hold the response after hub state changes so tests can overlap the single-flight claim paths. */
  holdNextClaim(): void {
    this.claimGate = new Promise<void>(resolve => { this.openClaimGate = resolve })
  }

  releaseClaim(): void {
    const open = this.openClaimGate
    this.claimGate = undefined
    this.openClaimGate = undefined
    open?.()
  }

  private async held(answer: HubResponse): Promise<HubResponse> {
    const gate = this.claimGate
    if (gate === undefined) return answer
    this.claimGate = undefined
    await gate
    return answer
  }

  answer(questionId: string, answer: { selected: string[]; custom?: string }, eventExtra?: Record<string, unknown>): void {
    const question = this.questions.get(questionId)
    if (question === undefined || question.status !== 'pending') return
    question.status = 'answered'
    question.answer = answer
    this.push('question.answered', {
      question_id: questionId,
      ask_id: question.askId,
      ask_version: question.askVersion,
      answer,
      responder_member_id: 'mem_reviewer',
      ...(eventExtra ?? {}),
    })
  }

  expire(questionId: string, issueId: string): void {
    const question = this.questions.get(questionId)
    if (question !== undefined) question.status = 'expired'
    this.push('question.expired', { question_id: questionId, issue_id: issueId })
  }

  addIssue(input: Partial<FakeIssue> & { assigneeAgentId: string }): FakeIssue {
    const number = this.issues.size + 1
    const issue: FakeIssue = {
      id: input.id ?? 'issue_' + String(number),
      issueNumber: input.issueNumber ?? number,
      title: input.title ?? 'Ship the thing',
      description: input.description ?? 'The body of the issue.',
      status: input.status ?? 'assigned',
      assigneeAgentId: input.assigneeAgentId,
      ...(input.reviewer === undefined ? {} : { reviewer: input.reviewer }),
    }
    this.issues.set(issue.id, issue)
    return issue
  }

  seedAgents(agents: readonly BoundAgent[]): void {
    this.registered = agents.map((agent, index) => ({
      id: 'agent_' + String(index + 1),
      name: agent.name,
      preset_id: agent.preset ?? '',
    }))
  }

  agentId(name: string): string | undefined {
    return this.registered.find(agent => agent.name === name)?.id
  }

  private projectQuestion(question: FakeQuestion): Record<string, unknown> {
    return {
      id: question.id,
      issue_id: question.issueId,
      ask_id: question.askId,
      ask_version: question.askVersion,
      text: question.text,
      options: question.options,
      multi_select: question.multiSelect,
      status: question.status,
      answer: question.answer,
      first_responder_member_id: question.status === 'answered' ? 'mem_reviewer' : null,
      created_at: Date.now(),
      answered_at: question.status === 'answered' ? Date.now() : null,
    }
  }

  private project(issue: FakeIssue): Record<string, unknown> {
    return {
      id: issue.id,
      team_id: 'team_1',
      issue_number: issue.issueNumber,
      title: issue.title,
      description: issue.description,
      status: issue.status,
      creator_member_id: 'mem_creator',
      assignee_type: 'agent',
      assignee_member_id: null,
      assignee_agent_id: issue.assigneeAgentId,
      reviewer_member_id: issue.reviewer ?? null,
      executing_host_id: issue.leaseToken === undefined ? null : this.hostId,
      lease_expires_at: issue.leaseExpiresAt ?? null,
      has_lease: issue.leaseToken !== undefined,
      execution_attempt_id: issue.attemptId ?? null,
      execution_summary: null,
      rework_instructions: issue.reworkInstructions ?? null,
      failure_error: null,
      created_at: 1_700_000_000_000,
      updated_at: 1_700_000_000_000,
    }
  }
}

export { JSON_HEADERS }
