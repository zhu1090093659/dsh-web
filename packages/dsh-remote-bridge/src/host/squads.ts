// Prefer the plugin's loopback routes with a same-origin signal; fall back to its ledger only for reads.

import { CODE_SQUADS_RUN_UNAVAILABLE, CODE_SQUADS_UNAVAILABLE } from '../core/protocol.ts'
import { SquadRefusal, type SquadMemberRunRequest, type SquadRunRequest, type SquadTransport } from '../core/squads.ts'
import { readSquadLedger } from './squads-ledger.ts'

export const SQUADS_STATE_PATH = '/dsh-agents/api/state'
export const SQUADS_RUN_MEMBER_PATH = '/dsh-agents/api/run'
export const SQUADS_RUN_SQUAD_PATH = '/dsh-agents/api/squad/run'

export const SQUADS_LOOPBACK_TIMEOUT_MS = 5_000
export const SQUADS_RUN_TIMEOUT_MS = 60_000

type LoopbackOutcome =
  | { readonly kind: 'answer'; readonly status: number; readonly body: unknown }
  | { readonly kind: 'unreachable'; readonly reason: string }

type LoopbackAnswer = Extract<LoopbackOutcome, { kind: 'answer' }>

export interface LoopbackSquadsOptions {
  readonly origin: () => string | undefined
  readonly ledgerDirectory: () => string
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  readonly runTimeoutMs?: number
  readonly log: (message: string) => void
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export class LoopbackSquads implements SquadTransport {
  readonly #options: LoopbackSquadsOptions

  constructor(options: LoopbackSquadsOptions) {
    this.#options = options
  }

  async state(): Promise<unknown> {
    const call = await this.#request('GET', SQUADS_STATE_PATH)
    if (call.kind === 'unreachable') {
      this.#options.log('squad state read fell back to the ledger: ' + call.reason)
      return await readSquadLedger(this.#options.ledgerDirectory())
    }
    return this.#bodyOf(call, SQUADS_STATE_PATH)
  }

  async runMember(request: SquadMemberRunRequest): Promise<unknown> {
    const call = await this.#request('POST', SQUADS_RUN_MEMBER_PATH, {
      teamId: request.squadId,
      memberId: request.memberId,
      ...(request.firstMessage === undefined ? {} : { firstMessage: request.firstMessage }),
    }, this.#options.runTimeoutMs ?? SQUADS_RUN_TIMEOUT_MS)
    if (call.kind === 'unreachable') throw this.#runUnavailable(call.reason)
    return this.#bodyOf(call, SQUADS_RUN_MEMBER_PATH)
  }

  async runSquad(request: SquadRunRequest): Promise<unknown> {
    const call = await this.#request('POST', SQUADS_RUN_SQUAD_PATH, {
      teamId: request.squadId,
      ...(request.goal === undefined ? {} : { goal: request.goal }),
    }, this.#options.runTimeoutMs ?? SQUADS_RUN_TIMEOUT_MS)
    if (call.kind === 'unreachable') throw this.#runUnavailable(call.reason)
    return this.#bodyOf(call, SQUADS_RUN_SQUAD_PATH)
  }

  #runUnavailable(reason: string): SquadRefusal {
    return new SquadRefusal(CODE_SQUADS_RUN_UNAVAILABLE, 'this host reached no dsh-agents run route over loopback (' + reason + '), and the read-only ledger cannot launch a session')
  }

  #bodyOf(answer: LoopbackAnswer, path: string): Record<string, unknown> {
    const body = record(answer.body)
    if (answer.status >= 200 && answer.status < 300) {
      if (body === undefined) {
        throw new SquadRefusal(CODE_SQUADS_UNAVAILABLE, 'the dsh-agents route ' + path + ' answered a body this bridge cannot read')
      }
      return body
    }
    if (body?.ok === false && typeof body.code === 'string') {
      const text = typeof body.error === 'string' && body.error !== '' ? body.error : 'the dsh-agents host refused ' + path
      throw new SquadRefusal(body.code, text)
    }
    throw new SquadRefusal(CODE_SQUADS_UNAVAILABLE, 'this host does not serve ' + path + ': it answered ' + String(answer.status))
  }

  async #request(
    method: 'GET' | 'POST',
    path: string,
    body?: Readonly<Record<string, unknown>>,
    timeoutMs: number = this.#options.timeoutMs ?? SQUADS_LOOPBACK_TIMEOUT_MS,
  ): Promise<LoopbackOutcome> {
    const origin = this.#options.origin()
    if (origin === undefined) return { kind: 'unreachable', reason: 'this host has bound no web server port' }
    const call = this.#options.fetch ?? fetch
    try {
      const response = await call(origin + path, {
        method,
        // The plugin requires both loopback and a same-origin signal; this Host header supplies the latter.
        headers: {
          origin,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const text = await response.text()
      return { kind: 'answer', status: response.status, body: parseJson(text) }
    } catch (error) {
      return { kind: 'unreachable', reason: messageOf(error) }
    }
  }
}
