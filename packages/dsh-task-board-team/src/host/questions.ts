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
import { findTaskBySession, readTaskIssueLink } from '../core/identity.ts'
import type { TaskBoardExtensionHost, TaskBoardLinkedTask } from '../core/contract.ts'
import type { HostTimerFace } from '../core/timers.ts'

export interface PendingQuestionView {
  id: string
  taskId: string
  issueId: string
  question: string
  hubQuestionId?: string
  askedAt: number
}

interface PendingQuestion extends PendingQuestionView {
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

  constructor(options: QuestionRouterOptions) {
    this.#options = options
  }

  pending(): readonly PendingQuestionView[] {
    return [...this.#pending.values()].map(entry => ({
      id: entry.id,
      taskId: entry.taskId,
      issueId: entry.issueId,
      question: entry.question,
      ...(entry.hubQuestionId === undefined ? {} : { hubQuestionId: entry.hubQuestionId }),
      askedAt: entry.askedAt,
    }))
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

    const id = this.#options.uuid()
    let settle: (answer: QuestionAnswer | undefined) => void = () => undefined
    const answer = new Promise<QuestionAnswer | undefined>(resolve => { settle = resolve })
    let questionId: string
    try {
      const question = await this.#options.hub.createQuestion(link.issueId, buildQuestionReport(item))
      questionId = question.id
    } catch (error) {
      // If the hub cannot accept the question, fall back to the local answerer.
      this.#options.log?.('question report failed', error)
      return await next()
    }

    const entry: PendingQuestion = {
      id,
      taskId: task.id,
      issueId: link.issueId,
      question: item.question,
      hubQuestionId: questionId,
      askedAt: this.#options.now(),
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

  answered(payload: Record<string, unknown>): boolean {
    const questionId = typeof payload.question_id === 'string' ? payload.question_id : undefined
    if (questionId === undefined) return false
    const entry = this.#byHubId(questionId)
    if (entry === undefined) return false
    const answer = readAnswerPayload(payload.answer)
    this.#settle(entry.id, answerToHost(entry.item, answer))
    return true
  }

  expired(payload: Record<string, unknown>): boolean {
    const questionId = typeof payload.question_id === 'string' ? payload.question_id : undefined
    if (questionId === undefined) return false
    const entry = this.#byHubId(questionId)
    if (entry === undefined) return false
    this.#settle(entry.id, unansweredAnswer())
    return true
  }

  withdrawn(payload: Record<string, unknown>): boolean {
    const questionId = typeof payload.question_id === 'string' ? payload.question_id : undefined
    if (questionId === undefined) return false
    const entry = this.#byHubId(questionId)
    if (entry === undefined) return false
    this.#settle(entry.id, unansweredAnswer())
    return true
  }

  dispose(): void {
    for (const id of [...this.#pending.keys()]) this.#settle(id, undefined)
  }

  async #withdraw(id: string): Promise<void> {
    const entry = this.#pending.get(id)
    if (entry === undefined) return
    if (entry.hubQuestionId !== undefined) {
      try {
        await this.#options.hub.withdrawQuestion(entry.hubQuestionId)
      } catch (error) {
        // A question already closed by the hub needs no second close; other withdraw failures must not block the agent.
        if (!(error instanceof HubError) || error.code !== 'QUESTION_NOT_PENDING') {
          this.#options.log?.('question withdraw failed', error)
        }
      }
    }
    this.#settle(id, undefined)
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

  #settle(id: string, answer: QuestionAnswer | undefined): boolean {
    const entry = this.#pending.get(id)
    if (entry === undefined) return false
    this.#pending.delete(id)
    entry.settle(answer)
    this.#options.onChange?.()
    return true
  }
}

/** A null A2 answer means unanswered, not a custom-only reply. */
function readAnswerPayload(raw: unknown): { selected: readonly string[]; custom?: string } {
  if (typeof raw !== 'object' || raw === null) return { selected: [] }
  const answer = raw as Record<string, unknown>
  const selected = Array.isArray(answer.selected)
    ? answer.selected.filter((value): value is string => typeof value === 'string')
    : []
  const custom = typeof answer.custom === 'string' ? answer.custom : undefined
  return { selected, ...(custom === undefined ? {} : { custom }) }
}