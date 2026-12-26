export type AskSource = 'question' | 'approval' | 'screen'

export type AskOptionKind = 'allow_once' | 'allow_always' | 'deny' | 'text'

export interface UnifiedAskOption {
  readonly label: string
  readonly description?: string
  readonly kind?: AskOptionKind
  readonly checked?: boolean
}

export interface UnifiedAskQuestion {
  readonly id: string
  readonly header: string
  readonly question: string
  readonly multi: boolean
  readonly custom: boolean
  readonly options: readonly UnifiedAskOption[]
}

export interface UnifiedAsk {
  readonly askId: string
  readonly version: number
  readonly source: AskSource
  readonly title: string
  readonly detail: string
  readonly code: string
  readonly danger?: true
  readonly questions: readonly UnifiedAskQuestion[]
  readonly createdAt: number
  readonly sessionId?: string
}

export interface UnifiedAskQuestionInput {
  readonly id?: string
  readonly header?: string
  readonly question: string
  readonly multi?: boolean
  readonly multiSelect?: boolean
  readonly custom?: boolean
  readonly options?: readonly UnifiedAskOption[]
}

export interface UnifiedAskAnswerItem {
  readonly id?: string
  readonly selected?: readonly string[]
  readonly custom?: string
}

export interface NormalizedAskAnswerItem {
  readonly id: string
  readonly selected: string[]
  readonly custom?: string
}

export type AskErrorCode =
  | 'ask-stale'
  | 'ask-version-mismatch'
  | 'ask-already-answered'
  | 'ask-not-pending'
  | 'ask-invalid-answer'

export class UnifiedAskError extends Error {
  readonly status: 400 | 409
  readonly code: AskErrorCode

  constructor(code: AskErrorCode, message: string) {
    super(message)
    this.name = 'UnifiedAskError'
    this.code = code
    this.status = code === 'ask-invalid-answer' ? 400 : 409
  }
}

export type AskClosedReason = 'answered' | 'withdrawn' | 'expired' | 'superseded'

export interface CreateUnifiedAskInput {
  readonly askId: string
  readonly version?: number
  readonly source: AskSource
  readonly title?: string
  readonly detail?: string
  readonly code?: string
  readonly danger?: boolean
  readonly sessionId?: string
  readonly createdAt: number
  readonly questions: readonly UnifiedAskQuestionInput[]
}

const OPTION_KINDS: readonly AskOptionKind[] = ['allow_once', 'allow_always', 'deny', 'text']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function createUnifiedAsk(input: CreateUnifiedAskInput): UnifiedAsk {
  const askId = input.askId.trim()
  if (askId === '') throw new UnifiedAskError('ask-invalid-answer', 'askId must be a non-empty string')
  if (input.source !== 'question' && input.source !== 'approval' && input.source !== 'screen') {
    throw new UnifiedAskError('ask-invalid-answer', 'source must be question, approval, or screen')
  }
  if (!Array.isArray(input.questions) || input.questions.length === 0) {
    throw new UnifiedAskError('ask-invalid-answer', 'an Ask needs at least one question')
  }
  const version = input.version ?? 1
  if (!Number.isInteger(version) || version < 1) {
    throw new UnifiedAskError('ask-invalid-answer', 'version must be a positive integer')
  }
  const questions: UnifiedAskQuestion[] = input.questions.map((item, index) => {
    if (typeof item.question !== 'string' || item.question.trim() === '') {
      throw new UnifiedAskError('ask-invalid-answer', 'every question needs non-blank text')
    }
    const options: UnifiedAskOption[] = (item.options ?? [])
      .filter((option: UnifiedAskOption) => typeof option.label === 'string' && option.label.trim() !== '')
      .map((option: UnifiedAskOption) => ({
        label: option.label,
        ...(option.description !== undefined && option.description.trim() !== '' ? { description: option.description } : {}),
        ...(option.kind !== undefined && OPTION_KINDS.includes(option.kind) ? { kind: option.kind } : {}),
        ...(option.checked === true ? { checked: true as const } : {}),
      }))
    const rawId = (item.id ?? '').trim()
    return {
      id: rawId === '' ? 'q' + String(index + 1) : rawId,
      header: (item.header ?? '').trim(),
      question: item.question,
      multi: item.multi ?? item.multiSelect ?? false,
      custom: item.custom ?? true,
      options,
    }
  })
  const first = questions[0] as UnifiedAskQuestion
  const title = input.title !== undefined && input.title.trim() !== '' ? input.title.trim() : (first.header !== '' ? first.header : first.question)
  const detail = input.detail !== undefined ? input.detail : first.question
  return {
    askId,
    version,
    source: input.source,
    title,
    detail,
    code: input.code ?? '',
    ...(input.danger === true ? { danger: true as const } : {}),
    questions,
    createdAt: input.createdAt,
    ...(input.sessionId !== undefined && input.sessionId !== '' ? { sessionId: input.sessionId } : {}),
  }
}

export function buildUnifiedAskFromRequest(
  request: { readonly questions: readonly UnifiedAskQuestionInput[] },
  options: { readonly askId: string; readonly version?: number; readonly now: number; readonly sessionId?: string },
): UnifiedAsk {
  return createUnifiedAsk({
    askId: options.askId,
    ...(options.version === undefined ? {} : { version: options.version }),
    source: 'question',
    createdAt: options.now,
    questions: request.questions,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
  })
}

export function validateUnifiedAskAnswer(
  ask: UnifiedAsk,
  raw: unknown,
): { askId: string; version: number; answers: NormalizedAskAnswerItem[] } {
  if (!isRecord(raw)) throw new UnifiedAskError('ask-invalid-answer', 'the answer body must be an object')
  if (typeof raw.askId !== 'string' || raw.askId.trim() === '') {
    throw new UnifiedAskError('ask-invalid-answer', 'askId is required')
  }
  if (raw.askId !== ask.askId) throw new UnifiedAskError('ask-stale', 'this answer targets a different or retired question')
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) {
    throw new UnifiedAskError('ask-invalid-answer', 'version must be a positive integer')
  }
  if (raw.version !== ask.version) throw new UnifiedAskError('ask-version-mismatch', 'the question changed before this answer arrived')
  let entries: unknown
  if (raw.answers !== undefined) {
    entries = raw.answers
  } else if (ask.questions.length === 1 && (raw.selected !== undefined || raw.custom !== undefined)) {
    entries = [{ selected: raw.selected, custom: raw.custom }]
  }
  if (!Array.isArray(entries) || entries.length !== ask.questions.length) {
    throw new UnifiedAskError('ask-invalid-answer', 'answers must supply exactly one entry per question')
  }
  const normalized = ask.questions.map((question, index) => {
    const entry = entries[index]
    if (!isRecord(entry)) throw new UnifiedAskError('ask-invalid-answer', 'each answer entry must be an object')
    if (entry.id !== undefined && entry.id !== question.id) {
      throw new UnifiedAskError('ask-invalid-answer', 'answer entry id does not match its question')
    }
    if (entry.selected !== undefined && (!Array.isArray(entry.selected) || !entry.selected.every(value => typeof value === 'string'))) {
      throw new UnifiedAskError('ask-invalid-answer', 'selected must be an array of option labels')
    }
    const selected = [...(entry.selected ?? [])]
    if (new Set(selected).size !== selected.length) {
      throw new UnifiedAskError('ask-invalid-answer', 'selected must not repeat the same option')
    }
    for (const label of selected) {
      if (!question.options.some(option => option.label === label)) {
        throw new UnifiedAskError('ask-invalid-answer', 'selected names an option this question does not offer')
      }
    }
    if (question.multi !== true && selected.length > 1) {
      throw new UnifiedAskError('ask-invalid-answer', 'single-choice question cannot select multiple options')
    }
    if (entry.custom !== undefined && typeof entry.custom !== 'string') {
      throw new UnifiedAskError('ask-invalid-answer', 'custom answer must be text')
    }
    const custom = typeof entry.custom === 'string' && entry.custom.trim() !== '' ? entry.custom.trim() : undefined
    if (custom !== undefined && !question.custom) {
      throw new UnifiedAskError('ask-invalid-answer', 'this question does not accept free-text answers')
    }
    if (selected.length === 0 && custom === undefined) {
      throw new UnifiedAskError('ask-invalid-answer', 'each question needs a selected option or custom text')
    }
    return {
      id: question.id,
      selected,
      ...(custom === undefined ? {} : { custom }),
    }
  })
  return { askId: ask.askId, version: ask.version, answers: normalized }
}

interface ClosedRecord {
  readonly ask: UnifiedAsk
  readonly reason: AskClosedReason
  readonly token?: symbol
}

export const ASK_CLOSED_HISTORY_LIMIT = 1024

export class UnifiedAskLedger {
  readonly #open = new Map<string, UnifiedAsk>()
  readonly #closed = new Map<string, ClosedRecord>()

  open(ask: UnifiedAsk): UnifiedAsk {
    if (this.#open.has(ask.askId) || this.#closed.has(ask.askId)) {
      throw new UnifiedAskError('ask-stale', 'askId is already in use or belongs to a closed question')
    }
    this.#open.set(ask.askId, ask)
    return ask
  }

  get(askId: string): UnifiedAsk | undefined {
    return this.#open.get(askId)
  }

  list(): readonly UnifiedAsk[] {
    return [...this.#open.values()]
  }

  revise(askId: string, patch: Partial<Pick<UnifiedAsk, 'title' | 'detail' | 'code' | 'questions' | 'danger'>>): UnifiedAsk {
    const current = this.#open.get(askId)
    if (current === undefined) throw this.#closedError(askId)
    const next: UnifiedAsk = { ...current, ...patch, version: current.version + 1 }
    this.#open.set(askId, next)
    return next
  }

  answer(raw: unknown): { ask: UnifiedAsk; answer: { answers: NormalizedAskAnswerItem[] }; receipt: symbol } {
    const askId = isRecord(raw) && typeof raw.askId === 'string' ? raw.askId : ''
    const current = this.#open.get(askId)
    if (current === undefined) throw this.#closedError(askId)
    const validated = validateUnifiedAskAnswer(current, raw)
    const token = Symbol('ask-receipt')
    this.#open.delete(askId)
    this.#rememberClosed(askId, { ask: current, reason: 'answered', token })
    return { ask: current, answer: { answers: validated.answers }, receipt: token }
  }

  reopen(askId: string, receipt: symbol): boolean {
    const closed = this.#closed.get(askId)
    if (closed === undefined || closed.reason !== 'answered' || closed.token !== receipt) return false
    this.#closed.delete(askId)
    this.#open.set(askId, closed.ask)
    return true
  }

  close(askId: string, reason: AskClosedReason): boolean {
    const current = this.#open.get(askId)
    if (current === undefined) return false
    this.#open.delete(askId)
    this.#rememberClosed(askId, { ask: current, reason })
    return true
  }

  #rememberClosed(askId: string, record: ClosedRecord): void {
    this.#closed.delete(askId)
    this.#closed.set(askId, record)
    while (this.#closed.size > ASK_CLOSED_HISTORY_LIMIT) {
      const oldest = this.#closed.keys().next().value
      if (oldest === undefined) break
      this.#closed.delete(oldest)
    }
  }

  #closedError(askId: string): UnifiedAskError {
    const closed = this.#closed.get(askId)
    if (closed?.reason === 'answered') return new UnifiedAskError('ask-already-answered', 'this question was already answered')
    if (closed?.reason === 'withdrawn' || closed?.reason === 'expired') {
      return new UnifiedAskError('ask-not-pending', 'this question is no longer pending')
    }
    return new UnifiedAskError('ask-stale', 'this question is no longer open for answers')
  }
}
