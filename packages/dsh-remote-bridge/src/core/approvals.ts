// Claim approvals only while a paired phone can answer; otherwise delegate so the host fails closed.

import { randomBase64Url } from './crypto.ts'

export const APPROVAL_TIMEOUT_MS = 120_000
export const APPROVAL_ID_BYTES = 16

export type ClaimedDecision = 'allowed-once' | 'rejected'
export type ApprovalAnswer = ClaimedDecision | undefined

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
  readonly timer: NodeJS.Timeout
  readonly detached: () => void
}

export interface ApprovalRegistryOptions {
  readonly timeoutMs?: number
  readonly random?: (byteLength: number) => string
}

// Every exit path settles through one method so a question cannot be answered twice or leak its timer.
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
    let settle: (answer: ApprovalAnswer) => void = () => undefined
    const answer = new Promise<ApprovalAnswer>(resolve => { settle = resolve })
    const withdraw = (): void => { this.#withdraw(id) }
    const timer = setTimeout(withdraw, this.#timeoutMs)
    timer.unref?.()
    const signal = input.signal
    const detached = signal === undefined ? (): void => undefined : (): void => { signal.removeEventListener('abort', withdraw) }
    signal?.addEventListener('abort', withdraw, { once: true })
    this.#pending.set(id, { sessionId: input.sessionId, toolName: input.toolName, summary: input.summary, settle, timer, detached })
    return { id, sessionId: input.sessionId, toolName: input.toolName, summary: input.summary, answer }
  }

  resolve(id: string, decision: ClaimedDecision): boolean {
    return this.#settle(id, decision) !== undefined
  }

  // Releasing is not a decision; the host panel's answer returns through its own answerer chain.
  releaseToHost(id: string): boolean {
    return this.#settle(id, undefined) === true
  }

  abandon(ids: readonly string[]): number {
    let withdrawn = 0
    for (const id of ids) if (this.#settle(id, undefined) !== undefined) withdrawn += 1
    return withdrawn
  }

  // Withdraw when no phone can answer so the agent is not held until the claim timeout.
  abandonAll(): number {
    return this.abandon([...this.#pending.keys()])
  }

  #settle(id: string, answer: ApprovalAnswer): boolean | undefined {
    const entry = this.#pending.get(id)
    if (entry === undefined) return undefined
    this.#pending.delete(id)
    clearTimeout(entry.timer)
    entry.detached()
    entry.settle(answer)
    return true
  }

  #withdraw(id: string): void {
    this.#settle(id, undefined)
  }
}
