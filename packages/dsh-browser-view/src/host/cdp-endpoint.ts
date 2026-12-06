import { isLoopbackHostname } from './loopback.ts'

export interface CdpEndpoint {
  /** Origin stripped of path, credentials, query, and fragment. */
  baseUrl: string
  versionUrl: string
}

export interface CdpVersion {
  webSocketDebuggerUrl: string
  browser?: string
}

function assertLoopbackUrl(url: URL, protocols: readonly string[], label: string): void {
  if (!protocols.includes(url.protocol)) throw new Error(`${label} must use ${protocols.join(' or ')}`)
  if (!isLoopbackHostname(url.hostname)) throw new Error(`${label} must name a loopback host (localhost, 127/8, or [::1])`)
  if (url.username !== '' || url.password !== '') throw new Error(`${label} must not contain credentials`)
}

/** Normalize the configured endpoint and fail closed on unsafe input. */
export function parseCdpEndpoint(raw: string): CdpEndpoint {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('cdpEndpoint must be an absolute HTTP URL such as http://127.0.0.1:9222')
  }
  assertLoopbackUrl(url, ['http:'], 'cdpEndpoint')
  if (url.port === '') throw new Error('cdpEndpoint must include an explicit port')
  if ((url.pathname !== '' && url.pathname !== '/') || url.search !== '' || url.hash !== '') {
    throw new Error('cdpEndpoint must be an origin without a path, query, or fragment')
  }
  return { baseUrl: url.origin, versionUrl: new URL('/json/version', url.origin).toString() }
}

/** Accept only a loopback WebSocket published by local discovery. */
export function parseCdpWebSocketUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('the CDP discovery document returned an invalid webSocketDebuggerUrl')
  }
  assertLoopbackUrl(url, ['ws:', 'wss:'], 'webSocketDebuggerUrl')
  if (url.port === '') throw new Error('webSocketDebuggerUrl must include an explicit port')
  return url.toString()
}

export async function fetchCdpVersion(
  endpoint: CdpEndpoint,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<CdpVersion> {
  const fetchImpl = options.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, options.timeoutMs ?? 5_000)
  try {
    const response = await fetchImpl(endpoint.versionUrl, { signal: controller.signal, redirect: 'error' })
    if (!response.ok) throw new Error(`discovery returned HTTP ${response.status}`)
    const value = await response.json() as { webSocketDebuggerUrl?: unknown; Browser?: unknown; browser?: unknown }
    if (typeof value.webSocketDebuggerUrl !== 'string' || value.webSocketDebuggerUrl === '') {
      throw new Error('discovery did not return webSocketDebuggerUrl')
    }
    const browser = value.Browser ?? value.browser
    return {
      webSocketDebuggerUrl: parseCdpWebSocketUrl(value.webSocketDebuggerUrl),
      ...(typeof browser === 'string' && browser !== '' ? { browser } : {}),
    }
  } finally {
    clearTimeout(timer)
  }
}

/** Explain that real-browser mode never falls back to isolated mode. */
export function realBrowserConnectionError(endpoint: CdpEndpoint, error: unknown): Error {
  const reason = error instanceof Error ? error.message : String(error)
  return new Error(
    `Could not connect to the real browser at ${endpoint.baseUrl}: ${reason}. `
      + 'Start Chrome/Edge with --remote-debugging-port and a non-default --user-data-dir. '
      + 'Chrome 136+ ignores remote debugging switches on its default data directory. No isolated-browser fallback was attempted.',
  )
}
