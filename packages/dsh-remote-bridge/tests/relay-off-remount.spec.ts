/**
 * Disabling relay remounts the row: the old effect deliberately keeps the phone
 * bookmark, so only the new mount can release the lease.
 */
import { generateKeyPairSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { base64UrlEncode } from '../src/core/crypto.ts'
import { DeviceRoster } from '../src/core/devices.ts'
import { PAIR_TOKEN_PATH } from '../src/core/protocol.ts'
import { apply, ROSTER_PATH } from '../src/index.ts'
import { loadRelayIdentity, relayIdentityFile } from '../src/host/relay-registry.ts'
import { settle } from './support/harness.ts'

interface ControlCall {
  readonly url: string
  readonly method: string
}

interface MountedHost {
  readonly disposers: (() => void)[]
  readonly routes: WebRoute[]
}

const WEB_PORT = 41000

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

class FakeControlPlane {
  readonly calls: ControlCall[] = []
  private readonly listeners = new Set<() => void>()
  private answer: (call: ControlCall) => Promise<Response> | Response = () => jsonResponse({ ok: true })

  respondWith(answer: (call: ControlCall) => Promise<Response> | Response): void {
    this.answer = answer
  }

  stub(): void {
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL ? input.toString() : String((input as { url?: unknown }).url)
      const call: ControlCall = { url, method: init?.method ?? 'GET' }
      this.calls.push(call)
      for (const listener of [...this.listeners]) {
        this.listeners.delete(listener)
        listener()
      }
      return await this.answer(call)
    })
  }

  countOf(path: string): number {
    return this.calls.filter(call => call.url.endsWith(path)).length
  }

  async until(path: string, count = 1): Promise<void> {
    while (this.countOf(path) < count) {
      await new Promise<void>((resolve) => { this.listeners.add(resolve) })
    }
  }
}

function mountPlugin(config: Record<string, unknown>): MountedHost {
  const disposers: (() => void)[] = []
  const routes: WebRoute[] = []
  const ctx = {
    typertGateway: {
      invoke: async () => ({}),
      stream: async () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
    webServer: {
      port: WEB_PORT,
      getOrigin: () => 'http://127.0.0.1:' + String(WEB_PORT),
      register: (route: WebRoute) => {
        routes.push(route)
        return () => undefined
      },
      registerUpgrade: () => () => undefined,
    },
    tools: { register: () => () => undefined },
    effect: (callback: () => () => void) => { disposers.push(callback()); return () => undefined },
    on: () => () => undefined,
  } as unknown as Context
  apply(ctx, config)
  return { disposers, routes }
}

async function seedPairedDevice(home: string): Promise<void> {
  const roster = new DeviceRoster({ file: join(home, ROSTER_PATH) })
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = base64UrlEncode(pair.publicKey.export({ format: 'der', type: 'spki' }))
  await roster.enroll(spki)
}

function requestLocalPairToken(host: MountedHost): void {
  const route = host.routes.find(candidate => candidate.path === PAIR_TOKEN_PATH)
  if (route === undefined) throw new Error('pair token route not registered')
  const req = {
    method: 'GET',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:' + String(WEB_PORT) },
  } as unknown as IncomingMessage
  const res = {
    writeHead: () => res,
    end: () => undefined,
  } as unknown as ServerResponse
  route.handler(req, res)
}

function unmount(host: MountedHost): void {
  for (const dispose of host.disposers.splice(0).reverse()) dispose()
}

function previousRelayLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls
    .map(args => String(args[0]))
    .filter(line => line.includes('previous relay'))
}

describe('relay 关掉的真实路径', () => {
  let home: string
  let plane: FakeControlPlane

  beforeEach(async () => {
    // Isolate DSH_HOME so the suite cannot read or write the installed relay identity.
    home = await mkdtemp(join(tmpdir(), 'dsh-remote-bridge-relay-off-'))
    process.env.DSH_HOME = home
    plane = new FakeControlPlane()
    plane.stub()
    // A bridge lease starts no connector, so the claim stays a control-plane exchange.
    plane.respondWith(call => (call.url.endsWith('/api/relay/claim')
      ? jsonResponse({ mode: 'bridge', hostname: 'abcdefghijklmnop.dsh-market.com' })
      : jsonResponse({ ok: true })))
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    delete process.env.DSH_HOME
    await rm(home, { recursive: true, force: true })
  })

  it('operator: relay 打开但无已配对设备且无隧道时启动静默不申领，打开配对面板取码时按需申领一次', async () => {
    // Given a host with no paired devices on disk, mounted with relay on and no tunnel
    const host = mountPlugin({ relay: true, autoTunnel: false, profile: 'web' })
    await settle()
    // Then no relay claim is sent while no device is paired and no pairing was requested
    expect(plane.countOf('/api/relay/claim')).toBe(0)
    expect(existsSync(relayIdentityFile('web', home))).toBe(false)
    // When the operator opens the pairing panel on this machine (requests a bootstrap token)
    requestLocalPairToken(host)
    await plane.until('/api/relay/claim')
    expect(plane.countOf('/api/relay/claim')).toBe(1)
    expect(existsSync(relayIdentityFile('web', home))).toBe(true)
    unmount(host)
  })

  it('operator: relay 打开且已有配对设备时挂载出的租约，在 relay 关掉的那次挂载里恰好释放一次、注册行撤一次', async () => {
    // Given a host with a paired device, mounted with the relay on, which claims its lease and mints its identity
    await seedPairedDevice(home)
    const withRelay = mountPlugin({ relay: true, autoTunnel: false, profile: 'web' })
    await plane.until('/api/relay/claim')
    expect(plane.countOf('/api/relay/claim')).toBe(1)
    expect(existsSync(relayIdentityFile('web', home))).toBe(true)
    // When that row is unmounted (the relay toggle write that precedes the remount)
    unmount(withRelay)
    await settle()
    // Then the unmount itself releases nothing: that row is the phone's bookmark
    expect(plane.countOf('/api/relay/release')).toBe(0)
    expect(plane.countOf('/api/relay/unregister')).toBe(0)
    const withoutRelay = mountPlugin({ relay: false, autoTunnel: false, profile: 'web' })
    await plane.until('/api/relay/release')
    await settle()
    expect(plane.countOf('/api/relay/release')).toBe(1)
    expect(plane.countOf('/api/relay/unregister')).toBe(1)
    expect(plane.calls.map(call => call.url.split('/').pop())).toEqual(['claim', 'unregister', 'release'])
    expect(plane.calls[1]?.method).toBe('POST')
    expect(plane.calls[2]?.method).toBe('POST')
    expect(plane.countOf('/api/relay/claim')).toBe(1)
    unmount(withoutRelay)
  })

  it('operator: relay 关且身份文件不存在时零 release、零 register，挂载也不铸造身份', async () => {
    // Given a DSH home with no relay identity on disk
    const identityFile = relayIdentityFile('web', home)
    expect(existsSync(identityFile)).toBe(false)
    // When the plugin mounts with the relay off
    const host = mountPlugin({ relay: false, autoTunnel: false, profile: 'web' })
    await settle()
    // Then no control-plane call was made at all: nothing to release, nothing to register
    expect(plane.calls).toHaveLength(0)
    expect(plane.countOf('/api/relay/release')).toBe(0)
    expect(plane.countOf('/api/relay/register')).toBe(0)
    expect(plane.countOf('/api/relay/claim')).toBe(0)
    expect(existsSync(identityFile)).toBe(false)
    expect(existsSync(join(home, 'remote-web-ui-registry'))).toBe(false)
    unmount(host)
  })

  it('operator: 控制面回 500 时挂载照常，撤行与释放都不记行（实现只看 fetch 是否成功）', async () => {
    // Given an identity on disk and a control plane that answers 500 to everything
    loadRelayIdentity('web', home)
    plane.respondWith(() => jsonResponse({ error: 'relay control plane unavailable' }, 500))
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined) // test-standards-allow: applyImpl 的 log 直连 console.log，没有注入缝；这里只接管输出以数日志行，不 patch 模块图，finally 里 mockRestore
    try {
      // When the plugin mounts with the relay off
      const host = mountPlugin({ relay: false, autoTunnel: false, profile: 'web' })
      // Then both best-effort calls still leave the process and the caller sees no exception
      await plane.until('/api/relay/release')
      await settle()
      expect(plane.countOf('/api/relay/unregister')).toBe(1)
      expect(plane.countOf('/api/relay/release')).toBe(1)
      expect(previousRelayLines(logged)).toEqual([])
      unmount(host)
    } finally {
      logged.mockRestore()
    }
  })

  it('operator: 控制面在传输层失败时挂载照常，撤行与释放各只记一行', async () => {
    // Given an identity on disk and a control plane the process cannot reach at all
    loadRelayIdentity('web', home)
    plane.respondWith(() => Promise.reject(new Error('connect ECONNREFUSED 104.21.0.1:443')))
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined) // test-standards-allow: applyImpl 的 log 直连 console.log，没有注入缝；这里只接管输出以数日志行，不 patch 模块图，finally 里 mockRestore
    try {
      // When the plugin mounts with the relay off
      const host = mountPlugin({ relay: false, autoTunnel: false, profile: 'web' })
      // Then both attempts were made and the mount itself did not throw
      await plane.until('/api/relay/release')
      await settle()
      expect(plane.countOf('/api/relay/unregister')).toBe(1)
      expect(plane.countOf('/api/relay/release')).toBe(1)
      const lines = previousRelayLines(logged)
      expect(lines).toHaveLength(2)
      expect(lines[0]).toContain('could not be withdrawn')
      expect(lines[0]).toContain('ECONNREFUSED')
      expect(lines[1]).toContain('could not be released')
      expect(lines[1]).toContain('ECONNREFUSED')
      unmount(host)
    } finally {
      logged.mockRestore()
    }
  })
})
