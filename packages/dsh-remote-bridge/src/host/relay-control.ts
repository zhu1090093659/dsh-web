// Lease claims are best-effort and additive; a failed claim must not break the tunnel already serving the phone.

import type { RelayIdentity } from './relay-registry.ts'

export const RELAY_CONTROL_URL = 'https://dsh-market.com/api/relay'

export type RelayControlEndpoint = 'claim' | 'release' | 'register' | 'unregister'

export function relayControlEndpointOf(endpoint: RelayControlEndpoint, controlUrl?: string): string {
  return (controlUrl ?? RELAY_CONTROL_URL).replace(/\/+$/, '') + '/' + endpoint
}

export const RELAY_CLAIM_URL = relayControlEndpointOf('claim')
export const RELAY_RELEASE_URL = relayControlEndpointOf('release')

export type RelayConnectorMode = 'named' | 'quick' | 'bridge'

export interface RelayBridgeGrant {
  endpoint: string
  instance: string
  credential: 'lease-secret'
}

export interface RelayClaim {
  mode: RelayConnectorMode
  tunnel?: { id: string; token: string }
  hostname: string
  dns?: { target: string }
  bridge?: RelayBridgeGrant
}

export type RelayClaimOutcome =
  | { ok: true; claim: RelayClaim }
  | { ok: false; status: number; error: string; retryAfterMs?: number }

export interface RelayClaimRequest {
  id: string
  secret: string
  newSecret?: string
  port: number
  pluginVersion?: string
  grant?: string
}

export const CLAIM_RETRY_BASE_MS = 5_000
export const CLAIM_RETRY_MAX_MS = 300_000

export const RELAY_TIER_REQUIRED = 'tier-required'

export const RELAY_GRANT_INVALID = 'grant-invalid'

export const CLAIM_TIER_REQUIRED_DELAY_MS = 21_600_000

export function relayClaimBody(request: RelayClaimRequest): string {
  const grant = request.grant
  return JSON.stringify({
    id: request.id,
    secret: request.secret,
    new_secret: request.newSecret,
    origin: { port: request.port },
    plugin: request.pluginVersion === undefined ? undefined : { version: request.pluginVersion },
    ...(typeof grant === 'string' && grant !== '' ? { grant } : {}),
  })
}

function relayTunnelOf(value: unknown): { id: string; token: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const tunnel = value as { id?: unknown; token?: unknown }
  if (typeof tunnel.id !== 'string' || tunnel.id === '') return undefined
  if (typeof tunnel.token !== 'string' || tunnel.token === '') return undefined
  return { id: tunnel.id, token: tunnel.token }
}

function relayDnsTargetOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const target = (value as { target?: unknown }).target
  return typeof target === 'string' && target !== '' ? target : undefined
}

export function relayClaimOf(value: unknown): RelayClaim | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const body = value as { mode?: unknown; tunnel?: unknown; hostname?: unknown; dns?: unknown; bridge?: unknown }
  const mode = body.mode
  if (mode !== 'named' && mode !== 'quick' && mode !== 'bridge') return undefined
  if (typeof body.hostname !== 'string' || body.hostname === '') return undefined
  const tunnel = relayTunnelOf(body.tunnel)
  const target = relayDnsTargetOf(body.dns)
  if (mode !== 'bridge' && (tunnel === undefined || target === undefined)) return undefined
  const bridge = relayBridgeGrantOf(body.bridge)
  return {
    mode,
    ...(tunnel === undefined ? {} : { tunnel }),
    hostname: body.hostname,
    ...(target === undefined ? {} : { dns: { target } }),
    ...(bridge === undefined ? {} : { bridge }),
  }
}

export function relayBridgeGrantOf(value: unknown): RelayBridgeGrant | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const grant = value as { endpoint?: unknown; instance?: unknown; credential?: unknown }
  if (typeof grant.endpoint !== 'string' || grant.endpoint === '') return undefined
  if (typeof grant.instance !== 'string' || grant.instance === '') return undefined
  if (grant.credential !== 'lease-secret') return undefined
  return { endpoint: grant.endpoint, instance: grant.instance, credential: 'lease-secret' }
}

function refusalOf(status: number, detail: unknown): Extract<RelayClaimOutcome, { ok: false }> {
  const body = typeof detail === 'object' && detail !== null
    ? detail as { error?: unknown; retryAfterMs?: unknown }
    : {}
  const error = typeof body.error === 'string' ? body.error : 'http-' + String(status)
  const retryAfterMs = typeof body.retryAfterMs === 'number' && Number.isFinite(body.retryAfterMs)
    ? body.retryAfterMs
    : undefined
  return retryAfterMs === undefined ? { ok: false, status, error } : { ok: false, status, error, retryAfterMs }
}

export async function claimRelayLease(
  request: RelayClaimRequest,
  options: { url?: string; fetchFn?: typeof fetch } = {},
): Promise<RelayClaimOutcome> {
  const fetchFn = options.fetchFn ?? fetch
  let response: Response
  try {
    response = await fetchFn(options.url ?? RELAY_CLAIM_URL, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: relayClaimBody(request),
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, status: 0, error: detail === '' ? 'network-error' : detail }
  }
  const detail: unknown = await response.json().catch(() => undefined)
  if (!response.ok) return refusalOf(response.status, detail)
  const claim = relayClaimOf(detail)
  return claim === undefined
    ? { ok: false, status: response.status, error: 'invalid-response' }
    : { ok: true, claim }
}

export async function releaseRelayLease(
  identity: RelayIdentity,
  options: { url?: string; fetchFn?: typeof fetch } = {},
): Promise<void> {
  const fetchFn = options.fetchFn ?? fetch
  await fetchFn(options.url ?? RELAY_RELEASE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: identity.id, secret: identity.secret }),
  })
}

export interface RelayClaimRetry {
  retry: boolean
  delayMs: number
  refreshIdentity: boolean
}

export function relayClaimRetryOf(
  outcome: Extract<RelayClaimOutcome, { ok: false }>,
  attempt: number,
  options: { baseDelayMs?: number; maxDelayMs?: number } = {},
): RelayClaimRetry {
  const base = options.baseDelayMs ?? CLAIM_RETRY_BASE_MS
  const max = options.maxDelayMs ?? CLAIM_RETRY_MAX_MS
  if (outcome.status === 403) {
    // Never re-claim an id after a 403; a new secret would strand every paired phone.
    if (outcome.error === RELAY_TIER_REQUIRED || outcome.error === RELAY_GRANT_INVALID) {
      return { retry: true, delayMs: CLAIM_TIER_REQUIRED_DELAY_MS, refreshIdentity: false }
    }
    return { retry: false, delayMs: 0, refreshIdentity: false }
  }
  const backoff = Math.min(base * 2 ** attempt, max)
  const delayMs = Math.min(Math.max(backoff, outcome.retryAfterMs ?? 0), max)
  const refreshIdentity = outcome.error === 'invalid-params' || outcome.error === 'unknown-id'
  return { retry: true, delayMs, refreshIdentity }
}
