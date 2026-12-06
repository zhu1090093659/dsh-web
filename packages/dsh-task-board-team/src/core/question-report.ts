/** Only the first Host question is reported; its id maps the hub answer back to the original batch. */
import { QUESTION_TTL_MS } from './hub-protocol.ts'

export interface QuestionOption {
  readonly label: string
  readonly description?: string
}

export interface QuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly QuestionOption[]
  readonly multiSelect?: boolean
}

export interface QuestionRequestShape {
  readonly questions: readonly QuestionItem[]
  /** The event has no session field; agent.id is the session id. */
  readonly agent?: { readonly id: string }
  readonly signal?: AbortSignal
}

export interface QuestionAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

export interface QuestionAnswer {
  readonly answers: readonly QuestionAnswerItem[]
}

export interface QuestionReportBody {
  question_text: string
  options?: readonly QuestionOption[]
  multi_select?: boolean
}

export function buildQuestionReport(item: QuestionItem): QuestionReportBody {
  const text = item.header === undefined || item.header.trim() === ''
    ? item.question
    : `${item.header.trim()}: ${item.question}`
  // Keep descriptions so hub reviewers can distinguish choices.
  const options = (item.options ?? [])
    .filter(option => option.label.trim() !== '')
    .map(option => ({
      label: option.label,
      ...(option.description === undefined || option.description.trim() === '' ? {} : { description: option.description }),
    }))
  return {
    question_text: text,
    ...(options.length === 0 ? {} : { options }),
    ...(item.multiSelect === true ? { multi_select: true } : {}),
  }
}

export function answerToHost(
  item: QuestionItem,
  answer: { selected: readonly string[]; custom?: string },
): QuestionAnswer {
  const selected = [...answer.selected]
  const custom = answer.custom !== undefined && answer.custom.trim() !== '' ? answer.custom : undefined
  return {
    answers: [{
      id: item.id,
      selected,
      ...(custom === undefined ? {} : { custom }),
    }],
  }
}

/** An expired hub question settles with no selections rather than a fabricated choice. */
export function unansweredAnswer(): QuestionAnswer {
  return { answers: [] }
}

export const QUESTION_REPORT_MAX_LENGTH = 4_000

export function isReportable(item: QuestionItem): boolean {
  return item.question.trim() !== '' && item.question.length <= QUESTION_REPORT_MAX_LENGTH
}

export function questionExpiry(askedAt: number): number {
  return askedAt + QUESTION_TTL_MS
}
declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Returning an answer claims the request; next() delegates to the remaining answerers.
     * @mode waterfall
     */
    'user-questions/request'(
      this: unknown,
      request: QuestionRequestShape,
      next: () => Promise<QuestionAnswer>,
    ): Promise<QuestionAnswer>
  }
}