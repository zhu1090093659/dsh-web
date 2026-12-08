/**
 * Use node:http transports instead of bundling undici; JSON exchanges need no streaming HTTP stack.
 */
import { execFileSync } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import type { GitHubProxyMode, GitHubProxySource } from '../core/setup.ts'

const HTTPS_PROXY_VARS = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'] as const

const HTTP_PROXY_VARS = ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'] as const

const NO_PROXY_VARS = ['NO_PROXY', 'no_proxy'] as const

const MAX_REDIRECTS = 3

/** Apply NO_PROXY wildcard, exact host, suffix, and optional port matching. */
export function bypassesProxy(host: string, port: number, raw: string | undefined): boolean {
  if (raw === undefined) return false
  const target = host.trim().toLowerCase()
  for (const entry of raw.split(',')) {
    const item = entry.trim().toLowerCase()
    if (item === '') continue
    if (item === '*') return true
    const colon = item.lastIndexOf(':')
    let name = item
    let wantedPort: number | undefined
    if (colon > 0 && !item.includes(']')) {
      const tail = item.slice(colon + 1)
      if (/^\d+$/.test(tail)) {
        name = item.slice(0, colon)
        wantedPort = Number(tail)
      }
    }
    if (wantedPort !== undefined && wantedPort !== port) continue
    const bare = name.startsWith('.') ? name.slice(1) : name
    if (bare === '') continue
    if (target === bare || target.endsWith('.' + bare)) return true
  }
  return false
}

export function resolveProxyUrl(
  targetUrl: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  let target: URL
  try {
    target = new URL(targetUrl)
  } catch {
    return undefined
  }
  const secure = target.protocol === 'https:'
  if (!secure && target.protocol !== 'http:') return undefined
  const port = target.port === '' ? (secure ? 443 : 80) : Number(target.port)
  const noProxy = NO_PROXY_VARS.map(name => env[name]).find(value => value !== undefined && value.trim() !== '')
  if (bypassesProxy(target.hostname, port, noProxy)) return undefined
  for (const name of secure ? HTTPS_PROXY_VARS : HTTP_PROXY_VARS) {
    const value = env[name]
    if (value === undefined) continue
    const candidate = value.trim()
    if (candidate === '') continue
    if (!/^https?:\/\//i.test(candidate)) continue
    return candidate
  }
  return undefined
}

/** Cache the synchronous system probe so a pass pays at most one child process. */
export const SYSTEM_PROXY_CACHE_TTL_MS = 30_000

const SYSTEM_PROXY_PROBE_TIMEOUT_MS = 2_000

export const WINDOWS_PROXY_REGISTRY_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

/** Add a missing scheme without rewriting an unsupported scheme the resolver must reject. */
export function normalizeProxyUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (trimmed === '') return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed
  return 'http://' + trimmed
}

export interface ProxyConfiguration {
  url?: string
  source?: GitHubProxySource
    /** Never include proxy credentials in a user-facing rejection reason. */
  reason?: string
}

/** Allow only schemes supported by the CONNECT and absolute-form transports; fall back direct for others. */
function acceptedProxy(candidate: string, source: GitHubProxySource): ProxyConfiguration {
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return { reason: 'the configured proxy is not a URL' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { reason: 'proxy scheme "' + parsed.protocol.replace(':', '') + '" is not supported; only http and https proxies are' }
  }
  if (parsed.hostname === '') return { reason: 'the configured proxy names no host' }
  return { url: candidate, source }
}

/** Parse `reg query` output and prefer HTTPS for the GitHub API destination. */
export function parseWindowsSystemProxy(stdout: string): string | undefined {
  const enabled = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)\s*$/m.exec(stdout)
  if (enabled === null) return undefined
  const written = enabled[1] ?? ''
  const value = written.toLowerCase().startsWith('0x') ? Number.parseInt(written.slice(2), 16) : Number.parseInt(written, 10)
  if (value !== 1) return undefined
  const server = /^\s*ProxyServer\s+REG_SZ\s+([^\r\n]+)$/m.exec(stdout)
  if (server === null) return undefined
  const list = (server[1] ?? '').trim()
  if (list === '') return undefined
  if (!list.includes('=')) return list
  const perProtocol = new Map<string, string>()
  for (const entry of list.split(';')) {
    const [protocol, address] = entry.split('=').map(part => part.trim())
    if (protocol === undefined || protocol === '' || address === undefined || address === '') continue
    const key = protocol.toLowerCase()
    if (!perProtocol.has(key)) perProtocol.set(key, address)
  }
  const https = perProtocol.get('https')
  if (https !== undefined) return https
  const plain = perProtocol.get('http')
  if (plain !== undefined) return plain
  const socks = perProtocol.get('socks')
  if (socks !== undefined) return 'socks5://' + socks
  return undefined
}

/** Parse `scutil --proxy` output and prefer HTTPS for the GitHub API destination. */
export function parseMacSystemProxy(stdout: string): string | undefined {
  const read = (enabledKey: string, hostKey: string, portKey: string): string | undefined => {
    if (!new RegExp('\\b' + enabledKey + '\\s*:\\s*1\\b').test(stdout)) return undefined
    const host = new RegExp('\\b' + hostKey + '\\s*:\\s*(\\S+)').exec(stdout)?.[1]
    const port = new RegExp('\\b' + portKey + '\\s*:\\s*(\\d+)').exec(stdout)?.[1]
    if (host === undefined || host === '' || port === undefined) return undefined
    return host + ':' + port
  }
  const https = read('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort')
  if (https !== undefined) return https
  const plain = read('HTTPEnable', 'HTTPProxy', 'HTTPPort')
  if (plain !== undefined) return plain
  const socks = read('SOCKSEnable', 'SOCKSProxy', 'SOCKSPort')
  if (socks !== undefined) return 'socks5://' + socks
  return undefined
}

export interface SystemProxyCommand {
  file: string
  args: readonly string[]
}

/** Probe only Windows and macOS; other platforms leave proxy selection to the environment. */
export function systemProxyCommand(platform: NodeJS.Platform): SystemProxyCommand | undefined {
  if (platform === 'win32') return { file: 'reg', args: ['query', WINDOWS_PROXY_REGISTRY_KEY] }
  if (platform === 'darwin') return { file: 'scutil', args: ['--proxy'] }
  return undefined
}

export function parseSystemProxyOutput(platform: NodeJS.Platform, stdout: string): string | undefined {
  if (platform === 'win32') return parseWindowsSystemProxy(stdout)
  if (platform === 'darwin') return parseMacSystemProxy(stdout)
  return undefined
}

const systemProxyCache = new Map<string, { at: number; value: string | undefined }>()

export function resetSystemProxyCache(): void {
  systemProxyCache.clear()
}

export interface DetectSystemProxyOptions {
  platform?: NodeJS.Platform
  now?: () => number
  run?: (file: string, args: readonly string[]) => string
}

function probeSystemProxy(file: string, args: readonly string[]): string {
  return execFileSync(file, [...args], {
    encoding: 'utf-8',
    windowsHide: true,
    timeout: SYSTEM_PROXY_PROBE_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}

/** Every probe failure means no system proxy; losing detection must not fail the request. */
export function detectSystemProxy(options: DetectSystemProxyOptions = {}): string | undefined {
  const platform = options.platform ?? process.platform
  const now = options.now ?? Date.now
  const at = now()
  const cached = systemProxyCache.get(platform)
  if (cached !== undefined && at - cached.at < SYSTEM_PROXY_CACHE_TTL_MS) return cached.value
  let value: string | undefined
  try {
    const command = systemProxyCommand(platform)
    if (command !== undefined) {
      const stdout = (options.run ?? probeSystemProxy)(command.file, command.args)
      value = parseSystemProxyOutput(platform, stdout)
    }
  } catch {
    value = undefined
  }
  systemProxyCache.set(platform, { at, value })
  return value
}

export interface ProxyResolutionOptions {
  mode: GitHubProxyMode
  customUrl?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  detect?: () => string | undefined
}

/** NO_PROXY applies before every source, including a configured custom proxy. */
export function resolveProxyConfiguration(targetUrl: string, options: ProxyResolutionOptions): ProxyConfiguration {
  let target: URL
  try {
    target = new URL(targetUrl)
  } catch {
    return {}
  }
  const secure = target.protocol === 'https:'
  if (!secure && target.protocol !== 'http:') return {}
  if (options.mode === 'direct') return {}
  const env = options.env ?? process.env
  const port = target.port === '' ? (secure ? 443 : 80) : Number(target.port)
  const noProxy = NO_PROXY_VARS.map(name => env[name]).find(value => value !== undefined && value.trim() !== '')
  if (bypassesProxy(target.hostname, port, noProxy)) return {}

  if (options.mode === 'custom') {
    const custom = normalizeProxyUrl(options.customUrl ?? '')
    if (custom !== '') return acceptedProxy(custom, 'custom')
  }

  const fromEnvironment = resolveProxyUrl(targetUrl, env)
  if (fromEnvironment !== undefined) return { url: fromEnvironment, source: 'env' }

  const detected = (options.detect ?? ((): string | undefined => detectSystemProxy({ platform: options.platform ?? process.platform })))()
  if (detected === undefined || detected.trim() === '') return {}
  return acceptedProxy(normalizeProxyUrl(detected), 'system')
}

type HeaderInput = HeadersInit | undefined

interface TunnelRequest {
  method: string
  path: string
  headers: Record<string, string>
  body: string | Buffer | undefined
}

function headerRecord(input: HeaderInput): Record<string, string> {
  if (input === undefined) return {}
  const out: Record<string, string> = {}
  if (Array.isArray(input)) {
    for (const [key, value] of input) out[key] = String(value)
    return out
  }
  if (typeof input === 'object' && input !== null && typeof (input as Headers).forEach === 'function') {
    ;(input as Headers).forEach((value, key) => { out[key] = value })
    return out
  }
  for (const [key, value] of Object.entries(input as Record<string, string>)) out[key] = String(value)
  return out
}

function proxyAuthorization(proxy: URL): string | undefined {
  if (proxy.username === '' && proxy.password === '') return undefined
  const user = decodeURIComponent(proxy.username)
  const pass = decodeURIComponent(proxy.password)
  return 'Basic ' + Buffer.from(user + ':' + pass).toString('base64')
}

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization'])

export function isAllowedRedirect(from: URL, to: URL): boolean {
  if (to.protocol !== 'http:' && to.protocol !== 'https:') return false
  if (from.protocol === 'https:' && to.protocol === 'http:') return false
  return true
}

export function sanitizeRedirectHeaders(
  from: URL,
  to: URL,
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  if (from.origin === to.origin) return { ...headers }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) continue
    out[key] = value
  }
  return out
}

function collect(response: http.IncomingMessage): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let failed = false
    response.on('data', (chunk: Buffer) => {
      if (failed) return
      totalBytes += chunk.length
      if (totalBytes > MAX_RESPONSE_BYTES) {
        failed = true
        response.destroy()
        reject(new Error(`proxy response exceeded ${MAX_RESPONSE_BYTES} byte limit`))
        return
      }
      chunks.push(chunk)
    })
    response.on('end', () => {
      if (failed) return
      const status = response.statusCode ?? 0
      const headers = new Headers()
      for (const [key, value] of Object.entries(response.headers)) {
        if (value === undefined) continue
        if (Array.isArray(value)) for (const item of value) headers.append(key, item)
        else headers.set(key, String(value))
      }
      // 204 and 304 forbid a response body.
      const body = status === 204 || status === 304 ? null : Buffer.concat(chunks)
      resolve(new Response(body, { status, headers }))
    })
    response.on('error', (err) => {
      if (failed) return
      failed = true
      reject(err)
    })
  })
}

/** Buffer JSON bodies and destroy the owned socket when the caller aborts. */
export function createProxyFetch(proxyUrl: string): typeof fetch {
  const proxy = new URL(proxyUrl)
  const proxyPort = proxy.port === '' ? (proxy.protocol === 'https:' ? 443 : 80) : Number(proxy.port)
  const proxyTransport = proxy.protocol === 'https:' ? https.request : http.request
  const authorization = proxyAuthorization(proxy)

  const send = async (targetUrl: string, request: TunnelRequest, signal: AbortSignal | null | undefined, redirects: number): Promise<Response> => {
    const target = new URL(targetUrl)
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new Error(`unsupported protocol "${target.protocol}"`)
    }
    const secure = target.protocol === 'https:'
    const port = target.port === '' ? (secure ? 443 : 80) : Number(target.port)
    const response = secure
      ? await throughTunnel(target.hostname, port, request, signal)
      : await absoluteForm(targetUrl, request, signal)
    const location = response.headers.get('location')
    if (location !== null && [301, 302, 303, 307, 308].includes(response.status) && redirects < MAX_REDIRECTS) {
      const nextUrl = new URL(location, targetUrl)
      if (!isAllowedRedirect(target, nextUrl)) {
        throw new Error(`refused redirect from ${target.protocol} to ${nextUrl.protocol}`)
      }
      const method = response.status === 303 ? 'GET' : request.method
      const nextHeaders = sanitizeRedirectHeaders(target, nextUrl, request.headers)
      return await send(
        nextUrl.toString(),
        { ...request, method, headers: nextHeaders, path: nextUrl.pathname + nextUrl.search, body: method === request.method ? request.body : undefined },
        signal,
        redirects + 1,
      )
    }
    return response
  }

    /** Absolute-form requests let an HTTP proxy read the destination from the request line. */
  const absoluteForm = (targetUrl: string, request: TunnelRequest, signal?: AbortSignal | null): Promise<Response> => {
    return new Promise<Response>((resolve, reject) => {
      const headers = { ...request.headers }
      if (authorization !== undefined) headers['proxy-authorization'] = authorization
      const req = proxyTransport({
        host: proxy.hostname,
        port: proxyPort,
        method: request.method,
        path: targetUrl,
        headers,
      }, response => { collect(response).then(resolve, reject) })
      req.on('error', reject)
      const abort = (): void => { req.destroy(new Error('the request was aborted')) }
      if (signal !== null && signal !== undefined) {
        if (signal.aborted) { abort(); return }
        signal.addEventListener('abort', abort, { once: true })
        req.on('close', () => { signal.removeEventListener('abort', abort) })
      }
      if (request.body !== undefined) req.write(request.body)
      req.end()
    })
  }

    /** CONNECT creates an opaque tunnel for the destination TLS handshake. */
  const throughTunnel = (host: string, port: number, request: TunnelRequest, signal?: AbortSignal | null): Promise<Response> => {
    return new Promise<Response>((resolve, reject) => {
      const authority = host + ':' + String(port)
      const headers: Record<string, string> = { host: authority }
      if (authorization !== undefined) headers['proxy-authorization'] = authorization
      let settled = false
      let secured: tls.TLSSocket | undefined
      let outgoingReq: http.ClientRequest | undefined
      const cleanup = (): void => {
        if (signal !== null && signal !== undefined) signal.removeEventListener('abort', abort)
      }
      const succeed = (res: Response): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(res)
      }
      const fail = (error: unknown): void => {
        if (settled) return
        settled = true
        cleanup()
        outgoingReq?.destroy()
        secured?.destroy()
        connect.destroy()
        reject(error)
      }
      const abort = (): void => { fail(new Error('the request was aborted')) }
      const connect = proxyTransport({
        host: proxy.hostname,
        port: proxyPort,
        method: 'CONNECT',
        path: authority,
        headers,
      })
      if (signal !== null && signal !== undefined) {
        if (signal.aborted) { abort(); return }
        signal.addEventListener('abort', abort, { once: true })
      }
      connect.on('error', fail)
      connect.on('connect', (response, socket) => {
        if (settled) {
          socket.destroy()
          return
        }
        if (response.statusCode !== 200) {
          socket.destroy()
          fail(new Error('the proxy refused the tunnel (' + String(response.statusCode ?? 0) + ')'))
          return
        }
        secured = tls.connect({ socket, servername: host, ALPNProtocols: ['http/1.1'] })
        secured.on('error', fail)
        outgoingReq = https.request({
          host,
          port,
          path: request.path,
          method: request.method,
          headers: request.headers,
          createConnection: () => secured!,
        }, outgoing => { collect(outgoing).then(succeed, fail) })
        outgoingReq.on('error', fail)
        if (request.body !== undefined) outgoingReq.write(request.body)
        outgoingReq.end()
      })
      connect.end()
    })
  }

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const targetUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url
    const headers = headerRecord(init?.headers)
    const body = init?.body
    return await send(targetUrl, {
      method: init?.method ?? 'GET',
      path: (() => { const parsed = new URL(targetUrl); return parsed.pathname + parsed.search })(),
      headers,
      body: typeof body === 'string' ? body : body instanceof Uint8Array ? Buffer.from(body) : undefined,
    }, init?.signal, 0)
  }
}
