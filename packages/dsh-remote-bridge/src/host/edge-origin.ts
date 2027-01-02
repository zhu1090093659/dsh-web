import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export const EDGE_TOKEN_HEADER = 'x-dsh-edge-token'
export const EDGE_ORIGIN_HEADER = 'x-dsh-edge-origin'
export const EDGE_STANDALONE_HEADER = 'x-dsh-edge-standalone'

export type EdgeOrigin = 'direct' | 'lan' | 'tunnel' | 'relay-bridge'
export type ForwardedEdgeOrigin = Exclude<EdgeOrigin, 'direct'>

const PROCESS_EDGE_TOKEN = randomBytes(24).toString('base64url')

export const EDGE_REWRITTEN_HEADERS: ReadonlySet<string> = new Set([EDGE_TOKEN_HEADER, EDGE_ORIGIN_HEADER, EDGE_STANDALONE_HEADER])

export function edgeMarkerHeaders(origin: ForwardedEdgeOrigin, standalone = false): Record<string, string> {
  return {
    [EDGE_TOKEN_HEADER]: PROCESS_EDGE_TOKEN,
    [EDGE_ORIGIN_HEADER]: origin,
    ...(standalone ? { [EDGE_STANDALONE_HEADER]: 'standalone-v1' } : {}),
  }
}


function headerValue(headers: Readonly<Record<string, string | string[] | undefined>>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue
    if (Array.isArray(value)) return value[0]
    return value
  }
  return undefined
}

export function edgeOriginOfHeaders(headers: Readonly<Record<string, string | string[] | undefined>>): EdgeOrigin {
  const token = headerValue(headers, EDGE_TOKEN_HEADER)
  if (token === undefined) return 'direct'
  const expected = createHash('sha256').update(PROCESS_EDGE_TOKEN).digest()
  const presented = createHash('sha256').update(token).digest()
  if (!timingSafeEqual(expected, presented)) return 'direct'
  const origin = headerValue(headers, EDGE_ORIGIN_HEADER)
  if (origin === 'lan' || origin === 'relay-bridge') return origin
  return 'tunnel'
}

export function isUntrustedRelayOrigin(origin: EdgeOrigin): boolean {
  return origin === 'tunnel' || origin === 'relay-bridge'
}

export function isStandaloneEdgeHeaders(headers: Readonly<Record<string, string | string[] | undefined>>): boolean {
  if (edgeOriginOfHeaders(headers) !== 'relay-bridge') return false
  let standaloneValue: string | undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== EDGE_STANDALONE_HEADER) continue
    if (Array.isArray(value) || standaloneValue !== undefined) return false
    standaloneValue = value
  }
  return standaloneValue === 'standalone-v1'
}
