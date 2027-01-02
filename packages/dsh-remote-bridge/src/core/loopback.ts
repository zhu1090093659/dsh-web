// Require both a loopback socket and a loopback Host header; tunnels terminate locally and make the socket address alone insufficient.

import type { IncomingMessage } from 'node:http'

export const LOOPBACK_ADDRESSES: ReadonlySet<string> = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]'])

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  return remoteAddress !== undefined && LOOPBACK_ADDRESSES.has(remoteAddress)
}

export function isLoopbackHost(host: string | undefined): boolean {
  if (host === undefined) return false
  const name = host.trim().toLowerCase()
  if (name === '' || /[\s@/\\?#]/.test(name)) return false
  try {
    const parsed = new URL('http://' + name)
    return LOOPBACK_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

function hasForwardingHeader(headers: IncomingMessage['headers']): boolean {
  return headers['x-forwarded-for'] !== undefined
    || headers['cf-connecting-ip'] !== undefined
    || headers['forwarded'] !== undefined
    || headers['x-real-ip'] !== undefined
    || headers['true-client-ip'] !== undefined
}

export function loopbackDenialOf(req: IncomingMessage): string | undefined {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    return 'the request did not arrive from this machine'
  }
  if (hasForwardingHeader(req.headers)) {
    return 'the request arrived through a forwarding proxy'
  }
  if (!isLoopbackHost(req.headers.host)) {
    return 'the request names a Host that is not this machine'
  }
  return undefined
}

// Local management routes also require a same-origin browser context or non-cross-site loopback fetch.
export function sameOriginLoopbackDenialOf(req: IncomingMessage): string | undefined {
  const base = loopbackDenialOf(req)
  if (base !== undefined) return base
  const site = req.headers['sec-fetch-site']
  if (site === 'cross-site' || site === 'same-site') return 'the request is not same-origin'
  const origin = req.headers.origin
  if (origin === undefined) return site === 'same-origin' || site === 'none' || site === undefined ? undefined : 'missing origin'
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return 'origin is not trusted'
  try {
    const originUrl = new URL(origin)
    const hostUrl = new URL('http://' + (req.headers.host ?? ''))
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return 'origin scheme is not allowed'
    return originUrl.host.toLowerCase() === hostUrl.host.toLowerCase() ? undefined : 'origin host does not match'
  } catch {
    return 'origin is malformed'
  }
}
