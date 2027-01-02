
import type { PairOriginSource } from '../core/pair-address.ts'
import { PAIR_TOKEN_PATH } from '../core/protocol.ts'

export const PAIR_TOKEN_URL = PAIR_TOKEN_PATH.replace(/^\/+/, '')

export type PairTokenOutcome =
  | {
    kind: 'ok'
    token: string
    expiresAt: number
    origin: string | null
    originSource: PairOriginSource | null
    pairingUrl: string | null
    relayProvider?: 'standalone-v1'
    standaloneOrigin?: string
    standaloneReady?: boolean
  }
  | { kind: 'forbidden' }
  | { kind: 'failed'; status: number }
  | { kind: 'unreachable' }

export interface PairTokenResponse {
  readonly ok: boolean
  readonly status: number
  json(): Promise<unknown>
}

export type PairTokenFetch = (url: string, init: { signal?: AbortSignal; cache: string }) => Promise<PairTokenResponse>

export interface ReadPairTokenOptions {
  readonly fetchImpl?: PairTokenFetch
  readonly signal?: AbortSignal
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

export async function readPairToken(options: ReadPairTokenOptions = {}): Promise<PairTokenOutcome> {
  const send = options.fetchImpl ?? (globalThis.fetch as unknown as PairTokenFetch | undefined)
  if (send === undefined) return { kind: 'unreachable' }
  let response: PairTokenResponse
  try {
    response = await send(PAIR_TOKEN_URL, {
      cache: 'no-store',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  } catch {
    // Network failures and aborts both mean that no token arrived.
    return { kind: 'unreachable' }
  }
  if (response.status === 403) return { kind: 'forbidden' }
  if (!response.ok) return { kind: 'failed', status: response.status }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { kind: 'failed', status: response.status }
  }
  if (typeof body !== 'object' || body === null) return { kind: 'failed', status: response.status }
  const token = (body as { token?: unknown }).token
  const expiresAt = (body as { expiresAt?: unknown }).expiresAt
  const preRecord = body as { relayProvider?: unknown; standaloneReady?: unknown }
  const standaloneUnready = preRecord.relayProvider === 'standalone-v1' && preRecord.standaloneReady === false
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return { kind: 'failed', status: response.status }
  if (standaloneUnready) {
    if (token !== '') return { kind: 'failed', status: response.status }
    const standaloneOrigin = stringOrNull((body as { standaloneOrigin?: unknown }).standaloneOrigin) ?? undefined
    return {
      kind: 'ok',
      token: '',
      expiresAt,
      origin: null,
      originSource: null,
      pairingUrl: null,
      relayProvider: 'standalone-v1',
      ...(standaloneOrigin === undefined ? {} : { standaloneOrigin }),
      standaloneReady: false,
    }
  }
  if (typeof token !== 'string' || token === '') return { kind: 'failed', status: response.status }
  // Origin fields are additive; older hosts fall back to the bare-token pairing code.
  const origin = stringOrNull((body as { origin?: unknown }).origin)
  const candidate = stringOrNull((body as { pairingUrl?: unknown }).pairingUrl)
  const pairingUrl = candidate !== null && /^wss?:\/\/\S+$/.test(candidate) ? candidate : null
  const source = (body as { originSource?: unknown }).originSource
  const originSource = source === 'realtime' || source === 'env' || source === 'lan' ? source : null
  const bodyRecord = body as { relayProvider?: unknown; standaloneOrigin?: unknown; standaloneReady?: unknown }
  const relayProvider = bodyRecord.relayProvider === 'standalone-v1' ? 'standalone-v1' as const : undefined
  const standaloneOrigin = stringOrNull(bodyRecord.standaloneOrigin) ?? undefined
  const standaloneReady = typeof bodyRecord.standaloneReady === 'boolean' ? bodyRecord.standaloneReady : undefined
  return {
    kind: 'ok', token, expiresAt, origin, originSource, pairingUrl,
    ...(relayProvider === undefined ? {} : { relayProvider }),
    ...(standaloneOrigin === undefined ? {} : { standaloneOrigin }),
    ...(standaloneReady === undefined ? {} : { standaloneReady }),
  }
}
