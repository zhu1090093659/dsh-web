/**
 * Claim only questions whose agent.id (the session id) belongs to a mirrored card; delegate every other request.
 * Never subscribe to approval/request because tool permissions stay in the local security domain.
 */
import type { HubClient } from './hub-client.ts'
import { HubError } from './hub-client.ts'
import {
  answerToHost,
  buildQuestionReport,
  isReportable,
  unansweredAnswer,
  type QuestionAnswer,
  type QuestionItem,
  type QuestionRequestShape,
} from '../core/question-report.ts'
import {
  UnifiedAskError,
  UnifiedAskLedger,
  buildUnifiedAskFromRequest,
  validateUnifiedAskAnswer,
  type AskClosedReason,
  type UnifiedAsk,
} from '../core/ask.ts'
import { findTaskBySession, readTaskIssueLink } from '../core/identity.ts'
import type { TaskBoardExtensionHost, TaskBoardLinkedTask } from '../core/contract.ts'
import type { HostTimerFace } from '../core/timers.ts'

export interface PendingQuestionView {
  id: string
  askId: string
  version: number
  ask?: UnifiedAsk
  taskId: string
  issueId: string
  question: string
  hubQuestionId?: string
  askedAt: number
}

interface PendingQuestion extends PendingQuestionView {
  ask: UnifiedAsk
  item: QuestionItem
  settle(answer: QuestionAnswer | undefined): void
}

export interface QuestionRouterOptions {
  hub: HubClient
  host: TaskBoardExtensionHost
  /** Read live so a deleted card cannot receive an answer. */
  linked: () => readonly TaskBoardLinkedTask[]
  timers: HostTimerFace
  now: () => number
  uuid: () => string
  onChange?: () => void
  /** Absent or zero waits for the hub; a positive value withdraws locally after that delay. */
  fallbackWaitMs?: () => number | undefined
  log?: (message: string, detail?: unknown) => void
}

export class QuestionRouter {
  readonly #options: QuestionRouterOptions
  readonly #pending = new Map<string, PendingQuestion>()
  readonly #ledger = new UnifiedAskLedger()

  constructor(options: QuestionRouterOptions) {
    this.#options = options
  }

  pending(): readonly PendingQuestionView[] {
    return [...this.#pending.values()].map(entry => this.#view(entry))
  }

  #view(entry: PendingQuestion): PendingQuestionView {
    return {
      id: entry.id,
      askId: entry.askId,
      version: entry.version,
      ask: entry.ask,
      taskId: entry.taskId,
      issueId: entry.issueId,
      question: entry.question,
      ...(entry.hubQuestionId === undefined ? {} : { hubQuestionId: entry.hubQuestionId }),
      askedAt: entry.askedAt,
    }
  }

  async request(request: QuestionRequestShape, next: () => Promise<QuestionAnswer>): Promise<QuestionAnswer> {
    const sessionId = request.agent?.id
    if (sessionId === undefined) return await next()
    const task = findTaskBySession(this.#options.linked(), sessionId)
    if (task === undefined) return await next()
    const link = readTaskIssueLink(task)
    if (link === undefined) return await next()
    const item = request.questions[0]
    if (item === undefined || !isReportable(item)) return await next()

    const askedAt = this.#options.now()
    const ask = buildUnifiedAskFromRequest({ questions: [item] }, { askId: this.#options.uuid(), now: askedAt, sessionId })
    const id = ask.askId
    let settle: (answer: QuestionAnswer | undefined) => void = () => undefined
    const answer = new Promise<QuestionAnswer | undefined>(resolve => { settle = resolve })
    let questionId: string
    try {
      const question = await this.#options.hub.createQuestion(
        link.issueId,
        buildQuestionReport(item, { askId: ask.askId, version: ask.version }),
      )
      questionId = question.id
    } catch (error) {
      this.#options.log?.('question report failed', error)
      return await next()
    }

    this.#ledger.open(ask)
    const entry: PendingQuestion = {
      id,
      askId: ask.askId,
      version: ask.version,
      ask,
      taskId: task.id,
      issueId: link.issueId,
      question: item.question,
      hubQuestionId: questionId,
      askedAt,
      item,
      settle,
    }
    this.#pending.set(id, entry)
    this.#options.onChange?.()

    const waitMs = this.#options.fallbackWaitMs?.()
    const cancelWait = waitMs === undefined || waitMs <= 0
      ? (): void => {}
      : this.#options.timers.timeout(() => { void this.#expireLocally(id) }, waitMs)
    const abort = (): void => { void this.#withdraw(id) }
    if (request.signal?.aborted) {
      abort()
    } else {
      request.signal?.addEventListener('abort', abort, { once: true })
    }

    const settled = await answer
    cancelWait()
    request.signal?.removeEventListener('abort', abort)
    return settled ?? await next()
  }

  async answer(raw: unknown): Promise<{ askId: string; version: number }> {
    const claimed = this.#ledger.answer(raw)
    const entry = this.#pending.get(claimed.ask.askId)
    if (entry === undefined) {
      this.#ledger.reopen(claimed.ask.askId, claimed.receipt)
      throw new UnifiedAskError('ask-already-answered', 'this question is no longer waiting locally')
    }
    const answers: QuestionAnswer = { answers: claimed.answer.answers.map(item => ({
      id: item.id,
      selected: item.selected,
      ...(item.custom === undefined ? {} : { custom: item.custom }),
    })) }
    this.#settle(entry.id, answers, 'answered')
    await this.#dismissOnHub(entry)
    return { askId: claimed.ask.askId, version: claimed.ask.version }
  }

  answered(payload: Record<string, unknown>): boolean {
    const questionId = typeof payload.question_id === 'string' ? payload.question_id : undefined
    if (questionId === undefined) return false
    const entry = this.#byHubId(questionId)
    if (entry === undefined) return false
    if (typeof payload.ask_id === 'string' && payload.ask_id !== ''
      && payload.ask_id !== entry.ask.askId && payload.ask_id !== entry.hubQuestionId) {
      this.#options.log?.('stale question.answered ask_id ignored', { questionId })
      return false
    }
    if (typeof payload.ask_version === 'number' && payload.ask_version !== entry.ask.version) {
      this.#options.log?.('stale question.answered version ignored', { questionId })
      return false
    }
    const answer = readAnswerPayload(payload.answer)
    try {
      validateUnifiedAskAnswer(entry.ask, {
        askId: entry.ask.askId,
        version: entry.ask.version,
        answers: [{ id: entry.item.id, selected: answer.selected, ...(answer.custom === undefined ? {} : { custom: answer.custom }) }],
      })
    } catch (error) {
      this.#options.log?.('invalid hub question answer ignored', error)
      return false
    }
    this.#settle(entry.id, answerToHost(entry.item, answer), 'answered')
    return true
  }

  expired(payload: Record<string, unknown>): boolean {
    const questionId = typeof payload.question_id === 'string' ? payload.question_id : undefined
    if (questionId === undefined) return false
    const entry = this.#byHubId(questionId)
    if (entry === undefined) return false
    this.#settle(entry.id, unansweredAnswer(), 'expired')
    return true
  }

  withdrawn(payload: Record<string, unknown>): boolean {
    const questionId = typeof payload.question_id === 'string' ? payload.question_id : undefined
    if (questionId === undefined) return false
    const entry = this.#byHubId(questionId)
    if (entry === undefined) return false
    this.#settle(entry.id, unansweredAnswer(), 'withdrawn')
    return true
  }

  dispose(): void {
    for (const id of [...this.#pending.keys()]) this.#settle(id, undefined, 'withdrawn')
  }

  async #withdraw(id: string): Promise<void> {
    const entry = this.#pending.get(id)
    if (entry === undefined) return
    await this.#dismissOnHub(entry)
    this.#settle(id, undefined, 'withdrawn')
  }

  async #dismissOnHub(entry: PendingQuestion): Promise<void> {
    if (entry.hubQuestionId !== undefined) {
      try {
        await this.#options.hub.withdrawQuestion(entry.hubQuestionId)
      } catch (error) {
        // A question already closed by the hub needs no second close; other withdraw failures must not block the agent.
        if (!(error instanceof HubError) || (error.code !== 'QUESTION_NOT_PENDING' && error.code !== 'QUESTION_ALREADY_ANSWERED')) {
          this.#options.log?.('question withdraw failed', error)
        }
      }
    }
  }

  async #expireLocally(id: string): Promise<void> {
    await this.#withdraw(id)
  }

  #byHubId(questionId: string): PendingQuestion | undefined {
    for (const entry of this.#pending.values()) {
      if (entry.hubQuestionId === questionId) return entry
    }
    return undefined
  }

  #settle(id: string, answer: QuestionAnswer | undefined, reason: AskClosedReason): boolean {
    const entry = this.#pending.get(id)
    if (entry === undefined) return false
    this.#ledger.close(entry.ask.askId, reason)
    this.#pending.delete(id)
    entry.settle(answer)
    this.#options.onChange?.()
    return true
  }
}

function readAnswerPayload(raw: unknown): { selected: readonly string[]; custom?: string } {
  if (typeof raw !== 'object' || raw === null) return { selected: [] }
  const answer = raw as Record<string, unknown>
  const selected = Array.isArray(answer.selected)
    ? answer.selected.filter((value): value is string => typeof value === 'string')
    : []
  const custom = typeof answer.custom === 'string' ? answer.custom : undefined
  return { selected, ...(custom === undefined ? {} : { custom }) }
}
