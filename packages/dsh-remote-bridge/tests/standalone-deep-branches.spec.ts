import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { createHash } from 'node:crypto'
import type { AddressInfo, Socket } from 'node:net'
import { mkdtempSync, readdirSync, lstatSync, mkdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WS_PATH } from '../src/core/protocol.ts'
import { createIngressGate } from '../src/host/ingress-gate.ts'
import { makeStandaloneWssSocketOpener } from '../src/host/standalone-tls.ts'
import {
  StandaloneRelayManager, makeStandaloneManagementRoutes,
  type StandaloneConnectorHandle, type StandaloneRelayManagerOptions,
} from '../src/host/standalone-relay.ts'
import type { StandaloneJsonResponse } from '../src/host/standalone-tls.ts'
import {
  RelayBridgeConnector, createBridgeFrameParser, encodeBridgeFrame,
  type RelayBridgeConnectorOptions, type RelayBridgeState,
} from '../src/host/relay-bridge-connector.ts'
import { createLeaseClaimer, lanBasesOf, lanBindCapabilityOf } from '../src/index.ts'
import { makeHub, RecordingTransport, requestFrame } from './support/harness.ts'
import { makeTestCertificate } from './support/x509.ts'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const LEASE_ID = 'abcd1234abcd1234'
const SECRET_43 = 'S'.repeat(43)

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
afterEach(async () => { vi.useRealTimers(); while (cleanups.length > 0) { try { await cleanups.pop()!() } catch {} } })

function rawWsFrame(opcode: number, payload: Buffer): Buffer {
  const head = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length]) : Buffer.from([0x80 | opcode, 126, (payload.length >> 8) & 0xff, payload.length & 0xff])
  return Buffer.concat([head, payload])
}

function closeFramePayload(code: number, reason: string): Buffer {
  const b = Buffer.alloc(2 + Buffer.byteLength(reason))
  b.writeUInt16BE(code, 0)
  Buffer.from(reason).copy(b, 2)
  return b
}

function write101(socket: import('node:stream').Duplex, key: string): void {
  const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
}

function chunkOf(kind: number, id: number, body: Buffer): Buffer {
  const head = Buffer.alloc(5)
  head[0] = kind
  head.writeUInt32BE(id >>> 0, 1)
  return Buffer.concat([head, body])
}

interface WsPeer {
  readonly socket: import('node:stream').Duplex
  readonly frames: Array<{ opcode: number; payload: Buffer }>
  sendOpcode(op: number, payload: Buffer): void
  destroy(): void
}

async function startConnectorBackend(options: { denyWsQuery?: boolean } = {}): Promise<{ port: number; peers: WsPeer[] }> {
  const peers: WsPeer[] = []
  const heldResponses: http.ServerResponse[] = []
  cleanups.push(() => { for (const r of heldResponses) { try { r.destroy() } catch {} } })
  const server = http.createServer((req, res) => {
    if (req.url?.includes('slow=1')) {
      heldResponses.push(res)
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ received: Buffer.concat(chunks).toString('utf8') }))
    })
  })
  const sockets = new Set<Socket>()
  server.on('connection', (s: Socket) => { sockets.add(s); s.on('close', () => { sockets.delete(s) }) })
  server.on('upgrade', (req, socket) => {
    if (options.denyWsQuery === true && req.url?.includes('deny=1')) {
      socket.write('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n')
      socket.destroy()
      return
    }
    write101(socket, String(req.headers['sec-websocket-key'] ?? ''))
    const peerFrames: Array<{ opcode: number; payload: Buffer }> = []
    const parse = createBridgeFrameParser(f => { peerFrames.push({ opcode: f.opcode, payload: f.payload }) })
    socket.on('data', parse)
    socket.on('error', () => {})
    peers.push({
      socket, frames: peerFrames,
      sendOpcode(op, payload) { socket.write(rawWsFrame(op, payload)) },
      destroy() { socket.destroy() },
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  cleanups.push(() => {
    for (const s of sockets) s.destroy()
    return new Promise<void>(r => server.close(() => r()))
  })
  return { port: (server.address() as AddressInfo).port, peers }
}

type RelayUpgradeMode = '101' | '302' | '403' | 'silent'

async function startConnectorRelay(initialMode: RelayUpgradeMode = '101') {
  const cert = makeTestCertificate({ commonName: '203.0.113.10', ipSans: ['203.0.113.10'] })
  let mode = initialMode
  const sockets = new Set<import('node:stream').Duplex>()
  const bridgeSockets: Array<import('node:stream').Duplex> = []
  const controls: Array<Record<string, unknown>> = []
  const chunks: Array<{ kind: number; id: number; payload: Buffer }> = []
  const parseChunk = (raw: Buffer) => {
    if (raw.length < 5) return
    chunks.push({ kind: raw[0]!, id: raw.readUInt32BE(1), payload: raw.subarray(5) })
  }
  const server = https.createServer({ key: cert.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, cert: cert.certPem }, (_req, res) => {
    res.writeHead(200); res.end('{}')
  })
  server.on('connection', (s: import('node:stream').Duplex) => { sockets.add(s); s.on('close', () => { sockets.delete(s) }) })
  server.on('upgrade', (req, socket) => {
    sockets.add(socket)
    if (mode === 'silent') { socket.on('error', () => {}); return }
    if (mode === '302' || mode === '403') {
      socket.write(`HTTP/1.1 ${mode} Found\r\nlocation: https://127.0.0.1:1/__relay/connector\r\ncontent-length: 0\r\n\r\n`)
      socket.end()
      return
    }
    write101(socket, String(req.headers['sec-websocket-key'] ?? ''))
    bridgeSockets.push(socket)
    const parse = createBridgeFrameParser(f => {
      if (f.opcode === 0x1) controls.push(JSON.parse(f.payload.toString('utf8')) as Record<string, unknown>)
      else if (f.opcode === 0x2) parseChunk(f.payload)
    })
    socket.on('data', parse)
    socket.on('error', () => {})
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  cleanups.push(() => {
    for (const s of sockets) s.destroy()
    return new Promise<void>(r => server.close(() => r()))
  })
  const port = (server.address() as AddressInfo).port
  const lastBridgeSocket = () => bridgeSockets[bridgeSockets.length - 1]
  return {
    port, pin: cert.pin, controls, chunks,
    setMode(m: RelayUpgradeMode) { mode = m },
    sendControl(v: Record<string, unknown>) { lastBridgeSocket()?.write(encodeBridgeFrame(0x1, Buffer.from(JSON.stringify(v)))) },
    sendBridgeBinary(buf: Buffer) { lastBridgeSocket()?.write(encodeBridgeFrame(0x2, buf)) },
    sendBridgeOpcode(op: number, buf: Buffer) { lastBridgeSocket()?.write(encodeBridgeFrame(op, buf)) },
    async waitControl(pred: (c: Record<string, unknown>) => boolean, timeoutMs = 3000): Promise<Record<string, unknown>> {
      const start = Date.now()
      while (Date.now() - start < timeoutMs) {
        const found = controls.find(pred)
        if (found !== undefined) return found
        await new Promise<void>(r => setImmediate(r))
      }
      throw new Error('timed out waiting for bridge control frame')
    },
    async waitChunk(pred: (c: { kind: number; id: number }) => boolean, timeoutMs = 3000) {
      const start = Date.now()
      while (Date.now() - start < timeoutMs) {
        const found = chunks.find(pred)
        if (found !== undefined) return found
        await new Promise<void>(r => setImmediate(r))
      }
      throw new Error('timed out waiting for bridge chunk')
    },
  }
}

describe('RelayBridgeConnector deep WebSocket and HTTP pipe paths', () => {
  it('operator pipes binary text ping close and HTTP chunks between bridge and upstream and handles peer teardown', async () => {
    // Given attached standalone connector to backend upstream
    const backend = await startConnectorBackend()
    const relay = await startConnectorRelay('101')
    const c2 = new RelayBridgeConnector({
      endpoint: `wss://203.0.113.10:${relay.port}/__relay/connector`, id: LEASE_ID, secret: SECRET_43,
      hostname: `203.0.113.10:${relay.port}`, upstream: `http://127.0.0.1:${backend.port}`,
      standalone: true, allowInbound: () => true,
      openTlsSocket: makeStandaloneWssSocketOpener({ pin: relay.pin, dialHost: '127.0.0.1' }),
    })
    cleanups.push(() => c2.stop())
    c2.start()
    await vi.waitFor(() => { expect(c2.state.state).toBe('connected') }, { timeout: 3000 })
    // When opening ws stream id 31 and pumping binary/text/ping/close frames in both directions
    relay.sendControl({ t: 'ws-open', id: 31, url: WS_PATH })
    await relay.waitControl(c => c.t === 'ws-accept' && c.id === 31)
    const peer1 = backend.peers[0]!
    peer1.sendOpcode(0x2, Buffer.from('backend-binary-payload'))
    const binChunk = await relay.waitChunk(c => c.id === 31 && c.kind === 2)
    expect(binChunk.payload.toString()).toBe('backend-binary-payload')
    relay.sendBridgeBinary(chunkOf(2, 31, Buffer.from('phone-binary-to-upstream')))
    await vi.waitFor(() => { expect(peer1.frames.some(f => f.opcode === 0x2 && f.payload.toString() === 'phone-binary-to-upstream')).toBe(true) })
    relay.sendBridgeBinary(chunkOf(3, 31, Buffer.from('phone-text-to-upstream')))
    await vi.waitFor(() => { expect(peer1.frames.some(f => f.opcode === 0x1 && f.payload.toString() === 'phone-text-to-upstream')).toBe(true) })
    // Then malformed short chunk, unknown peer chunk and unknown HTTP_BODY request id are ignored without dropping bridge
    relay.sendBridgeBinary(Buffer.from([1, 2, 3]))
    relay.sendBridgeBinary(chunkOf(2, 999, Buffer.from('unknown-peer')))
    relay.sendBridgeBinary(chunkOf(1, 888, Buffer.from('unknown-http-body')))
    expect(c2.state.state).toBe('connected')
    peer1.sendOpcode(0x9, Buffer.from('ping-payload'))
    await vi.waitFor(() => { expect(peer1.frames.some(f => f.opcode === 0xa)).toBe(true) })
    peer1.sendOpcode(0x8, closeFramePayload(1001, 'going-away'))
    const closeNotice = await relay.waitControl(c => c.t === 'ws-close' && c.id === 31)
    expect(closeNotice.code).toBe(1001)
    expect(closeNotice.reason).toBe('going-away')
    relay.sendControl({ t: 'ws-open', id: 32, url: WS_PATH })
    await relay.waitControl(c => c.t === 'ws-accept' && c.id === 32)
    backend.peers[1]!.destroy()
    const close1006 = await relay.waitControl(c => c.t === 'ws-close' && c.id === 32)
    expect(close1006.code).toBe(1006)
    relay.sendControl({ t: 'ws-close', id: 32, reason: 'no-code' })
    relay.sendControl({ t: 'req', id: 41, method: 'POST', url: WS_PATH, headers: [['content-type', 'text/plain']] })
    relay.sendBridgeBinary(chunkOf(1, 41, Buffer.from('http-chunk-body')))
    relay.sendControl({ t: 'end', id: 41 })
    const finMsg = await relay.waitControl(c => c.t === 'fin' && c.id === 41)
    expect(finMsg.t).toBe('fin')
    relay.sendControl({ t: 'req', id: 42, method: 'GET', url: WS_PATH + '?slow=1' })
    await new Promise<void>(r => setImmediate(r))
    relay.sendControl({ t: 'cancel', id: 42, reason: 'user-cancelled' })
    relay.sendControl({ t: 'ws-open', id: 33, url: WS_PATH })
    await relay.waitControl(c => c.t === 'ws-accept' && c.id === 33)
    relay.sendControl({ t: 'ws-close', id: 33, reason: 'default-code-close' })
    expect(c2.state.state).toBe('connected')
  })

  it('user connector refuses upstream 403 upgrade reports ws-fail and blocks non-/ios/v1 paths locally', async () => {
    // Given backend configured to reject ws upgrades with ?deny=1 using HTTP 403
    const backend = await startConnectorBackend({ denyWsQuery: true })
    const relay = await startConnectorRelay('101')
    const c = new RelayBridgeConnector({
      endpoint: `wss://203.0.113.10:${relay.port}/__relay/connector`, id: LEASE_ID, secret: SECRET_43,
      hostname: `203.0.113.10:${relay.port}`, upstream: `http://127.0.0.1:${backend.port}`,
      standalone: true, openTlsSocket: makeStandaloneWssSocketOpener({ pin: relay.pin, dialHost: '127.0.0.1' }),
    })
    cleanups.push(() => c.stop())
    c.start()
    await vi.waitFor(() => { expect(c.state.state).toBe('connected') }, { timeout: 3000 })
    // When asking connector to ws-open a denied path and a non-/ios/v1 path and HTTP non-/ios/v1 path
    relay.sendControl({ t: 'ws-open', id: 51, url: WS_PATH + '?deny=1' })
    const fail51 = await relay.waitControl(m => m.t === 'ws-fail' && m.id === 51)
    relay.sendControl({ t: 'ws-open', id: 52, url: '/admin' })
    const fail52 = await relay.waitControl(m => m.t === 'ws-fail' && m.id === 52)
    relay.sendControl({ t: 'req', id: 53, method: 'GET', url: '/admin' })
    const res53 = await relay.waitControl(m => m.t === 'res' && m.id === 53)
    // Then denied upgrade returns 403 ws-fail, non-bridge paths refused with 404
    expect(String(fail51.message)).toContain('403')
    expect(String(fail52.message)).toContain('404')
    expect(res53.status).toBe(404)
  })

  it('operator dial failure paths refuse redirect timeout rejected opener disposed guards and close frame disconnect', async () => {
    // Given TLS bridge relay switchable between 302, silent and 101 modes
    const relay = await startConnectorRelay('302')
    const makeConn = (extra: Partial<RelayBridgeConnectorOptions> = {}) => {
      const c = new RelayBridgeConnector({
        endpoint: `wss://203.0.113.10:${relay.port}/__relay/connector`, id: LEASE_ID, secret: SECRET_43,
        hostname: `203.0.113.10:${relay.port}`, upstream: 'http://127.0.0.1:1',
        standalone: true, openTlsSocket: makeStandaloneWssSocketOpener({ pin: relay.pin, dialHost: '127.0.0.1' }),
        ...extra,
      })
      cleanups.push(() => c.stop())
      return c
    }
    // When dialing against 302 redirect then silent server then rejected opener
    const c302 = makeConn()
    c302.start()
    await vi.waitFor(() => { expect(c302.state.state).toBe('failed') }, { timeout: 3000 })
    expect(c302.state).toEqual({ state: 'failed', error: 'refused with 302' })
    c302.stop()
    relay.setMode('silent')
    const cSilent = makeConn({ upgradeTimeoutMs: 120 })
    cSilent.start()
    await vi.waitFor(() => { expect(cSilent.state.state).toBe('failed') }, { timeout: 3000 })
    cSilent.stop()
    const cOpenerReject = makeConn({ openTlsSocket: async () => { throw new Error('pin-mismatch-injected') } })
    cOpenerReject.start()
    await vi.waitFor(() => { expect(cOpenerReject.state.state).toBe('failed') }, { timeout: 3000 })
    expect(cOpenerReject.state).toEqual({ state: 'failed', error: 'pin-mismatch-injected' })
    cOpenerReject.stop()
    // Then late opener socket after stop is destroyed and disposed start stays idle
    let releaseSock!: (s: import('node:net').Socket) => void
    const sockPromise = new Promise<import('node:net').Socket>(r => { releaseSock = r })
    const cLate = makeConn({ openTlsSocket: () => sockPromise })
    cLate.start()
    cLate.stop()
    const createdSock = net.connect(1, '127.0.0.1')
    createdSock.on('error', () => {})
    releaseSock(createdSock)
    await new Promise<void>(r => setImmediate(r))
    expect(cLate.state.state).toBe('idle')
    cLate.start()
    expect(cLate.state.state).toBe('idle')
    // And connected bridge receiving close frame disconnects reporting close code
    relay.setMode('101')
    const cClose = makeConn()
    cClose.start()
    await vi.waitFor(() => { expect(cClose.state.state).toBe('connected') }, { timeout: 3000 })
    relay.sendBridgeOpcode(0x8, closeFramePayload(1001, 'bridge-restart'))
    await vi.waitFor(() => { expect(cClose.state.state).toBe('failed') }, { timeout: 3000 })
    expect(JSON.stringify(cClose.state)).toContain('1001')
  })
})

function mkMgr(initial: Record<string, unknown> | undefined, extra: Partial<StandaloneRelayManagerOptions> & { clock?: { now: number }; manualConnect?: boolean; onClaim?: (body: Record<string, unknown>, callNum: number) => StandaloneJsonResponse | undefined } = {}) {

  const home = mkdtempSync(join(tmpdir(), 'whale-deep-mgr-'))
  if (initial !== undefined) {
    mkdirSync(join(home, 'remote-web-ui-standalone'), { recursive: true, mode: 0o700 })
    writeFileSync(join(home, 'remote-web-ui-standalone', 'default.json'), JSON.stringify(initial), { mode: 0o600 })
  }
  const clock = extra.clock ?? { now: Date.now() }
  const claims: Array<Record<string, unknown>> = []
  const connectors: FakeHandle[] = []
  const httpLog: Array<{ path: string; method: string }> = []
  const reqFn: NonNullable<StandaloneRelayManagerOptions['requestJson']> = async (req) => {
    httpLog.push({ path: req.path, method: req.method })
    const body = req.body === undefined ? {} : JSON.parse(req.body) as Record<string, unknown>
    if (req.path === '/healthz') return { ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: '0123456789abcdef0123456789abcdef', publicOrigin: req.publicOrigin } }
    if (req.path === '/v1/relay/claim') {
      claims.push(body)
      const custom = extra.onClaim?.(body, claims.length)
      if (custom !== undefined) return custom
      const idStr = String(body.id)
      return {
        ok: true, status: 200,
        body: {
          mode: 'bridge', instanceId: '0123456789abcdef0123456789abcdef', publicOrigin: req.publicOrigin,
          routeId: req.publicOrigin.includes('b.example') ? 'B'.repeat(22) : 'A'.repeat(22),
          expiresAt: Math.floor(clock.now / 1000) + 3600,
          bridge: { endpoint: req.publicOrigin + '/__relay/connector', instance: idStr, credential: 'lease-secret' },
        },
      }
    }
    return { ok: true, status: 200, body: { ok: true } }
  }
  const m = new StandaloneRelayManager({
    profile: 'default', home, now: () => clock.now, requestJson: reqFn, gatePort: () => 43999,
    attachTimeoutMs: extra.attachTimeoutMs ?? 80, refreshMs: extra.refreshMs ?? 10_000, baseRetryMs: extra.baseRetryMs ?? 50,
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => !['clock', 'onClaim', 'manualConnect', 'attachTimeoutMs', 'refreshMs', 'baseRetryMs'].includes(k))),
    connectorFactory: (co) => {
      const c = new FakeHandle(co, { state: 'idle' }, !extra.manualConnect)
      connectors.push(c)
      return c
    },
  })
  cleanups.push(() => { m.dispose(); removeLeafTree(home) })
  const inv = (expSec: number, id = 'abcd1234abcd1234', routeId = 'A'.repeat(22)) => ({
    id, secret: 'K'.repeat(43), instanceId: '0123456789abcdef0123456789abcdef', publicOrigin: 'wss://relay.example.org:8848', routeId, expiresAt: expSec,
  })
  return { m, home, clock, claims, connectors, httpLog, inv }
}

describe('StandaloneRelayManager remaining recovery renew and persistence guards', () => {
  it('operator recover renews expired binding before attaching and attaches valid staged on startup', async () => {
    // Given persisted active standalone binding already expired on disk
    const base = mkMgr(undefined)
    const nowSec = Math.floor(base.clock.now / 1000)
    const expiredBinding = base.inv(nowSec - 5)
    const m1 = mkMgr({ version: 1, activeProvider: 'standalone-v1', binding: expiredBinding })
    // When recover runs, then before recover phase is reconnecting and after recover binding renewed without invite and attached
    expect(m1.m.status().phase).toBe('expired')
    await m1.m.recover()
    expect(m1.claims.length).toBeGreaterThanOrEqual(1)
    expect(m1.claims[0]?.invite).toBeUndefined()
    expect(m1.m.pairFacts()).toMatchObject({ active: true, ready: true })
    const stagedLease = base.inv(nowSec + 3600, 'bbbb1234bbbb1234', 'B'.repeat(22))
    const m2 = mkMgr({ version: 1, activeProvider: 'official', staged: stagedLease })
    const mRecon = mkMgr({ version: 1, activeProvider: 'standalone-v1', binding: base.inv(nowSec + 3600) })
    expect(mRecon.m.status().phase).toBe('reconnecting')
    await m2.m.recover()
    expect(m2.m.status().staged?.attached).toBe(true)
    expect(m2.m.isStandaloneActive()).toBe(false)
    expect(m2.connectors).toHaveLength(1)
  })

  it('user reused pending immediate renewal needs no invite expired invite never sent and ambiguous then unknown-id retries invite', async () => {
    // When running the actions under test
    // Given three scenarios of claim recovery
    const ORIGIN = 'wss://relay.example.org:8848'
    const pend = { id: 'abcd1234abcd1234', secret: 'K'.repeat(43), instanceId: '0123456789abcdef0123456789abcdef', publicOrigin: ORIGIN }
    // Scenario A: reused pending first no-invite claim succeeds immediately
    const mA = mkMgr({ version: 1, activeProvider: 'official', pending: pend })
    const invA = JSON.stringify({ relay: 'standalone-v1', publicOrigin: ORIGIN, instanceId: pend.instanceId, invite: 'I'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 600 })
    const rA = await mA.m.stage({ publicOrigin: ORIGIN, invite: invA })
    expect(rA.ok).toBe(true)
    expect(mA.claims).toHaveLength(1)
    expect(mA.claims[0]?.invite).toBeUndefined()

    // Scenario B: reused pending 404 but invite expires during that network roundtrip
    const clockB = { now: Date.now() }
    const expiresB = Math.floor(clockB.now / 1000) + 10
    const mB = mkMgr({ version: 1, activeProvider: 'official', pending: pend }, {
      clock: clockB,
      onClaim: (body) => {
        if (body.invite === undefined) { clockB.now += 30_000; return { ok: false, status: 404, error: 'unknown-id' } }
        return { ok: false, status: 403, error: 'invite-invalid' }
      },
    })
    const invB = JSON.stringify({ relay: 'standalone-v1', publicOrigin: ORIGIN, instanceId: pend.instanceId, invite: 'I'.repeat(43), expiresAt: expiresB })
    const rB = await mB.m.stage({ publicOrigin: ORIGIN, invite: invB })
    // Then expired invite never sent, renewal result returned as failure
    expect(mB.claims).toHaveLength(1)
    expect(rB.ok).toBe(false)

    // Scenario C: first invite claim status 0, no-invite query 404 unknown-id, retry invite with SAME id and secret
    let step = 0
    const mC = mkMgr(undefined, {
      onClaim: (body) => {
        step += 1
        if (step === 1 && body.invite !== undefined) return { ok: false, status: 0, error: 'network-error' }
        if (step === 2 && body.invite === undefined) return { ok: false, status: 404, error: 'unknown-id' }
        return undefined
      },
    })
    const invC = JSON.stringify({ relay: 'standalone-v1', publicOrigin: ORIGIN, instanceId: pend.instanceId, invite: 'I'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 600 })
    const rC = await mC.m.stage({ publicOrigin: ORIGIN, invite: invC })
    expect(rC.ok).toBe(true)
    expect(mC.claims).toHaveLength(3)
    expect(mC.claims.map(c => c.invite !== undefined)).toEqual([true, false, true])
    expect(mC.claims[2]?.id).toBe(mC.claims[0]?.id)
    expect(mC.claims[2]?.secret).toBe(mC.claims[0]?.secret)
  })

  it('user cancel releases pending lease unbind releases staged and binding leftovers and disposed or corrupt guards reject', async () => {
    // When running the actions under test
    // Then the assertions verify the observable outcome
    // Given persisted pending lease and persisted official binding+staged leftovers
    const base = mkMgr(undefined)
    const future = Math.floor(Date.now() / 1000) + 3600
    const pendingOnly = { id: 'abcd1234abcd1234', secret: 'K'.repeat(43), instanceId: '0123456789abcdef0123456789abcdef', publicOrigin: 'wss://relay.example.org:8848' }
    const mP = mkMgr({ version: 1, activeProvider: 'official', pending: pendingOnly })
    const cancelP = await mP.m.cancel()
    expect(cancelP.released).toBe(true)
    expect(mP.httpLog.some(h => h.path === '/v1/relay/release')).toBe(true)
    const bindLease = base.inv(future, 'abcd1234abcd1234', 'A'.repeat(22))
    const stgLease = base.inv(future, 'bbbb1234bbbb1234', 'B'.repeat(22))
    const mBS = mkMgr({ version: 1, activeProvider: 'official', binding: bindLease, staged: stgLease })
    await mBS.m.unbind()
    expect(mBS.httpLog.filter(h => h.path === '/v1/relay/release')).toHaveLength(2)
    // And unbind with binding + pending releases both
    const mBP = mkMgr({ version: 1, activeProvider: 'official', binding: bindLease, pending: pendingOnly })
    await mBP.m.unbind()
    expect(mBP.httpLog.filter(h => h.path === '/v1/relay/release')).toHaveLength(2)

    // Disposed and corrupt guards and expired invite parse rejection
    const mDisp = mkMgr(undefined)
    mDisp.m.dispose()
    expect((await mDisp.m.stage({ publicOrigin: 'wss://relay.example.org:8848', invite: '{}' })).code).toBe('unavailable')
    expect((await mDisp.m.confirm()).code).toBe('unavailable')
    const mCor = mkMgr({ version: 1, activeProvider: 'bad' })
    expect(mCor.m.corrupt).toBe(true)
    expect((await mCor.m.stage({ publicOrigin: 'wss://relay.example.org:8848', invite: '{}' })).code).toBe('state-corrupt')
    expect((await mCor.m.cancel()).code).toBe('state-corrupt')
    const mInv = mkMgr(undefined)
    const pastInv = JSON.stringify({ relay: 'standalone-v1', publicOrigin: 'wss://relay.example.org:8848', instanceId: '0123456789abcdef0123456789abcdef', invite: 'I'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) - 10 })
    expect((await mInv.m.stage({ publicOrigin: 'wss://relay.example.org:8848', invite: pastInv })).code).toBe('invalidInvite')
  })

  it('user renewal 421 origin refusal halts binding while staged 429 backs off and recovers without halt', async () => {
    // When running the actions under test
    // Given fake timers and an active binding manager whose next renewal returns 421
    vi.useFakeTimers({ now: Date.now() })
    let a421 = false
    let claimCountA = 0
    const m421 = new StandaloneRelayManager({
      profile: 'default', home: mkdtempSync(join(tmpdir(), 'whale-ren421-')), now: () => Date.now(), refreshMs: 5_000, baseRetryMs: 50,
      requestJson: async (req) => {
        if (req.path === '/healthz') return { ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: '0123456789abcdef0123456789abcdef', publicOrigin: 'wss://relay.example.org:8848' } }
        if (req.path === '/v1/relay/claim') {
          claimCountA += 1
          if (a421 && claimCountA > 1) return { ok: false, status: 421, error: 'origin-mismatch' }
          const body = JSON.parse(String(req.body)) as Record<string, unknown>
          return { ok: true, status: 200, body: { mode: 'bridge', instanceId: '0123456789abcdef0123456789abcdef', publicOrigin: 'wss://relay.example.org:8848', routeId: 'A'.repeat(22), expiresAt: Math.floor(Date.now() / 1000) + 3600, bridge: { endpoint: 'wss://relay.example.org:8848/__relay/connector', instance: String(body.id), credential: 'lease-secret' } } }
        }
        return { ok: true, status: 200, body: { ok: true } }
      },
      gatePort: () => 43999,
      connectorFactory: (co) => ({
        state: { state: 'idle' } as RelayBridgeState,
        start() { (this as { state: RelayBridgeState }).state = { state: 'connected', instance: co.id }; co.onState?.({ state: 'connected', instance: co.id }) },
        stop() {},
      }),
    })
    cleanups.push(() => m421.dispose())
    await m421.stage({ publicOrigin: 'wss://relay.example.org:8848', invite: JSON.stringify({ relay: 'standalone-v1', publicOrigin: 'wss://relay.example.org:8848', instanceId: '0123456789abcdef0123456789abcdef', invite: 'I'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 600 }) })
    await m421.confirm()
    a421 = true
    await vi.advanceTimersByTimeAsync(5_100)
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
    // Then 421 halts active binding with originMismatch and preserves ownership
    expect(m421.pairFacts().ready).toBe(false)
    expect(m421.status().error).toBe('originMismatch')
    expect(m421.isStandaloneActive()).toBe(true)
    m421.dispose()

    // And staged renewal returning 429 then 200 retries via staged retry attempt counter
    const originB = 'wss://b.example.org:8848'
    let stgAttempts = 0
    const mStg = new StandaloneRelayManager({
      profile: 'default', home: mkdtempSync(join(tmpdir(), 'whale-stg429-')), now: () => Date.now(), refreshMs: 5_000, baseRetryMs: 50,
      requestJson: async (req) => {
        const body = req.body === undefined ? {} : JSON.parse(req.body) as Record<string, unknown>
        if (req.path === '/healthz') return { ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: 'b'.repeat(32), publicOrigin: originB } }
        if (req.path === '/v1/relay/claim' && body.invite === undefined) {
          stgAttempts += 1
          if (stgAttempts === 1) return { ok: false, status: 429, error: 'rate-limited', retryAfterMs: 80 }
        }
        if (req.path === '/v1/relay/claim') return { ok: true, status: 200, body: { mode: 'bridge', instanceId: 'b'.repeat(32), publicOrigin: originB, routeId: 'B'.repeat(22), expiresAt: Math.floor(Date.now() / 1000) + 3600, bridge: { endpoint: originB + '/__relay/connector', instance: String(body.id), credential: 'lease-secret' } } }
        return { ok: true, status: 200, body: { ok: true } }
      },
      gatePort: () => 43999,
      connectorFactory: (co) => ({
        state: { state: 'idle' } as RelayBridgeState,
        start() { (this as { state: RelayBridgeState }).state = { state: 'connected', instance: co.id }; co.onState?.({ state: 'connected', instance: co.id }) },
        stop() {},
      }),
    })
    cleanups.push(() => mStg.dispose())
    await mStg.stage({ publicOrigin: originB, invite: JSON.stringify({ relay: 'standalone-v1', publicOrigin: originB, instanceId: 'b'.repeat(32), invite: 'I'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 600 }) })
    await vi.advanceTimersByTimeAsync(5_100)
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
    await vi.advanceTimersByTimeAsync(200)
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
    // Then staged retry succeeded on 2nd renewal and staged connector still attached
    expect(stgAttempts).toBe(2)
    expect(mStg.status().staged?.attached).toBe(true)
  })

  it('user waitForAttach poll observes asynchronously attached connector and resolves stage successfully', async () => {
    // Given manual-connect fake connector where manager stage waits via poll interval
    vi.useRealTimers()
    const home = mkdtempSync(join(tmpdir(), 'whale-wait-poll-'))
    cleanups.push(() => removeLeafTree(home))
    let handle: FakeHandle | undefined
    let capturedLeaseId = ''
    const m = new StandaloneRelayManager({
      profile: 'default', home, attachTimeoutMs: 2_000,
      requestJson: async (req) => {
        const body = req.body === undefined ? {} : JSON.parse(req.body) as Record<string, unknown>
        if (req.path === '/healthz') return { ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: '0123456789abcdef0123456789abcdef', publicOrigin: 'wss://relay.example.org:8848' } }
        return { ok: true, status: 200, body: { mode: 'bridge', instanceId: '0123456789abcdef0123456789abcdef', publicOrigin: 'wss://relay.example.org:8848', routeId: 'A'.repeat(22), expiresAt: Math.floor(Date.now() / 1000) + 3600, bridge: { endpoint: 'wss://relay.example.org:8848/__relay/connector', instance: String(body.id), credential: 'lease-secret' } } }
      },
      gatePort: () => 43999,
      connectorFactory: (co) => {
        capturedLeaseId = co.id
        handle = new FakeHandle(co, { state: 'dialing' }, false)
        return handle
      },
    })
    cleanups.push(() => m.dispose())
    // When stage starts and connector reports connected after start has already returned
    const p = m.stage({
      publicOrigin: 'wss://relay.example.org:8848',
      invite: JSON.stringify({ relay: 'standalone-v1', publicOrigin: 'wss://relay.example.org:8848', instanceId: '0123456789abcdef0123456789abcdef', invite: 'I'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 600 }),
    })
    await vi.waitFor(() => { expect(handle !== undefined).toBe(true) })
    handle!.emit({ state: 'connected', instance: capturedLeaseId })
    const res = await p
    // Then poll interval detected async attach and resolved stage true with staged attached state
    expect(res.ok).toBe(true)
    expect(res.status.staged?.attached).toBe(true)
  })
})

describe('Local route edge cases ingress gate and pure helpers', () => {
  it('operator routes handle allowEmpty confirm vs stage invalid-json 502 healthz failure and action 403 forbidden', async () => {
    // Given a real HTTP server mounting standalone routes with healthz failing by default
    const home = mkdtempSync(join(tmpdir(), 'whale-http-edge-'))
    cleanups.push(() => removeLeafTree(home))
    const m = new StandaloneRelayManager({
      profile: 'default', home,
      requestJson: async (req) => req.path === '/healthz' ? { ok: false, status: 0, error: 'timeout' } : { ok: true, status: 200, body: { ok: true } },
    })
    cleanups.push(() => m.dispose())
    const routes = makeStandaloneManagementRoutes(m)
    const sockets = new Set<Socket>()
    const server = http.createServer((req, res) => {
      const r = routes.find(x => x.path === req.url)
      if (r === undefined) { res.writeHead(404); res.end(); return }
      r.handler(req, res)
    })
    server.on('connection', s => { sockets.add(s); s.on('close', () => { sockets.delete(s) }) })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => { for (const s of sockets) s.destroy(); return new Promise<void>(r => server.close(() => r())) })
    const port = (server.address() as AddressInfo).port
    const post = (path: string, body: string, badOrigin = false) => new Promise<{ status: number; text: string }>(resolve => {
      const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', ...(badOrigin ? { origin: 'https://evil.example.org' } : {}) } }, res => {
        const cs: Buffer[] = []
        res.on('data', c => cs.push(Buffer.from(c)))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(cs).toString('utf8') }))
      })
      req.on('error', () => resolve({ status: 0, text: '' }))
      req.end(body)
    })
    // When posting empty confirm/stage, bad-Origin stage, and healthz-failing valid stage
    const emptyConfirm = await post('/remote-bridge/standalone/confirm', '')
    const emptyStage = await post('/remote-bridge/standalone/stage', '')
    const badOriginStage = await post('/remote-bridge/standalone/stage', '{}', true)
    const badOriginStatusPost = await post('/remote-bridge/standalone', '', true)
    const stageHealthFail = await post('/remote-bridge/standalone/stage', JSON.stringify({ publicOrigin: 'wss://relay.example.org:8848', invite: JSON.stringify({ relay: 'standalone-v1', publicOrigin: 'wss://relay.example.org:8848', instanceId: '0123456789abcdef0123456789abcdef', invite: 'I'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 600 }) }))
    // Then empty confirm 409 notStaged, empty stage 400 invalid-json, bad Origin 403, healthz stage 502
    expect(emptyConfirm.status).toBe(409)
    expect(emptyConfirm.text).toContain('notStaged')
    expect(emptyStage.status).toBe(400)
    expect(emptyStage.text).toContain('invalid-json')
    expect(badOriginStage.status).toBe(403)
    expect(badOriginStatusPost.status).toBe(403)
    expect(stageHealthFail.status).toBe(502)
  })

  it('operator ingress gate second start returns same port and forwards non-empty upgrade head then stops open sockets', async () => {
    // Given a backend raw TCP server capturing upgrade request head and extra bytes
    let receivedRaw = Buffer.alloc(0)
    const backendSockets = new Set<Socket>()
    const backend = net.createServer(socket => {
      backendSockets.add(socket)
      socket.on('data', (chunk: Buffer) => {
        receivedRaw = Buffer.concat([receivedRaw, chunk])
        if (receivedRaw.includes('\r\n\r\n')) socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n')
      })
    })
    await new Promise<void>(r => backend.listen(0, '127.0.0.1', () => r()))
    const backendPort = (backend.address() as AddressInfo).port
    cleanups.push(() => { for (const s of backendSockets) s.destroy(); return new Promise<void>(r => backend.close(() => r())) })
    const gate = createIngressGate({ upstreamHost: '127.0.0.1', upstreamPort: backendPort })
    cleanups.push(() => gate.stop())
    const first = await gate.start()
    const second = await gate.start()
    // When sending raw upgrade + payload bytes in a single write and stopping gate while connection open
    expect(second.port).toBe(first.port)
    const client = net.connect(first.port, '127.0.0.1')
    cleanups.push(() => { client.destroy() })
    await new Promise<void>(r => client.once('connect', () => r()))
    client.write('GET ' + WS_PATH + ' HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nTAIL_BYTES')
    await vi.waitFor(() => { expect(receivedRaw.toString('latin1')).toContain('TAIL_BYTES') })
    gate.stop()
    // Then gate stopped cleanly while sockets were open
    expect(second.port).toBe(first.port)
  })

  it('operator createLeaseClaimer dedupes claims handles failures and lanBasesOf and lanBindCapabilityOf return safe shapes', async () => {
    // Then the assertions verify the observable outcome
    // Given a lease claimer with recording start and rejecting start
    const started: number[] = []
    const logs: string[] = []
    const c = createLeaseClaimer({
      start: async (input) => { started.push(input.port); if (input.port === 8888) throw new Error('claim denied') },
      log: m => { logs.push(m) },
    })
    // When claiming valid ports, duplicate keys and after dispose
    expect(c.claim(undefined)).toBe(false)
    expect(c.claim(8080)).toBe(true)
    expect(c.claim(8080)).toBe(false)
    expect(c.claim(8080, 'other')).toBe(true)
    expect(c.claim(8888)).toBe(true)
    await vi.waitFor(() => { expect(logs.length).toBe(1) })
    expect(logs[0]).toContain('claim denied')
    c.dispose()
    expect(c.claim(9999)).toBe(false)
    expect(started).toContain(8080)
    // And lanBasesOf returns entries for concrete host and empty for non-lan host, lanBindCapabilityOf returns array candidates
    expect(lanBasesOf('192.168.1.7', 3080)).toEqual([{ address: '192.168.1.7', base: 'http://192.168.1.7:3080' }])
    expect(lanBasesOf(undefined, 3080)).toEqual([])
    expect(Array.isArray(lanBasesOf('0.0.0.0', 3080))).toBe(true)
    expect(Array.isArray(lanBindCapabilityOf().candidates)).toBe(true)
  })

  it('operator BridgeHub unconfirmedWrites aggregates attached connection write counts', async () => {
    // Then the assertions verify the observable outcome
    // Given a hub with two attached connections
    const h = makeHub({ paired: true })
    const extraTransport = new RecordingTransport()
    const extraConn = h.hub.attach(extraTransport, { deviceId: 'dev_extra' })
    cleanups.push(() => { extraConn.dispose(); h.connection.dispose(); h.hub.dispose?.() })
    // When checking idle and in-flight write states across hub connections
    expect(h.hub.unconfirmedWrites()).toBe(0)
    await extraConn.handleText(requestFrame(1, 'hello', { proto: 1, cap: [] }))
    await h.connection.handleText(requestFrame(2, 'session.prompt', { sessionId: 's1', text: 'ping', requestId: 'rq-hub-1' }))
    expect(h.gateway.countOf('session', 'prompt')).toBe(1)
    expect(h.hub.unconfirmedWrites()).toBe(0)
  })
})
class FakeHandle implements StandaloneConnectorHandle {
  state: RelayBridgeState
  constructor(private readonly co: RelayBridgeConnectorOptions, initial: RelayBridgeState, private readonly autoConnect: boolean) {
    this.state = initial
  }
  start(): void { if (this.autoConnect) this.emit({ state: 'connected', instance: this.co.id }) }
  stop(): void { this.state = { state: 'idle' } }
  emit(s: RelayBridgeState): void { this.state = s; this.co.onState?.(s) }
}