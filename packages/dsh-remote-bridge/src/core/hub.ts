
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { ApprovalPrompt, PendingPromptView } from './approvals.ts'
import type { BridgeConnectionOptions, BridgeTransport, ConnectionAuth } from './connection.ts'
import { BridgeConnection } from './connection.ts'
import { CAP_APPROVALS, CAP_QUESTIONS, CAP_SCHEDULE, CAP_UI, TOPIC_APPROVAL_REQUEST, TOPIC_QUESTION_REQUEST, TOPIC_SCHEDULE_CHANGED, TOPIC_UI_REQUEST } from './protocol.ts'
import { questionKey, questionPayload } from './questions.ts'
import type { ClaimedQuestion, QuestionAnswer, UserQuestionRequestLike } from './questions.ts'
import { isDeadPushToken, type PushDeliveryReport } from './push.ts'
import { uiPayload } from './ui.ts'
import type { JsonValue, UiCardView, UiPresentOutcome, UiRefusalReason } from './ui.ts'

export interface ApprovalRequestLike {
  readonly agent: { readonly id: string }
  readonly toolName: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  readonly callId?: string
  readonly reason?: string
  readonly signal?: AbortSignal
}

export const CLOSE_DEVICE_REVOKED = 1008
export const SCHEDULE_HINT_COALESCE_MS = 100

type PanelGateway = BridgeConnectionOptions['gateway'] & { readonly hasLiveClient?: () => boolean }

export function approvalSummary(request: ApprovalRequestLike): string {
  return request.displayReason?.zh ?? request.displayReason?.en ?? request.toolName
}

export type ApprovalState = 'open' | 'settled'

export interface ApprovalRequestPayload {
  readonly sessionId: string
  readonly id: string
  readonly summary: string
  readonly toolName: string
  readonly state?: ApprovalState
  readonly callId?: string
  readonly reason?: string
  readonly createdAt?: number
}

function approvalPayload(prompt: PendingPromptView, state: ApprovalState = 'open'): ApprovalRequestPayload {
  return {
    sessionId: prompt.sessionId,
    id: prompt.id,
    summary: prompt.summary,
    toolName: prompt.toolName,
    ...(prompt.callId === undefined ? {} : { callId: prompt.callId }),
    ...(prompt.reason === undefined ? {} : { reason: prompt.reason }),
    ...(prompt.createdAt === undefined ? {} : { createdAt: prompt.createdAt }),
    ...(state === 'open' ? {} : { state }),
  }
}

// Cordis next() has no arguments. The gateway projects this same request asynchronously,
// so keep the child signal on it until the downstream answerer releases the card.
function panelBranch<T>(request: { signal?: AbortSignal }, next: () => Promise<T>) {
  const parent = request.signal
  const card = new AbortController()
  const signal = parent === undefined ? card.signal : AbortSignal.any([parent, card.signal])
  return {
    run: async (): Promise<T> => {
      request.signal = signal
      try {
        return await next()
      } finally {
        if (request.signal === signal) {
          if (parent === undefined) delete request.signal
          else request.signal = parent
        }
      }
    },
    dismiss: (): void => {
      if (request.signal === signal) card.abort()
    },
  }
}

export const QUESTION_CLAIM_GRACE_MS = 60_000

const OUTCOME_VOCABULARY: ReadonlySet<ApprovalOutcome> = new Set(['allowed-once', 'rejected', 'cancelled', 'unavailable'])


type QuestionMode = 'online' | 'offline' | 'nobody'

export interface BridgeHubOptions extends BridgeConnectionOptions {}

export type UiPresentReply =
  | { readonly ok: true; readonly delivered: number; readonly type: string; readonly payload?: JsonValue }
  | { readonly ok: false; readonly delivered: number; readonly reason: UiRefusalReason }

export class BridgeHub {
  readonly #options: BridgeHubOptions
  readonly #connections = new Set<BridgeConnection>()
  #questionReleaseTimer: NodeJS.Timeout | undefined
  #uiReleaseTimer: NodeJS.Timeout | undefined
  #scheduleHintTimer: NodeJS.Timeout | undefined

  constructor(options: BridgeHubOptions) {
    this.#options = options
  }

  unconfirmedWrites(): number {
    let count = 0
    for (const connection of this.#connections) count += connection.unconfirmedWrites
    return count
  }

  get pairedClients(): number {
    let count = 0
    for (const connection of this.#connections) if (connection.paired) count += 1
    return count
  }

  attach(transport: BridgeTransport, auth?: ConnectionAuth): BridgeConnection {
    // Replay live claims on reconnect so a phone that missed the broadcast can still answer.
    const connection = new BridgeConnection(
      {
        ...this.#options,
        onDeclare: (fresh) => {
          this.replayQuestions(fresh)
          this.replayApprovals(fresh)
          this.replayUi(fresh)
        },
        onDeviceRevoked: (revokedId) => {
          this.closeDevice(revokedId, connection)
          this.#options.onDeviceRevoked?.(revokedId)
        },
      },
      transport,
      auth,
    )
    this.#connections.add(connection)
    connection.startHeartbeat()
    if (connection.paired) this.#cancelQuestionRelease()
    if (auth !== undefined) void this.#options.roster.touch(auth.deviceId).catch(() => undefined)
    this.#options.log(`connection open (${auth === undefined ? 'unpaired' : `device ${auth.deviceId}`})`)
    return connection
  }

  detach(connection: BridgeConnection): void {
    this.#connections.delete(connection)
    connection.dispose()
    if (this.pairedClients > 0) return
    // Withdraw approvals no connected phone can answer.
    this.#abandonApprovals()
    // Delegate to the next answerer instead of fabricating a refusal.
    if (this.#options.questions.size > 0) this.#armQuestionRelease()
    if (this.#options.ui.size > 0) this.#armUiRelease()
  }

  broadcast(topic: string, payload: unknown): number {
    let delivered = 0
    for (const connection of this.#connections) {
      if (!connection.paired) continue
      if (connection.emit(topic, payload)) delivered += 1
    }
    return delivered
  }

  replayQuestions(connection: BridgeConnection): void {
    if (!connection.paired || !connection.declares(CAP_QUESTIONS)) return
    for (const held of this.#options.questions.listed()) {
      connection.emit(TOPIC_QUESTION_REQUEST, held.payload)
    }
  }

  replayApprovals(connection: BridgeConnection): void {
    if (!connection.paired || !connection.declares(CAP_APPROVALS)) return
    for (const prompt of this.#options.approvals.openPrompts()) {
      connection.emit(TOPIC_APPROVAL_REQUEST, approvalPayload(prompt))
    }
  }

  /** Coalesced refetch hint for clients declaring schedule.v1, sourced from host schedule/changed commits. */
  noteScheduleChanged(): void {
    if (this.#scheduleHintTimer !== undefined) return
    const timer = setTimeout(() => {
      this.#scheduleHintTimer = undefined
      this.broadcastTo(CAP_SCHEDULE, TOPIC_SCHEDULE_CHANGED, { changed: true, at: this.#options.now() })
    }, SCHEDULE_HINT_COALESCE_MS)
    timer.unref?.()
    this.#scheduleHintTimer = timer
  }

  /** Clear per-session caches on every connection when the host reports a deleted Session. */
  forgetSession(sessionId: string): void {
    this.#options.sessionMeta.forget(sessionId)
    for (const connection of this.#connections) connection.forgetSession(sessionId)
  }

  /** Immediately close every other live socket of a revoked device; close the caller's own after its answer flushes. */
  closeDevice(deviceId: string, self?: BridgeConnection): number {
    let closed = 0
    for (const connection of [...this.#connections]) {
      if (connection.deviceId !== deviceId || connection === self) continue
      this.#connections.delete(connection)
      connection.dispose({ code: CLOSE_DEVICE_REVOKED, reason: 'device revoked' })
      closed += 1
    }
    if (self?.deviceId === deviceId && this.#connections.has(self)) {
      // The caller's own answer must reach the phone before the socket closes, so the close
      // waits for the written reply instead of a fixed timer that could outrun it.
      self.closeAfterResponse({ code: CLOSE_DEVICE_REVOKED, reason: 'device revoked' }, () => { this.#connections.delete(self) })
      closed += 1
    }
    return closed
  }

  replayUi(connection: BridgeConnection): void {
    if (!connection.paired || !connection.declares(CAP_UI)) return
    this.#cancelUiRelease()
    for (const held of this.#options.ui.listed()) {
      connection.emit(TOPIC_UI_REQUEST, held.payload)
    }
  }

  broadcastTo(capability: string, topic: string, payload: unknown): number {
    let delivered = 0
    for (const connection of this.#connections) {
      if (!connection.paired || !connection.declares(capability)) continue
      if (connection.emit(topic, payload)) delivered += 1
    }
    return delivered
  }

  async approve(request: ApprovalRequestLike, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome> {
    if (request.signal?.aborted === true) return 'cancelled'
    if (this.pairedClients === 0) {
      if (!this.#hasLiveClient()) {
        this.#options.log('approval denied: no paired device and no live browser answerer is online')
        return 'rejected'
      }
      return await this.#chainOutcome(next(), request.signal)
    }
    const sessionId = request.agent.id
    const prompt = this.#options.approvals.open({
      sessionId,
      toolName: request.toolName,
      summary: approvalSummary(request),
      ...(request.callId === undefined ? {} : { callId: request.callId }),
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    })
    const delivered = this.broadcast(TOPIC_APPROVAL_REQUEST, approvalPayload(prompt))
    // Withdraw immediately when no client can receive the question.
    if (delivered === 0) this.#options.approvals.abandon([prompt.id])
    else {
      if (!this.#hasLiveClient()) this.#options.push?.notify('approval', sessionId, undefined, { approvalId: prompt.id })
      this.#options.liveActivity?.noteApproval(sessionId)
    }
    if (delivered === 0 && !this.#hasLiveClient()) {
      this.#options.log('approval denied: the question reached no online answerer')
      return 'rejected'
    }
    const panel = panelBranch(request, next)
    const chain = this.#startApprovalChain(prompt, panel.run)
    const settlement = await prompt.settlement
    switch (settlement.reason) {
      case 'decision':
        panel.dismiss()
        return settlement.decision
      case 'aborted':
        return 'cancelled'
      case 'released':
        return await this.#chainOutcome(chain, request.signal)
      case 'timeout':
      case 'abandoned':
        if (this.#hasLiveClient()) return await this.#chainOutcome(chain, request.signal)
        panel.dismiss()
        this.#options.log(`approval denied after ${settlement.reason}: no online answerer remains`)
        return 'rejected'
    }
  }

  async #chainOutcome(chain: Promise<ApprovalOutcome>, signal: AbortSignal | undefined): Promise<ApprovalOutcome> {
    const guarded = chain.then(
      outcome => OUTCOME_VOCABULARY.has(outcome) ? outcome : ('unavailable' as const),
      () => 'unavailable' as const,
    )
    if (signal === undefined) return await guarded
    if (signal.aborted) return 'cancelled'
    return await new Promise<ApprovalOutcome>((resolve) => {
      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort)
        resolve('cancelled')
      }
      signal.addEventListener('abort', onAbort, { once: true })
      void guarded.then((outcome) => {
        signal.removeEventListener('abort', onAbort)
        resolve(outcome)
      })
    })
  }

  async question(request: UserQuestionRequestLike, next: () => Promise<QuestionAnswer>): Promise<QuestionAnswer> {
    const sessionId = request.agent?.id
    if (sessionId === undefined) return await next()
    if (this.pairedClients === 0) await this.#options.roster.load()
    const mode = this.#questionMode()
    if (mode === 'nobody') return await next()
    const hosted = request.wait?.callId
    const callId = hosted ?? this.#options.questions.mintCallId()
    const panel = panelBranch(request, next)
    const claim = this.#options.questions.open({
      sessionId,
      callId,
      hosted: hosted !== undefined,
      questions: request.questions,
      next: panel.run,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      onSettled: (question): void => {
        this.broadcastTo(CAP_QUESTIONS, TOPIC_QUESTION_REQUEST, questionPayload('settled', question))
        this.#options.liveActivity?.noteSettled(sessionId)
      },
      onContinued: (question): void => {
        this.broadcastTo(CAP_QUESTIONS, TOPIC_QUESTION_REQUEST, questionPayload('continued', question))
      },
      onDeadline: (question): void => {
        this.broadcastTo(CAP_QUESTIONS, TOPIC_QUESTION_REQUEST, questionPayload('open', question))
      },
    })
    if (claim === undefined) return await next()
    claim.startHostChain()
    // Withdrawal hands the claim back to next(); it does not finish that promise.
    void claim.answer.then(panel.dismiss, panel.dismiss)
    if (mode === 'offline') return await this.#holdOfflineClaim(sessionId, callId, claim)
    const expiresAt = await claim.deadline
    // Publish only after a client can receive and retract the card.
    if (this.#options.questions.stateOf(callId) !== 'open') return await claim.answer
    const delivered = this.broadcastTo(CAP_QUESTIONS, TOPIC_QUESTION_REQUEST, questionPayload('open', expiresAt === undefined ? claim : { ...claim, expiresAt }))
    // Do not hold a host ask when no client can receive its card.
    if (delivered === 0) this.#options.questions.withdraw([callId])
    else {
      if (!this.#hasLiveClient()) this.#options.push?.notify('question', sessionId, undefined, { questionKey: questionKey(sessionId, callId) })
      const first = request.questions[0]
      this.#options.liveActivity?.noteQuestion(sessionId, {
        ...(first?.header === undefined ? {} : { header: first.header }),
        ...(first?.options === undefined ? {} : { optionLabels: first.options.map(option => option.label) }),
      })
    }
    return await claim.answer
  }

  async present(card: UiCardView, signal?: AbortSignal): Promise<UiPresentReply> {
    if (signal?.aborted === true) return { ok: false, delivered: 0, reason: 'cancelled' }
    if (!this.#uiReachable()) return { ok: false, delivered: 0, reason: 'unavailable' }
    const claim = this.#options.ui.open({
      ...card,
      ...(signal === undefined ? {} : { signal }),
      onSettled: (settled): void => {
        this.broadcastTo(CAP_UI, TOPIC_UI_REQUEST, uiPayload('settled', settled))
      },
    })
    if (claim === undefined) return { ok: false, delivered: 0, reason: 'unavailable' }
    const delivered = this.broadcastTo(CAP_UI, TOPIC_UI_REQUEST, uiPayload('open', claim))
    // Withdraw a card no client received so the agent does not wait on it.
    if (delivered === 0) {
      this.#options.ui.withdraw([card.callId], 'unavailable')
      return { ok: false, delivered: 0, reason: 'unavailable' }
    }
    const outcome: UiPresentOutcome = await claim.outcome
    return outcome.ok
      ? {
          ok: true,
          delivered,
          type: outcome.type,
          ...(outcome.payload === undefined ? {} : { payload: outcome.payload }),
        }
      : { ok: false, delivered, reason: outcome.reason }
  }

  dispose(): void {
    this.#cancelQuestionRelease()
    this.#cancelUiRelease()
    if (this.#scheduleHintTimer !== undefined) {
      clearTimeout(this.#scheduleHintTimer)
      this.#scheduleHintTimer = undefined
    }
    for (const connection of [...this.#connections]) {
      this.#connections.delete(connection)
      connection.dispose()
    }
    this.#options.approvals.abandonAll()
    this.#options.questions.withdrawAll()
    const cards = this.#options.ui.withdrawAll()
    if (cards > 0) this.#options.log(`${cards} presented page(s) released: the bridge unloaded`)
  }








  #armQuestionRelease(): void {
    if (this.#questionReleaseTimer !== undefined) return
    const timer = setTimeout(() => {
      this.#questionReleaseTimer = undefined


      this.#abandonApprovals()
      this.#releaseQuestions()
    }, QUESTION_CLAIM_GRACE_MS)
    // Held questions must not keep the host process alive.

    timer.unref?.()
    this.#questionReleaseTimer = timer
  }


  #cancelQuestionRelease(): void {
    if (this.#questionReleaseTimer === undefined) return
    clearTimeout(this.#questionReleaseTimer)
    this.#questionReleaseTimer = undefined
  }










  #questionMode(): QuestionMode {
    for (const connection of this.#connections) {
      if (connection.paired && connection.declares(CAP_QUESTIONS)) return 'online'
    }



    if (this.pairedClients > 0) return 'nobody'
    // Do not claim for an unreachable phone when no notification can be sent.


    const push = this.#options.push
    if (push?.enabled !== true) return 'nobody'
    // Relay delivery requires a relay token; direct delivery uses the APNs token.



    const targets = push.mode === 'relay' ? this.#options.roster.relayTargets() : this.#options.roster.pushTargets()
    return targets.length > 0 ? 'offline' : 'nobody'
  }














  async #holdOfflineClaim(sessionId: string, callId: string, claim: ClaimedQuestion): Promise<QuestionAnswer> {


    if (!this.#hasLiveClient()) {


      this.#options.push?.notify('question', sessionId, (report) => { this.#onQuestionPushed(callId, report) }, { questionKey: questionKey(sessionId, callId) })
    }
    return await claim.answer
  }












  #onQuestionPushed(callId: string, report: PushDeliveryReport): void {
    const dead = report.failures.filter(failure => isDeadPushToken(failure)).map(failure => failure.deviceToken)
    if (dead.length === 0) return




    const reachable = this.#options.push?.mode === 'relay'
      ? this.#options.roster.relayTargets()
      : this.#options.roster.pushTargets()
    const survivors = reachable.filter(({ push }) => !dead.includes(push.deviceToken))
    void this.#forgetDeadTokens(dead)
    if (survivors.length > 0) return
    this.#releaseUnreachableClaim(callId, 'APNs refused every device token on the roster')
  }


  async #forgetDeadTokens(tokens: readonly string[]): Promise<void> {
    try {
      let dropped = false
      for (const token of tokens) dropped = (await this.#options.roster.removePush(token)) || dropped


      if (dropped) this.#options.onPushRegistered?.()
    } catch (error) {
      this.#options.log(`a dead push registration could not be cleaned up: ${String(error)}`)
    }
  }












  #releaseUnreachableClaim(callId: string, reason: string): void {
    const released = this.#options.questions.withdraw([callId])
    if (released > 0) this.#options.log(`an offline-claimed user question was released: ${reason}`)
  }


  #abandonApprovals(): void {
    const withdrawn = this.#options.approvals.abandonAll()
    if (withdrawn > 0) this.#options.log(`${withdrawn} approval question(s) withdrew: no paired device is connected`)
  }













  #startApprovalChain(prompt: ApprovalPrompt, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome> {
    let chain: Promise<ApprovalOutcome>
    try {
      chain = next()
    } catch (error) {
      chain = Promise.reject(error)
    }
    void chain.then(outcome => { this.#settleApprovalFromHost(prompt, outcome) }, () => undefined)
    return chain
  }











  #settleApprovalFromHost(prompt: ApprovalPrompt, outcome: ApprovalOutcome): void {
    if (outcome === 'unavailable') return
    if (!this.#options.approvals.releaseToHost(prompt.id)) return
    this.broadcast(TOPIC_APPROVAL_REQUEST, approvalPayload(prompt, 'settled'))
  }









  #hasLiveClient(): boolean {
    const gateway: PanelGateway = this.#options.gateway
    return gateway.hasLiveClient?.() === true
  }


  #releaseQuestions(): void {
    const released = this.#options.questions.withdrawAll()
    if (released > 0) this.#options.log(`${released} user question(s) released: no paired device is connected`)
  }








  #uiReachable(): boolean {
    for (const connection of this.#connections) {
      if (connection.paired && connection.declares(CAP_UI)) return true
    }
    return false
  }









  #armUiRelease(): void {
    if (this.#uiReleaseTimer !== undefined) return
    const timer = setTimeout(() => {
      this.#uiReleaseTimer = undefined
      const released = this.#options.ui.withdrawAll()
      if (released > 0) this.#options.log(`${released} presented page(s) released: the grace window ended`)
    }, QUESTION_CLAIM_GRACE_MS)
    // A held card must not keep the host process alive.
    timer.unref?.()
    this.#uiReleaseTimer = timer
  }


  #cancelUiRelease(): void {
    if (this.#uiReleaseTimer === undefined) return
    clearTimeout(this.#uiReleaseTimer)
    this.#uiReleaseTimer = undefined
  }
}
