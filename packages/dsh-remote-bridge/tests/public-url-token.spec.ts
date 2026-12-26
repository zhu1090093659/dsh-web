import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { base64UrlDecode, base64UrlEncode, tokenHash } from '../src/core/crypto.ts'
import { AeadSession, CLOSE_AEAD_POLICY } from '../src/core/envelope.ts'
import type { BridgeHub } from '../src/core/hub.ts'
import { PAIR_TOKEN_PATH, WS_PATH } from '../src/core/protocol.ts'
import { edgeMarkerHeaders } from '../src/host/edge-origin.ts'
import { createIngressGate, type IngressGate } from '../src/host/ingress-gate.ts'
import { AEAD_HANDSHAKE_TIMEOUT_MS, hasQueryToken, serveUpgrade } from '../src/host/websocket.ts'
import { ROSTER_PATH, apply } from '../src/index.ts'
import { requestFrame } from './support/harness.ts'

const WEB_SOCKET_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='
const PUBLIC_BASE = 'https://abc123.dsh-market.com'

interface RegisteredRoute {
  readonly path: string
  readonly handler: (req: IncomingMessage, res: unknown) => void | Promise<void>
}

interface RegisteredUpgrade {
  readonly path: string
  readonly handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>
}

interface FakeHost {
  readonly routes: RegisteredRoute[]
  readonly upgrades: RegisteredUpgrade[]
}

interface TokenBody {
  readonly token: string
  readonly url: string
  readonly origin?: string
  readonly pairingUrl?: string
}

interface EnrolledDevice {
  readonly deviceToken: string
  readonly deviceId: string
}

interface MethodReply {
  readonly ok?: boolean
  readonly r?: Record<string, unknown>
  readonly e?: { readonly code?: string }
}

const liveServers: http.Server[] = []
const liveGates: IngressGate[] = []
const liveSockets: Duplex[] = []
const liveHomes: string[] = []
const liveDisposers: Array<() => void> = []
let savedDshHome: string | undefined
let savedPublicBase: string | undefined

function trackSocket<T extends Duplex>(socket: T): T {
  liveSockets.push(socket)
  socket.on('error', () => undefined)
  return socket
}

afterEach(async () => {
  if (savedDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedDshHome
  if (savedPublicBase === undefined) delete process.env.DSH_REMOTE_PUBLIC_BASE_URL
  else process.env.DSH_REMOTE_PUBLIC_BASE_URL = savedPublicBase
  for (const socket of liveSockets.splice(0).reverse()) socket.destroy()
  for (const dispose of liveDisposers.splice(0).reverse()) {
    try { dispose() } catch { /* continue tearing down */ }
  }
  for (const gate of liveGates.splice(0).reverse()) gate.stop()
  for (const server of liveServers.splice(0).reverse()) {
    if (server.listening) await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
  for (const home of liveHomes.splice(0).reverse()) await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
}

async function mountBridge(): Promise<{
  host: FakeHost
  home: string
  port: number
  gatePort: number
  seenUrls: string[]
}> {
  savedDshHome = process.env.DSH_HOME
  savedPublicBase = process.env.DSH_REMOTE_PUBLIC_BASE_URL
  const home = await mkdtemp(join(tmpdir(), 'dsh-rb-public-url-'))
  liveHomes.push(home)
  process.env.DSH_HOME = home
  process.env.DSH_REMOTE_PUBLIC_BASE_URL = PUBLIC_BASE

  const routes: RegisteredRoute[] = []
  const upgrades: RegisteredUpgrade[] = []
  const disposers: Array<() => void> = []
  const ctx = {
    get: () => undefined,
    typertGateway: {
      invoke: async (request: { method?: string }) => (request.method === 'list' ? { items: [] } : {}),
      stream: async () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
    webServer: {
      register: (route: RegisteredRoute) => {
        routes.push(route)
        return () => undefined
      },
      registerUpgrade: (route: RegisteredUpgrade) => {
        upgrades.push(route)
        return () => undefined
      },
    },
    tools: { register: () => () => undefined },
    effect: (callback: () => () => void) => { disposers.push(callback()); return () => undefined },
    on: () => () => undefined,
  } as unknown as Context
  apply(ctx)
  liveDisposers.push(...disposers.reverse())

  const upgradeHandler = upgrades.find(route => route.path === WS_PATH)?.handler
  if (upgradeHandler === undefined) throw new Error('expected plugin to register the WS upgrade route')
  const seenUrls: string[] = []
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end() })
  server.on('connection', socket => { trackSocket(socket) })
  server.on('upgrade', (req, socket, head) => {
    trackSocket(socket)
    seenUrls.push(req.url ?? '')
    void upgradeHandler(req, socket, head)
  })
  liveServers.push(server)
  const port = await listen(server)

  const gate = createIngressGate({ upstreamHost: '127.0.0.1', upstreamPort: port })
  liveGates.push(gate)
  const { port: gatePort } = await gate.start()
  return { host: { routes, upgrades }, home, port, gatePort, seenUrls }
}

async function mintBootstrapToken(host: FakeHost, port: number): Promise<TokenBody> {
  const route = host.routes.find(candidate => candidate.path === PAIR_TOKEN_PATH)
  if (route === undefined) throw new Error('expected pair token route')
  let status = 0
  let body = ''
  const res = {
    writeHead(code: number) { status = code; return res },
    end(text?: string) { body = text ?? '' },
  }
  const req = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:' + String(port) },
    method: 'GET',
    url: PAIR_TOKEN_PATH,
  } as unknown as IncomingMessage
  await route.handler(req, res)
  expect(status).toBe(200)
  return JSON.parse(body) as TokenBody
}

interface HttpAnswer {
  readonly status: number
  readonly socket: Socket | undefined
}

function dialUpgrade(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  onSocket?: (socket: Socket, head: Buffer) => void,
): Promise<HttpAnswer> {
  return new Promise((resolve) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      path,
      agent: false,
      headers: {
        host: '127.0.0.1:' + String(port),
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': WEB_SOCKET_KEY,
        'sec-websocket-version': '13',
        ...headers,
      },
    })
    let done = false
    const finish = (answer: HttpAnswer): void => {
      if (done) return
      done = true
      resolve(answer)
    }
    request.on('upgrade', (response, socket, head: Buffer) => {
      trackSocket(socket)
      onSocket?.(socket, head)
      finish({ status: response.statusCode ?? 0, socket })
    })
    request.on('response', (response) => {
      response.resume()
      response.on('end', () => {
        finish({ status: response.statusCode ?? 0, socket: undefined })
      })
    })
    request.on('error', () => {
      finish({ status: 0, socket: undefined })
    })
    request.end()
  })
}

function maskedTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const mask = Buffer.from([0x21, 0x43, 0x65, 0x87])
  const head = payload.length < 126
    ? Buffer.from([0x81, 0x80 | payload.length])
    : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff])
  const masked = Buffer.alloc(payload.length)
  for (let index = 0; index < payload.length; index += 1) masked[index] = payload[index]! ^ mask[index % 4]!
  return Buffer.concat([head, mask, masked])
}

interface OuterFrame {
  readonly opcode: number
  readonly payload: Buffer
}

function takeServerFrames(buffer: Buffer): { frames: OuterFrame[]; rest: Buffer } {
  const frames: OuterFrame[] = []
  let rest = buffer
  while (rest.length >= 2) {
    const opcode = (rest[0] ?? 0) & 0x0f
    let length = rest[1] ?? 0
    let offset = 2
    if (length === 126) {
      if (rest.length < 4) break
      length = rest.readUInt16BE(2)
      offset = 4
    } else if (length === 127) {
      if (rest.length < 10) break
      length = Number(rest.readBigUInt64BE(2))
      offset = 10
    }
    if (rest.length < offset + length) break
    frames.push({ opcode, payload: rest.subarray(offset, offset + length) })
    rest = rest.subarray(offset + length)
  }
  return { frames, rest }
}

interface WireClient {
  readonly socket: Socket
  readonly client: AeadSession
  readonly inner: string[]
  readonly outerReceived: string[]
  readonly outerSent: string[]
  readonly plainOuter: string[]
  readonly closeCodes: () => number[]
  waitFor(cond: () => boolean): Promise<void>
  call(id: number, method: string, params?: Record<string, unknown>): Promise<MethodReply | undefined>
}

function createWireClient(socket: Socket, initialHead: Buffer, secret: string): WireClient {
  let pending = initialHead
  const inner: string[] = []
  const outerReceived: string[] = []
  const outerSent: string[] = []
  const plainOuter: string[] = []
  const closeCodesSeen: number[] = []
  const listeners = new Set<() => void>()
  const signalChange = (): void => {
    for (const wake of [...listeners]) wake()
  }

  const client = new AeadSession({
    role: 'initiator',
    secret,
    sendText: (text) => {
      outerSent.push(text)
      socket.write(maskedTextFrame(text))
    },
    onPlaintext: (text) => { inner.push(text); signalChange() },
    onClose: () => { signalChange() },
  })

  const pumpFrames = (): void => {
    const { frames, rest } = takeServerFrames(pending)
    pending = rest
    for (const frame of frames) {
      if (frame.opcode === 0x8) {
        closeCodesSeen.push(frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005)
        continue
      }
      if (frame.opcode !== 0x1) continue
      const text = frame.payload.toString('utf8')
      outerReceived.push(text)
      const parsed = JSON.parse(text) as { t?: unknown }
      if (typeof parsed.t === 'string' && parsed.t.startsWith('aead')) client.handleText(text)
      else plainOuter.push(text)
    }
    signalChange()
  }

  const wireClient: WireClient = {
    socket,
    client,
    inner,
    outerReceived,
    outerSent,
    plainOuter,
    closeCodes: () => [...closeCodesSeen],
    waitFor: async (cond) => {
      while (!cond()) {
        await new Promise<void>((resolve) => {
          const done = (): void => { listeners.delete(done); resolve() }
          listeners.add(done)
          if (cond()) done()
        })
      }
    },
    call: async (id, method, params = {}) => {
      client.send(requestFrame(id, method, params))
      await wireClient.waitFor(() => inner.some((text) => {
        try { return (JSON.parse(text) as { id?: number }).id === id } catch { return false }
      }) || closeCodesSeen.length > 0 || client.failed)
      return inner
        .map(text => JSON.parse(text) as { t?: string; id?: number } & MethodReply)
        .find(frame => frame.t === 'res' && frame.id === id)
    },
  }

  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk])
    pumpFrames()
  })
  socket.on('close', signalChange)
  socket.on('end', signalChange)
  pumpFrames()
  return wireClient
}

async function connectAead(
  port: number,
  path: string,
  secret: string,
  headers: Record<string, string> = {},
): Promise<{ wire?: WireClient; status: number }> {
  let wire: WireClient | undefined
  const answer = await dialUpgrade(port, path, headers, (socket, head) => {
    wire = createWireClient(socket, head, secret)
  })
  return { ...(wire === undefined ? {} : { wire }), status: answer.status }
}

async function establish(wire: WireClient): Promise<void> {
  wire.client.start()
  await wire.waitFor(() => wire.client.ready || wire.closeCodes().length > 0 || wire.client.failed)
  expect(wire.client.ready).toBe(true)
}

async function pairFinishOnWire(wire: WireClient, token: string, beginId: number): Promise<EnrolledDevice> {
  const begin = await wire.call(beginId, 'pair.begin', { token })
  const nonce = begin?.r?.nonce
  if (typeof nonce !== 'string') throw new Error('expected pair.begin nonce inside AEAD')
  const keyPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const devicePubKey = base64UrlEncode(keyPair.publicKey.export({ type: 'spki', format: 'der' }))
  const rawNonce = base64UrlDecode(nonce)
  if (rawNonce === undefined) throw new Error('expected base64url nonce')
  const signature = base64UrlEncode(cryptoSign('sha256', rawNonce, { key: keyPair.privateKey, dsaEncoding: 'ieee-p1363' }))
  const finish = await wire.call(beginId + 1, 'pair.finish', { devicePubKey, signature })
  const deviceToken = finish?.r?.deviceToken
  const deviceId = finish?.r?.deviceId
  if (finish?.ok !== true || typeof deviceToken !== 'string' || typeof deviceId !== 'string') {
    throw new Error('expected pair.finish enrollment inside AEAD')
  }
  return { deviceToken, deviceId }
}

async function enrollPublicDevice(bridge: { gatePort: number; host: FakeHost; port: number }): Promise<EnrolledDevice> {
  const ticket = await mintBootstrapToken(bridge.host, bridge.port)
  const opened = await connectAead(bridge.gatePort, WS_PATH, ticket.token)
  if (opened.wire === undefined) throw new Error('expected enrollment upgrade')
  await establish(opened.wire)
  const enrolled = await pairFinishOnWire(opened.wire, ticket.token, 1)
  opened.wire.socket.destroy()
  return enrolled
}


class PlaintextReader {
  text: string
  readonly socket: Socket
  readonly status: number
  readonly #listeners = new Set<() => void>()

  constructor(socket: Socket, status: number, initial: Buffer) {
    this.socket = socket
    this.status = status
    this.text = initial.toString('utf8')
    socket.on('data', (chunk: Buffer) => {
      this.text += chunk.toString('utf8')
      this.#signal()
    })
    socket.on('close', () => this.#signal())
    socket.on('end', () => this.#signal())
  }

  #signal(): void {
    for (const wake of [...this.#listeners]) wake()
  }

  async waitFor(pred: (value: string) => boolean): Promise<void> {
    while (!pred(this.text)) {
      await new Promise<void>((resolve) => {
        const done = (): void => { this.#listeners.delete(done); resolve() }
        this.#listeners.add(done)
        if (pred(this.text)) done()
      })
    }
  }
}

async function plainReaderOf(port: number, path: string, headers: Record<string, string>): Promise<PlaintextReader> {
  let reader: PlaintextReader | undefined
  const answer = await dialUpgrade(port, path, headers, (socket, head) => {
    reader = new PlaintextReader(socket, 101, head)
  })
  if (reader === undefined) throw new Error('expected plaintext upgrade 101, got ' + String(answer.status))
  return reader
}

describe('public pairing URL and query-token refusal on untrusted relay ingress', () => {
  it('user receives a public pairing URL with the token only in the fragment and loopback keeps query', async () => {
    // Given a mounted bridge whose configured public base is a relay hostname
    const bridge = await mountBridge()
    // When the loopback operator route mints a bootstrap link
    const body = await mintBootstrapToken(bridge.host, bridge.port)
    const parsed = new URL(body.pairingUrl ?? '')
    // Then the phone URL carries the ticket in the fragment, never the query, while loopback url keeps ?token=
    expect(body.pairingUrl).toBe('wss://abc123.dsh-market.com/ios/v1#token=' + body.token)
    expect(parsed.search).toBe('')
    expect(parsed.searchParams.has('token')).toBe(false)
    expect(parsed.hash).toBe('#token=' + body.token)
    expect(parsed.pathname).toBe(WS_PATH)
    expect(body.url).toBe('ws://127.0.0.1:' + String(bridge.port) + WS_PATH + '?token=' + body.token)
  })

  it('operator refuses legacy query token handshakes on public tunnel ingress without spending the bootstrap token', async () => {
    // Given a bootstrap token minted on the loopback route and a public tunnel ingress gate
    const bridge = await mountBridge()
    const ticket = await mintBootstrapToken(bridge.host, bridge.port)
    // When legacy URLs carrying that token in ?token= are dialed through the tunnel gate
    const legacyPaths = [
      WS_PATH + '?token=' + ticket.token,
      WS_PATH + '?token=',
      WS_PATH + '?other=1&token=' + ticket.token,
      WS_PATH + '?token=' + ticket.token + '&token=second',
    ]
    const answers: HttpAnswer[] = []
    for (const path of legacyPaths) answers.push(await dialUpgrade(bridge.gatePort, path))
    answers.push(await dialUpgrade(bridge.gatePort, WS_PATH + '?token=' + ticket.token, { authorization: 'Bearer ' + ticket.token }))
    // Then every query-token upgrade is refused with 403 rather than 101, and the same token still pairs over clean rid AEAD
    for (const answer of answers) {
      expect(answer.status).toBe(403)
      expect(answer.socket === undefined).toBe(true)
    }
    const opened = await connectAead(bridge.gatePort, WS_PATH, ticket.token)
    if (opened.wire === undefined) throw new Error('expected clean public upgrade')
    await establish(opened.wire)
    const enrolled = await pairFinishOnWire(opened.wire, ticket.token, 1)
    expect(enrolled.deviceToken.length).toBeGreaterThan(20)
    expect(opened.wire.outerSent.join('\n').includes(ticket.token)).toBe(false)
    expect(opened.wire.outerReceived.join('\n').includes(ticket.token)).toBe(false)
    expect(bridge.seenUrls).toContain(WS_PATH)
  })

  it('operator refuses query token handshakes on public relay-bridge ingress including bearer-plus-query', async () => {
    // Given a paired device with a live deviceToken and a fresh bootstrap token
    const bridge = await mountBridge()
    const device = await enrollPublicDevice(bridge)
    const bootstrap = await mintBootstrapToken(bridge.host, bridge.port)
    const markers = edgeMarkerHeaders('relay-bridge')
    // When query-token upgrades arrive with the relay-bridge edge marker
    const answers = [
      await dialUpgrade(bridge.port, WS_PATH + '?token=' + device.deviceToken, markers),
      await dialUpgrade(bridge.port, WS_PATH + '?token=' + device.deviceToken, { ...markers, authorization: 'Bearer ' + device.deviceToken }),
      await dialUpgrade(bridge.port, WS_PATH + '?token=' + bootstrap.token, markers),
      await dialUpgrade(bridge.port, WS_PATH + '?token=', markers),
    ]
    // Then all of them get 403 and no WebSocket upgrade, while clean rid AEAD on the same edge works
    for (const answer of answers) {
      expect(answer.status).toBe(403)
      expect(answer.socket === undefined).toBe(true)
    }
    const reconnect = await connectAead(bridge.port, WS_PATH, tokenHash(device.deviceToken), markers)
    if (reconnect.wire === undefined) throw new Error('expected clean relay-bridge AEAD upgrade')
    await establish(reconnect.wire)
    const hello = await reconnect.wire.call(10, 'hello', { proto: 1 })
    expect(hello?.r?.auth).toBe('paired')
  })
})

describe('public AEAD rid authentication and compatibility', () => {
  it('user pairs over public ingress with rid AEAD on a clean URL while secrets stay off outer frames and URL', async () => {
    // Given a fragment pairing URL from the loopback route
    const bridge = await mountBridge()
    const ticket = await mintBootstrapToken(bridge.host, bridge.port)
    const pairingUrl = new URL(ticket.pairingUrl ?? '')
    const dialPath = pairingUrl.pathname
    // When the phone dials the clean path (fragment stripped) and negotiates AEAD with secret=token
    const opened = await connectAead(bridge.gatePort, dialPath, ticket.token)
    const wire = opened.wire
    if (wire === undefined) throw new Error('expected clean public path to upgrade')
    await establish(wire)
    const hello = await wire.call(1, 'hello', { proto: 1 })
    const beforePairList = await wire.call(2, 'session.list', {})
    const enrolled = await pairFinishOnWire(wire, ticket.token, 3)
    // Then AEAD rid authenticates the channel, pairing still requires pair.begin/finish, and no secret appears in outer wire text
    expect(dialPath).toBe(WS_PATH)
    expect(pairingUrl.search).toBe('')
    expect(hello?.ok).toBe(true)
    expect(hello?.r?.auth).toBe('unpaired')
    expect(beforePairList?.ok).toBe(false)
    expect(beforePairList?.e?.code).toBe('unpaired')
    expect(enrolled.deviceToken.length).toBeGreaterThan(20)
    expect(wire.plainOuter).toEqual([])
    expect(wire.closeCodes()).toEqual([])
    const outerText = [...wire.outerSent, ...wire.outerReceived].join('\n')
    for (const secret of [ticket.token, enrolled.deviceToken, tokenHash(enrolled.deviceToken)]) {
      expect(outerText.includes(secret)).toBe(false)
      expect(bridge.seenUrls.some(url => url.includes(secret))).toBe(false)
    }
    expect(bridge.seenUrls).toEqual([WS_PATH])
  })

  it('user reconnects on public ingress with tokenHash rid alone and bearer headers cannot rebind identity', async () => {
    // Given two already enrolled devices A and B
    const bridge = await mountBridge()
    const deviceA = await enrollPublicDevice(bridge)
    const deviceB = await enrollPublicDevice(bridge)
    expect(deviceA.deviceId).not.toBe(deviceB.deviceId)

    // When device A reconnects with only secret=tokenHash(deviceTokenA) and no query or Authorization header
    const clean = await connectAead(bridge.gatePort, WS_PATH, tokenHash(deviceA.deviceToken))
    if (clean.wire === undefined) throw new Error('expected clean reconnect upgrade')
    await establish(clean.wire)
    const helloA = await clean.wire.call(20, 'hello', { proto: 1 })
    const listA = await clean.wire.call(21, 'session.list', {})
    // Then hello and session.list are authenticated as paired
    expect(clean.status).toBe(101)
    expect(helloA?.r?.auth).toBe('paired')
    expect(listA?.ok).toBe(true)

    // When a session presents device B bearer header but negotiates AEAD with device A tokenHash rid
    const mixed = await connectAead(bridge.gatePort, WS_PATH, tokenHash(deviceA.deviceToken), { authorization: 'Bearer ' + deviceB.deviceToken })
    if (mixed.wire === undefined) throw new Error('expected mixed reconnect upgrade')
    await establish(mixed.wire)
    const helloMixed = await mixed.wire.call(29, 'hello', { proto: 1, cap: ['push.v1'] })
    expect(helloMixed?.r?.auth).toBe('paired')
    const canaryApns = 'cd'.repeat(32)
    const pushReply = await mixed.wire.call(30, 'push.register', { deviceToken: canaryApns, environment: 'sandbox', bundle: 'com.example.bridge' })
    // Then device identity bound to the connection is A from the AEAD rid, never B from the header
    expect(pushReply?.ok).toBe(true)
    const rosterOnDisk = JSON.parse(await readFile(join(bridge.home, ROSTER_PATH), 'utf8')) as { devices?: Array<{ deviceId: string; push?: { deviceToken?: string } }> }
    const bound = (rosterOnDisk.devices ?? []).filter(row => row.push?.deviceToken === canaryApns)
    expect(bound.map(row => row.deviceId)).toEqual([deviceA.deviceId])
  })

  it('operator refuses wrong rid secrets on public ingress even when a valid device bearer header is present', async () => {
    // Given an enrolled device with a known deviceToken
    const bridge = await mountBridge()
    const device = await enrollPublicDevice(bridge)
    // When a public client supplies the valid Authorization bearer but an unknown AEAD rid secret
    const wrong = await connectAead(bridge.gatePort, WS_PATH, 'unknown-wrong-secret-for-rid', { authorization: 'Bearer ' + device.deviceToken })
    const wire = wrong.wire
    if (wire === undefined) throw new Error('expected HTTP upgrade before AEAD hello')
    wire.client.start()
    await wire.waitFor(() => wire.closeCodes().length > 0 || wire.client.failed)
    // Then AEAD fails closed with handshake-failed and 1008 and never reaches protocol hello
    expect(wire.client.ready).toBe(false)
    expect(wire.closeCodes()).toContain(CLOSE_AEAD_POLICY)
    expect(wire.inner).toEqual([])
    expect(wire.outerReceived.some(text => (JSON.parse(text) as { code?: string }).code === 'handshake-failed')).toBe(true)
  })

  it('operator keeps direct loopback query token auth and pairing working with spoofed edge headers', async () => {
    // Given an enrolled device and a fresh bootstrap token dialed directly on loopback
    const bridge = await mountBridge()
    const device = await enrollPublicDevice(bridge)
    const ticket = await mintBootstrapToken(bridge.host, bridge.port)
    const spoof = { 'x-dsh-edge-token': 'forged-token', 'x-dsh-edge-origin': 'tunnel' }
    // When direct loopback upgrades carry ?token= for a device token and for a bootstrap token
    const deviceReader = await plainReaderOf(bridge.port, WS_PATH + '?token=' + device.deviceToken, spoof)
    deviceReader.socket.write(maskedTextFrame(requestFrame(1, 'hello', { proto: 1 })))
    await deviceReader.waitFor(value => value.includes('"auth":"paired"'))

    const bootstrapReader = await plainReaderOf(bridge.port, WS_PATH + '?token=' + ticket.token, spoof)
    bootstrapReader.socket.write(maskedTextFrame(requestFrame(2, 'pair.begin', { token: ticket.token })))
    await bootstrapReader.waitFor(value => value.includes('"nonce"'))

    // Then neither is refused by public 403 rules: device query auth answers paired and bootstrap pair.begin issues a nonce
    expect(deviceReader.status).toBe(101)
    expect(deviceReader.text.includes('"auth":"paired"')).toBe(true)
    expect(bootstrapReader.status).toBe(101)
    expect(bootstrapReader.text.includes('"nonce"')).toBe(true)
  })

  it('operator closes pre-auth public carriers that miss the AEAD deadline without attaching them to the hub', () => {
    // Given a deferred-auth carrier whose client never sends aead.hi
    vi.useFakeTimers()
    try {
      const inbound = new PassThrough()
      const outbound = new PassThrough()
      const chunks: Buffer[] = []
      outbound.on('data', chunk => { chunks.push(Buffer.from(chunk)) })
      const socket = Duplex.from({ readable: inbound, writable: outbound })
      let attachCount = 0
      const hub = {
        attach: () => { attachCount += 1; return { handleText: async () => undefined } },
        detach: () => undefined,
      } as unknown as BridgeHub
      const carrier = serveUpgrade({
        socket,
        secWebSocketKey: WEB_SOCKET_KEY,
        head: Buffer.alloc(0),
        hub,
        aead: { required: true, resolveSecret: () => undefined },
        resolveAeadAuth: () => ({ deviceId: 'must-not-attach' }),
      })
      // When time advances to just before and then across the handshake deadline
      vi.advanceTimersByTime(AEAD_HANDSHAKE_TIMEOUT_MS - 1)
      const attachedBefore = attachCount
      const closedBefore = carrier.closed
      vi.advanceTimersByTime(1)
      // Then nothing attached to the hub and the carrier closed with policy code 1008
      expect(attachedBefore).toBe(0)
      expect(closedBefore).toBe(false)
      expect(attachCount).toBe(0)
      expect(carrier.closed).toBe(true)
      const raw = Buffer.concat(chunks)
      const boundary = raw.indexOf(Buffer.from('\r\n\r\n'))
      const frames = takeServerFrames(raw.subarray(boundary + 4)).frames
      const close = frames.find(frame => frame.opcode === 0x8)
      expect(close?.payload.readUInt16BE(0)).toBe(CLOSE_AEAD_POLICY)
    } finally {
      vi.useRealTimers()
    }
  })

  it('operator detects any token query key including empty values and rejects malformed URLs closed', () => {
    // Given upgrade URLs with no query, a token key with value, empty value or bare key, and lookalike keys
    const urls = ['/ios/v1', '/ios/v1?token=abc', '/ios/v1?token=', '/ios/v1?token', '/ios/v1?tokens=abc', undefined, 'http://[bad']
    // When hasQueryToken inspects each URL
    const verdicts = urls.map(url => hasQueryToken(url))
    // Then only token keys or unparseable URLs trip the public guard
    expect(verdicts).toEqual([false, true, true, true, false, false, true])
  })
})
