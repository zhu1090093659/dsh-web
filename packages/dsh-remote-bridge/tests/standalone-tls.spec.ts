import https from 'node:https'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { makeTestCertificate, parseTestCert } from './support/x509.ts'
import {
  makeStandaloneWssSocketOpener,
  openStandaloneTlsConnection,
  requestStandaloneJson,
  spkiPinOfCertificateDer,
  verifyStandalonePeerCertificate,
} from '../src/host/standalone-tls.ts'

interface RecordedRequest { readonly method: string; readonly url: string; readonly host: string | undefined; readonly body: string }

interface TlsFixture {
  readonly port: number
  readonly requests: RecordedRequest[]
  appBytes(): number
  connectionCount(): number
  close(): Promise<void>
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function startTlsServer(
  cert: ReturnType<typeof makeTestCertificate>,
  handler: (req: { method?: string; url?: string; headers: Record<string, string | string[] | undefined> }, body: string, res: { writeHead(s: number, h?: Record<string, string | number>): void; end(b?: string): void }) => void,
): Promise<TlsFixture> {
  const requests: RecordedRequest[] = []
  const sockets = new Set<import('node:stream').Duplex>()
  let appBytes = 0
  let connections = 0
  const server = https.createServer({ key: cert.privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: cert.certPem, minVersion: 'TLSv1.2' }, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const record = { method: req.method ?? '', url: req.url ?? '', host: req.headers.host, body }
      requests.push(record)
      handler({ method: req.method, url: req.url, headers: req.headers }, body, {
        writeHead: (status, headers) => { res.writeHead(status, headers) },
        end: data => { res.end(data) },
      })
    })
  })
  server.on('connection', (socket) => {
    connections += 1
    sockets.add(socket)
    socket.on('data', (chunk: Buffer) => { appBytes += chunk.length })
    socket.on('close', () => { sockets.delete(socket) })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  const fixture: TlsFixture = {
    port: (server.address() as AddressInfo).port,
    requests,
    appBytes: () => appBytes,
    connectionCount: () => connections,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => { server.close(() => resolve()) })
    },
  }
  cleanups.push(fixture.close)
  return fixture
}

async function startSilentTcpServer(): Promise<{ port: number; connections: number; close(): Promise<void> }> {
  const sockets = new Set<net.Socket>()
  const state = { port: 0, connections: 0 }
  const server = net.createServer((socket) => {
    state.connections += 1
    sockets.add(socket)
    socket.on('data', () => {})
    socket.on('error', () => {})
    socket.on('close', () => { sockets.delete(socket) })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  state.port = (server.address() as AddressInfo).port
  const close = async (): Promise<void> => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
  cleanups.push(close)
  return { get port() { return state.port }, get connections() { return state.connections }, close }
}

const now = Date.now()
const rootCert = makeTestCertificate({ commonName: 'Standalone Test Root CA', notBeforeMs: now - 60_000, notAfterMs: now + 3_600_000 })
const dnsCert = makeTestCertificate({
  commonName: 'relay.example.org', dnsSans: ['relay.example.org'],
  caKey: rootCert.privateKey, caName: 'Standalone Test Root CA',
  notBeforeMs: now - 60_000, notAfterMs: now + 3_600_000,
})
const ipCert = makeTestCertificate({ commonName: '203.0.113.10', ipSans: ['203.0.113.10'], notBeforeMs: now - 60_000, notAfterMs: now + 3_600_000 })
const v6Cert = makeTestCertificate({ commonName: '2001:db8::10', ipSans: ['2001:db8::10'], notBeforeMs: now - 60_000, notAfterMs: now + 3_600_000 })

function jsonResponder(status: number, body: unknown, extra: Record<string, string | number> = {}) {
  return (_req: unknown, _body: string, res: { writeHead(s: number, h?: Record<string, string | number>): void; end(b?: string): void }) => {
    res.writeHead(status, { 'content-type': 'application/json', ...extra })
    res.end(JSON.stringify(body))
  }
}

describe('standalone TLS identity and pinned HTTP transport', () => {
  it('operator verifies system-trusted DNS certificates with matching SNI Host header and exact claim body', async () => {
    // Given an HTTPS endpoint with a certificate signed by a trusted test root
    const server = await startTlsServer(dnsCert, jsonResponder(200, { ok: true, relay: 'standalone-v1' }))
    const origin = `wss://relay.example.org:${server.port}`
    // When opening a verified connection and issuing a JSON claim request
    const open = await openStandaloneTlsConnection({ publicOrigin: origin, ca: rootCert.certPem, dialHost: '127.0.0.1' })
    const res = await requestStandaloneJson({
      publicOrigin: origin, path: '/v1/relay/claim', method: 'PUT',
      body: JSON.stringify({ instanceId: 'a'.repeat(32), id: 'b'.repeat(16), secret: 'c'.repeat(43) }),
      ca: rootCert.certPem, dialHost: '127.0.0.1',
    })
    // Then TLS accepts the chain and HTTP reaches the exact path and authority with the exact body
    if (open.ok) open.socket.destroy()
    expect(open.ok).toBe(true)
    expect(res).toEqual({ ok: true, status: 200, body: { ok: true, relay: 'standalone-v1' } })
    expect(server.requests).toEqual([{
      method: 'PUT', url: '/v1/relay/claim', host: `relay.example.org:${server.port}`,
      body: JSON.stringify({ instanceId: 'a'.repeat(32), id: 'b'.repeat(16), secret: 'c'.repeat(43) }),
    }])
  })

  it('operator refuses untrusted roots and wrong DNS SANs before sending any application byte', async () => {
    // Given a self-signed server cert (not trusted by system roots) and a wrong-SAN cert
    const selfSigned = await startTlsServer(ipCert, jsonResponder(200, { ok: true }))
    const wrongDns = await startTlsServer(dnsCert, jsonResponder(200, { ok: true }))
    const beforeSelf = selfSigned.appBytes()
    const beforeWrong = wrongDns.appBytes()
    // When connecting with system trust against a self-signed leaf and a mismatched DNS name
    const untrusted = await requestStandaloneJson({
      publicOrigin: `wss://203.0.113.10:${selfSigned.port}`, path: '/healthz', method: 'GET', dialHost: '127.0.0.1',
    })
    const wrongSan = await openStandaloneTlsConnection({
      publicOrigin: `wss://wrong.example.org:${wrongDns.port}`, ca: rootCert.certPem, dialHost: '127.0.0.1',
    })
    // Then both fail at TLS and neither server receives an HTTP request byte
    expect(untrusted.ok).toBe(false)
    if (!untrusted.ok) expect(untrusted.error).toBe('tls-untrusted')
    expect(wrongSan).toEqual({ ok: false, error: 'san-mismatch' })
    expect(selfSigned.requests).toHaveLength(0)
    expect(selfSigned.appBytes()).toBe(beforeSelf)
    expect(wrongDns.requests).toHaveLength(0)
    expect(wrongDns.appBytes()).toBe(beforeWrong)
  })

  it('operator verifies IPv4 and bracketed IPv6 IP SANs and rejects mismatched or special IPv6 hosts', async () => {
    // Given IP SAN certificates for IPv4 and IPv6 addresses plus a wrong-IP certificate
    const v4Server = await startTlsServer(ipCert, jsonResponder(200, { ok: true }))
    const v6Server = await startTlsServer(v6Cert, jsonResponder(200, { ok: true }))
    const wrongIp = await startTlsServer(ipCert, jsonResponder(200, { ok: true }))
    // When requesting with IPv4, bracketed IPv6, wrong IP SAN and loopback or mapped IPv6
    const v4 = await requestStandaloneJson({
      publicOrigin: `wss://203.0.113.10:${v4Server.port}`, path: '/healthz', method: 'GET', pin: ipCert.pin, dialHost: '127.0.0.1',
    })
    const v6 = await requestStandaloneJson({
      publicOrigin: `wss://[2001:db8::10]:${v6Server.port}`, path: '/healthz', method: 'GET', pin: v6Cert.pin, dialHost: '127.0.0.1',
    })
    const wrong = await requestStandaloneJson({
      publicOrigin: `wss://203.0.113.99:${wrongIp.port}`, path: '/healthz', method: 'GET', pin: ipCert.pin, dialHost: '127.0.0.1',
    })
    // Then IPv4 and IPv6 with exact IP SAN pass while wrong SAN never emits HTTP
    expect(v4.ok).toBe(true)
    expect(v4Server.requests[0]?.host).toBe(`203.0.113.10:${v4Server.port}`)
    expect(v6.ok).toBe(true)
    expect(v6Server.requests[0]?.host).toBe(`[2001:db8::10]:${v6Server.port}`)
    expect(wrong).toMatchObject({ ok: false, status: 0, error: 'san-mismatch' })
    expect(wrongIp.appBytes()).toBe(0)
    expect(verifyStandalonePeerCertificate(v6Cert.certDer, { host: '::1' })).toEqual({ ok: false, error: 'mapped-or-special-ipv6' })
    expect(verifyStandalonePeerCertificate(ipCert.certDer, { host: '[::ffff:203.0.113.10]' })).toEqual({ ok: false, error: 'mapped-or-special-ipv6' })
  })

  it('operator enforces pin trust-anchor rules self-signature and P-256 without a CA', async () => {
    // Given a self-signed P-256 cert, a CA-issued cert sharing that key, a wrong pin and a P-384 cert
    const server = await startTlsServer(ipCert, jsonResponder(200, { ok: true }))
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const signedByOther = makeTestCertificate({
      commonName: '203.0.113.10', ipSans: ['203.0.113.10'], keyPair: pair,
      caKey: rootCert.privateKey, caName: 'Standalone Test Root CA',
    })
    const p384 = makeTestCertificate({ curve: 'secp384r1', commonName: '203.0.113.10', ipSans: ['203.0.113.10'] })
    const origin = `wss://203.0.113.10:${server.port}`
    // When connecting with exact pin, wrong pin, non-self-signed cert and P-384 or DNS pin origin
    const ok = await openStandaloneTlsConnection({ publicOrigin: origin, pin: ipCert.pin, dialHost: '127.0.0.1' })
    if (ok.ok) ok.socket.destroy()
    const wrongPinServer = await startTlsServer(ipCert, jsonResponder(200, { ok: true }))
    const wrongPin = await requestStandaloneJson({ publicOrigin: `wss://203.0.113.10:${wrongPinServer.port}`, path: '/healthz', method: 'GET', pin: signedByOther.pin, dialHost: '127.0.0.1' })
    const nonSelfVerdict = verifyStandalonePeerCertificate(signedByOther.certDer, { host: '203.0.113.10', pin: signedByOther.pin })
    const p384Verdict = verifyStandalonePeerCertificate(p384.certDer, { host: '203.0.113.10', pin: p384.pin })
    const dnsPin = await openStandaloneTlsConnection({ publicOrigin: `wss://relay.example.org:${server.port}`, pin: ipCert.pin, dialHost: '127.0.0.1' })
    // Then pin succeeds without CA while wrong pin emits zero app bytes and invalid pin anchors fail
    expect(ok.ok).toBe(true)
    expect(wrongPin).toMatchObject({ ok: false, error: 'pin-mismatch' })
    expect(wrongPinServer.appBytes()).toBe(0)
    expect(wrongPinServer.requests).toHaveLength(0)
    expect(nonSelfVerdict).toEqual({ ok: false, error: 'not-self-signed' })
    expect(p384Verdict).toEqual({ ok: false, error: 'pin-invalid' })
    expect(dnsPin).toEqual({ ok: false, error: 'pin-origin' })
  })

  it('operator enforces strict NotBefore NotAfter and exact NotAfter expiry boundary', () => {
    // Given a short-lived certificate with known validity window
    const from = now - 10_000
    const shortCert = makeTestCertificate({ commonName: '203.0.113.10', ipSans: ['203.0.113.10'], notBeforeMs: from, notAfterMs: now + 10_000 })
    const parsed = parseTestCert(shortCert.certDer)
    const certFrom = parsed.validFromDate.getTime()
    const to = parsed.validToDate.getTime()
    // When checking at exact NotAfter, before NotBefore, and inside the window
    const atTo = verifyStandalonePeerCertificate(shortCert.certDer, { host: '203.0.113.10', pin: shortCert.pin, nowMs: to })
    const afterTo = verifyStandalonePeerCertificate(shortCert.certDer, { host: '203.0.113.10', pin: shortCert.pin, nowMs: to + 1 })
    const beforeFrom = verifyStandalonePeerCertificate(shortCert.certDer, { host: '203.0.113.10', pin: shortCert.pin, nowMs: certFrom - 1 })
    const inside = verifyStandalonePeerCertificate(shortCert.certDer, { host: '203.0.113.10', pin: shortCert.pin, nowMs: to - 1000 })
    // Then exact NotAfter is already expired while to - 1 is valid
    expect(atTo).toEqual({ ok: false, error: 'cert-validity' })
    expect(afterTo).toEqual({ ok: false, error: 'cert-validity' })
    expect(beforeFrom).toEqual({ ok: false, error: 'cert-validity' })
    expect(inside).toEqual({ ok: true })
  })

  it('operator refuses system-trusted expired certificates without serving requests', async () => {
    // Given a CA-signed certificate already past NotAfter
    const expired = makeTestCertificate({
      commonName: 'relay.example.org', dnsSans: ['relay.example.org'],
      caKey: rootCert.privateKey, caName: 'Standalone Test Root CA',
      notBeforeMs: now - 120_000, notAfterMs: now - 60_000,
    })
    const server = await startTlsServer(expired, jsonResponder(200, { ok: true }))
    // When opening with system trust against that expired certificate
    const res = await requestStandaloneJson({
      publicOrigin: `wss://relay.example.org:${server.port}`, path: '/healthz', method: 'GET',
      ca: rootCert.certPem, dialHost: '127.0.0.1',
    })
    // Then expiry is reported and no HTTP request is served
    expect(res).toMatchObject({ ok: false, error: 'cert-validity' })
    expect(server.requests).toHaveLength(0)
  })

  it('operator refuses 3xx redirects without contacting the redirect target', async () => {
    // Given two HTTPS endpoints where the first answers 307 pointing at the second
    const target = await startTlsServer(ipCert, jsonResponder(200, { ok: true }))
    const redirector = await startTlsServer(ipCert, (_req, _body, res) => {
      res.writeHead(307, { location: `https://127.0.0.1:${target.port}/v1/relay/release` })
      res.end()
    })
    // When issuing a request that receives a 307 redirect
    const res = await requestStandaloneJson({
      publicOrigin: `wss://203.0.113.10:${redirector.port}`, path: '/v1/relay/release', method: 'POST', body: '{}',
      pin: ipCert.pin, dialHost: '127.0.0.1',
    })
    // Then redirect is refused without following to the target server
    expect(res).toEqual({ ok: false, status: 307, error: 'redirect-forbidden' })
    expect(target.connectionCount()).toBe(0)
    expect(target.requests).toHaveLength(0)
  })

  it('operator bounds responses allowlists paths and sanitizes hostile server error strings', async () => {
    // Given an endpoint returning oversized JSON, hostile error slugs, and a 429 retry hint
    const big = await startTlsServer(ipCert, jsonResponder(200, { pad: 'x'.repeat(8000) }))
    const hostile = await startTlsServer(ipCert, jsonResponder(500, { error: 'leak secret with spaces \u0000 token=' + 'q'.repeat(43) }))
    const throttled = await startTlsServer(ipCert, jsonResponder(429, { error: 'rate-limited', retryAfterMs: 2500 }))
    const forbiddenServer = await startTlsServer(ipCert, jsonResponder(200, { ok: true }))
    const originOf = (f: TlsFixture) => `wss://203.0.113.10:${f.port}`
    // When requesting all four endpoints and a disallowed path
    const tooLarge = await requestStandaloneJson({ publicOrigin: originOf(big), path: '/healthz', method: 'GET', pin: ipCert.pin, maxBytes: 1024, dialHost: '127.0.0.1' })
    const badSlug = await requestStandaloneJson({ publicOrigin: originOf(hostile), path: '/healthz', method: 'GET', pin: ipCert.pin, dialHost: '127.0.0.1' })
    const retry = await requestStandaloneJson({ publicOrigin: originOf(throttled), path: '/healthz', method: 'GET', pin: ipCert.pin, dialHost: '127.0.0.1' })
    const forbidden = await requestStandaloneJson({ publicOrigin: originOf(forbiddenServer), path: '/v1/relay/admin', method: 'GET', pin: ipCert.pin, dialHost: '127.0.0.1' })
    // Then size budget trips, hostile slug becomes generic http-500, retryAfterMs survives, path never dials
    expect(tooLarge).toEqual({ ok: false, status: 200, error: 'response-too-large' })
    expect(badSlug).toEqual({ ok: false, status: 500, error: 'http-500' })
    expect(retry).toEqual({ ok: false, status: 429, error: 'rate-limited', retryAfterMs: 2500 })
    expect(forbidden).toEqual({ ok: false, status: 0, error: 'path-forbidden' })
    expect(forbiddenServer.connectionCount()).toBe(0)
  })

  it('operator times out silent TCP TLS handshakes and unresponsive HTTP handlers', async () => {
    // Given a TCP peer that never answers TLS and an HTTPS handler that never answers HTTP
    const silent = await startSilentTcpServer()
    const hanging = await startTlsServer(ipCert, () => {})
    // When connecting with short transport and HTTP timeouts
    const tlsTimeout = await openStandaloneTlsConnection({ publicOrigin: `wss://203.0.113.10:${silent.port}`, pin: ipCert.pin, timeoutMs: 120, dialHost: '127.0.0.1' })
    const httpTimeout = await requestStandaloneJson({
      publicOrigin: `wss://203.0.113.10:${hanging.port}`, path: '/healthz', method: 'GET', pin: ipCert.pin, timeoutMs: 180, dialHost: '127.0.0.1',
    })
    // Then both return static timeout errors
    expect(tlsTimeout).toEqual({ ok: false, error: 'timeout' })
    expect(httpTimeout).toEqual({ ok: false, status: 0, error: 'timeout' })
    expect(silent.connections).toBe(1)
  })

  it('operator guards WSS opener protocol origin and pin and SPKI pin helpers', async () => {
    // Given a valid pinned WSS endpoint and an opener bound to its pin
    const server = await startTlsServer(ipCert, (_req, _body, res) => { res.writeHead(101); res.end() })
    const pinOpener = makeStandaloneWssSocketOpener({ pin: ipCert.pin, dialHost: '127.0.0.1' })
    const goodTarget = new URL(`wss://203.0.113.10:${server.port}/__relay/connector?id=abcdefghijklmnop`)
    // When dialing valid wss and invalid ws, loopback origin, or wrong pin targets
    const socket = await pinOpener(goodTarget, 2000)
    socket.destroy()
    const plainWs = await pinOpener(new URL(`ws://203.0.113.10:${server.port}/__relay/connector`), 500).then(() => 'ok', (error: Error) => error.message)
    const loopOrigin = await pinOpener(new URL(`wss://127.0.0.1:${server.port}/__relay/connector`), 500).then(() => 'ok', (error: Error) => error.message)
    const badPinOpener = makeStandaloneWssSocketOpener({ pin: 'A'.repeat(43), dialHost: '127.0.0.1' })
    const badPin = await badPinOpener(goodTarget, 1000).then(() => 'ok', (error: Error) => error.message)
    // Then only valid wss with canonical origin and matching pin opens a socket; helper hashes SPKI
    expect(plainWs).toBe('standalone-wss-required')
    expect(loopOrigin).toBe('origin-invalid')
    expect(badPin).toBe('pin-mismatch')
    expect(spkiPinOfCertificateDer(ipCert.certDer)).toBe(ipCert.pin)
    expect(spkiPinOfCertificateDer(Buffer.from('not a certificate'))).toBeUndefined()
  })
})
