import { WS_PATH } from './protocol.ts'

export const STANDALONE_PROVIDER = 'standalone-v1'
export const STANDALONE_INSTANCE_ID_RE = /^[0-9a-f]{32}$/
export const STANDALONE_LEASE_ID_RE = /^[a-z0-9]{16}$/
export const STANDALONE_SECRET_RE = /^[A-Za-z0-9_-]{43}$/
export const STANDALONE_INVITE_RE = /^[A-Za-z0-9_-]{43}$/
export const STANDALONE_ROUTE_ID_RE = /^[A-Za-z0-9_-]{22}$/
export const STANDALONE_PIN_RE = /^[A-Za-z0-9_-]{43}$/

export const STANDALONE_HEALTH_PATH = '/healthz'
export const STANDALONE_CLAIM_PATH = '/v1/relay/claim'
export const STANDALONE_RELEASE_PATH = '/v1/relay/release'
export const STANDALONE_CONNECTOR_PATH = '/__relay/connector'

export interface StandaloneInvite {
  readonly relay: typeof STANDALONE_PROVIDER
  readonly publicOrigin: string
  readonly instanceId: string
  readonly invite: string
  readonly expiresAt: number
  readonly pin?: string
}

export interface VerifiedStandaloneClaim {
  readonly mode: 'bridge'
  readonly instanceId: string
  readonly publicOrigin: string
  readonly routeId: string
  readonly expiresAt: number
  readonly bridge: { readonly endpoint: string; readonly instance: string; readonly credential: 'lease-secret' }
}

const OFFICIAL_HOSTS = ['dsh-market.com', 'relay.chatwithai.icu'] as const
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const IPV4_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/
const INVITE_KEYS = new Set(['relay', 'publicOrigin', 'instanceId', 'invite', 'expiresAt', 'pin'])
const utf8Encoder = new TextEncoder()

function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPublicIpv4(host: string): boolean {
  if (!IPV4_RE.test(host)) return false
  const parts = host.split('.').map(part => Number(part))
  if (parts.some(part => part < 0 || part > 255)) return false
  const first = parts[0]!
  const second = parts[1]!
  if (first === 0 || first === 127 || first >= 224) return false
  if (first === 169 && second === 254) return false
  return true
}

function canonicalIpv6Host(rawBracketHost: string): string | undefined {
  const match = /^\[([^\]]+)\]$/.exec(rawBracketHost)
  if (match === null) return undefined
  const inner = match[1]!
  if (inner.includes('%') || !inner.includes(':')) return undefined
  try {
    const parsed = new URL('wss://[' + inner + ']')
    const canonical = parsed.hostname.toLowerCase()
    if (parsed.hostname !== canonical || parsed.port !== '') return undefined
    const compressed = canonical.slice(1, -1)
    if (compressed.startsWith('::')) return undefined
    if (canonical.startsWith('[ff') || canonical.startsWith('[fe8') || canonical.startsWith('[fe9')
      || canonical.startsWith('[fea') || canonical.startsWith('[feb')) return undefined
    return canonical
  } catch {
    return undefined
  }
}

export function canonicalStandaloneOrigin(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length === 0 || input.length > 300) return undefined
  if (!/^wss:\/\/[\x21-\x7e]+$/.test(input)) return undefined
  const rest = input.slice('wss://'.length)
  if (!/^[^/?#\\@]+$/.test(rest)) return undefined

  let authorityHost = ''
  let rawPort: string | undefined
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']')
    if (close === -1) return undefined
    authorityHost = rest.slice(0, close + 1)
    const tail = rest.slice(close + 1)
    if (tail !== '' && !tail.startsWith(':')) return undefined
    if (tail.startsWith(':')) rawPort = tail.slice(1)
  } else {
    const firstColon = rest.indexOf(':')
    if (firstColon === -1) authorityHost = rest
    else {
      authorityHost = rest.slice(0, firstColon)
      if (rest.indexOf(':', firstColon + 1) !== -1) return undefined
      rawPort = rest.slice(firstColon + 1)
    }
  }
  if (authorityHost === '') return undefined
  let port = 443
  if (rawPort !== undefined) {
    if (!/^[1-9]\d{0,4}$/.test(rawPort)) return undefined
    port = Number(rawPort)
    if (port < 1 || port > 65535) return undefined
  }

  let canonicalHost: string | undefined
  if (authorityHost.startsWith('[')) {
    canonicalHost = canonicalIpv6Host(authorityHost)
  } else if (/^[0-9.]+$/.test(authorityHost)) {
    canonicalHost = isPublicIpv4(authorityHost) ? authorityHost : undefined
  } else {
    const lower = authorityHost.toLowerCase()
    if (!/^[a-z0-9.-]+$/.test(lower) || lower.length > 253) return undefined
    const labels = lower.split('.')
    if (labels.length < 2 || labels.some(label => !DNS_LABEL_RE.test(label))) return undefined
    const last = labels[labels.length - 1]!
    if (!/[a-z]/.test(last)) return undefined
    if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local')) return undefined
    for (const banned of OFFICIAL_HOSTS) {
      if (lower === banned || lower.endsWith('.' + banned)) return undefined
    }
    canonicalHost = lower
  }
  if (canonicalHost === undefined) return undefined
  const origin = 'wss://' + canonicalHost + (port === 443 ? '' : ':' + String(port))
  if (origin.length > 300) return undefined
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'wss:' || parsed.username !== '' || parsed.password !== '') return undefined
    if (parsed.hostname.toLowerCase() !== canonicalHost || (parsed.port !== '' && Number(parsed.port) !== port)) return undefined
  } catch { return undefined }
  return origin
}

export function isCanonicalStandaloneOrigin(input: unknown): input is string {
  return typeof input === 'string' && canonicalStandaloneOrigin(input) === input
}

export function standaloneAuthorityOf(publicOrigin: string): string {
  return new URL(publicOrigin).host
}

export function isStandaloneIpOrigin(publicOrigin: string): boolean {
  try {
    const hostname = new URL(publicOrigin).hostname
    return hostname.startsWith('[') || isPublicIpv4(hostname)
  } catch { return false }
}

export function expectedStandaloneConnectorEndpoint(publicOrigin: string): string {
  return 'wss://' + standaloneAuthorityOf(publicOrigin) + STANDALONE_CONNECTOR_PATH
}

export type StandaloneInviteFailure = 'invalid-invite' | 'invite-expired' | 'invalid-origin' | 'pin-origin'

export function parseStandaloneInvite(raw: unknown, nowSec: number): { ok: true; invite: StandaloneInvite } | { ok: false; code: StandaloneInviteFailure } {
  let value: unknown = raw
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (text === '' || utf8Bytes(text) > 2048 || text.includes('\n') || text.includes('\r')) return { ok: false, code: 'invalid-invite' }
    try { value = JSON.parse(text) } catch { return { ok: false, code: 'invalid-invite' } }
  }
  if (!isPlainObject(value)) return { ok: false, code: 'invalid-invite' }
  for (const key of Object.keys(value)) if (!INVITE_KEYS.has(key)) return { ok: false, code: 'invalid-invite' }
  if (value.relay !== STANDALONE_PROVIDER) return { ok: false, code: 'invalid-invite' }
  if (typeof value.publicOrigin !== 'string' || !isCanonicalStandaloneOrigin(value.publicOrigin)) return { ok: false, code: 'invalid-origin' }
  if (typeof value.instanceId !== 'string' || !STANDALONE_INSTANCE_ID_RE.test(value.instanceId)) return { ok: false, code: 'invalid-invite' }
  if (typeof value.invite !== 'string' || !STANDALONE_INVITE_RE.test(value.invite)) return { ok: false, code: 'invalid-invite' }
  if (typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0) return { ok: false, code: 'invalid-invite' }
  if (value.expiresAt <= nowSec) return { ok: false, code: 'invite-expired' }
  let pin: string | undefined
  if (value.pin !== undefined) {
    if (typeof value.pin !== 'string' || !STANDALONE_PIN_RE.test(value.pin)) return { ok: false, code: 'invalid-invite' }
    if (!isStandaloneIpOrigin(value.publicOrigin)) return { ok: false, code: 'pin-origin' }
    pin = value.pin
  }
  return {
    ok: true,
    invite: {
      relay: STANDALONE_PROVIDER,
      publicOrigin: value.publicOrigin,
      instanceId: value.instanceId,
      invite: value.invite,
      expiresAt: value.expiresAt,
      ...(pin === undefined ? {} : { pin }),
    },
  }
}

export function verifyStandaloneHealthResponse(body: unknown, expected: { readonly instanceId: string; readonly publicOrigin: string }): boolean {
  if (!isPlainObject(body)) return false
  return body.ok === true && body.relay === STANDALONE_PROVIDER && body.instanceId === expected.instanceId && body.publicOrigin === expected.publicOrigin
}

export type StandaloneClaimFailure = 'invalid-response' | 'identity-mismatch' | 'origin-mismatch' | 'route-mismatch' | 'expiry-invalid'

export function verifyStandaloneClaimResponse(
  body: unknown,
  expected: { readonly instanceId: string; readonly publicOrigin: string; readonly id: string; readonly routeId?: string; readonly nowSec: number },
): { ok: true; claim: VerifiedStandaloneClaim } | { ok: false; code: StandaloneClaimFailure } {
  if (!isPlainObject(body) || body.mode !== 'bridge') return { ok: false, code: 'invalid-response' }
  if (body.instanceId !== expected.instanceId) return { ok: false, code: 'identity-mismatch' }
  if (body.publicOrigin !== expected.publicOrigin || !isCanonicalStandaloneOrigin(body.publicOrigin)) return { ok: false, code: 'origin-mismatch' }
  if (typeof body.routeId !== 'string' || !STANDALONE_ROUTE_ID_RE.test(body.routeId)) return { ok: false, code: 'invalid-response' }
  if (expected.routeId !== undefined && body.routeId !== expected.routeId) return { ok: false, code: 'route-mismatch' }
  if (typeof body.expiresAt !== 'number' || !Number.isSafeInteger(body.expiresAt)
    || body.expiresAt <= expected.nowSec || body.expiresAt > expected.nowSec + 25 * 3600) return { ok: false, code: 'expiry-invalid' }
  if (!isPlainObject(body.bridge)) return { ok: false, code: 'invalid-response' }
  const bridge = body.bridge
  if (bridge.credential !== 'lease-secret' || bridge.instance !== expected.id || bridge.endpoint !== expectedStandaloneConnectorEndpoint(expected.publicOrigin)) {
    return { ok: false, code: 'origin-mismatch' }
  }
  return {
    ok: true,
    claim: {
      mode: 'bridge',
      instanceId: body.instanceId as string,
      publicOrigin: body.publicOrigin,
      routeId: body.routeId,
      expiresAt: body.expiresAt,
      bridge: { endpoint: bridge.endpoint, instance: expected.id, credential: 'lease-secret' },
    },
  }
}

export interface StandalonePairQrInput {
  readonly publicOrigin: string
  readonly token: string
  readonly routeId: string
  readonly pin?: string
  readonly lan?: string
}

export function buildStandalonePairingUrl(input: StandalonePairQrInput): string | undefined {
  if (!isCanonicalStandaloneOrigin(input.publicOrigin)) return undefined
  if (typeof input.token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(input.token) || utf8Bytes(input.token) > 1024) return undefined
  if (!STANDALONE_ROUTE_ID_RE.test(input.routeId)) return undefined
  if (input.pin !== undefined && (!STANDALONE_PIN_RE.test(input.pin) || !isStandaloneIpOrigin(input.publicOrigin))) return undefined
  if (input.lan !== undefined) {
    try {
      const lanUrl = new URL(input.lan)
      if (lanUrl.protocol !== 'ws:' || lanUrl.pathname !== '/' || lanUrl.search !== '' || lanUrl.hash !== '') return undefined
    } catch { return undefined }
  }
  const base = input.publicOrigin + WS_PATH + '#token=' + input.token + '&relay=' + STANDALONE_PROVIDER + '&route=' + input.routeId
  const withPin = input.pin === undefined ? base : base + '&pin=' + input.pin
  return input.lan === undefined ? withPin : withPin + '&lan=' + encodeURIComponent(input.lan)
}

export interface ParsedStandalonePairing {
  readonly publicOrigin: string
  readonly token: string
  readonly routeId: string
  readonly pin?: string
  readonly lan?: string
}

export function parseStandalonePairingUrl(input: string): ParsedStandalonePairing | undefined {
  if (typeof input !== 'string' || !input.startsWith('wss://')) return undefined
  const hashAt = input.indexOf('#')
  if (hashAt === -1 || hashAt !== input.lastIndexOf('#')) return undefined
  const head = input.slice(0, hashAt)
  if (head.includes('?') || !head.endsWith(WS_PATH)) return undefined
  const publicOrigin = head.slice(0, head.length - WS_PATH.length)
  if (!isCanonicalStandaloneOrigin(publicOrigin)) return undefined
  const fragment = input.slice(hashAt + 1)
  if (fragment === '') return undefined
  const fields = new Map<string, string>()
  for (const pair of fragment.split('&')) {
    const eq = pair.indexOf('=')
    if (eq <= 0 || pair.indexOf('=', eq + 1) !== -1) return undefined
    const key = pair.slice(0, eq)
    const value = pair.slice(eq + 1)
    if (value === '' || fields.has(key)) return undefined
    if (key !== 'token' && key !== 'relay' && key !== 'route' && key !== 'pin' && key !== 'lan') return undefined
    fields.set(key, value)
  }
  if (fields.get('relay') !== STANDALONE_PROVIDER) return undefined
  const token = fields.get('token')
  const routeId = fields.get('route')
  if (token === undefined || !/^[A-Za-z0-9_-]+$/.test(token) || utf8Bytes(token) > 1024) return undefined
  if (routeId === undefined || !STANDALONE_ROUTE_ID_RE.test(routeId)) return undefined
  const pin = fields.get('pin')
  if (pin !== undefined && (!STANDALONE_PIN_RE.test(pin) || !isStandaloneIpOrigin(publicOrigin))) return undefined
  let lan: string | undefined
  const rawLan = fields.get('lan')
  if (rawLan !== undefined) {
    try { lan = decodeURIComponent(rawLan) } catch { return undefined }
    try {
      const lanUrl = new URL(lan)
      if (lanUrl.protocol !== 'ws:' || lanUrl.pathname !== '/' || lanUrl.search !== '' || lanUrl.hash !== '') return undefined
    } catch { return undefined }
  }
  return { publicOrigin, token, routeId, ...(pin === undefined ? {} : { pin }), ...(lan === undefined ? {} : { lan }) }
}
