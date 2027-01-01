import { createPublicKey, generateKeyPairSync, sign as cryptoSign, verify } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { base64UrlDecode, base64UrlEncode, tokenHash } from '../src/core/crypto.ts'
import { AeadSession, CLOSE_AEAD_POLICY } from '../src/core/envelope.ts'
import { createAeadSecretLookup } from '../src/core/pairing.ts'
import { PAIR_TOKEN_PATH, WS_PATH } from '../src/core/protocol.ts'
import { createIngressGate, type IngressGate } from '../src/host/ingress-gate.ts'
import { LanForwarder } from '../src/host/lan-forward.ts'
import { createRouteCatalog } from '../src/host/route-catalog.ts'
import { discoveryPacket } from '../src/host/route-mdns.ts'
import { serveUpgrade } from '../src/host/websocket.ts'
import { ROSTER_PATH, apply } from '../src/index.ts'
import { makeBareHub, requestFrame } from './support/harness.ts'

const WEB_SOCKET_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='

interface MethodReply {
  readonly ok?: boolean
  readonly r?: Record<string, unknown>
  readonly e?: { readonly code?: string }
}

const liveHomes: string[] = []
const liveClosers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of liveClosers.splice(0).reverse()) {
    try { await close() } catch { /* keep tearing down remaining mounts */ }
  }
  for (const home of liveHomes.splice(0).reverse()) await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  delete process.env.DSH_HOME
})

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

function takeServerFrames(buffer: Buffer): { frames: Array<{ opcode: number; payload: Buffer }>; rest: Buffer } {
  const frames: Array<{ opcode: number; payload: Buffer }> = []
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

interface WireSocket {
  readonly texts: string[]
  readonly closeCodes: number[]
  readonly closed: () => boolean
  readonly sendText: (text: string) => void
  readonly onMessage: (cb: () => void) => () => void
  readonly close: () => void
  readonly waitFor: (cond: () => boolean) => Promise<void>
}

function openWire(port: number, path: string, headers: Record<string, string> = {}): Promise<WireSocket> {
  return new Promise((resolve, reject) => {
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
    request.on('upgrade', (_response, socket: Duplex, head: Buffer) => {
      let pending = head
      const texts: string[] = []
      const closeCodes: number[] = []
      const listeners = new Set<() => void>()
      let isClosed = false
      const signal = (): void => { for (const wake of [...listeners]) wake() }
      const pump = (): void => {
        const parsed = takeServerFrames(pending)
        pending = parsed.rest
        for (const frame of parsed.frames) {
          if (frame.opcode === 0x8) closeCodes.push(frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005)
          else if (frame.opcode === 0x1) texts.push(frame.payload.toString('utf8'))
        }
        signal()
      }
      socket.on('error', () => undefined)
      socket.on('data', (chunk: Buffer) => { pending = Buffer.concat([pending, chunk]); pump() })
      socket.on('close', () => { isClosed = true; signal() })
      pump()
      resolve({
        texts,
        closeCodes,
        closed: () => isClosed || socket.destroyed,
        sendText: (text) => { socket.write(maskedTextFrame(text)) },
        onMessage: (cb) => { listeners.add(cb); return () => { listeners.delete(cb) } },
        close: () => { socket.destroy() },
        waitFor: async (cond) => {
          while (!cond()) {
            await new Promise<void>((res) => {
              const done = (): void => { listeners.delete(done); res() }
              listeners.add(done)
              if (cond()) done()
            })
          }
        },
      })
    })
    request.on('response', (response) => {
      response.resume()
      response.on('end', () => { reject(new Error('upgrade refused with HTTP ' + String(response.statusCode))) })
    })
    request.on('error', reject)
    request.end()
  })
}

async function connectAead(port: number, secret: string, extraHeaders: Record<string, string> = {}) {
  const wire = await openWire(port, WS_PATH, extraHeaders)
  const inner: string[] = []
  let cursor = 0
  const client = new AeadSession({
    role: 'initiator',
    secret,
    sendText: (text) => { wire.sendText(text) },
    onPlaintext: (text) => { inner.push(text) },
    onClose: () => undefined,
  })
  const drain = (): void => {
    while (cursor < wire.texts.length) {
      const text = wire.texts[cursor++] as string
      client.handleText(text)
    }
  }
  wire.onMessage(drain)
  const call = async (id: number, method: string, params: Record<string, unknown> = {}): Promise<MethodReply | undefined> => {
    client.send(requestFrame(id, method, params))
    await wire.waitFor(() => inner.some((text) => {
      try { return (JSON.parse(text) as { id?: number }).id === id } catch { return false }
    }) || wire.closeCodes.length > 0 || client.failed || wire.closed())
    drain()
    return inner
      .map(text => JSON.parse(text) as { t?: string; id?: number } & MethodReply)
      .find(frame => frame.t === 'res' && frame.id === id)
  }
  client.start()
  await wire.waitFor(() => client.ready || wire.closeCodes.length > 0 || client.failed || wire.closed())
  drain()
  return { client, inner, wire, call, close: wire.close }
}

async function connectPlain(port: number, path: string, headers: Record<string, string> = {}) {
  const wire = await openWire(port, path, headers)
  const call = async (id: number, method: string, params: Record<string, unknown> = {}): Promise<MethodReply | undefined> => {
    wire.sendText(requestFrame(id, method, params))
    await wire.waitFor(() => wire.texts.some((text) => {
      try { return (JSON.parse(text) as { id?: number }).id === id } catch { return false }
    }))
    return wire.texts
      .map(text => JSON.parse(text) as { t?: string; id?: number } & MethodReply)
      .find(frame => frame.t === 'res' && frame.id === id)
  }
  return { wire, call, close: wire.close }
}

async function pairWithBootstrap(port: number, bootstrapToken: string) {
  const wire = await connectAead(port, bootstrapToken)
  if (!wire.client.ready) { wire.close(); throw new Error('bootstrap AEAD handshake failed: ' + JSON.stringify(wire.wire.closeCodes)) }
  const begin = await wire.call(1, 'pair.begin', { token: bootstrapToken })
  const nonce = begin?.r?.nonce
  if (typeof nonce !== 'string') { wire.close(); throw new Error('pair.begin returned no nonce') }
  const keyPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const devicePubKey = base64UrlEncode(keyPair.publicKey.export({ type: 'spki', format: 'der' }))
  const rawNonce = base64UrlDecode(nonce)
  if (rawNonce === undefined) { wire.close(); throw new Error('nonce is not base64url') }
  const signature = base64UrlEncode(cryptoSign('sha256', rawNonce, { key: keyPair.privateKey, dsaEncoding: 'ieee-p1363' }))
  const finish = await wire.call(2, 'pair.finish', { devicePubKey, signature })
  const deviceToken = finish?.r?.deviceToken
  const deviceId = finish?.r?.deviceId
  wire.close()
  if (typeof deviceToken !== 'string' || typeof deviceId !== 'string') throw new Error('pair.finish did not enroll device')
  return { deviceToken, deviceId }
}

interface RunningHost {
  readonly port: number
  readonly gatePort: number
  readonly lanPort: number
  readonly mintBootstrap: () => Promise<string>
  readonly close: () => Promise<void>
}

async function bootHost(home: string): Promise<RunningHost> {
  process.env.DSH_HOME = home
  const routes: Array<{ path: string; handler: (req: IncomingMessage, res: unknown) => void | Promise<void> }> = []
  const upgrades: Array<{ path: string; handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void> }> = []
  const disposers: Array<() => void> = []
  const ctx = {
    get: () => undefined,
    typertGateway: {
      invoke: async (request: { method?: string }) => (request.method === 'list' ? { items: [] } : {}),
      stream: async () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
    webServer: {
      register: (route: { path: string; handler: (req: IncomingMessage, res: unknown) => void | Promise<void> }) => {
        routes.push(route)
        return () => undefined
      },
      registerUpgrade: (route: { path: string; handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void> }) => {
        upgrades.push(route)
        return () => undefined
      },
    },
    tools: { register: () => () => undefined },
    effect: (callback: () => () => void) => { disposers.push(callback()); return () => undefined },
    on: () => () => undefined,
  } as unknown as Context
  apply(ctx)
  const upgradeHandler = upgrades.find(route => route.path === WS_PATH)?.handler
  if (upgradeHandler === undefined) throw new Error('expected protocol upgrade route')
  const sockets = new Set<Duplex>()
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end() })
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    void upgradeHandler(req, socket, head)
  })
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
  const gate: IngressGate = createIngressGate({ upstreamHost: '127.0.0.1', upstreamPort: port })
  const { port: gatePort } = await gate.start()
  const lanForwarder = new LanForwarder()
  const lanState = await lanForwarder.start('127.0.0.1', 0, port)
  if (!lanState.listening || lanState.port === undefined) throw new Error('expected LAN forwarder listening')
  const lanPort = lanState.port
  const pairRoute = routes.find(route => route.path === PAIR_TOKEN_PATH)
  if (pairRoute === undefined) throw new Error('expected pair token route')
  const mintBootstrap = async (): Promise<string> => {
    let body = ''
    const req = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:' + String(port) }, method: 'GET', url: PAIR_TOKEN_PATH } as unknown as IncomingMessage
    const res = { writeHead() { return res }, end(text?: string) { body = text ?? '' } }
    await pairRoute.handler(req, res)
    return (JSON.parse(body) as { token: string }).token
  }
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await lanForwarder.stop()
    gate.stop()
    for (const socket of [...sockets]) socket.destroy()
    await new Promise<void>((resolve) => {
      if (!server.listening) { resolve(); return }
      server.close(() => resolve())
      server.closeAllConnections()
    })
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* continue cleanup */ }
    }
  }
  liveClosers.push(close)
  return { port, gatePort, lanPort, mintBootstrap, close }
}

async function makeTempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-rb-restart-auth-'))
  liveHomes.push(home)
  return home
}

describe('paired device reconnect across dsh-web restarts', () => {
  it('user receives a renewable signed directory only after device-key confirmation and explicit opt-in', async () => {
    // Given one device paired through a public gate and one plain LAN connection with the same credentials
    const home = await makeTempHome()
    const host = await bootHost(home)
    const device = await pairWithBootstrap(host.gatePort, await host.mintBootstrap())
    const plain = await connectPlain(host.lanPort, WS_PATH, { Authorization: 'Bearer ' + device.deviceToken })
    const encrypted = await connectAead(host.gatePort, tokenHash(device.deviceToken))
    const hello = { proto: 1, cap: ['transport.p2p.v1', 'transport.routes.v1', 'transport.bond.v1', 'transport.direct-quic.v1'] }
    // When the same client requests the directory over different paths
    expect((await plain.call(1, 'hello', hello))?.r?.transport).toBeUndefined()
    expect((await plain.call(2, 'transport.routes.v1'))?.ok).toBe(false)
    expect((await plain.call(3, 'transport.bond.v1'))?.ok).toBe(false)
    expect((await encrypted.call(1, 'hello', { proto: 1, cap: ['transport.p2p.v1'] }))?.r?.transport).toBeUndefined()
    const response = await encrypted.call(2, 'hello', hello)
    const bundle = response?.r?.transport as Record<string, unknown>
    // Then a restart preserves the signing identity but changes the boot epoch
    expect(response?.r?.capabilities).toContain('transport.routes.v1')
    expect(response?.r?.capabilities).not.toContain('transport.bond.v1')
    expect(response?.r?.capabilities).not.toContain('transport.direct-quic.v1')
    expect(response?.r?.capabilities).not.toContain('transport.auto-direct.v1')
    expect((await encrypted.call(4, 'transport.bond.v1'))?.ok).toBe(false)
    expect(bundle.sig).toMatch(/^[A-Za-z0-9_-]{86}$/)
    expect((await encrypted.call(3, 'transport.routes.v1'))?.r?.transport).toEqual(bundle)
    plain.close()
    encrypted.close()
    await host.close()
    const after = await bootHost(home)
    const lan = await connectAead(after.lanPort, tokenHash(device.deviceToken))
    const resumed = (await lan.call(1, 'hello', hello))?.r?.transport as Record<string, unknown>
    expect(resumed.hostIdentity).toBe(bundle.hostIdentity)
    expect(resumed.bootId).not.toBe(bundle.bootId)
    lan.close()
  })

  it('user only negotiates automatic paths on an opted-in paired AEAD session with the signed catalog', async () => {
    // Given the local-only policy, a paired device, and the same credentials over plaintext
    vi.stubEnv('DSH_REMOTE_AUTO_DIRECT', 'lan')
    try {
      const host = await bootHost(await makeTempHome())
      const device = await pairWithBootstrap(host.gatePort, await host.mintBootstrap())
      const plain = await connectPlain(host.lanPort, WS_PATH, { Authorization: 'Bearer ' + device.deviceToken })
      const sealed = await connectAead(host.gatePort, tokenHash(device.deviceToken))
      const bond = 'transport.bond.v1', auto = 'transport.auto-direct.v1'
      const cap = ['transport.p2p.v1', bond, auto]
      // When a directory, encrypted transport or mutual auto capability is missing
      expect((await sealed.call(1, 'hello', { proto: 1, cap }))?.r?.capabilities).not.toContain(auto)
      const hello = { proto: 1, cap: [...cap, 'transport.routes.v1'] }
      expect((await plain.call(1, 'hello', hello))?.r?.capabilities).not.toContain(auto)
      expect((await plain.call(2, bond, { auto: true }))?.ok).toBe(false)
      expect((await sealed.call(2, 'hello', hello))?.r?.capabilities).toContain(auto)
      expect((await sealed.call(3, bond, { auto: true, standby: true }))?.ok).toBe(false)
      // Then only the active encrypted writer can create a single, local-only automatic binding
      expect((await sealed.call(4, bond, { auto: true, standby: false }))?.r?.auto).toBe('lan')
      expect((await sealed.call(5, bond, { auto: true }))?.ok).toBe(false)
      sealed.close(); plain.close()
      vi.stubEnv('DSH_REMOTE_AUTO_DIRECT', 'off')
      const disabled = await connectAead(host.gatePort, tokenHash(device.deviceToken))
      expect((await disabled.call(1, 'hello', hello))?.r?.capabilities).not.toContain(auto)
      expect((await disabled.call(2, bond, { auto: true }))?.ok).toBe(false)
      disabled.close()
    } finally { vi.unstubAllEnvs() }
  })

  it('user discovers only the service, LAN endpoint, version and public identity in DNS-SD records', () => {
    // Given an opted-in private listener with an identity bound to the device roster
    const endpoint = { address: '192.168.1.2', port: 8099, identity: 'a'.repeat(43) }
    // When the LAN forwarder advertises and withdraws its records
    const packet = discoveryPacket(endpoint)
    const goodbye = discoveryPacket(endpoint, 0)
    // Then no pairing or rendezvous secret is included and the TTL is cleared on withdrawal
    expect(packet.readUInt16BE(6)).toBe(4)
    expect(packet.includes(Buffer.from('_whale-remote'))).toBe(true)
    expect(packet.includes(Buffer.from('hostIdentity=' + endpoint.identity))).toBe(true)
    expect(packet.subarray(-4)).toEqual(Buffer.from([192, 168, 1, 2]))
    expect(packet.readUInt32BE(packet.length - 10)).toBe(60)
    expect(goodbye.readUInt32BE(goodbye.length - 10)).toBe(0)
    expect(packet.toString('ascii')).not.toMatch(/token|pubkey|secret/i)
  })

  it('operator advertises only listening LAN and configured secure origins with bounded leases', async () => {
    // Given a local listener and optional IPv6 and DNS direct origins
    const file = join(await makeTempHome(), 'transport.pk8')
    let now = 1_800_000_000_000
    let lan: { address: string; port: number } | undefined = { address: '192.168.1.7', port: 8099 }
    const directory = createRouteCatalog({ file, now: () => now, lan: () => lan, log: () => undefined,
      directOrigins: 'wss://[2001:db8::7],wss://direct.example.org:8443,wss://direct.example.org:8443,ws://insecure.test,wss://loop.test/path,wss://127.0.0.1,wss://[::],wss://u@bad.test',
    })
    const first = directory()!
    // When the same lease renews, then the LAN listener is withdrawn
    now += 45_000
    const renewed = directory()!
    lan = undefined
    const withdrawn = directory()!
    // Then the identity and immutable projection survive renewals, not address changes
    expect(first.candidates).toMatchObject([
      { origin: 'ws://192.168.1.7:8099', tier: 0 },
      { origin: 'wss://[2001:db8::7]:443', tier: 1 },
      { origin: 'wss://direct.example.org:8443', tier: 1 },
    ])
    expect(renewed.generation).toBe(first.generation)
    expect(renewed.expiresAt).toBe(now + 90_000)
    expect(withdrawn.generation).toBe(2)
    expect(withdrawn.candidates).toHaveLength(2)
    const { sig, ...unsigned } = first
    const keys = Object.keys(unsigned).concat(Object.keys((first.candidates as object[])[0]!)).sort()
    const key = createPublicKey({ key: Buffer.from(String(first.hostPublicKey), 'base64url'), type: 'spki', format: 'der' })
    expect(verify('sha256', Buffer.from('WhaleTransportBundleV1\n' + JSON.stringify(unsigned, keys)),
      { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(String(sig), 'base64url'))).toBe(true)
  })

  it('operator publishes its live tunnel but never a listed or withdrawn quick-tunnel host', async () => {
    // Given a running quick tunnel and a separately configured tunnel-looking direct origin
    const file = join(await makeTempHome(), 'transport.pk8')
    let now = 1_800_000_000_000
    let tunnels: string[] = [
      'https://edge-one.trycloudflare.com', 'https://edge-two.trycloudflare.com',
      'https://edge-three.trycloudflare.com', 'https://edge-four.trycloudflare.com',
    ]
    const directory = createRouteCatalog({
      file, now: () => now, lan: () => undefined, log: () => undefined,
      directOrigins: 'wss://listed.trycloudflare.com,wss://direct.example.org:8443',
      tunnelOrigins: () => tunnels,
    })
    const first = directory()!
    // Then three running tunnel names and the explicit non-tunnel origin are signed WAN candidates
    expect(first.candidates).toMatchObject([
      { origin: 'wss://direct.example.org:8443', tier: 1 },
      { origin: 'wss://edge-one.trycloudflare.com:443', tier: 1 },
      { origin: 'wss://edge-two.trycloudflare.com:443', tier: 1 },
      { origin: 'wss://edge-three.trycloudflare.com:443', tier: 1 },
    ])
    // When the tunnels stop, their addresses leave at a new generation
    tunnels = []
    const stopped = directory()!
    expect(stopped.generation).toBe(2)
    expect(stopped.candidates).toHaveLength(1)
    // A service relay domain is not admitted through the tunnel field
    tunnels = ['https://edge.relay.chatwithai.icu']
    const reserved = directory()!
    expect(reserved.generation).toBe(2)
    expect(reserved.candidates).toHaveLength(1)
    // A replacement quick tunnel is published and changes only through a fresh generation
    tunnels = ['https://edge-replacement.trycloudflare.com']
    const replaced = directory()!
    expect(replaced.generation).toBe(3)
    expect(replaced.candidates).toMatchObject([
      { origin: 'wss://direct.example.org:8443', tier: 1 },
      { origin: 'wss://edge-replacement.trycloudflare.com:443', tier: 1 },
    ])
  })

  it('user reconnects by tokenHash AEAD rid over loopback, LAN and public ingress after a restart', async () => {
    // Given an enrolled device on one host process
    const home = await makeTempHome()
    const first = await bootHost(home)
    const enrolled = await pairWithBootstrap(first.gatePort, await first.mintBootstrap())
    const beforeRestart = await connectAead(first.port, tokenHash(enrolled.deviceToken))
    expect((await beforeRestart.call(1, 'hello', { proto: 1, cap: [] }))?.r?.auth).toBe('paired')
    beforeRestart.close()
    await first.close()

    // When a fresh host process mounts on the same DSH_HOME and the phone reconnects over AEAD tokenHash without query or header tokens
    const second = await bootHost(home)
    const direct = await connectAead(second.port, tokenHash(enrolled.deviceToken))
    const lan = await connectAead(second.lanPort, tokenHash(enrolled.deviceToken))
    const pub = await connectAead(second.gatePort, tokenHash(enrolled.deviceToken))

    // Then every ingress origin authenticates the persisted tokenHash and serves paired methods
    expect((await direct.call(1, 'hello', { proto: 1, cap: [] }))?.r?.auth).toBe('paired')
    expect((await direct.call(2, 'session.list', {}))?.ok).toBe(true)
    expect((await lan.call(1, 'hello', { proto: 1, cap: [] }))?.r?.auth).toBe('paired')
    expect((await lan.call(2, 'session.list', {}))?.ok).toBe(true)
    expect((await pub.call(1, 'hello', { proto: 1, cap: [] }))?.r?.auth).toBe('paired')

    direct.close()
    lan.close()
    pub.close()
  })

  it('user still uses Bearer, query tokens and bootstrap fallback on optional AEAD after restart', async () => {
    // Given an enrolled device persisted on disk and a fresh host process restarted on the same DSH_HOME
    const home = await makeTempHome()
    const first = await bootHost(home)
    const enrolled = await pairWithBootstrap(first.port, await first.mintBootstrap())
    await first.close()
    const second = await bootHost(home)

    // When clients dial direct and LAN with query deviceToken, Bearer deviceToken, or Bearer plus bootstrap AEAD
    const queryClient = await connectPlain(second.port, WS_PATH + '?token=' + enrolled.deviceToken)
    const bearerClient = await connectPlain(second.lanPort, WS_PATH, { Authorization: 'Bearer ' + enrolled.deviceToken })
    const bootstrapAead = await connectAead(second.port, await second.mintBootstrap(), { Authorization: 'Bearer ' + enrolled.deviceToken })
    const barePlain = await connectPlain(second.port, WS_PATH)

    // Then Bearer and query carriers keep paired identity, bootstrap AEAD falls back to upgrade Bearer auth, and unpaired plaintext is answered without an AEAD close
    expect((await queryClient.call(1, 'hello', { proto: 1 }))?.r?.auth).toBe('paired')
    expect((await bearerClient.call(1, 'hello', { proto: 1 }))?.r?.auth).toBe('paired')
    expect(bootstrapAead.client.ready).toBe(true)
    expect((await bootstrapAead.call(1, 'hello', { proto: 1 }))?.r?.auth).toBe('paired')
    expect((await barePlain.call(1, 'hello', { proto: 1 }))?.r?.auth).toBe('unpaired')
    expect((await barePlain.call(2, 'session.list', {}))?.e?.code).toBe('unpaired')
    expect(barePlain.wire.closed()).toBe(false)

    queryClient.close()
    bearerClient.close()
    bootstrapAead.close()
    barePlain.close()
  })

  it('user pairs inside optional AEAD on LAN and reconnects with the minted device token', async () => {
    // Given a host with an empty device roster and a fresh bootstrap token
    const home = await makeTempHome()
    const host = await bootHost(home)

    // When a phone negotiates optional AEAD with a bootstrap secret on LAN and completes pairing inside it
    const enrolled = await pairWithBootstrap(host.lanPort, await host.mintBootstrap())
    const reconnect = await connectAead(host.lanPort, tokenHash(enrolled.deviceToken))

    // Then reconnecting with the minted tokenHash authenticates the enrolled device
    expect(reconnect.client.ready).toBe(true)
    expect((await reconnect.call(1, 'hello', { proto: 1, cap: [] }))?.r?.auth).toBe('paired')
    reconnect.close()
  })

  it('operator attaches optional-AEAD carriers once when confirm and sealed hello share one chunk', async () => {
    // Given an optional-AEAD carrier wired through serveUpgrade with a tokenHash rid lookup
    const home = await makeTempHome()
    const bare = makeBareHub({ rosterFile: join(home, ROSTER_PATH) })
    const keyPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const spki = base64UrlEncode(keyPair.publicKey.export({ type: 'spki', format: 'der' }))
    const enrollment = await bare.roster.enroll(spki)
    if (enrollment === undefined) throw new Error('expected enrollment')
    const secret = tokenHash(enrollment.deviceToken)
    const lookup = createAeadSecretLookup(bare.pairing, bare.roster)
    let aeadDeviceId: string | undefined
    const inbound = new PassThrough()
    const outbound = new PassThrough()
    const chunks: Buffer[] = []
    outbound.on('data', chunk => { chunks.push(Buffer.from(chunk)) })
    const socket = Duplex.from({ readable: inbound, writable: outbound }) as unknown as Duplex
    const carrier = serveUpgrade({
      socket,
      secWebSocketKey: WEB_SOCKET_KEY,
      head: Buffer.alloc(0),
      hub: bare.hub,
      aead: {
        required: false,
        resolveSecret: (rid) => {
          const match = lookup(rid)
          aeadDeviceId = match?.deviceId
          return match?.secret
        },
      },
      resolveAeadAuth: () => (aeadDeviceId === undefined ? undefined : { deviceId: aeadDeviceId }),
    })

    // When aead.confirm and the sealed hello frame are delivered to the host socket in one write
    const inner: string[] = []
    const clientTexts: string[] = []
    const client = new AeadSession({
      role: 'initiator',
      secret,
      sendText: text => { clientTexts.push(text) },
      onPlaintext: text => { inner.push(text) },
      onClose: () => undefined,
    })
    const waitChunks = async (cond: () => boolean): Promise<void> => {
      while (!cond()) {
        await new Promise<void>((resolve) => {
          const done = (): void => { outbound.off('data', done); resolve() }
          outbound.on('data', done)
          if (cond()) done()
        })
      }
    }
    client.start()
    inbound.write(maskedTextFrame(clientTexts[0] as string))
    await waitChunks(() => Buffer.concat(chunks).includes(Buffer.from('aead.accept')))
    const afterHi = Buffer.concat(chunks)
    const accept = takeServerFrames(afterHi.subarray(afterHi.indexOf('\r\n\r\n') + 4)).frames
      .find(f => f.opcode === 0x1)?.payload.toString('utf8')
    if (accept === undefined) throw new Error('expected aead.accept')
    const beforeConfirm = clientTexts.length
    client.handleText(accept)
    const confirmText = clientTexts[beforeConfirm] as string
    client.send(requestFrame(1, 'hello', { proto: 1 }))
    const sealed = clientTexts.slice(beforeConfirm + 1)
    inbound.write(Buffer.concat([maskedTextFrame(confirmText), ...sealed.map(maskedTextFrame)]))

    // Then exactly one hub attach ran for the roster deviceId and the sealed hello was answered paired
    await waitChunks(() => bare.logs.some(line => line.startsWith('connection open')))
    await waitChunks(() => {
      const raw = takeServerFrames(Buffer.concat(chunks).subarray(afterHi.length)).frames
        .filter(f => f.opcode === 0x1).map(f => f.payload.toString('utf8'))
      for (const text of raw) client.handleText(text)
      return inner.length > 0
    })
    const serverRaw = Buffer.concat(chunks).subarray(afterHi.length)
    const outerFrames = takeServerFrames(serverRaw).frames.filter(f => f.opcode === 0x1).map(f => f.payload.toString('utf8'))
    for (const text of outerFrames) client.handleText(text)
    const opens = bare.logs.filter(line => line.startsWith('connection open'))
    const hello = inner.map(text => JSON.parse(text) as { t?: string; id?: number } & MethodReply).find(f => f.t === 'res' && f.id === 1)
    expect(opens).toEqual(['connection open (device ' + enrollment.deviceId + ')'])
    expect(hello?.ok).toBe(true)
    expect(hello?.r?.auth).toBe('paired')

    carrier.close(1000, 'done')
    inbound.destroy()
    outbound.destroy()
  })

  it('operator refuses an unknown public AEAD rid with 1008 even when the upgrade carries a valid device bearer', async () => {
    // Given an enrolled device whose deviceToken is sent as Bearer while AEAD rid belongs to an unknown secret on public ingress
    const home = await makeTempHome()
    const first = await bootHost(home)
    const enrolled = await pairWithBootstrap(first.port, await first.mintBootstrap())

    // When the client dials the public gate with Bearer deviceToken and a wrong AEAD secret
    const attempt = await connectAead(first.gatePort, 'not-a-roster-secret', { Authorization: 'Bearer ' + enrolled.deviceToken })

    // Then AEAD refuses with handshake-failed and closes 1008 without attaching to the hub
    expect(attempt.client.ready).toBe(false)
    expect(attempt.wire.closeCodes).toContain(CLOSE_AEAD_POLICY)
    expect(attempt.inner).toEqual([])
    attempt.close()
  })

  it('user receives the WebRTC bond lane only after a paired AEAD client declares it', async () => {
    // Given a paired AEAD client whose hello initially omits the WebRTC capability
    const host = await bootHost(await makeTempHome())
    const device = await pairWithBootstrap(host.gatePort, await host.mintBootstrap())
    const sealed = await connectAead(host.gatePort, tokenHash(device.deviceToken))
    const base = ['transport.p2p.v1', 'transport.routes.v1', 'transport.bond.v1']
    try {
      const old = await sealed.call(1, 'hello', { proto: 1, cap: base })
      expect(old?.r?.capabilities).not.toContain('transport.webrtc.v1')
      expect((await sealed.call(2, 'transport.bond.v1', { standby: false }))?.ok).toBe(false)
      // When the client declares transport.webrtc.v1 and requests the encrypted bond offer
      const current = await sealed.call(3, 'hello', { proto: 1, cap: [...base, 'transport.webrtc.v1'] })
      expect(current?.r?.capabilities).toContain('transport.webrtc.v1')
      const offer = await sealed.call(4, 'transport.bond.v1', { standby: false })
      expect(offer?.ok).toBe(true)
      expect(offer?.r?.webrtc).toBe(true)
      // Then only the declared capability enables the optional lane, and malformed signaling yields no answer
      expect(await sealed.call(5, 'transport.webrtc.v1', {})).toMatchObject({ ok: true, r: {} })
    } finally { sealed.close(); await host.close() }
  })
})
