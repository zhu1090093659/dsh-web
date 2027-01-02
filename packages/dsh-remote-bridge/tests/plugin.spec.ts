import { mkdtemp } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PAIR_TOKEN_PATH, WS_PATH } from '../src/core/protocol.ts'
import { STANDALONE_CANCEL_PATH, STANDALONE_CONFIRM_PATH, STANDALONE_STAGE_PATH, STANDALONE_STATUS_PATH, STANDALONE_UNBIND_PATH } from '../src/host/standalone-relay.ts'

const EXPECTED_HTTP_PATHS = [
  PAIR_TOKEN_PATH,
  STANDALONE_STATUS_PATH,
  STANDALONE_STAGE_PATH,
  STANDALONE_CONFIRM_PATH,
  STANDALONE_CANCEL_PATH,
  STANDALONE_UNBIND_PATH,
].sort()
const EXPECTED_ALL_PATHS = [WS_PATH, ...EXPECTED_HTTP_PATHS].sort()
import { edgeMarkerHeaders } from '../src/host/edge-origin.ts'
import { apply } from '../src/index.ts'
import { nextTurn, settle } from './support/harness.ts'

const WEB_SOCKET_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='

interface RegisteredRoute {
  readonly kind: string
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
  readonly disposers: (() => void)[]
  readonly listeners: Map<string, unknown>
}

const mountedHosts: FakeHost[] = []

function mountPlugin(): FakeHost {
  const routes: RegisteredRoute[] = []
  const upgrades: RegisteredUpgrade[] = []
  const disposers: (() => void)[] = []
  const listeners = new Map<string, unknown>()
  const ctx = {
    typertGateway: { invoke: async () => ({}), stream: async () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }) },
    webServer: {
      register: (route: RegisteredRoute) => {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
      registerUpgrade: (route: RegisteredUpgrade) => {
        upgrades.push(route)
        return () => {
          const index = upgrades.indexOf(route)
          if (index >= 0) upgrades.splice(index, 1)
        }
      },
    },
    tools: { register: () => () => undefined },
    effect: (callback: () => () => void) => { disposers.push(callback()); return () => undefined },
    on: (name: string, listener: unknown) => { listeners.set(name, listener); return () => undefined },
  } as unknown as Context
  const host: FakeHost = { routes, upgrades, disposers, listeners }
  mountedHosts.push(host)
  apply(ctx)
  return host
}

function upgradeHandlerOf(host: FakeHost): RegisteredUpgrade['handler'] {
  const route = host.upgrades.find(candidate => candidate.path === WS_PATH)
  if (route === undefined) throw new Error(`no upgrade route was registered for ${WS_PATH}`)
  return route.handler
}

function upgradeRequest(host = '127.0.0.1:3080', authorization?: string): IncomingMessage {
  return {
    url: WS_PATH,
    method: 'GET',
    socket: { remoteAddress: '127.0.0.1' },
    headers: {
      host,
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-key': WEB_SOCKET_KEY,
      ...(authorization === undefined ? {} : { authorization }),
    },
  } as unknown as IncomingMessage
}

function socketPair(): { inbound: PassThrough; socket: Duplex; serverBytes: () => Buffer } {
  const inbound = new PassThrough()
  const outbound = new PassThrough()
  const chunks: Buffer[] = []
  outbound.on('data', (chunk: Buffer) => { chunks.push(chunk) })
  return { inbound, socket: Duplex.from({ readable: inbound, writable: outbound }) as unknown as Duplex, serverBytes: () => Buffer.concat(chunks) }
}

function maskedTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44])
  return Buffer.concat([
    Buffer.from([0x81, 0x80 | payload.length]),
    mask,
    Buffer.from(payload.map((byte, index) => byte ^ (mask[index % 4] ?? 0))),
  ])
}

function serverFrames(bytes: Buffer): unknown[] {
  const boundary = bytes.indexOf(Buffer.from('\r\n\r\n'))
  let rest = bytes.subarray(boundary + 4)
  const answers: unknown[] = []
  while (rest.length >= 2) {
    let length = rest[1] ?? 0
    let offset = 2
    if (length === 126) {
      length = rest.readUInt16BE(2)
      offset = 4
    }
    answers.push(JSON.parse(rest.subarray(offset, offset + length).toString('utf8')) as unknown)
    rest = rest.subarray(offset + length)
  }
  return answers
}

describe('the mounted plugin', () => {
  let home: string

  beforeEach(async () => {
    // Isolate DSH_HOME so the suite cannot read or write the installed roster.
    home = await mkdtemp(join(tmpdir(), 'dsh-remote-bridge-plugin-'))
    process.env.DSH_HOME = home
  })

  afterEach(() => {
    // Dispose newest mounts first so package release cannot replay into a torn-down context.
    for (const host of mountedHosts.splice(0).reverse()) for (const dispose of host.disposers) dispose()
    delete process.env.DSH_HOME
  })

  it('operator mounts the plugin and registers the frozen protocol routes plus self-fenced standalone routes', () => {
    // Given a plugin applied to a fresh host webServer
    const host = mountPlugin()
    // When inspecting the registered upgrade and HTTP route paths
    const paths = [...host.upgrades.map(route => route.path), ...host.routes.map(route => route.path)].sort()
    // Then the protocol routes and the loopback-only standalone management routes are all present
    expect(paths).toEqual(EXPECTED_ALL_PATHS)
    expect(host.routes[0]?.kind).toBe('exact')
    expect(host.listeners.has('approval/request')).toBe(true)
    expect(host.listeners.has('user-questions/request')).toBe(true)
    expect(host.listeners.has('schedule/changed')).toBe(true)
    expect(typeof host.listeners.get('schedule/changed')).toBe('function')
    expect(host.listeners.has('api-session/removed')).toBe(true)
    const removed = host.listeners.get('api-session/removed')
    expect(typeof removed).toBe('function')
    expect(() => (removed as (sessionId: unknown) => void)('session-removed')).not.toThrow()
    expect(() => (removed as (sessionId: unknown) => void)(41)).not.toThrow()
  })

  it('user upgrading on the mounted route has the greeting answered over the socket', async () => {
    // Given the plugin mounted and a client that upgrades on /ios/v1
    const host = mountPlugin()
    const pair = socketPair()
    await upgradeHandlerOf(host)(upgradeRequest(), pair.socket, Buffer.alloc(0))
    // When the client greets
    pair.inbound.write(maskedTextFrame(JSON.stringify({ t: 'req', id: 1, m: 'hello', p: { proto: 1 } })))
    await nextTurn()
    await settle()
    // Then the answer came back out of the socket, as an unpaired connection
    expect(serverFrames(pair.serverBytes())).toEqual([
      { t: 'res', id: 1, ok: true, r: { proto: 1, minor: 24, server: 'dsh-remote-bridge', capabilities: ['session.snapshot.trim.v1', 'session.snapshot.page.v1', 'questions.v1', 'questions.list.v1', 'subagent.thread.v1', 'jobs.v1', 'agents.v1', 'delta.v1', 'session.list.omit-archived.v1', 'session.deep-history.v1', 'frame.deflate.v1', 'session.list.compact.v1', 'session.snapshot.since.v1', 'session.fork.v1', 'commands.v1', 'workspace.v1', 'session.admin.v1', 'session.delete.v1', 'squads.v1', 'push.v1', 'usage.v1', 'usage.stats.v1', 'ui.v1', 'ui.list.v1', 'session.attachment.path.v1', 'approvals.query.v1', 'push.prefs.v1', 'push.fcm.v1', 'host.ops.v1', 'jobs.output.v1', 'jobs.kill.v1', 'schedule.v1', 'queue.v1', 'queue.edit.v1', 'search.v1', 'session.file-references.v1', 'prompt.file.v1', 'files.read.v1', 'files.write.v1', 'diagnostics.v1', 'terminal.v1'], resume: 'snapshot', auth: 'unpaired' } },
    ])
  })

  it('user upgrading with a frame in the request itself has it answered too', async () => {
    // Given the plugin mounted and an upgrade whose leftover bytes carry the greeting
    const host = mountPlugin()
    const pair = socketPair()
    const head = maskedTextFrame(JSON.stringify({ t: 'req', id: 2, m: 'hello', p: { proto: 1 } }))
    // When the upgrade is handed over
    await upgradeHandlerOf(host)(upgradeRequest(), pair.socket, head)
    await nextTurn()
    await settle()
    // Then those bytes were parsed rather than dropped on the floor
    const answers = serverFrames(pair.serverBytes()) as { id: number; ok: boolean }[]
    expect(answers.map(answer => answer.id)).toEqual([2])
    expect(answers[0]?.ok).toBe(true)
  })

  it('user upgrading a non-WebSocket request is refused without a route being reached', async () => {
    // Given the mounted plugin and a plain HTTP request that asks to upgrade
    const host = mountPlugin()
    const pair = socketPair()
    const plain = { url: WS_PATH, method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3080' } } as unknown as IncomingMessage
    // When the handler takes it
    await upgradeHandlerOf(host)(plain, pair.socket, Buffer.alloc(0))
    await nextTurn()
    // Then the socket was answered with a refusal instead of being upgraded
    const written = pair.serverBytes().toString('latin1')
    expect(written.startsWith('HTTP/1.1 400')).toBe(true)
  })

  it('user upgrading a malformed handshake never lets that refusal reach the host as an uncaught error', async () => {
    // Given the mounted plugin and a refusal whose transport then fails while the
    // Given the mounted plugin and a refusal whose transport then fails while the
    // answer is on its way - the shape Linux produced when the write was torn down
    const host = mountPlugin()
    const pair = socketPair()
    const plain = { url: WS_PATH, method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3080' } } as unknown as IncomingMessage
    await upgradeHandlerOf(host)(plain, pair.socket, Buffer.alloc(0))
    await nextTurn()
    expect(() => { pair.socket.emit('error', new Error('aborted')) }).not.toThrow()
    expect(pair.serverBytes().toString('latin1').startsWith('HTTP/1.1 400')).toBe(true)
    expect(pair.socket.listenerCount('error')).toBeGreaterThan(0)
  })

  it('operator mounts a second source of the same package and only the first registers routes', () => {
    // Given a first source whose two routes are registered on the host
    const first = mountPlugin()
    expect([...first.upgrades.map(route => route.path), ...first.routes.map(route => route.path)].sort()).toEqual(EXPECTED_ALL_PATHS)
    // When the same package is mounted again from a second source (the aggregate row beside a standalone install)
    const second = mountPlugin()
    // Then that mount is a no-op: the host half stays registered exactly once
    expect(second.upgrades).toEqual([])
    expect(second.routes).toEqual([])
  })

  it('operator disposes the owning mount and the waiting second source takes the routes over', async () => {
    // Given a second source queued behind the first, with nothing registered on its own host
    const first = mountPlugin()
    const second = mountPlugin()
    expect(second.upgrades).toEqual([])
    expect(second.routes).toEqual([])
    // When the owning source disposes
    for (const dispose of first.disposers) dispose()
    await nextTurn()
    // Then the queued mount was replayed and both routes are live on the second host
    expect([...second.upgrades.map(route => route.path), ...second.routes.map(route => route.path)].sort()).toEqual(EXPECTED_ALL_PATHS)
  })

  it('operator unmounts the plugin and both routes are gone', () => {
    // Given a mounted plugin with its two routes registered
    const host = mountPlugin()
    // When the effect the plugin registered is disposed
    for (const dispose of host.disposers) dispose()
    // Then nothing is left registered on the host web server
    expect(host.routes).toEqual([])
    expect(host.upgrades).toEqual([])
  })

  it('operator registers anonymous auth policy on self-fenced pairing HTTP and WebSocket routes', () => {
    // Given a newly mounted remote-bridge host on a webServer that defaults routes to required auth
    const host = mountPlugin()

    // When inspecting the registered HTTP and WebSocket upgrade route descriptors
    const routeAuth = host.routes.map((route) => (route as { readonly auth?: string }).auth)
    const upgradeAuth = host.upgrades.map((route) => (route as { readonly auth?: string }).auth)

    // Then both routes explicitly opt into anonymous access for the plugin's own fence
    expect(routeAuth).toEqual(EXPECTED_HTTP_PATHS.map(() => 'anonymous'))
    expect(upgradeAuth).toEqual(['anonymous'])
  })

  it('user upgrading from a marked untrusted public relay cannot send plaintext protocol frames before AEAD', async () => {
    // Given the plugin mounted and an upgrade arriving through the relay bridge edge marker
    const host = mountPlugin()
    const marked = {
      url: WS_PATH,
      method: 'GET',
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        host: 'relay.example',
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-key': WEB_SOCKET_KEY,
        ...edgeMarkerHeaders('relay-bridge'),
      },
    } as unknown as IncomingMessage
    const pair = socketPair()
    // When the client writes a plaintext hello frame immediately after upgrade
    await upgradeHandlerOf(host)(marked, pair.socket, Buffer.alloc(0))
    pair.inbound.write(maskedTextFrame(JSON.stringify({ t: 'req', id: 1, m: 'hello', p: { proto: 1 } })))
    await nextTurn()
    await settle()
    // Then the wire carries an aead refusal and no protocol greeting answer
    const wire = pair.serverBytes().toString('latin1')
    expect(wire).toContain('aead.refused')
    expect(wire).not.toContain('dsh-remote-bridge')
  })

  it('operator ignores spoofed edge marker headers on a direct upgrade and answers plaintext hello', async () => {
    // Given an upgrade whose caller forged edge-token and edge-origin headers without the process secret
    const host = mountPlugin()
    const forged = {
      url: WS_PATH,
      method: 'GET',
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        host: '127.0.0.1:3080',
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-key': WEB_SOCKET_KEY,
        'x-dsh-edge-token': 'forged',
        'x-dsh-edge-origin': 'tunnel',
      },
    } as unknown as IncomingMessage
    const pair = socketPair()
    // When the client writes a plaintext hello frame
    await upgradeHandlerOf(host)(forged, pair.socket, Buffer.alloc(0))
    pair.inbound.write(maskedTextFrame(JSON.stringify({ t: 'req', id: 4, m: 'hello', p: { proto: 1 } })))
    await nextTurn()
    await settle()
    // Then hello was answered normally because forged headers never classify as an untrusted relay
    const answers = serverFrames(pair.serverBytes()) as Array<{ t: string; id?: number }>
    expect(answers).toHaveLength(1)
    expect(answers[0]?.id).toBe(4)
  })
})
