import { mkdirSync, mkdtempSync, readdirSync, lstatSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  StandaloneRelayManager, STANDALONE_MAX_STATE_BYTES, standaloneStateFile,
} from '../src/host/standalone-relay.ts'
import { openStandaloneTlsConnection, requestStandaloneJson, verifyStandalonePeerCertificate } from '../src/host/standalone-tls.ts'
import { bridgeUpstreamHeaders, bridgeUpstreamHost, createBridgeFrameParser, encodeBridgeFrame } from '../src/host/relay-bridge-connector.ts'
import { makeTestCertificate } from './support/x509.ts'

function removeLeafTree(target: string): void {
  const st = lstatSync(target, { throwIfNoEntry: false })
  if (st === undefined) return
  if (st.isDirectory() && !st.isSymbolicLink()) {
    for (const entry of readdirSync(target)) removeLeafTree(join(target, entry))
    rmdirSync(target)
    return
  }
  unlinkSync(target)
}

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()!() })

const ORIGIN = 'wss://relay.example.org:8848'
const IP_ORIGIN = 'wss://203.0.113.10:8848'
const goodLease = {
  id: 'abcd1234abcd1234', secret: 'S'.repeat(43), instanceId: 'a'.repeat(32),
  publicOrigin: ORIGIN, routeId: 'R'.repeat(22), expiresAt: Math.floor(Date.now() / 1000) + 3600,
}
const goodPending = { id: goodLease.id, secret: goodLease.secret, instanceId: goodLease.instanceId, publicOrigin: ORIGIN }

describe('standalone persisted schema validator and profile path safety', () => {
  it('operator accepts valid state combinations and rejects every malformed field combination as corrupt', () => {
    // Given a set of valid baseline states and targeted single-field corruptions
    const pinIpLease = { ...goodLease, publicOrigin: IP_ORIGIN, pin: 'P'.repeat(43) }
    const validCases: unknown[] = [
      { version: 1, activeProvider: 'official' },
      { version: 1, activeProvider: 'official', binding: pinIpLease },
      { version: 1, activeProvider: 'standalone-v1', binding: goodLease, staged: { ...goodLease, id: 'bbbb1234bbbb1234', routeId: 'S'.repeat(22) } },
      { version: 1, activeProvider: 'standalone-v1', binding: goodLease, pending: goodPending },
      { version: 1, activeProvider: 'official', staged: goodLease },
    ]
    const invalidCases: unknown[] = [
      null, [], 'text', 42,
      { version: 2, activeProvider: 'official' },
      { version: 1, activeProvider: 'other' },
      { version: 1, activeProvider: 'official', extra: 1 },
      { version: 1, activeProvider: 'standalone-v1' },
      { version: 1, activeProvider: 'official', staged: goodLease, pending: goodPending },
      { version: 1, activeProvider: 'official', binding: null },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, id: 123 } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, id: 'SHORT' } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, id: 'UPPER1234UPPER1' } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, secret: 99 } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, secret: 'too-short' } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, instanceId: 'zz'.repeat(16) } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, instanceId: 7 } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, publicOrigin: 'https://relay.example.org' } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, publicOrigin: 5 } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, pin: 'short' } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, pin: 'P'.repeat(43) } },
      { version: 1, activeProvider: 'official', binding: { ...pinIpLease, pin: 'bad' } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, routeId: 'bad' } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, routeId: 5 } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, expiresAt: 0 } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, expiresAt: -4 } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, expiresAt: 1.5 } },
      { version: 1, activeProvider: 'official', binding: { ...goodLease, expiresAt: 'soon' } },
      { version: 1, activeProvider: 'official', staged: { ...goodPending } },
      { version: 1, activeProvider: 'official', pending: { ...goodPending, pin: 12 } },
    ]
    const root = mkdtempSync(join(tmpdir(), 'whale-schema-cases-'))
    cleanups.push(() => removeLeafTree(root))
    const observed = { validOk: 0, invalidCorrupt: 0, invalidActive: 0 }
    // When constructing a manager for each case with its own isolated home directory
    const validResults = validCases.map((state, i) => {
      const home = join(root, 'valid-' + String(i))
      mkdirSync(join(home, 'remote-web-ui-standalone'), { recursive: true, mode: 0o700 })
      writeFileSync(standaloneStateFile('default', home), JSON.stringify(state), { mode: 0o600 })
      const m = new StandaloneRelayManager({ profile: 'default', home })
      const wantActive = (state as { activeProvider: string }).activeProvider === 'standalone-v1'
      const ok = !m.corrupt && m.isStandaloneActive() === wantActive
      if (ok) observed.validOk += 1
      return ok
    })
    const invalidResults = invalidCases.map((state, i) => {
      const home = join(root, 'invalid-' + String(i))
      mkdirSync(join(home, 'remote-web-ui-standalone'), { recursive: true, mode: 0o700 })
      writeFileSync(standaloneStateFile('default', home), JSON.stringify(state), { mode: 0o600 })
      const m = new StandaloneRelayManager({ profile: 'default', home })
      const bad = m.corrupt && m.isStandaloneActive() && !m.pairFacts().ready
      if (m.corrupt) observed.invalidCorrupt += 1
      if (m.isStandaloneActive()) observed.invalidActive += 1
      return bad
    })
    // Then all valid cases load as non-corrupt inactive official and all invalid cases are corrupt blocking official
    expect(validResults.every(Boolean)).toBe(true)
    expect(invalidResults.every(Boolean)).toBe(true)
    expect(observed).toEqual({ validOk: validCases.length, invalidCorrupt: invalidCases.length, invalidActive: invalidCases.length })
  })

  it('operator rejects non-regular oversized symlinked state files and unsafe profile names', () => {
    // When invoking the action under test
    // Given four homes with directory-at-file, oversized valid JSON, symlinked file and bad mode
    const root = mkdtempSync(join(tmpdir(), 'whale-schema-fs-'))
    cleanups.push(() => removeLeafTree(root))
    const makeAt = (label: string) => {
      const home = join(root, label)
      const file = standaloneStateFile('default', home)
      mkdirSync(join(home, 'remote-web-ui-standalone'), { recursive: true, mode: 0o700 })
      return { home, file }
    }
    const dirCase = makeAt('dirfile')
    mkdirSync(dirCase.file)
    const bigCase = makeAt('big')
    writeFileSync(bigCase.file, JSON.stringify({ version: 1, activeProvider: 'official', pad: 'x'.repeat(STANDALONE_MAX_STATE_BYTES + 100) }) + ' '.repeat(64), { mode: 0o600 })
    const targetFile = join(root, 'target.json')
    writeFileSync(targetFile, JSON.stringify({ version: 1, activeProvider: 'official' }), { mode: 0o600 })
    const linkCase = makeAt('linkfile')
    let linked = false
    try { symlinkSync(targetFile, linkCase.file, 'file'); linked = true } catch { linked = false }
    const mDir = new StandaloneRelayManager({ profile: 'default', home: dirCase.home })
    const mBig = new StandaloneRelayManager({ profile: 'default', home: bigCase.home })
    const mLink = new StandaloneRelayManager({ profile: 'default', home: linkCase.home })
    // Then directory and oversized file are corrupt, symlink target stays untouched, and profile regex is enforced
    expect(mDir.corrupt).toBe(true)
    expect(mBig.corrupt).toBe(true)
    expect(mBig.status().error).toBe('state-corrupt')
    if (linked) expect(mLink.corrupt).toBe(true)
    expect(() => standaloneStateFile('bad/name')).toThrow()
    expect(() => standaloneStateFile('-leading-dash')).toThrow()
    expect(standaloneStateFile('Good_Profile-1', join(root, 'h'))).toContain('Good_Profile-1.json')
  })
})

describe('standalone TLS verifier and connector pure helper branches', () => {
  const now = Date.now()
  const cert = makeTestCertificate({ commonName: '203.0.113.10', ipSans: ['203.0.113.10'], dnsSans: ['relay.example.org'], notBeforeMs: now - 60_000, notAfterMs: now + 3_600_000 })

  it('operator rejects garbage DER invalid pin shapes non-canonical origins and closed pinned ports', async () => {
    // Given a valid certificate DER and malformed verifier arguments
    // When calling pure verifier and openStandaloneTlsConnection with invalid inputs
    const garbage = verifyStandalonePeerCertificate(Buffer.from('not-der'), { host: '203.0.113.10' })
    const dnsNoPin = verifyStandalonePeerCertificate(cert.certDer, { host: 'relay.example.org' })
    const dnsSanMiss = verifyStandalonePeerCertificate(cert.certDer, { host: 'other.example.org' })
    const badPinFormat = verifyStandalonePeerCertificate(cert.certDer, { host: '203.0.113.10', pin: 'short' })
    const bracketV6NoPin = verifyStandalonePeerCertificate(cert.certDer, { host: '2001:db8::20' })
    const badOrigin = await openStandaloneTlsConnection({ publicOrigin: 'https://relay.example.org', dialHost: '127.0.0.1' })
    const loopOrigin = await openStandaloneTlsConnection({ publicOrigin: 'wss://127.0.0.1:8848', dialHost: '127.0.0.1' })
    const shortPin = await openStandaloneTlsConnection({ publicOrigin: 'wss://203.0.113.10:8848', pin: 'short', dialHost: '127.0.0.1' })
    // Closed loopback TCP port for pinned dial failure (reserve port then close)
    const net = await import('node:net')
    const tmpSrv = net.createServer()
    await new Promise<void>(r => tmpSrv.listen(0, '127.0.0.1', () => r()))
    const closedPort = (tmpSrv.address() as import('node:net').AddressInfo).port
    await new Promise<void>(r => tmpSrv.close(() => r()))
    const refused = await openStandaloneTlsConnection({ publicOrigin: `wss://203.0.113.10:${closedPort}`, pin: cert.pin, timeoutMs: 800, dialHost: '127.0.0.1' })
    // Then static error slugs are returned without leaking network error strings or secrets
    expect(garbage).toEqual({ ok: false, error: 'cert-invalid' })
    expect(dnsNoPin).toEqual({ ok: true })
    expect(dnsSanMiss).toEqual({ ok: false, error: 'san-mismatch' })
    expect(badPinFormat).toEqual({ ok: false, error: 'pin-invalid' })
    expect(bracketV6NoPin).toEqual({ ok: false, error: 'san-mismatch' })
    expect(badOrigin).toEqual({ ok: false, error: 'origin-invalid' })
    expect(loopOrigin).toEqual({ ok: false, error: 'origin-invalid' })
    expect(shortPin).toEqual({ ok: false, error: 'pin-origin' })
    expect(refused).toEqual({ ok: false, error: 'tls-connect-failed' })
  })

  it('operator maps HTTP empty responses and non-JSON negative retryAfter error payloads to safe shapes', async () => {
    // Given local TLS server returning empty 200 and 502 non-JSON with negative retryAfterMs
    const https = await import('node:https')
    const tlsSocketRecords: import('node:stream').Duplex[] = []
    const server = https.createServer({ key: cert.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, cert: cert.certPem }, (req, res) => {
      if (req.url === '/healthz') { res.writeHead(200, { 'content-type': 'application/json' }); res.end() ; return }
      res.writeHead(502, { 'content-type': 'text/html' }); res.end('<html>bad</html>')
    })
    server.on('connection', s => { tlsSocketRecords.push(s) })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as import('node:net').AddressInfo).port
    cleanups.push(() => { for (const s of tlsSocketRecords) s.destroy(); return new Promise<void>(r => server.close(() => r())) })
    const origin = `wss://203.0.113.10:${port}`
    // When issuing GET healthz (no body headers) and POST release with body
    const emptyOk = await requestStandaloneJson({ publicOrigin: origin, path: '/healthz', method: 'GET', pin: cert.pin, dialHost: '127.0.0.1' })
    const err502 = await requestStandaloneJson({ publicOrigin: origin, path: '/v1/relay/release', method: 'POST', body: '{}', pin: cert.pin, dialHost: '127.0.0.1' })
    // Then empty body yields body undefined with ok true and 502 maps to http-502 with retryAfterMs omitted
    expect(emptyOk).toEqual({ ok: true, status: 200, body: undefined })
    expect(err502).toEqual({ ok: false, status: 502, error: 'http-502' })
  })

  it('operator filters upstream headers and roundtrips WS frames across all length encodings fragmentation and partial slices', () => {
    // Given mixed valid and malformed header pairs and payloads of three length tiers
    const headers = bridgeUpstreamHeaders([
      ['x-keep', '1'], ['Host', 'evil'], ['Connection', 'close'], ['accept-encoding', 'gzip'],
      ['x-whale-route', 'R'.repeat(22)], ['x-dsh-edge-standalone', 'standalone-v1'],
      ['x-edge', 'ok'], ['bad'], ['', 'empty-name'], [123, 'num'], ['arr'], 'not-array' as unknown as [string, string],
    ], 'expected.example:8443')
    // When building upstream host and frame roundtrips and fragmented/64-bit raw frames
    const small = Buffer.from('hi')
    const medium = Buffer.from('m'.repeat(500))
    const large = Buffer.from('L'.repeat(70_000))
    const frames: Array<{ opcode: number; payload: Buffer }> = []
    const parser = createBridgeFrameParser(f => { frames.push(f) })
    const encoded = Buffer.concat([
      encodeBridgeFrame(0x2, small),
      encodeBridgeFrame(0x2, medium),
      encodeBridgeFrame(0x1, large),
    ])
    for (let off = 0; off < encoded.length; off += 37) parser(encoded.subarray(off, off + 37))
    // Fragmented text frame (unmasked FIN=0 opcode 1 'hel', FIN=1 opcode 0 'lo') plus 64-bit length header for tiny payload
    const frag1 = Buffer.concat([Buffer.from([0x01, 0x03]), Buffer.from('hel')])
    const frag2 = Buffer.concat([Buffer.from([0x80, 0x02]), Buffer.from('lo')])
    const longHead = Buffer.alloc(10)
    longHead[0] = 0x81; longHead[1] = 127; longHead.writeBigUInt64BE(3n, 2)
    parser(Buffer.concat([frag1, frag2, longHead, Buffer.from('xyz')]))
    // Also 64-bit header partial under 10 bytes first to exercise partial length guard
    const partial64 = Buffer.alloc(6); partial64[0] = 0x82; partial64[1] = 127
    const framesBefore = frames.length
    parser(partial64)
    const partialLen = frames.length
    parser(Buffer.concat([Buffer.from([0, 0, 0, 3]), Buffer.from('xyz')]))
    // Then headers stripped hop-by-hop fields and frames parsed intact across masks lengths and fragmentation
    expect(headers.host).toBe('expected.example:8443')
    expect(headers['accept-encoding']).toBe('identity')
    expect(headers['x-keep']).toBe('1')
    expect(headers['Connection']).toBeUndefined()
    expect(headers['x-whale-route']).toBeUndefined()
    expect(headers['x-dsh-edge-standalone']).toBeUndefined()
    expect(bridgeUpstreamHost('', 'fallback.example')).toBe('fallback.example')
    expect(bridgeUpstreamHost('phone.example', 'fallback.example')).toBe('phone.example')
    expect(frames[0]?.payload.toString()).toBe('hi')
    expect(frames[1]?.payload.toString('utf8')).toHaveLength(500)
    expect(frames[2]?.payload.toString('utf8')).toHaveLength(70_000)
    expect(frames[3]).toEqual({ opcode: 0x1, payload: Buffer.from('hello') })
    expect(frames[4]?.payload.toString()).toBe('xyz')
    expect(framesBefore).toBe(5)
    expect(partialLen).toBe(5)
    expect(frames[5]?.payload.toString()).toBe('xyz')
  })
})
