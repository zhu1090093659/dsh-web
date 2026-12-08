/**
 * Requires a loopback socket and Host plus browser same-origin markers.
 * A reverse proxy makes both appear loopback, so forwarding headers force refusal.
 * isForwardedLoopbackRequest only describes the route; callers must gate it behind an explicit default-off switch and browser markers.
 */

import type { IncomingMessage } from 'node:http'

export function isIPv4Loopback(v4: string): boolean {
  const parts = v4.split('.')
  return parts.length === 4
    && parts[0] === '127'
    && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false
  const normalized = address.toLowerCase()
  if (normalized === '::1') return true
  if (normalized.startsWith('::ffff:')) return isIPv4Loopback(normalized.slice('::ffff:'.length))
  return isIPv4Loopback(normalized)
}

export function isLoopbackHostname(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  return isIPv4Loopback(hostname)
}

export function isProxiedRequest(request: IncomingMessage): boolean {
  return request.headers['cf-connecting-ip'] !== undefined
    || request.headers['x-forwarded-for'] !== undefined
    || request.headers['forwarded'] !== undefined
    || request.headers['x-real-ip'] !== undefined
    || request.headers['true-client-ip'] !== undefined
}

function parseHostHeader(host: unknown): URL | undefined {
  if (typeof host !== 'string' || host.length === 0) return undefined
  if (/[\s@/\\?#]/.test(host)) return undefined
  try {
    return new URL('http://' + host)
  } catch {
    return undefined
  }
}

/**
 * Refuses forwarded requests because a proxy makes the socket and Host describe the proxy, not the client.
 */
export function isLoopbackRequest(request: IncomingMessage): boolean {
  if (!isLoopbackAddress(request.socket.remoteAddress)) return false
  if (isProxiedRequest(request)) return false
  const hostUrl = parseHostHeader(request.headers.host)
  if (hostUrl === undefined) return false
  if (!isLoopbackHostname(hostUrl.hostname)) return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

/**
 * Reports a forwarded request whose proxy connected to this machine's loopback upstream.
 * This is route geometry, not trust; only the operator of that proxy may opt into it.
 */
export function isForwardedLoopbackRequest(request: IncomingMessage): boolean {
  if (!isProxiedRequest(request)) return false
  if (!isLoopbackAddress(request.socket.remoteAddress)) return false
  const hostUrl = parseHostHeader(request.headers.host)
  return hostUrl !== undefined && isLoopbackHostname(hostUrl.hostname)
}