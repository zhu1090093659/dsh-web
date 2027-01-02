import type { IncomingMessage } from 'node:http'
import { mkdtempSync, mkdirSync, readdirSync, lstatSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CAP_SESSION_ADMIN, WS_PATH } from '../src/core/protocol.ts'
import { CAP_FRAME_PACKET } from '../src/core/frame-packet.ts'
import { MAX_FRAME_BYTES } from '../src/core/envelope.ts'
import { FramePacketAssembler } from '../src/core/frame-packet.ts'
import { standaloneStateFile } from '../src/host/standalone-relay.ts'
import { apply, resolveBridgeConfig } from '../src/index.ts'
import { makeConnection, requestFrame, settle } from './support/harness.ts'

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

interface Mounted {
  readonly routes: Array<{ path: string; handler: (req: IncomingMessage, res: unknown) => void | Promise<void> }>
  readonly upgrades: Array<{ path: string; handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void> }>
}

const cleanups: Array<() => void> = []
const originalDshHome = process.env.DSH_HOME

afterEach(() => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  while (cleanups.length > 0) { try { cleanups.pop()!() } catch {} }
})

function socketPair(): { inbound: PassThrough; socket: Duplex; serverBytes: () => Buffer } {
  const inbound = new PassThrough()
  const outbound = new PassThrough()
  const chunks: Buffer[] = []
  outbound.on('data', c => { chunks.push(Buffer.from(c)) })
  return { inbound, socket: Duplex.from({ readable: inbound, writable: outbound }) as unknown as Duplex, serverBytes: () => Buffer.concat(chunks) }
}

function maskedTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44])
  const head: number[] = [0x81]
  if (payload.length < 126) head.push(0x80 | payload.length)
  else if (payload.length < 65_536) { head.push(0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff) }
  const h = Buffer.from(head)
  const masked = Buffer.alloc(payload.length)
  for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i]! ^ mask[i % 4]!
  return Buffer.concat([h, mask, masked])
}

async function mountWithState(state?: Record<string, unknown>): Promise<Mounted> {
  const home = mkdtempSync(join(tmpdir(), 'whale-lan-aead-'))
  process.env.DSH_HOME = home
  if (state !== undefined) {
    const profile = resolveBridgeConfig({}).profile
    const file = standaloneStateFile(profile, home)
    mkdirSync(join(home, 'remote-web-ui-standalone'), { recursive: true, mode: 0o700 })
    writeFileSync(file, JSON.stringify(state), { mode: 0o600 })
  }
  const host: Mounted = { routes: [], upgrades: [] }
  const disposers: Array<() => void> = []
  cleanups.push(() => { for (const d of [...disposers].reverse()) { try { d() } catch {} } })
  cleanups.push(() => removeLeafTree(home))
  const ctx = {
    typertGateway: { invoke: async () => ({}), stream: async () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }) },
    webServer: {
      register: (r: Mounted['routes'][number]) => { host.routes.push(r); return () => {} },
      registerUpgrade: (u: Mounted['upgrades'][number]) => { host.upgrades.push(u); return () => {} },
    },
    tools: { register: () => () => undefined },
    effect: (cb: () => () => void) => { disposers.push(cb()); return () => undefined },
    on: () => () => undefined,
  } as unknown as Context
  apply(ctx, { relay: false, autoTunnel: false })
  await settle()
  return host
}

function upgradeReq(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    url, method: 'GET', socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:3080', upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers },
  } as unknown as IncomingMessage
}

async function probePlainHello(host: Mounted, url: string, headers: Record<string, string> = {}): Promise<{ refused403: boolean; answeredPlainHello: boolean }> {
  const up = host.upgrades.find(u => u.path === WS_PATH)!
  const pair = socketPair()
  await up.handler(upgradeReq(url, headers), pair.socket, Buffer.alloc(0))
  pair.inbound.write(maskedTextFrame(JSON.stringify({ t: 'req', id: 1, m: 'hello', p: { proto: 1 } })))
  await settle()
  await new Promise<void>(r => setImmediate(r))
  const text = pair.serverBytes().toString('utf8')
  pair.inbound.destroy()
  pair.socket.destroy()
  return { refused403: text.includes('HTTP/1.1 403'), answeredPlainHello: text.includes('capabilities') }
}

function validLease() {
  return {
    id: 'abcd1234abcd1234', secret: 'S'.repeat(43), instanceId: 'a'.repeat(32),
    publicOrigin: 'wss://relay.example.org:8848', routeId: 'R'.repeat(22),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  }
}

describe('standalone active forces public AEAD on LAN direct without changing staged or official modes', () => {
  it('user official mode without standalone state keeps LAN direct query token and plaintext hello path', async () => {
    // Given plugin mounted with no standalone state file on disk
    const officialHost = await mountWithState(undefined)
    // When probing LAN direct with query token and plaintext hello
    const offQuery = await probePlainHello(officialHost, WS_PATH + '?token=legacy-query-token')
    // Then query token path stays legacy and plaintext hello is answered
    expect(offQuery.refused403).toBe(false)
    expect(offQuery.answeredPlainHello).toBe(true)
  })

  it('user staged-only draft does not count as active standalone so LAN direct legacy path is unchanged', async () => {
    // Given persisted state holding only staged lease with activeProvider official
    const stagedHost = await mountWithState({ version: 1, activeProvider: 'official', staged: validLease() })
    // When probing LAN direct with query token and plaintext hello
    const stgQuery = await probePlainHello(stagedHost, WS_PATH + '?token=legacy-query-token')
    // Then staged draft is not treated as active and legacy path still answers
    expect(stgQuery.refused403).toBe(false)
    expect(stgQuery.answeredPlainHello).toBe(true)
  })

  it('user cold-start active standalone even unready rejects LAN query token and forces AEAD ignoring Bearer legacy auth', async () => {
    // Given persisted committed active standalone binding on disk whose connector has not attached yet (ready false)
    const activeHost = await mountWithState({ version: 1, activeProvider: 'standalone-v1', binding: validLease() })
    // When probing LAN direct with query token and with Bearer Authorization header but plaintext hello
    const activeQuery = await probePlainHello(activeHost, WS_PATH + '?token=legacy-query-token')
    const activeBearer = await probePlainHello(activeHost, WS_PATH, { authorization: 'Bearer legacy-bearer-token' })
    // Then query token gets HTTP 403 while Bearer header does not bypass AEAD (plaintext hello not answered)
    expect(activeQuery.refused403).toBe(true)
    expect(activeBearer.refused403).toBe(false)
    expect(activeBearer.answeredPlainHello).toBe(false)
  })
})
function alnumNoise(chars: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'
  let s = 123456789
  let out = ''
  for (let i = 0; i < chars; i += 1) {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0
    out += alphabet[(s >>> 16) & 63]
  }
  return out
}

describe('non-schedule packet queue orderedWrite multi-slice accounting', () => {
  it('operator multi-slice ordered write response never drives unconfirmedWrites negative and returns to zero once drained', async () => {
    // Given non-standalone frame.packet connection (relay.schedule NOT negotiated) with ordered write response
    const h = makeConnection({ paired: true })
    await h.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_FRAME_PACKET, CAP_SESSION_ADMIN] }))
    h.gateway.handler = async () => ({ payload: alnumNoise(500_000) })
    const connection = h.connection
    const transport = h.transport
    let minObserved = connection.unconfirmedWrites
    let maxObserved = 0
    const origSend = transport.send.bind(transport)
    transport.send = (text: string): void => {
      const before = connection.unconfirmedWrites
      maxObserved = Math.max(maxObserved, before)
      origSend(text)
      const after = connection.unconfirmedWrites
      minObserved = Math.min(minObserved, after)
    }
    // When several multi-slice write responses are requested in a burst, they queue then drain
    const requests: Array<Promise<void>> = []
    for (let i = 0; i < 6; i += 1) requests.push(connection.handleText(requestFrame(100 + i, 'session.prompt', { sessionId: 's1', text: 'x', requestId: 'rq-burst-' + String(i) })))
    await Promise.all(requests)
    // Responses are larger than one 64 KiB slice and queued, and never drive unconfirmedWrites below zero
    await vi.waitFor(() => { expect(connection.unconfirmedWrites).toBe(0) }, { timeout: 4_000, interval: 15 })
    expect(minObserved).toBeGreaterThanOrEqual(0)
    expect(maxObserved).toBeGreaterThan(0)
    // And all 6 prompt responses reassembled from pkt stream with unique ids
    const asm = new FramePacketAssembler()
    const ids: number[] = []
    for (const rawFrame of transport.sent) {
      const r = asm.accept(rawFrame)
      if (r.kind === 'frame') {
        const obj = JSON.parse(r.text) as { t?: string; id?: number }
        if (obj.t === 'res' && typeof obj.id === 'number' && obj.id >= 100) ids.push(obj.id)
      }
    }
    expect(ids.sort((a, b) => a - b)).toEqual([100, 101, 102, 103, 104, 105])
    void MAX_FRAME_BYTES
  })
})
