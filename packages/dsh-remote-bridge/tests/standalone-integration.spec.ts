import { createHash } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { Duplex, PassThrough } from 'node:stream'
import { mkdtempSync, mkdirSync, readdirSync, lstatSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PAIR_TOKEN_PATH, WS_PATH } from '../src/core/protocol.ts'
import { edgeMarkerHeaders, edgeOriginOfHeaders, isStandaloneEdgeHeaders } from '../src/host/edge-origin.ts'
import { createIngressGate } from '../src/host/ingress-gate.ts'
import { makeStandaloneWssSocketOpener } from '../src/host/standalone-tls.ts'
import { standaloneStateFile } from '../src/host/standalone-relay.ts'
import {
  RelayBridgeConnector, createBridgeFrameParser, encodeBridgeFrame, bridgeUpstreamHeaders,
} from '../src/host/relay-bridge-connector.ts'
import { apply, bridgeWiringPlanOf, relayScheduleEnabledOf, resolveBridgeConfig } from '../src/index.ts'
import { makeTestCertificate } from './support/x509.ts'
import { settle } from './support/harness.ts'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const LEASE_ID = 'abcd1234abcd1234'
const LEASE_SECRET = 'L'.repeat(43)

interface BridgeChunk { kind: number; id: number; payload: Buffer }

function chunkBytes(kind: number, id: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(5)
  head[0] = kind
  head.writeUInt32BE(id >>> 0, 1)
  return Buffer.concat([head, payload])
}

function decodeChunkBytes(raw: Buffer): BridgeChunk | undefined {
  if (raw.length < 5) return undefined
  return { kind: raw[0]!, id: raw.readUInt32BE(1), payload: raw.subarray(5) }
}

function feed<T>() {
  const items: T[] = []
  const waiters: Array<{ match: (value: T) => boolean; resolve: (value: T) => void }> = []
  return {
    items,
    push(value: T) {
      const idx = waiters.findIndex(w => w.match(value))
      if (idx >= 0) { const [w] = waiters.splice(idx, 1); w!.resolve(value); return }
      items.push(value)
    },
    next(match: (value: T) => boolean = () => true): Promise<T> {
      const idx = items.findIndex(match)
      if (idx >= 0) return Promise.resolve(items.splice(idx, 1)[0]!)
      return new Promise<T>((resolve) => {
        waiters.push({ match, resolve })
      })
    },
  }
}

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

const cleanups: Array<() => Promise<void> | void> = []
const previousDshHome = process.env.DSH_HOME

afterEach(async () => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  while (cleanups.length > 0) {
    try { await cleanups.pop()!() } catch { }
  }
})

const now = Date.now()
const ipCert = makeTestCertificate({ commonName: '203.0.113.10', ipSans: ['203.0.113.10'], notBeforeMs: now - 60_000, notAfterMs: now + 3_600_000 })

async function listenServer(server: http.Server, onUpgrade?: (req: IncomingMessage, socket: Socket, head: Buffer) => void): Promise<number> {
  const sockets = new Set<Socket>()
  server.on('connection', (s: Socket) => { sockets.add(s); s.on('close', () => { sockets.delete(s) }) })
  if (onUpgrade !== undefined) server.on('upgrade', onUpgrade)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  cleanups.push(() => {
    for (const s of sockets) s.destroy()
    return new Promise<void>(resolve => { server.close(() => resolve()) })
  })
  return (server.address() as AddressInfo).port
}

function writeUpgrade101(socket: Socket, key: string): void {
  const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
}

interface BackendUpstream {
  readonly port: number
  upgrades: number
  plainRequests: number
  readonly lastHeaders: () => Record<string, string | string[] | undefined>
  readonly wsTexts: ReturnType<typeof feed<string>>
  readonly wsBinaries: ReturnType<typeof feed<Buffer>>
  sendWsText(text: string): void
}

async function startBackend(): Promise<BackendUpstream> {
  const wsTexts = feed<string>()
  const wsBinaries = feed<Buffer>()
  const sockets: Socket[] = []
  const state = { upgrades: 0, plainRequests: 0, last: {} as Record<string, string | string[] | undefined> }
  const server = http.createServer((_req, res) => {
    state.plainRequests += 1
    state.last = _req.headers
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  const port = await listenServer(server, (req, socket) => {
    state.upgrades += 1
    state.last = req.headers
    sockets.push(socket)
    writeUpgrade101(socket, String(req.headers['sec-websocket-key'] ?? ''))
    const parse = createBridgeFrameParser(frame => {
      if (frame.opcode === 0x1) wsTexts.push(frame.payload.toString('utf8'))
      if (frame.opcode === 0x2) wsBinaries.push(frame.payload)
    })
    socket.on('data', parse)
    socket.on('error', () => undefined)
  })
  return {
    port,
    get upgrades() { return state.upgrades },
    get plainRequests() { return state.plainRequests },
    lastHeaders: () => state.last,
    wsTexts, wsBinaries,
    sendWsText(text: string) {
      const lastSocket = sockets[sockets.length - 1]
      lastSocket?.write(encodeBridgeFrame(0x1, Buffer.from(text, 'utf8')))
    },
  }
}

interface FakeStandaloneRelay {
  readonly port: number
  readonly authHeaders: string[]
  readonly dialIds: (string | null)[]
  readonly controls: ReturnType<typeof feed<Record<string, unknown>>>
  readonly chunks: ReturnType<typeof feed<BridgeChunk>>
  sendControl(value: Record<string, unknown>): void
  sendBinaryChunk(kind: number, id: number, payload: Buffer): void
}

async function startFakeRelay(): Promise<FakeStandaloneRelay> {
  const authHeaders: string[] = []
  const dialIds: (string | null)[] = []
  const controls = feed<Record<string, unknown>>()
  const chunks = feed<BridgeChunk>()
  const sockets: Socket[] = []
  const server = https.createServer({
    key: ipCert.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: ipCert.certPem,
  }, (_req, res) => { res.writeHead(400); res.end() })
  const port = await listenServer(server as unknown as http.Server, (req, socket) => {
    authHeaders.push(String(req.headers.authorization ?? ''))
    dialIds.push(new URL(req.url ?? '/', 'https://placeholder.invalid').searchParams.get('id'))
    sockets.push(socket)
    writeUpgrade101(socket, String(req.headers['sec-websocket-key'] ?? ''))
    const parse = createBridgeFrameParser(frame => {
      if (frame.opcode === 0x1) {
        controls.push(JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>)
      } else if (frame.opcode === 0x2) {
        const chunk = decodeChunkBytes(frame.payload)
        if (chunk !== undefined) chunks.push(chunk)
      }
    })
    socket.on('data', parse)
    socket.on('error', () => undefined)
  })
  return {
    port, authHeaders, dialIds, controls, chunks,
    sendControl(value: Record<string, unknown>) {
      const lastSocket = sockets[sockets.length - 1]
      if (lastSocket === undefined) throw new Error('no relay socket attached')
      lastSocket.write(encodeBridgeFrame(0x1, Buffer.from(JSON.stringify(value))))
    },
    sendBinaryChunk(kind: number, id: number, payload: Buffer) {
      const lastSocket = sockets[sockets.length - 1]
      if (lastSocket === undefined) throw new Error('no relay socket attached')
      lastSocket.write(encodeBridgeFrame(0x2, chunkBytes(kind, id, payload)))
    },
  }
}

describe('standalone connector TLS pin ingress gate and per-connector inbound gate', () => {
  it('operator attaches over pinned TLS and stamps trusted standalone marker through ingress gate while stripping route auth cookie and spoofed standalone headers', async () => {
    // Given a pinned standalone relay endpoint, a backend origin server and a local ingress gate in front of it
    const backend = await startBackend()
    const gate = createIngressGate({ upstreamHost: '127.0.0.1', upstreamPort: backend.port })
    const gatePort = (await gate.start()).port
    cleanups.push(() => gate.stop())
    const relay = await startFakeRelay()
    const pinOpener = makeStandaloneWssSocketOpener({ pin: ipCert.pin, dialHost: '127.0.0.1' })
    const connector = new RelayBridgeConnector({
      endpoint: `wss://203.0.113.10:${relay.port}/__relay/connector`,
      id: LEASE_ID, secret: LEASE_SECRET, hostname: `203.0.113.10:${relay.port}`,
      upstream: `http://127.0.0.1:${gatePort}`,
      standalone: true, openTlsSocket: pinOpener, allowInbound: () => true,
    })
    cleanups.push(() => connector.stop())
    // When starting connector and opening a phone WebSocket stream carrying spoofed hop-by-hop and route headers
    connector.start()
    await vi.waitFor(() => { expect(connector.state.state).toBe('connected') }, { timeout: 3000 })
    relay.sendControl({
      t: 'ws-open', id: 7, url: WS_PATH, host: `203.0.113.10:${relay.port}`,
      headers: [
        ['x-whale-route', 'R'.repeat(22)],
        ['authorization', 'Bearer spoofed-client-auth'],
        ['cookie', 'session=client-cookie-secret'],
        ['x-dsh-edge-standalone', 'standalone-v1'],
        ['x-dsh-edge-token', 'forged-edge-token'],
        ['x-custom', 'keep-me'],
      ],
    })
    await relay.controls.next(m => m.t === 'ws-accept' && m.id === 7)
    const h = backend.lastHeaders()
    // Then relay hop authenticated with Bearer secret and lease id query, and backend saw trusted standalone marker only
    expect(relay.authHeaders).toContain('Bearer ' + LEASE_SECRET)
    expect(relay.dialIds).toContain(LEASE_ID)
    expect(isStandaloneEdgeHeaders(h)).toBe(true)
    expect(edgeOriginOfHeaders(h)).toBe('relay-bridge')
    expect(h['x-whale-route']).toBeUndefined()
    expect(h.authorization).toBeUndefined()
    expect(h.cookie).toBeUndefined()
    expect(h['x-custom']).toBe('keep-me')
    expect(h.host).toBe('127.0.0.1:' + String(backend.port))

    // And WS text payload from phone reaches backend and backend text returns to relay over chunk frames
    relay.sendBinaryChunk(3, 7, Buffer.from('phone-to-backend-ciphertext'))
    expect((await backend.wsTexts.next(t => t === 'phone-to-backend-ciphertext')).length).toBeGreaterThan(0)
    backend.sendWsText('backend-to-phone-reply')
    const replyChunk = await relay.chunks.next(c => c.id === 7 && c.kind === 3)
    expect(replyChunk.payload.toString('utf8')).toBe('backend-to-phone-reply')
  })

  it('operator refuses inbound ws-open and HTTP req on connectors whose allowInbound closure is false until promoted', async () => {
    // Given an attached standalone connector initially denied inbound by its allowInbound closure
    const backend = await startBackend()
    const relay = await startFakeRelay()
    let admitted = false
    const connector = new RelayBridgeConnector({
      endpoint: `wss://203.0.113.10:${relay.port}/__relay/connector`,
      id: LEASE_ID, secret: LEASE_SECRET, hostname: `203.0.113.10:${relay.port}`,
      upstream: `http://127.0.0.1:${backend.port}`,
      standalone: true,
      openTlsSocket: makeStandaloneWssSocketOpener({ pin: ipCert.pin, dialHost: '127.0.0.1' }),
      allowInbound: () => admitted,
    })
    cleanups.push(() => connector.stop())
    connector.start()
    await vi.waitFor(() => { expect(connector.state.state).toBe('connected') }, { timeout: 3000 })
    const upgradesBefore = backend.upgrades
    // When relay asks connector to open a WebSocket stream and an HTTP request while inbound is denied
    relay.sendControl({ t: 'ws-open', id: 11, url: WS_PATH })
    relay.sendControl({ t: 'req', id: 12, method: 'GET', url: WS_PATH })
    const wsFail = await relay.controls.next(m => m.t === 'ws-fail' && m.id === 11)
    const httpRefuse = await relay.controls.next(m => m.t === 'res' && m.id === 12)
    // Then both are refused without opening any upstream connection
    expect(String(wsFail.message)).toContain('403')
    expect(httpRefuse.status).toBe(403)
    await settle()
    expect(backend.upgrades).toBe(upgradesBefore)
    expect(backend.plainRequests).toBe(0)

    // When closure flips to admitted after user confirm, the next ws-open reaches upstream and is accepted
    admitted = true
    relay.sendControl({ t: 'ws-open', id: 13, url: WS_PATH, headers: [['x-whale-route', 'R'.repeat(22)]] })
    await relay.controls.next(m => m.t === 'ws-accept' && m.id === 13)
    expect(backend.upgrades).toBe(upgradesBefore + 1)
    // And non-standalone connector never lets a client spoof x-dsh-edge-standalone into a standalone session
    expect(isStandaloneEdgeHeaders(backend.lastHeaders())).toBe(true)
  })

  it('operator non-standalone connector strips client x-dsh-edge-standalone and never upgrades to wss-required check on ws', async () => {
    // Given a non-standalone connector and a standalone connector pointed at plaintext ws://
    const backend = await startBackend()
    const officialRelay = await startFakeRelay()
    const officialConnector = new RelayBridgeConnector({
      endpoint: `wss://203.0.113.10:${officialRelay.port}/__relay/connector`,
      id: LEASE_ID, secret: LEASE_SECRET, hostname: `203.0.113.10:${officialRelay.port}`,
      upstream: `http://127.0.0.1:${backend.port}`,
      openTlsSocket: makeStandaloneWssSocketOpener({ pin: ipCert.pin, dialHost: '127.0.0.1' }),
    })
    cleanups.push(() => officialConnector.stop())
    officialConnector.start()
    await vi.waitFor(() => { expect(officialConnector.state.state).toBe('connected') }, { timeout: 3000 })
    // When client tries to smuggle x-dsh-edge-standalone through official connector ws-open
    officialRelay.sendControl({
      t: 'ws-open', id: 21, url: WS_PATH,
      headers: [['x-dsh-edge-standalone', 'standalone-v1'], ['x-whale-route', 'R'.repeat(22)]],
    })
    await officialRelay.controls.next(m => m.t === 'ws-accept' && m.id === 21)
    // Then x-dsh-edge-standalone and x-whale-route were filtered so standalone marker is absent
    expect(backend.lastHeaders()['x-dsh-edge-standalone']).toBeUndefined()
    expect(backend.lastHeaders()['x-whale-route']).toBeUndefined()
    expect(isStandaloneEdgeHeaders(backend.lastHeaders())).toBe(false)

    // And standalone connector refuses plaintext ws endpoint without dialing
    const insecure = new RelayBridgeConnector({
      endpoint: 'ws://127.0.0.1:9/__relay/connector', id: LEASE_ID, secret: LEASE_SECRET,
      hostname: 'localhost', upstream: `http://127.0.0.1:${backend.port}`, standalone: true,
    })
    cleanups.push(() => insecure.stop())
    insecure.start()
    expect(insecure.state).toEqual({ state: 'failed', error: 'standalone connector requires a wss endpoint' })
    expect(bridgeUpstreamHeaders([['x-dsh-edge-standalone', 'standalone-v1'], ['x-whale-route', 'abc']], 'h')['x-whale-route']).toBeUndefined()
  })
})

interface MountedHost {
  readonly routes: Array<{ path: string; handler: (req: IncomingMessage, res: unknown) => void | Promise<void> }>
  readonly upgrades: Array<{ path: string; handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void> }>
  readonly disposers: Array<() => void>
}

function socketPair(): { inbound: PassThrough; socket: Duplex; serverBytes: () => Buffer } {
  const inbound = new PassThrough()
  const outbound = new PassThrough()
  const chunks: Buffer[] = []
  outbound.on('data', chunk => { chunks.push(Buffer.from(chunk)) })
  return { inbound, socket: Duplex.from({ readable: inbound, writable: outbound }) as unknown as Duplex, serverBytes: () => Buffer.concat(chunks) }
}

function seedStandaloneState(home: string, profile: string, state: Record<string, unknown>): string {
  const file = standaloneStateFile(profile, home)
  mkdirSync(join(home, 'remote-web-ui-standalone'), { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(state), { mode: 0o600 })
  return file
}

async function mountIsolatedPlugin(state?: Record<string, unknown>): Promise<MountedHost & { home: string }> {
  const home = mkdtempSync(join(tmpdir(), 'whale-plugin-standalone-'))
  process.env.DSH_HOME = home
  const profile = resolveBridgeConfig({}).profile
  if (state !== undefined) seedStandaloneState(home, profile, state)
  cleanups.push(() => removeLeafTree(home))
  const host: MountedHost = { routes: [], upgrades: [], disposers: [] }
  const ctx = {
    typertGateway: { invoke: async () => ({}), stream: async () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }) },
    webServer: {
      register: (route: MountedHost['routes'][number]) => { host.routes.push(route); return () => {} },
      registerUpgrade: (route: MountedHost['upgrades'][number]) => { host.upgrades.push(route); return () => {} },
    },
    tools: { register: () => () => undefined },
    effect: (callback: () => () => void) => { host.disposers.push(callback()); return () => undefined },
    on: () => () => undefined,
  } as unknown as Context
  cleanups.push(() => {
    for (const dispose of [...host.disposers].reverse()) { try { dispose() } catch { } }
  })
  apply(ctx, { relay: false, autoTunnel: false })
  await settle()
  return { ...host, home }
}

function upgradeReq(url: string, extraHeaders: Record<string, string> = {}): IncomingMessage {
  return {
    url, method: 'GET', socket: { remoteAddress: '127.0.0.1' },
    headers: {
      host: '127.0.0.1:3080', upgrade: 'websocket', connection: 'Upgrade',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...extraHeaders,
    },
  } as unknown as IncomingMessage
}

function callPairRoute(host: MountedHost): Promise<Record<string, unknown>> {
  const route = host.routes.find(r => r.path === PAIR_TOKEN_PATH)
  if (route === undefined) throw new Error('pair token route missing')
  return new Promise(resolve => {
    const fakeRes = {
      statusCode: 200,
      writeHead(code: number) { this.statusCode = code },
      end(body?: string) { resolve(JSON.parse(String(body)) as Record<string, unknown>) },
    }
    void route.handler({ method: 'GET', headers: { host: '127.0.0.1:3080' }, socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage, fakeRes)
  })
}

describe('mounted plugin standalone cold-start and inbound confirmation gate', () => {
  it('user staged-only state does not emit standalone QR or admit standalone-marked inbound upgrades', async () => {
    // Given a persisted state file holding only an unconfirmed staged lease while activeProvider is official
    const stagedLease = {
      id: LEASE_ID, secret: LEASE_SECRET, instanceId: 'a'.repeat(32),
      publicOrigin: 'wss://relay.example.org:8848', routeId: 'R'.repeat(22),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }
    const host = await mountIsolatedPlugin({ version: 1, activeProvider: 'official', staged: stagedLease })
    const up = host.upgrades.find(u => u.path === WS_PATH) ?? host.upgrades[0]!
    const markers = edgeMarkerHeaders('relay-bridge', true)
    // When requesting upgrade with valid process standalone marker headers and reading pair token
    const pairA = socketPair()
    await up.handler(upgradeReq(WS_PATH, markers), pairA.socket, Buffer.alloc(0))
    const pairB = socketPair()
    await up.handler(upgradeReq(WS_PATH + '?token=abc', markers), pairB.socket, Buffer.alloc(0))
    const tokenJson = await callPairRoute(host)
    // Then standalone-marked inbound is 403 before session upgrade, and pair token is NOT a standalone code
    expect(pairA.serverBytes().toString('utf8')).toContain('HTTP/1.1 403 Forbidden')
    expect(pairB.serverBytes().toString('utf8')).toContain('HTTP/1.1 403 Forbidden')
    expect(tokenJson.relayProvider).toBeUndefined()
    expect(typeof tokenJson.token === 'string' && String(tokenJson.token).length > 0).toBe(true)
    expect(JSON.stringify(tokenJson)).not.toContain('standalone-v1')
  })

  it('user cold-start active standalone state withholds QR until ready and blocks spoofed query-token or unready standalone upgrades', async () => {
    // Given a persisted confirmed active standalone binding on disk at plugin startup (connector not attached yet)
    const binding = {
      id: LEASE_ID, secret: LEASE_SECRET, instanceId: 'a'.repeat(32),
      publicOrigin: 'wss://relay.example.org:8848', routeId: 'R'.repeat(22),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }
    const host = await mountIsolatedPlugin({ version: 1, activeProvider: 'standalone-v1', binding })
    const up = host.upgrades.find(u => u.path === WS_PATH) ?? host.upgrades[0]!
    const markers = edgeMarkerHeaders('relay-bridge', true)
    // When fetching pair token and attempting standalone-marked upgrades with query token or while unattached
    const tokenJson = await callPairRoute(host)
    const pairQuery = socketPair()
    await up.handler(upgradeReq(WS_PATH + '?token=abc', markers), pairQuery.socket, Buffer.alloc(0))
    const pairUnattached = socketPair()
    await up.handler(upgradeReq(WS_PATH, markers), pairUnattached.socket, Buffer.alloc(0))
    // Then pair token route returns unready standalone shape without minting official URL or bare token QR, and upgrades are 403
    expect(tokenJson).toMatchObject({ ok: true, token: '', standaloneReady: false, relayProvider: 'standalone-v1' })
    expect('url' in tokenJson).toBe(false)
    expect('pairingUrl' in tokenJson).toBe(false)
    expect(pairQuery.serverBytes().toString('utf8')).toContain('HTTP/1.1 403 Forbidden')
    expect(pairUnattached.serverBytes().toString('utf8')).toContain('HTTP/1.1 403 Forbidden')
    // And a loopback direct upgrade without standalone markers still works normally (greeting answered)
    const directPair = socketPair()
    await up.handler(upgradeReq(WS_PATH), directPair.socket, Buffer.alloc(0))
    expect(directPair.serverBytes().length).toBeGreaterThan(0)
    expect(directPair.serverBytes().toString('utf8')).not.toContain('HTTP/1.1 403 Forbidden')
    // Then forged standalone marker without process token is NOT trusted as relay marker, and active standalone still forces AEAD and blocks query token
    const forgedPair = socketPair()
    await up.handler(upgradeReq(WS_PATH, { 'x-dsh-edge-standalone': 'standalone-v1' }), forgedPair.socket, Buffer.alloc(0))
    expect(forgedPair.serverBytes().length).toBeGreaterThan(0)
    expect(forgedPair.serverBytes().toString('utf8')).not.toContain('HTTP/1.1 403 Forbidden')
    const forgedQuery = socketPair()
    await up.handler(upgradeReq(WS_PATH + '?token=abc', { 'x-dsh-edge-standalone': 'standalone-v1' }), forgedQuery.socket, Buffer.alloc(0))
    expect(forgedQuery.serverBytes().toString('utf8')).toContain('HTTP/1.1 403 Forbidden')
  })
})

describe('standalone bridge wiring and schedule switch helpers', () => {
  it('operator disables official tunnel claim and ingress sync in standalone wiring and gates relaySchedule flag', () => {
    // Given bridge config with official relay enabled and gate port bound
    const config = resolveBridgeConfig({ relay: true, autoTunnel: false, relaySchedule: false })
    // When building wiring plans with and without standaloneActive and evaluating relayScheduleEnabledOf env matrix
    const officialPlan = bridgeWiringPlanOf({ config, gatePort: 45678, standaloneActive: false })
    const standalonePlan = bridgeWiringPlanOf({ config, gatePort: 45678, standaloneActive: true })
    expect(standalonePlan.tunnel).toBeUndefined()
    expect(standalonePlan.claim).toBe(false)
    expect(standalonePlan.ingress.enabled).toBe(false)
    expect(officialPlan.claim).toBe(true)
    expect(relayScheduleEnabledOf({ relaySchedule: false }, {})).toBe(false)
    expect(relayScheduleEnabledOf({}, {})).toBe(true)
    expect(relayScheduleEnabledOf({ relaySchedule: false }, { DSH_REMOTE_RELAY_SCHEDULE: 'on' })).toBe(true)
    expect(relayScheduleEnabledOf({ relaySchedule: true }, { DSH_REMOTE_RELAY_SCHEDULE: 'off' })).toBe(false)
    // Then schedule switch obeys env override and config fallback
    expect(relayScheduleEnabledOf({ relaySchedule: true }, { DSH_REMOTE_RELAY_SCHEDULE: 'bogus' })).toBe(false)
  })
})
