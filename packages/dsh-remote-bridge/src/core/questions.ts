// Hold timed asks until the host deadline and blocking asks until answered; never fabricate a refusal, and delegate when no phone can answer.

import { randomBase64Url } from './crypto.ts'
import { errorCodeOf, failureText, withServiceUnavailableRetry } from './gateway-errors.ts'
import { CODE_INTERNAL, CODE_QUESTION_UNKNOWN } from './protocol.ts'
import { wireArgs, type BridgeGateway, type GatewayPeer } from './wire.ts'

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

export interface QuestionAnswerItem {
  readonly id: string
  readonly selected: string[]
  readonly custom?: string
}

export interface QuestionAnswer {
  readonly answers: QuestionAnswerItem[]
}

export function questionPayload(state: QuestionState, question: ClaimedQuestionView): QuestionRequestPayload {
  return {
    sessionId: question.sessionId,
    callId: question.callId,
    state,
    questions: question.questions,
    ...(question.expiresAt === undefined ? {} : { expiresAt: question.expiresAt }),
  }
}

export function questionKey(sessionId: string, callId: string): string {
  return sessionId + '/' + callId
}

export interface ListedQuestion {
  readonly key: string
  readonly sessionId: string
  readonly state: QuestionState
  readonly payload: QuestionRequestPayload
}

export interface QuestionListPayload {
  readonly questions: readonly ListedQuestion[]
  readonly complete: boolean
}

export type QuestionState = 'open' | 'continued' | 'settled'

export interface QuestionRequestPayload {
  readonly sessionId: string
  readonly callId: string
  readonly state: QuestionState
  readonly questions: readonly QuestionItem[]
  readonly expiresAt?: number
}

export interface UserQuestionRequestLike {
  readonly questions: readonly QuestionItem[]
  readonly agent?: { readonly id: string }
  readonly signal?: AbortSignal
  readonly wait?: { readonly callId?: string; readonly timed?: boolean }
}

export interface ClaimedQuestionView {
  readonly sessionId: string
  readonly callId: string
  readonly questions: readonly QuestionItem[]
  readonly expiresAt?: number
}

export interface ClaimedQuestion extends ClaimedQuestionView {
  readonly answer: Promise<QuestionAnswer>
  readonly startHostChain: () => void
  readonly deadline: Promise<number | undefined>
}

export type QuestionReply = { readonly ok: true } | { readonly ok: false; readonly code: string; readonly msg: string }

export const QUESTION_TIMED_OUT_CODE = 'ASK_TIMED_OUT'
export const MINTED_CALL_ID_PREFIX = 'bridge:'
export const MINTED_CALL_ID_BYTES = 16
export const QUESTION_WAIT_BROADCAST_MIN_INTERVAL_MS = 1000

export interface OpenQuestionInput {
  readonly sessionId: string
  readonly callId: string
  readonly hosted: boolean
  readonly questions: readonly QuestionItem[]
  readonly next: () => Promise<QuestionAnswer>
  readonly signal?: AbortSignal
  readonly onContinued?: (question: ClaimedQuestionView) => void
  readonly onDeadline?: (question: ClaimedQuestionView) => void
  readonly onSettled?: (question: ClaimedQuestionView) => void
}

interface Claim {
  readonly sessionId: string
  readonly callId: string
  readonly hosted: boolean
  readonly questions: readonly QuestionItem[]
  state: QuestionState
  readonly settle: (answer: QuestionAnswer) => void
  readonly fail: (reason: unknown) => void
  readonly delegate: () => void
  readonly detach: () => void
  readonly onContinued: ((question: ClaimedQuestionView) => void) | undefined
  readonly notifySettled: () => void
  expiresAt: number | undefined
  readonly stopWait: () => void
}

export interface QuestionClaimsOptions {
  readonly gateway: BridgeGateway
  readonly peer: GatewayPeer
  readonly log: (message: string) => void
  readonly random?: (byteLength: number) => string
  readonly now?: () => number
}

function isTimedOut(reason: unknown): boolean {
  return (reason as { code?: unknown } | null | undefined)?.code === QUESTION_TIMED_OUT_CODE
}

function viewOf(record: Claim): ClaimedQuestionView {
  return {
    sessionId: record.sessionId,
    callId: record.callId,
    questions: record.questions,
    ...(record.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
  }
}

function remainingOf(frame: unknown): number | undefined {
  const remaining = (frame as { remainingMs?: unknown } | null | undefined)?.remainingMs
  if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0) return undefined
  return remaining
}

export function projectQuestions(items: readonly QuestionItem[]): readonly QuestionItem[] {
  return items.map(item => ({
    id: item.id,
    question: item.question,
    ...(item.header === undefined ? {} : { header: item.header }),
    ...(item.detail === undefined ? {} : { detail: item.detail }),
    ...(item.options === undefined
      ? {}
      : {
          options: item.options.map(option => ({
            label: option.label,
            ...(option.description === undefined ? {} : { description: option.description }),
          })),
        }),
    ...(item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect }),
  }))
}

export class QuestionClaims {
  readonly #gateway: BridgeGateway
  readonly #peer: GatewayPeer
  readonly #log: (message: string) => void
  readonly #random: (byteLength: number) => string
  readonly #now: () => number
  readonly #claims = new Map<string, Claim>()

  constructor(options: QuestionClaimsOptions) {
    this.#gateway = options.gateway
    this.#peer = options.peer
    this.#log = options.log
    this.#random = options.random ?? randomBase64Url
    this.#now = options.now ?? Date.now
  }

  get size(): number {
    return this.#claims.size
  }

  mintCallId(): string {
    return `${MINTED_CALL_ID_PREFIX}${this.#random(MINTED_CALL_ID_BYTES)}`
  }


  stateOf(callId: string): QuestionState | undefined {
    return this.#claims.get(callId)?.state
  }






  open(input: OpenQuestionInput): ClaimedQuestion | undefined {
    if (this.#claims.has(input.callId)) return undefined
    let settle: (answer: QuestionAnswer) => void = () => undefined
    let fail: (reason: unknown) => void = () => undefined
    const answer = new Promise<QuestionAnswer>((resolve, reject) => {
      settle = resolve
      fail = reject
    })
    const signal = input.signal
    const onAbort = (): void => { this.#expire(input.callId, signal?.reason) }
    // Start the host answerer chain once so the panel and phone race the same question.




    let nextStarted: Promise<QuestionAnswer> | undefined
    const startNext = (): Promise<QuestionAnswer> => {
      if (nextStarted === undefined) {
        try {
          nextStarted = input.next()
        } catch (error) {
          nextStarted = Promise.reject(error)
        }
      }
      return nextStarted
    }
    // Release the attached wait at the host deadline so the host can raise ASK_TIMED_OUT.



    const wait = new AbortController()
    let waitTimer: NodeJS.Timeout | undefined
    let stopped = false


    const deferred: { resolve?: (deadline: number | undefined) => void } = {}
    const deadline = new Promise<number | undefined>((resolve) => { deferred.resolve = resolve })
    const resolveDeadline = (value: number | undefined): void => { deferred.resolve?.(value) }
    const stopWait = (): void => {
      if (stopped) return
      stopped = true
      if (waitTimer !== undefined) {
        clearTimeout(waitTimer)
        waitTimer = undefined
      }
      wait.abort()
      // Resolve an absent deadline when the claim closes before the first wait frame.

      resolveDeadline(undefined)
    }
    const record: Claim = {
      sessionId: input.sessionId,
      callId: input.callId,
      hosted: input.hosted,
      questions: projectQuestions(input.questions),
      state: 'open',
      expiresAt: undefined,
      notifySettled: (): void => { input.onSettled?.(viewOf(record)) },
      settle,
      fail,
      delegate: (): void => {
        void startNext().then(settle, fail)
      },
      detach: (): void => { signal?.removeEventListener('abort', onAbort) },
      onContinued: input.onContinued,
      stopWait,
    }

    const armDeadline = (expiresAt: number): void => {
      if (waitTimer !== undefined) clearTimeout(waitTimer)
      waitTimer = setTimeout(() => { stopWait() }, Math.max(0, expiresAt - this.#now()))
      // A pending question must not keep the host process alive.
      waitTimer.unref?.()
    }
    // Wait-subscription failures end tracking only; the phone can still answer without a deadline.






    const trackWait = async (): Promise<void> => {
      if (stopped) return
      let frames = 0
      let lastBroadcast = 0
      try {
        const stream = await this.#gateway.stream({
          namespace: 'userQuestions',
          method: 'attachWait',
          args: wireArgs('userQuestions', 'attachWait', { agentId: input.sessionId, callId: input.callId }),
          peer: this.#peer,
          signal: wait.signal,
        })
        const iterator = stream[Symbol.asyncIterator]()
        try {
          for (;;) {
            const next = await iterator.next()
            if (next.done === true) return
            const remaining = remainingOf(next.value)
            if (remaining === undefined) continue
            const at = this.#now()
            const expiresAt = at + remaining
            record.expiresAt = expiresAt
            armDeadline(expiresAt)


            if (frames === 0) {
              frames = 1
              lastBroadcast = at
              resolveDeadline(expiresAt)
              continue
            }
            if (at - lastBroadcast < QUESTION_WAIT_BROADCAST_MIN_INTERVAL_MS) continue
            lastBroadcast = at
            input.onDeadline?.(viewOf(record))
          }
        } finally {
          await iterator.return?.()
        }
      } catch (error) {




        if (!stopped) this.#log(`userQuestions/attachWait failed: ${failureText(error)}`)
      } finally {
        // Publish without a deadline when the host never reports one.


        resolveDeadline(undefined)
      }
    }
    // The first answer from the phone or host chain settles both surfaces.







    const startHostChain = (): void => {
      void startNext().then(answer => { this.#settleFromHost(input.callId, answer) }, () => undefined)
    }
    this.#claims.set(input.callId, record)



    if (signal?.aborted === true) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    if (input.hosted) void trackWait()

    else resolveDeadline(undefined)
    return { ...viewOf(record), answer, deadline, startHostChain }
  }

  // Settle open claims directly; forward continued claims through the host's late-answer path.









  async answer(sessionId: string, callId: string, answer: QuestionAnswer): Promise<QuestionReply> {
    const record = this.#claims.get(callId)
    if (record === undefined || record.sessionId !== sessionId) {
      return { ok: false, code: CODE_QUESTION_UNKNOWN, msg: 'the question is unknown, already answered or not this bridge\'s to answer' }
    }
    if (record.state === 'open') {
      this.#claims.delete(callId)
      record.detach()
      record.stopWait()
      record.settle({ answers: answer.answers })
      return { ok: true }
    }


    if (!record.hosted) {
      return { ok: false, code: CODE_QUESTION_UNKNOWN, msg: 'the question is not one the host can take a late answer for' }
    }
    return await this.#forward(sessionId, callId, answer)
  }

  // The claim registry is the list; a missing question can no longer be answered.










  listed(): readonly ListedQuestion[] {
    return [...this.#claims.values()].map(record => ({
      key: questionKey(record.sessionId, record.callId),
      sessionId: record.sessionId,
      state: record.state,
      payload: questionPayload(record.state, viewOf(record)),
    }))
  }





  withdraw(callIds: readonly string[]): number {
    let withdrawn = 0
    for (const callId of callIds) {
      const record = this.#claims.get(callId)
      if (record === undefined) continue
      this.#claims.delete(callId)
      record.detach()
      record.stopWait()
      record.notifySettled()
      if (record.state !== 'open') continue
      record.delegate()
      withdrawn += 1
    }
    return withdrawn
  }

  // Withdraw when no phone can answer so the agent is not held until the host deadline.






  withdrawAll(): number {
    return this.withdraw([...this.#claims.keys()])
  }








  async #forward(sessionId: string, callId: string, answer: QuestionAnswer): Promise<QuestionReply> {
    try {
      const accepted = await withServiceUnavailableRetry(() => this.#gateway.invoke({
        namespace: 'userQuestions',
        method: 'answer',
        args: wireArgs('userQuestions', 'answer', { agentId: sessionId, callId, answer: { answers: answer.answers } }),
        peer: this.#peer,
      }))
      if (accepted !== true) {
        return { ok: false, code: CODE_QUESTION_UNKNOWN, msg: 'the host does not hold this question as answerable yet' }
      }
      const record = this.#claims.get(callId)
      this.#claims.delete(callId)

      record?.stopWait()
      return { ok: true }
    } catch (error) {
      this.#log(`userQuestions/answer failed: ${failureText(error)}`)
      return { ok: false, code: errorCodeOf(error, CODE_INTERNAL), msg: failureText(error) }
    }
  }

  // Ignore a late host answer after the phone already settled the claim.










  #settleFromHost(callId: string, answer: QuestionAnswer): void {
    const record = this.#claims.get(callId)
    if (record === undefined || record.state !== 'open') return
    this.#claims.delete(callId)
    record.detach()
    record.stopWait()
    record.notifySettled()
    record.settle(answer)
  }








  #expire(callId: string, reason: unknown): void {
    const record = this.#claims.get(callId)
    if (record === undefined || record.state !== 'open') return
    record.detach()
    record.stopWait()
    record.fail(reason)



    if (!record.hosted || !isTimedOut(reason)) {
      this.#claims.delete(callId)
      return
    }
    record.state = 'continued'
    record.onContinued?.(viewOf(record))
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {







    'user-questions/request'(this: unknown, request: UserQuestionRequestLike, next: () => Promise<QuestionAnswer>): Promise<QuestionAnswer>
  }
}
