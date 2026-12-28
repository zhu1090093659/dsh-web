import { randomBase64Url } from './crypto.ts'

export const APPROVAL_TIMEOUT_MS = 120_000
export const APPROVAL_ID_BYTES = 16
export const APPROVAL_SUMMARY_MAX_CHARS = 2_048
export const APPROVAL_REASON_MAX_CHARS = 1_024
export const APPROVAL_CALL_ID_MAX_CHARS = 256

function bounded(value: string | undefined, maxChars: number): string | undefined {
  if (value === undefined) return undefined
  return value.length > maxChars ? value.slice(0, maxChars) : value
}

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
  readonly callId?: string
  readonly reason?: string
  readonly signal?: AbortSignal
}

export interface ApprovalPrompt {
  readonly id: string
  readonly sessionId: string
  readonly toolName: string
  readonly summary: string
  readonly callId?: string
  readonly reason?: string
  readonly createdAt?: number
  readonly answer: Promise<ApprovalAnswer>
  readonly settlement: Promise<ApprovalSettlement>
}

export interface PendingPromptView {
  readonly id: string
  readonly sessionId: string
  readonly toolName: string
  readonly summary: string
  readonly callId?: string
  readonly reason?: string
  readonly createdAt?: number
}

interface PendingPrompt {
  readonly sessionId: string
  readonly toolName: string
  readonly summary: string
  readonly callId?: string
  readonly reason?: string
  readonly createdAt: number
  readonly settle: (answer: ApprovalAnswer) => void
  readonly settleSettlement: (settlement: ApprovalSettlement) => void
  readonly timer: NodeJS.Timeout
  readonly detached: () => void
}

function viewFields(entry: PendingPrompt): Omit<PendingPromptView, 'id'> {
  return {
    sessionId: entry.sessionId,
    toolName: entry.toolName,
    summary: entry.summary,
    ...(entry.callId === undefined ? {} : { callId: entry.callId }),
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    createdAt: entry.createdAt,
  }
}

function viewOf(id: string, entry: PendingPrompt): PendingPromptView {
  return { id, ...viewFields(entry) }
}

export interface ApprovalRegistryOptions {
  readonly timeoutMs?: number
  readonly random?: (byteLength: number) => string
  readonly now?: () => number
}

export class ApprovalRegistry {
  readonly #timeoutMs: number
  readonly #random: (byteLength: number) => string
  readonly #now: () => number
  readonly #pending = new Map<string, PendingPrompt>()

  constructor(options: ApprovalRegistryOptions = {}) {
    this.#timeoutMs = options.timeoutMs ?? APPROVAL_TIMEOUT_MS
    this.#random = options.random ?? randomBase64Url
    this.#now = options.now ?? (() => Date.now())
  }

  get size(): number {
    return this.#pending.size
  }

  openPrompts(): readonly PendingPromptView[] {
    return [...this.#pending].map(([id, entry]) => viewOf(id, entry))
  }

  open(input: ApprovalPromptInput): ApprovalPrompt {
    const id = this.#random(APPROVAL_ID_BYTES)
    const summary = bounded(input.summary, APPROVAL_SUMMARY_MAX_CHARS) ?? input.summary
    const callId = bounded(input.callId, APPROVAL_CALL_ID_MAX_CHARS)
    const reason = bounded(input.reason, APPROVAL_REASON_MAX_CHARS)
    const createdAt = this.#now()
    const extra = {
      ...(callId === undefined ? {} : { callId }),
      ...(reason === undefined ? {} : { reason }),
      createdAt,
    }
    if (input.signal?.aborted === true) {
      return {
        id,
        sessionId: input.sessionId,
        toolName: input.toolName,
        summary,
        ...extra,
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
    const entry: PendingPrompt = { sessionId: input.sessionId, toolName: input.toolName, summary, ...extra, settle, settleSettlement, timer, detached }
    this.#pending.set(id, entry)
    signal?.addEventListener('abort', withdraw, { once: true })
    return { id, ...viewFields(entry), answer, settlement }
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
