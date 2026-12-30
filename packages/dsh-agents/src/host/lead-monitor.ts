import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContentBlock, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { SubagentRunEndInfo, SubagentRunInfo } from '@deepseek-ai/dsh-subagent'
import {
  UnifiedAskError,
  UnifiedAskLedger,
  type AskClosedReason,
  buildUnifiedAskFromRequest,
  createUnifiedAsk,
  type NormalizedAskAnswerItem,
  type UnifiedAsk,
  type UnifiedAskQuestionInput,
} from '../core/ask.ts'
import {
  buildEvidenceReworkPrompt,
  buildLeadDigest,
  evaluateEvidenceReport,
  groupLeadThreads,
  type EvidenceCheck,
  type EvidenceField,
  type LeadDigestGroups,
  type LeadThreadView,
  type ThreadReportState,
} from '../core/lead-report.ts'

export interface LeadQuestionRequest {
  readonly questions: readonly UnifiedAskQuestionInput[]
  readonly agent?: { readonly id: string }
  readonly signal?: AbortSignal
}

export interface LeadQuestionAnswer {
  answers: NormalizedAskAnswerItem[]
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Participate in the scoped answerer waterfall; non-child requests delegate unchanged.
     * @mode waterfall
     */
    'user-questions/request'(this: unknown, request: LeadQuestionRequest, next: () => Promise<LeadQuestionAnswer>): Promise<LeadQuestionAnswer>
  }
}

export interface LeadTimers {
  timeout(callback: () => void, delayMs: number): () => void
}

const DEFAULT_TIMERS: LeadTimers = {
  timeout(callback, delayMs) {
    const handle = setTimeout(callback, delayMs)
    handle.unref?.()
    return () => { clearTimeout(handle) }
  },
}

export interface LeadSubagentsFace {
  sendMessage?(sender: Agent, targetId: string, content: ContentBlock[], options: { signal: AbortSignal }): Promise<unknown>
}

export interface LeadReportMonitorOptions {
  agents: () => { get(sessionId: string): Agent | undefined } | undefined
  subagents?: () => LeadSubagentsFace | undefined
  /** Only roots with Team mode enabled opt into Lead digest tracking. */
  tracksLead?: (leadSessionId: string) => boolean
  timers?: LeadTimers
  now?: () => number
  uuid?: () => string
  /** Coalescing window; defaults to alma's 8 s so several stops share one digest. */
  batchWindowMs?: number
  /** Automatic evidence send-backs per thread before leaving it to the Lead. */
  maxEvidenceReworks?: number
  labelFor?: (sessionId: string) => string | undefined
  log?: (message: string, detail?: unknown) => void
}

export interface UnifiedAskWaitResult {
  readonly askId: string
  readonly version: number
  readonly answers: NormalizedAskAnswerItem[]
}

interface ThreadRecord {
  readonly sessionId: string
  readonly leadSessionId: string
  label: string
  state: ThreadReportState
  runId?: string
  lastReply?: string
  askId?: string
  evidence?: EvidenceCheck
  evidenceReworks: number
  ciFailed?: boolean
}

interface AnswerWaiter {
  settle: (value: UnifiedAskWaitResult) => void
  fail: (reason: unknown) => void
}

interface LeadDigestState {
  pendingId?: UserMessage['id']
  lastText?: string
  timer?: () => void
}

export const DEFAULT_LEAD_BATCH_WINDOW_MS = 8_000
export const DEFAULT_MAX_EVIDENCE_REWORKS = 1
const LAST_REPLY_LIMIT = 600
const MAX_PARENT_HOPS = 16

function textOfBlocks(blocks: readonly ContentBlock[] | undefined): string {
  if (blocks === undefined) return ''
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') parts.push((block as { readonly text: string }).text)
  }
  return parts.join('\n').trim()
}

function stateForStopReason(stopReason: string): ThreadReportState {
  if (stopReason === 'completed') return 'done'
  if (stopReason === 'aborted') return 'stopped'
  return 'error'
}

// Agent.wake is absent in 0.3.0-rc.4; fresh sends wake via send's wakeup flag and only replaced pending items need this.
function wakePendingIfSupported(agent: Agent): void {
  if (agent.status !== 'idle' || !('wake' in agent)) return
  const wake = agent.wake
  if (typeof wake === 'function') (wake as () => void).call(agent)
}

export class LeadReportMonitor {
  readonly asks = new UnifiedAskLedger()
  readonly #options: LeadReportMonitorOptions
  readonly #timers: LeadTimers
  readonly #now: () => number
  readonly #uuid: () => string
  readonly #batchWindowMs: number
  readonly #maxEvidenceReworks: number
  readonly #threads = new Map<string, ThreadRecord>()
  readonly #waiters = new Map<string, AnswerWaiter>()
  readonly #digests = new Map<string, LeadDigestState>()
  readonly #abort = new AbortController()
  #disposed = false

  constructor(options: LeadReportMonitorOptions) {
    this.#options = options
    this.#timers = options.timers ?? DEFAULT_TIMERS
    this.#now = options.now ?? (() => Date.now())
    this.#uuid = options.uuid ?? (() => crypto.randomUUID())
    this.#batchWindowMs = options.batchWindowMs ?? DEFAULT_LEAD_BATCH_WINDOW_MS
    this.#maxEvidenceReworks = options.maxEvidenceReworks ?? DEFAULT_MAX_EVIDENCE_REWORKS
  }

  listAsks(sessionId?: string): readonly UnifiedAsk[] {
    const all = this.asks.list()
    return sessionId === undefined ? all : all.filter(ask => ask.sessionId === sessionId)
  }

  answerAsk(raw: unknown): { askId: string; version: number } {
    const claimed = this.asks.answer(raw)
    const waiter = this.#waiters.get(claimed.ask.askId)
    this.#waiters.delete(claimed.ask.askId)
    waiter?.settle({
      askId: claimed.ask.askId,
      version: claimed.ask.version,
      answers: claimed.answer.answers,
    })
    return { askId: claimed.ask.askId, version: claimed.ask.version }
  }

  /** Open a Host-owned Unified Ask (e.g. briefing confirmation or budget check) answered via /asks/answer. */
  openAsk(input: {
    source: UnifiedAsk['source']
    title: string
    detail?: string
    code?: string
    danger?: boolean
    sessionId?: string
    questions: readonly UnifiedAskQuestionInput[]
  }): { ask: UnifiedAsk; answer: Promise<UnifiedAskWaitResult> } {
    const ask = createUnifiedAsk({
      askId: this.#uuid(),
      version: 1,
      source: input.source,
      title: input.title,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
      ...(input.code === undefined ? {} : { code: input.code }),
      ...(input.danger === true ? { danger: true } : {}),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      createdAt: this.#now(),
      questions: input.questions,
    })
    this.asks.open(ask)
    const deferred = Promise.withResolvers<UnifiedAskWaitResult>()
    this.#waiters.set(ask.askId, { settle: deferred.resolve, fail: deferred.reject })
    return { ask, answer: deferred.promise }
  }

  /** Reusable host API for P2-2 style callers that only need the validated answer promise. */
  ask(input: Parameters<LeadReportMonitor['openAsk']>[0]): Promise<UnifiedAskWaitResult> {
    return this.openAsk(input).answer
  }

  closeAsk(askId: string, reason: AskClosedReason = 'withdrawn'): boolean {
    const closed = this.asks.close(askId, reason)
    const waiter = this.#waiters.get(askId)
    if (waiter !== undefined) {
      this.#waiters.delete(askId)
      waiter.fail(new UnifiedAskError('ask-not-pending', 'the unified ask was closed before answering'))
    }
    return closed
  }

  async interceptQuestion(
    request: LeadQuestionRequest,
    next: () => Promise<LeadQuestionAnswer>,
  ): Promise<LeadQuestionAnswer> {
    const sessionId = request.agent?.id
    const record = sessionId === undefined ? undefined : this.#threads.get(sessionId)
    if (record === undefined || this.#disposed || !this.#tracksLead(record.leadSessionId)) return await next()

    const ask = buildUnifiedAskFromRequest(request, {
      askId: this.#uuid(),
      now: this.#now(),
      sessionId: record.sessionId,
    })
    try {
      this.asks.open(ask)
    } catch (error) {
      this.#options.log?.('failed to register unified ask', error)
      return await next()
    }
    record.askId = ask.askId
    record.state = 'needs_you'
    this.#scheduleFlush(record.leadSessionId)

    const deferred = Promise.withResolvers<LeadQuestionAnswer>()
    let finished = false
    const finish = (closeReason: AskClosedReason | undefined, fn: () => void): void => {
      if (finished) return
      finished = true
      this.#waiters.delete(ask.askId)
      if (closeReason !== undefined && this.asks.get(ask.askId) !== undefined) this.asks.close(ask.askId, closeReason)
      if (record.askId === ask.askId) {
        record.askId = undefined
        if (record.state === 'needs_you') record.state = 'working'
      }
      fn()
      this.#scheduleFlush(record.leadSessionId)
    }

    this.#waiters.set(ask.askId, {
      settle: (value) => {
        finish(undefined, () => {
          deferred.resolve({ answers: value.answers })
        })
      },
      fail: (reason) => {
        finish('withdrawn', () => { deferred.reject(reason) })
      },
    })

    const onAbort = (): void => {
      finish('withdrawn', () => { deferred.reject(request.signal?.reason ?? new Error('the question was aborted')) })
    }
    if (request.signal !== undefined) {
      if (request.signal.aborted) onAbort()
      else request.signal.addEventListener('abort', onAbort, { once: true })
    }

    void (async (): Promise<void> => {
      try {
        const answer = await next()
        finish('answered', () => {
          deferred.resolve({ answers: answer.answers.map(item => ({
            id: item.id,
            selected: [...item.selected],
            ...(item.custom === undefined ? {} : { custom: item.custom }),
          })) })
        })
      } catch (error) {
        finish('withdrawn', () => { deferred.reject(error) })
      }
    })()

    return deferred.promise.finally(() => {
      request.signal?.removeEventListener('abort', onAbort)
    })
  }

  handleSubagentStart(info: SubagentRunInfo): void {
    if (this.#disposed) return
    const leadSessionId = this.#resolveLeadSessionId(String(info.parentSessionId))
    if (!this.#tracksLead(leadSessionId)) return
    const key = String(info.id)
    const existing = this.#threads.get(key)
    if (existing !== undefined) this.#closeThreadAsk(existing, 'superseded')
    const label = this.#options.labelFor?.(key) ?? existing?.label ?? key.slice(0, 8)
    this.#threads.set(key, {
      sessionId: key,
      leadSessionId,
      label,
      state: 'working',
      runId: String(info.runId),
      ...(existing?.lastReply === undefined ? {} : { lastReply: existing.lastReply }),
      evidenceReworks: existing?.evidenceReworks ?? 0,
    })
    this.#scheduleFlush(leadSessionId)
  }

  handleSubagentEnd(info: SubagentRunEndInfo): void {
    if (this.#disposed) return
    const key = String(info.id)
    const runId = String(info.runId)
    let record = this.#threads.get(key)
    if (record !== undefined && !this.#tracksLead(record.leadSessionId)) return
    if (record === undefined) {
      const leadSessionId = this.#resolveLeadSessionId(String(info.parentSessionId))
      if (!this.#tracksLead(leadSessionId)) return
      record = {
        sessionId: key,
        leadSessionId,
        label: this.#options.labelFor?.(key) ?? key.slice(0, 8),
        state: stateForStopReason(String(info.stopReason)),
        runId,
        evidenceReworks: 0,
      }
      this.#threads.set(key, record)
    } else if (record.runId !== undefined && record.runId !== runId) {
      return
    }

    const reply = textOfBlocks(info.lastAssistantMessage)
    record.lastReply = reply.slice(0, LAST_REPLY_LIMIT)
    record.state = stateForStopReason(String(info.stopReason))
    this.#closeThreadAsk(record, 'withdrawn')

    if (record.state === 'done') {
      const evidence = evaluateEvidenceReport(reply)
      record.evidence = evidence
      if (!evidence.ok && record.evidenceReworks < this.#maxEvidenceReworks) {
        record.evidenceReworks += 1
        record.state = 'working'
        void this.#sendEvidenceRework(record, evidence.missing)
      }
    }
    this.#scheduleFlush(record.leadSessionId)
  }

  markCiFailed(childSessionId: string, failed: boolean): void {
    const record = this.#threads.get(childSessionId)
    if (record === undefined || !this.#tracksLead(record.leadSessionId)) return
    record.ciFailed = failed
    this.#scheduleFlush(record.leadSessionId)
  }

  groupsFor(leadSessionId: string): LeadDigestGroups {
    const views: LeadThreadView[] = []
    for (const record of this.#threads.values()) {
      if (record.leadSessionId !== leadSessionId) continue
      const ask = record.askId === undefined ? undefined : this.asks.get(record.askId)
      views.push({
        sessionId: record.sessionId,
        label: record.label,
        state: record.state,
        ...(record.lastReply === undefined ? {} : { lastReply: record.lastReply }),
        ...(ask === undefined ? {} : { ask }),
        ...(record.evidence === undefined ? {} : { evidence: record.evidence }),
        ...(record.ciFailed === undefined ? {} : { ciFailed: record.ciFailed }),
      })
    }
    return groupLeadThreads(views)
  }

  flush(leadSessionId: string): void {
    const state = this.#digests.get(leadSessionId)
    if (state?.timer !== undefined) {
      state.timer()
      state.timer = undefined
    }
    if (this.#disposed) return
    const agent = this.#options.agents()?.get(leadSessionId)
    if (agent === undefined || !this.#tracksLead(leadSessionId)) return
    const digest = buildLeadDigest(this.groupsFor(leadSessionId))
    if (state?.lastText === digest.text) return

    const message = createUserMessage({
      content: [{ type: 'text', text: digest.text }],
      source: { kind: 'user' },
    })
    const pendingId = state?.pendingId
    const stillPending = pendingId !== undefined && agent.inbox.nextTurn.some(item => item.id === pendingId)
    if (stillPending && pendingId !== undefined) {
      agent.inbox.replace(pendingId, message)
      wakePendingIfSupported(agent)
    } else {
      agent.send(message, 'next-turn', agent.status === 'idle')
    }
    const nextState: LeadDigestState = { pendingId: message.id, lastText: digest.text }
    this.#digests.set(leadSessionId, nextState)
  }

  dispose(): void {
    this.#disposed = true
    this.#abort.abort()
    for (const state of this.#digests.values()) state.timer?.()
    this.#digests.clear()
    for (const waiter of this.#waiters.values()) waiter.fail(new Error('Lead report monitor disposed'))
    this.#waiters.clear()
    this.#threads.clear()
  }

  #resolveLeadSessionId(parentSessionId: string): string {
    const agents = this.#options.agents()
    if (agents === undefined) return parentSessionId
    let current = parentSessionId
    for (let hop = 0; hop < MAX_PARENT_HOPS; hop += 1) {
      const agent = agents.get(current)
      const parent = agent?.session.header.parentSession
      if (parent === undefined || String(parent) === '') break
      current = String(parent)
    }
    return current
  }

  #tracksLead(leadSessionId: string): boolean {
    const tracksLead = this.#options.tracksLead
    if (tracksLead === undefined) return true
    try {
      return tracksLead(leadSessionId)
    } catch {
      return false
    }
  }

  #closeThreadAsk(record: ThreadRecord, reason: 'withdrawn' | 'superseded'): void {
    if (record.askId === undefined) return
    this.asks.close(record.askId, reason)
    const waiter = this.#waiters.get(record.askId)
    if (waiter !== undefined) {
      this.#waiters.delete(record.askId)
      waiter.fail(new UnifiedAskError('ask-not-pending', 'the thread stopped waiting on this question'))
    }
    record.askId = undefined
  }

  #scheduleFlush(leadSessionId: string): void {
    if (this.#disposed || !this.#tracksLead(leadSessionId)) return
    const state = this.#digests.get(leadSessionId) ?? {}
    if (state.timer !== undefined) {
      this.#digests.set(leadSessionId, state)
      return
    }
    state.timer = this.#timers.timeout(() => { this.flush(leadSessionId) }, this.#batchWindowMs)
    this.#digests.set(leadSessionId, state)
  }

  async #sendEvidenceRework(record: ThreadRecord, missing: readonly EvidenceField[]): Promise<void> {
    const text = buildEvidenceReworkPrompt(missing)
    const subagents = this.#options.subagents?.()
    const leadAgent = this.#options.agents()?.get(record.leadSessionId)
    try {
      if (subagents?.sendMessage !== undefined && leadAgent !== undefined) {
        await subagents.sendMessage(leadAgent, record.sessionId, [{ type: 'text', text }], { signal: this.#abort.signal })
        return
      }
      const child = this.#options.agents()?.get(record.sessionId)
      if (child !== undefined) {
        child.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        return
      }
      throw new Error('no live subagent messaging path to return missing evidence to')
    } catch (error) {
      record.evidenceReworks = Math.max(0, record.evidenceReworks - 1)
      record.state = 'done'
      this.#options.log?.('evidence rework delivery failed', error)
      this.#scheduleFlush(record.leadSessionId)
    }
  }
}
