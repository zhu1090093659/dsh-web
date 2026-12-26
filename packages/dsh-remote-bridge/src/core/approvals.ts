import { randomBase64Url } from './crypto.ts'

export const APPROVAL_TIMEOUT_MS = 120_000
export const APPROVAL_ID_BYTES = 16

export type ClaimedDecision = 'allowed-once' | 'rejected'
export type ApprovalAnswer = ClaimedDecision | undefined

export type ApprovalSettlement =
  | { readonly reason: 'decision'; readonly decision: ClaimedDecision }
  | { readonly reason: 'released' }
  | { readonly reason: 'timeout' }
  | { readonly reason: 'abandoned' }
  | { readonly reason: 'aborted' }

export interface ApprovalPromptInput {
  readonly sessionId: string
  readonly toolName: string
  readonly summary: string
  readonly signal?: AbortSignal
}

export interface ApprovalPrompt {
  readonly id: string
  readonly sessionId: string
  readonly toolName: string
  readonly summary: string
  readonly answer: Promise<ApprovalAnswer>
  readonly settlement: Promise<ApprovalSettlement>
}

export interface PendingPromptView {
  readonly id: string
  readonly sessionId: string
  readonly toolName: string
  readonly summary: string
}

interface PendingPrompt {
  readonly sessionId: string
  readonly toolName: string
  readonly summary: string
  readonly settle: (answer: ApprovalAnswer) => void
  readonly settleSettlement: (settlement: ApprovalSettlement) => void
  readonly timer: NodeJS.Timeout
  readonly detached: () => void
}

export interface ApprovalRegistryOptions {
  readonly timeoutMs?: number
  readonly random?: (byteLength: number) => string
}

export class ApprovalRegistry {
  readonly #timeoutMs: number
  readonly #random: (byteLength: number) => string
  readonly #pending = new Map<string, PendingPrompt>()

  constructor(options: ApprovalRegistryOptions = {}) {
    this.#timeoutMs = options.timeoutMs ?? APPROVAL_TIMEOUT_MS
    this.#random = options.random ?? randomBase64Url
  }

  get size(): number {
    return this.#pending.size
  }

  openPrompts(): readonly PendingPromptView[] {
    return [...this.#pending].map(([id, entry]) => ({ id, sessionId: entry.sessionId, toolName: entry.toolName, summary: entry.summary }))
  }

  open(input: ApprovalPromptInput): ApprovalPrompt {
    const id = this.#random(APPROVAL_ID_BYTES)
    if (input.signal?.aborted === true) {
      return {
        id,
        sessionId: input.sessionId,
        toolName: input.toolName,
        summary: input.summary,
        answer: Promise.resolve(undefined),
        settlement: Promise.resolve({ reason: 'aborted' }),
      }
    }
    let settle: (answer: ApprovalAnswer) => void = () => undefined
    let settleSettlement: (settlement: ApprovalSettlement) => void = () => undefined
    const answer = new Promise<ApprovalAnswer>(resolve => { settle = resolve })
    const settlement = new Promise<ApprovalSettlement>(resolve => { settleSettlement = resolve })
    const withdraw = (): void => { this.#settle(id, undefined, { reason: 'aborted' }) }
    const timer = setTimeout(() => { this.#settle(id, undefined, { reason: 'timeout' }) }, this.#timeoutMs)
    timer.unref?.()
    const signal = input.signal
    const detached = signal === undefined ? (): void => undefined : (): void => { signal.removeEventListener('abort', withdraw) }
    this.#pending.set(id, { sessionId: input.sessionId, toolName: input.toolName, summary: input.summary, settle, settleSettlement, timer, detached })
    signal?.addEventListener('abort', withdraw, { once: true })
    return { id, sessionId: input.sessionId, toolName: input.toolName, summary: input.summary, answer, settlement }
  }

  resolve(id: string, decision: ClaimedDecision): boolean {
    return this.#settle(id, decision, { reason: 'decision', decision }) !== undefined
  }

  releaseToHost(id: string): boolean {
    return this.#settle(id, undefined, { reason: 'released' }) === true
  }

  abandon(ids: readonly string[]): number {
    let withdrawn = 0
    for (const id of ids) if (this.#settle(id, undefined, { reason: 'abandoned' }) !== undefined) withdrawn += 1
    return withdrawn
  }

  abandonAll(): number {
    return this.abandon([...this.#pending.keys()])
  }

  #settle(id: string, answer: ApprovalAnswer, settlement: ApprovalSettlement): boolean | undefined {
    const entry = this.#pending.get(id)
    if (entry === undefined) return undefined
    this.#pending.delete(id)
    clearTimeout(entry.timer)
    entry.detached()
    entry.settle(answer)
    entry.settleSettlement(settlement)
    return true
  }
}
