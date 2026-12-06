
import { CODE_UI_SETTLED, CODE_UI_UNKNOWN } from './protocol.ts'

export const UI_HTML_MAX_BYTES = 262_144

export const UI_PAYLOAD_MAX_BYTES = 8192

// Bound settled call ids so repeated taps can distinguish already-settled from unknown without unbounded growth.
export const UI_SETTLED_MEMORY = 256

export type UiState = 'open' | 'settled'

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export interface UiEvent {
  readonly type: string
  readonly payload?: JsonValue
}

export function uiPayload(state: UiState, card: UiCardView): UiRequestPayload {
  return {
    sessionId: card.sessionId,
    callId: card.callId,
    state,
    ...(card.title === undefined ? {} : { title: card.title }),
    html: card.html,
    ...(card.height === undefined ? {} : { height: card.height }),
  }
}

export function uiKey(sessionId: string, callId: string): string {
  return sessionId + '/' + callId
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

export function uiHtmlFits(html: string): boolean {
  return utf8Bytes(html) <= UI_HTML_MAX_BYTES
}

// Preserve the distinction between an absent payload and an explicit null payload.
export function uiEventOf(raw: unknown): UiEvent | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const type = record.type
  if (typeof type !== 'string' || type === '') return undefined
  return record.payload === undefined ? { type } : { type, payload: record.payload as JsonValue }
}

export function uiEventFits(event: UiEvent): boolean {
  return event.payload === undefined || utf8Bytes(JSON.stringify(event.payload)) <= UI_PAYLOAD_MAX_BYTES
}

export interface ListedCard {
  readonly key: string
  readonly sessionId: string
  readonly state: UiState
  readonly payload: UiRequestPayload
}

// Only a complete list may retire a missing card; a partial answer must report complete: false.
export interface UiListPayload {
  readonly cards: readonly ListedCard[]
  readonly complete: boolean
}

export interface UiRequestPayload {
  readonly sessionId: string
  readonly callId: string
  readonly state: UiState
  readonly title?: string
  readonly html: string
  readonly height?: number
  readonly expiresAt?: number
}

export interface UiCardView {
  readonly sessionId: string
  readonly callId: string
  readonly html: string
  readonly title?: string
  readonly height?: number
}

export type UiRefusalReason = 'unavailable' | 'invalid-args' | 'timeout' | 'cancelled'

export type UiPresentOutcome =
  | { readonly ok: true; readonly type: string; readonly payload?: JsonValue }
  | { readonly ok: false; readonly reason: UiRefusalReason }

export type UiEventReply = { readonly ok: true } | { readonly ok: false; readonly code: string; readonly msg: string }

export interface OpenCardInput {
  readonly sessionId: string
  readonly callId: string
  readonly html: string
  readonly title?: string
  readonly height?: number
  readonly signal?: AbortSignal
  readonly onSettled?: (card: UiCardView) => void
}

export interface ClaimedCard extends UiCardView {
  readonly outcome: Promise<UiPresentOutcome>
}

interface Claim {
  readonly sessionId: string
  readonly callId: string
  readonly html: string
  readonly title: string | undefined
  readonly height: number | undefined
  readonly finish: (outcome: UiPresentOutcome) => void
  readonly detach: () => void
  readonly notifySettled: () => void
}

function viewOf(record: Claim): UiCardView {
  return {
    sessionId: record.sessionId,
    callId: record.callId,
    html: record.html,
    ...(record.title === undefined ? {} : { title: record.title }),
    ...(record.height === undefined ? {} : { height: record.height }),
  }
}

export class UiCards {
  readonly #cards = new Map<string, Claim>()
  readonly #settled = new Set<string>()

  get size(): number {
    return this.#cards.size
  }

  stateOf(callId: string): UiState | undefined {
    if (this.#cards.has(callId)) return 'open'
    return this.#settled.has(callId) ? 'settled' : undefined
  }

  open(input: OpenCardInput): ClaimedCard | undefined {
    if (input.signal?.aborted === true) return undefined
    if (this.#cards.has(input.callId) || this.#settled.has(input.callId)) return undefined
    let finish: (outcome: UiPresentOutcome) => void = () => undefined
    const outcome = new Promise<UiPresentOutcome>((resolve) => { finish = resolve })
    const signal = input.signal
    const onAbort = (): void => { this.#cancel(input.callId) }
    const record: Claim = {
      sessionId: input.sessionId,
      callId: input.callId,
      html: input.html,
      title: input.title,
      height: input.height,
      finish,
      detach: (): void => { signal?.removeEventListener('abort', onAbort) },
      notifySettled: (): void => { input.onSettled?.(viewOf(record)) },
    }
    this.#cards.set(input.callId, record)
    signal?.addEventListener('abort', onAbort, { once: true })
    return { ...viewOf(record), outcome }
  }

  settle(sessionId: string, callId: string, event: UiEvent): UiEventReply {
    const record = this.#cards.get(callId)
    if (record === undefined) {
      return this.#settled.has(callId)
        ? { ok: false, code: CODE_UI_SETTLED, msg: 'this card is already settled' }
        : { ok: false, code: CODE_UI_UNKNOWN, msg: 'the card is unknown or was settled elsewhere' }
    }
    if (record.sessionId !== sessionId) {
      return { ok: false, code: CODE_UI_UNKNOWN, msg: 'the card is unknown or was settled elsewhere' }
    }
    this.#cards.delete(callId)
    this.#remember(callId)
    record.detach()
    record.notifySettled()
    record.finish(event.payload === undefined ? { ok: true, type: event.type } : { ok: true, type: event.type, payload: event.payload })
    return { ok: true }
  }

  listed(): readonly ListedCard[] {
    return [...this.#cards.values()].map(record => ({
      key: uiKey(record.sessionId, record.callId),
      sessionId: record.sessionId,
      state: 'open',
      payload: uiPayload('open', viewOf(record)),
    }))
  }

  withdraw(callIds: readonly string[], reason: UiRefusalReason = 'timeout'): number {
    let withdrawn = 0
    for (const callId of callIds) {
      const record = this.#cards.get(callId)
      if (record === undefined) continue
      this.#cards.delete(callId)
      record.detach()
      record.notifySettled()
      record.finish({ ok: false, reason })
      withdrawn += 1
    }
    return withdrawn
  }

  withdrawAll(reason: UiRefusalReason = 'timeout'): number {
    return this.withdraw([...this.#cards.keys()], reason)
  }

  #cancel(callId: string): void {
    this.withdraw([callId], 'cancelled')
  }

  #remember(callId: string): void {
    this.#settled.add(callId)
    if (this.#settled.size <= UI_SETTLED_MEMORY) return
    const oldest = this.#settled.values().next().value
    if (oldest !== undefined) this.#settled.delete(oldest)
  }
}
