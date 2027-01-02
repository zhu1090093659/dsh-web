import { createHash, timingSafeEqual, X509Certificate, type KeyObject } from 'node:crypto'
import http from 'node:http'
import { isIP } from 'node:net'
import tls from 'node:tls'
import { STANDALONE_PIN_RE, isCanonicalStandaloneOrigin } from '../core/standalone.ts'

export type StandaloneCaInput = string | Buffer | ReadonlyArray<string | Buffer>

export interface StandaloneTlsConnectOptions {
  readonly publicOrigin: string
  readonly pin?: string
  readonly timeoutMs?: number
  // Test seam for simulating a system-trusted CA; production passes system roots only.
  readonly ca?: StandaloneCaInput
  // Test-only TCP dial address override; SNI, IP SAN, pin and HTTP Host still bind to publicOrigin.
  readonly dialHost?: string
}

const SAFE_SERVER_ERROR_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const ALLOWED_HTTPS_PATHS: ReadonlySet<string> = new Set(['/healthz', '/v1/relay/claim', '/v1/relay/release'])
export const STANDALONE_HTTP_TIMEOUT_MS = 10_000
export const STANDALONE_MAX_RESPONSE_BYTES = 65_536

function isP256Key(key: KeyObject): boolean {
  return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1'
}

export function spkiPinOfKey(key: KeyObject): string {
  const der = key.export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(der).digest('base64url')
}

export function spkiPinOfCertificateDer(rawCertDer: Buffer): string | undefined {
  try {
    const cert = new X509Certificate(rawCertDer)
    return spkiPinOfKey(cert.publicKey)
  } catch { return undefined }
}

export function verifyStandalonePeerCertificate(
  rawCertDer: Buffer,
  expected: { readonly host: string; readonly pin?: string; readonly nowMs?: number },
): { ok: true } | { ok: false; error: string } {
  let cert: X509Certificate
  try { cert = new X509Certificate(rawCertDer) } catch { return { ok: false, error: 'cert-invalid' } }
  const nowMs = expected.nowMs ?? Date.now()
  const from = cert.validFromDate.getTime()
  const to = cert.validToDate.getTime()
  if (Number.isNaN(from) || Number.isNaN(to) || nowMs < from || nowMs >= to) return { ok: false, error: 'cert-validity' }
  const cleanHost = expected.host.startsWith('[') && expected.host.endsWith(']') ? expected.host.slice(1, -1) : expected.host
  const family = isIP(cleanHost)
  if (family === 6 && cleanHost.toLowerCase().startsWith('::')) return { ok: false, error: 'mapped-or-special-ipv6' }
  if (family !== 0) {
    if (cert.checkIP(cleanHost) === undefined) return { ok: false, error: 'san-mismatch' }
  } else if (cert.checkHost(cleanHost) === undefined) {
    return { ok: false, error: 'san-mismatch' }
  }
  if (expected.pin !== undefined) {
    if (!STANDALONE_PIN_RE.test(expected.pin) || !isP256Key(cert.publicKey)) return { ok: false, error: 'pin-invalid' }
    if (cert.subject !== cert.issuer || !cert.verify(cert.publicKey)) return { ok: false, error: 'not-self-signed' }
    const expectedBytes = Buffer.from(expected.pin, 'base64url')
    if (expectedBytes.length !== 32) return { ok: false, error: 'pin-invalid' }
    const spki = cert.publicKey.export({ type: 'spki', format: 'der' })
    const digest = createHash('sha256').update(spki).digest()
    if (!timingSafeEqual(digest, expectedBytes)) return { ok: false, error: 'pin-mismatch' }
  }
  return { ok: true }
}
function mappedTlsErrorCode(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code ?? '') : ''
  if (code.includes('ALTNAME') || code.includes('HOSTNAME') || code.includes('IP_ADDRESS')) return 'san-mismatch'
  if (code.includes('EXPIRED') || code.includes('NOT_YET_VALID') || code.includes('VALID')) return 'cert-validity'
  if (code.startsWith('SELF_SIGNED') || code.startsWith('UNABLE_TO') || code.startsWith('DEPTH_ZERO') || code.includes('CERT')) return 'tls-untrusted'
  return 'tls-connect-failed'
}

export async function openStandaloneTlsConnection(
  options: StandaloneTlsConnectOptions,
): Promise<{ ok: true; socket: tls.TLSSocket } | { ok: false; error: string }> {
  if (!isCanonicalStandaloneOrigin(options.publicOrigin)) return { ok: false, error: 'origin-invalid' }
  const url = new URL(options.publicOrigin)
  const hostClean = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname
  if (options.pin !== undefined && (!STANDALONE_PIN_RE.test(options.pin) || isIP(hostClean) === 0)) {
    return { ok: false, error: 'pin-origin' }
  }
  const port = Number(url.port === '' ? '443' : url.port)
  const family = isIP(hostClean)
  const pinned = options.pin !== undefined
  const connectOptions: tls.ConnectionOptions = {
    host: options.dialHost ?? hostClean,
    port,
    ALPNProtocols: ['http/1.1'],
    ...(family === 0 ? { servername: hostClean } : {}),
    rejectUnauthorized: !pinned,
    ...(options.ca !== undefined && !pinned ? { ca: options.ca as string | Buffer | Array<string | Buffer> } : {}),
    ...(pinned ? {} : { checkServerIdentity: (_name: string, cert: tls.PeerCertificate) => tls.checkServerIdentity(hostClean, cert) }),
  }
  const timeoutMs = options.timeoutMs ?? STANDALONE_HTTP_TIMEOUT_MS

  return await new Promise(resolve => {
    let settled = false
    const socket = tls.connect(connectOptions)
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve({ ok: false, error: 'timeout' })
    }, timeoutMs)
    timer.unref?.()
    const finish = (value: { ok: true; socket: tls.TLSSocket } | { ok: false; error: string }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('error', onError)
      if (!value.ok) socket.destroy()
      resolve(value)
    }
    const onError = (error: Error): void => {
      finish({ ok: false, error: pinned ? 'tls-connect-failed' : mappedTlsErrorCode(error) })
    }
    socket.once('error', onError)
    socket.once('secureConnect', () => {
      if (settled) return
      try {
        const peer = socket.getPeerCertificate()
        if (peer === undefined || peer.raw === undefined || peer.raw.length === 0) {
          finish({ ok: false, error: 'cert-invalid' })
          return
        }
        const verdict = verifyStandalonePeerCertificate(peer.raw, {
          host: hostClean,
          nowMs: Date.now(),
          ...(options.pin === undefined ? {} : { pin: options.pin }),
        })
        if (!verdict.ok) {
          finish({ ok: false, error: verdict.error })
          return
        }
      } catch {
        finish({ ok: false, error: 'cert-invalid' })
        return
      }
      socket.off('error', onError)
      finish({ ok: true, socket })
    })
  })
}

class VerifiedSocketAgent extends http.Agent {
  readonly #socket: tls.TLSSocket
  constructor(socket: tls.TLSSocket) {
    super({ keepAlive: false, maxSockets: 1 })
    this.#socket = socket
  }
  override createConnection(): tls.TLSSocket {
    return this.#socket
  }
}

export type StandaloneJsonResponse =
  | { readonly ok: true; readonly status: number; readonly body: unknown }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly retryAfterMs?: number }

export async function requestStandaloneJson(options: {
  readonly publicOrigin: string
  readonly path: string
  readonly method: 'GET' | 'PUT' | 'POST'
  readonly body?: string
  readonly pin?: string
  readonly timeoutMs?: number
  readonly maxBytes?: number
  readonly ca?: StandaloneCaInput
  readonly dialHost?: string
}): Promise<StandaloneJsonResponse> {
  if (!ALLOWED_HTTPS_PATHS.has(options.path)) return { ok: false, status: 0, error: 'path-forbidden' }
  const timeoutMs = options.timeoutMs ?? STANDALONE_HTTP_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? STANDALONE_MAX_RESPONSE_BYTES
  const connected = await openStandaloneTlsConnection({
    publicOrigin: options.publicOrigin,
    timeoutMs,
    ...(options.pin === undefined ? {} : { pin: options.pin }),
    ...(options.ca === undefined ? {} : { ca: options.ca }),
    ...(options.dialHost === undefined ? {} : { dialHost: options.dialHost }),
  })
  if (!connected.ok) return { ok: false, status: 0, error: connected.error }
  const socket = connected.socket
  const url = new URL(options.publicOrigin)
  const body = options.body
  const headers: Record<string, string | number> = {
    host: url.host,
    connection: 'close',
    accept: 'application/json',
    ...(body !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body, 'utf8') } : {}),
  }

  return await new Promise<StandaloneJsonResponse>(resolve => {
    let finished = false
    let req: http.ClientRequest | undefined
    const timer = setTimeout(() => {
      if (finished) return
      finished = true
      req?.destroy()
      socket.destroy()
      resolve({ ok: false, status: 0, error: 'timeout' })
    }, timeoutMs)
    timer.unref?.()
    const done = (value: StandaloneJsonResponse): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve(value)
    }
    req = http.request({
      host: url.hostname,
      port: Number(url.port === '' ? '443' : url.port),
      path: options.path,
      method: options.method,
      headers,
      agent: new VerifiedSocketAgent(socket),
    }, response => {
      const status = response.statusCode ?? 0
      if (status >= 300 && status < 400) {
        response.destroy()
        socket.destroy()
        done({ ok: false, status, error: 'redirect-forbidden' })
        return
      }
      const chunks: Buffer[] = []
      let total = 0
      let overflow = false
      response.on('data', (chunk: Buffer) => {
        if (overflow) return
        total += chunk.length
        if (total > maxBytes) {
          overflow = true
          response.destroy()
          socket.destroy()
          done({ ok: false, status, error: 'response-too-large' })
          return
        }
        chunks.push(chunk)
      })
      response.on('error', () => {
        socket.destroy()
        done({ ok: false, status: 0, error: 'network-error' })
      })
      response.on('end', () => {
        if (overflow) return
        const text = Buffer.concat(chunks, total).toString('utf8')
        let parsed: unknown
        try { parsed = text === '' ? undefined : JSON.parse(text) } catch { parsed = undefined }
        if (status >= 200 && status < 300) {
          done({ ok: true, status, body: parsed })
          return
        }
        const row = typeof parsed === 'object' && parsed !== null ? parsed as { error?: unknown; retryAfterMs?: unknown } : {}
        const error = typeof row.error === 'string' && SAFE_SERVER_ERROR_RE.test(row.error) ? row.error : 'http-' + String(status)
        const retryAfterMs = typeof row.retryAfterMs === 'number' && Number.isFinite(row.retryAfterMs) && row.retryAfterMs >= 0 ? row.retryAfterMs : undefined
        done({ ok: false, status, error, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) })
      })
    })
    req.on('error', () => {
      socket.destroy()
      done({ ok: false, status: 0, error: 'network-error' })
    })
    req.end(body)
  })
}

export function makeStandaloneWssSocketOpener(options: { readonly pin?: string; readonly ca?: StandaloneCaInput; readonly dialHost?: string } = {}): (target: URL, timeoutMs: number) => Promise<import('node:net').Socket> {
  return async (target, timeoutMs) => {
    if (target.protocol !== 'wss:') throw new Error('standalone-wss-required')
    const publicOrigin = 'wss://' + target.host
    if (!isCanonicalStandaloneOrigin(publicOrigin)) throw new Error('origin-invalid')
    const connected = await openStandaloneTlsConnection({
      publicOrigin,
      timeoutMs,
      ...(options.pin === undefined ? {} : { pin: options.pin }),
      ...(options.ca === undefined ? {} : { ca: options.ca }),
      ...(options.dialHost === undefined ? {} : { dialHost: options.dialHost }),
    })
    if (!connected.ok) throw new Error(connected.error)
    return connected.socket
  }
}
