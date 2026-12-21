import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SshEngine } from '../src/engine.ts'
import { SSH_API, type SshHostSummary } from '../src/protocol.ts'
import { RemoteProjectsManager } from '../src/remote-projects/manager.ts'
import { createRemoteHarnessBridge } from '../src/remote-projects/harness.ts'
import { makeRoutes } from '../src/routes.ts'
import { HostStore } from '../src/store.ts'
import { createTestSecretVault } from './helpers/secret-vault.ts'

const HOST_SUMMARY: SshHostSummary = {
  alias: 'mac',
  host: '192.168.1.20',
  port: 22,
  user: 'zcl',
  auth: 'agent',
  keyReady: true,
  proxyJump: [],
  forwardAgent: false,
  tags: [],
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
} as unknown as SshHostSummary

function stubEngine(): SshEngine {
  return {
    list: () => [HOST_SUMMARY],
    find: (alias: string) => (alias === 'mac' ? HOST_SUMMARY : undefined),
  } as unknown as SshEngine
}

function sampleCatalogSnapshot() {
  return {
    adapters: [
      { id: 'claude-code', label: 'Claude Code', defaultCommand: 'claude', protocol: 'claude-stream-json', invocation: () => null },
      { id: 'codex', label: 'Codex', defaultCommand: 'codex', protocol: 'codex-app-server' },
      { id: 'antigravity', label: 'Antigravity', defaultCommand: 'agy', protocol: 'acp' },
      { id: 'custom-one-shot', label: 'One Shot', defaultCommand: 'oneshot' },
    ],
    profiles: [
      {
        id: 'claude-magpie',
        name: 'Claude Magpie',
        adapter: 'claude-code',
        enabled: true,
        model: 'sonnet-4-6',
        reasoningEffort: 'high',
        permissions: 'manual',
        command: '/Users/zcl/private/claude-magpie-wrapper',
        env: { ANTHROPIC_AUTH_TOKEN: 'super-secret-token-value' },
        settings: { env: { ANTHROPIC_API_KEY: 'another-secret-key' } },
        args: ['--secret-flag'],
        settingsPath: '/Users/zcl/private/settings.json',
      },
      { id: 'disabled-one', name: 'Disabled', adapter: 'claude-code', enabled: false },
      { id: 'on-once', name: 'On One Shot', adapter: 'custom-one-shot', enabled: true },
    ],
  }
}

function fakeNativeService(overrides: Record<string, unknown> = {}) {
  return {
    apiVersion: 1 as const,
    available: () => true,
    catalog: () => sampleCatalogSnapshot(),
    options: vi.fn(async () => ({
      models: [{ value: 'm1', label: 'Model One', efforts: ['high', 'max'] }],
      efforts: ['high', 'max'],
      modes: [{ value: 'plan', label: 'Plan' }],
      currentModel: 'm1',
      currentEffort: 'high',
      currentMode: 'plan',
      warnings: ['probe note'],
      settingsFiles: ['/Users/zcl/.claude/settings.json'],
      cliProfiles: ['local-only'],
      magpieModels: [{ value: 'magpie-secret', label: 'Magpie' }],
    })),
    launch: vi.fn(async () => ({ sessionId: 'session-harness-123' })),
    ...overrides,
  }
}

function bridgeWith(face: unknown) {
  const ctx = { get: (name: string) => (name === 'agentsHarnessNative' ? face : undefined) }
  return createRemoteHarnessBridge({ ctx, aliasKnown: alias => alias === 'mac' })
}

describe('remote harness host bridge', () => {
  it('operator without dsh-agents service sees unavailable catalog and 503 on options/launch', async () => {
    // Given a bridge whose context exposes no agentsHarnessNative service
    const bridge = bridgeWith(undefined)
    // When catalog, options and launch are requested
    const catalog = bridge.catalog()
    const options = await bridge.options({ alias: 'mac', cwd: '/srv/app', source: { kind: 'adapter', adapter: 'claude-code' } })
    const launch = await bridge.launch({ alias: 'mac', cwd: '/srv/app', source: { kind: 'adapter', adapter: 'claude-code' }, firstMessage: 'hi' })
    // Then catalog degrades to unavailable and mutating calls fail with harness-adapter-unavailable
    expect(catalog.status).toBe(200)
    expect(catalog.body).toEqual({ available: false, adapters: [], profiles: [] })
    expect(options.status).toBe(503)
    expect(launch.status).toBe(503)
  })

  it('operator catalog projection never leaks env, settings, command, args or settingsPath and filters non-streaming or disabled rows', () => {
    // Given an agentsHarnessNative catalog carrying secret env/settings and mixed profiles
    const bridge = bridgeWith(fakeNativeService())
    // When projecting the HTTP catalog
    const result = bridge.catalog()
    // Then only safe public fields for streaming adapters and enabled streaming profiles remain
    expect(result.status).toBe(200)
    const body = result.body as { available: boolean; adapters: Array<Record<string, unknown>>; profiles: Array<Record<string, unknown>> }
    expect(body.available).toBe(true)
    expect(body.adapters.map(a => a.id)).toEqual(['claude-code', 'codex', 'antigravity'])
    expect(body.profiles).toEqual([{
      id: 'claude-magpie',
      name: 'Claude Magpie',
      adapter: 'claude-code',
      adapterLabel: 'Claude Code',
      model: 'sonnet-4-6',
      reasoningEffort: 'high',
      permissions: 'manual',
    }])
    const serialized = JSON.stringify(result.body)
    for (const secret of ['super-secret-token-value', 'another-secret-key', '/Users/zcl/private', '--secret-flag']) {
      expect(serialized).not.toContain(secret)
    }
  })

  it('operator catalog degrades cleanly when face.available is false or catalog throws', () => {
    // Given two faulty service faces
    const inactive = bridgeWith(fakeNativeService({ available: () => false }))
    const throwing = bridgeWith(fakeNativeService({ catalog: () => { throw new Error('ledger-corrupt') } }))
    // When catalog is read
    // Then both report unavailable with empty lists
    expect(inactive.catalog().body).toEqual({ available: false, adapters: [], profiles: [] })
    expect(throwing.catalog().body).toEqual({ available: false, adapters: [], profiles: [] })
  })

  it('operator options validates strict fields, known alias and absolute cwd before calling the service', async () => {
    // Given a spy options face
    const face = fakeNativeService()
    const bridge = bridgeWith(face)
    const valid = { alias: 'mac', cwd: '/srv/app', source: { kind: 'adapter', adapter: 'claude-code' } }
    // When invalid bodies are sent
    const cases: Array<{ body: Record<string, unknown>; status: number }> = [
      { body: { ...valid, unexpected: true }, status: 400 },
      { body: { ...valid, alias: '-oProxyCommand=x' }, status: 400 },
      { body: { ...valid, alias: 'unknown-host' }, status: 404 },
      { body: { ...valid, cwd: 'relative' }, status: 400 },
      { body: { ...valid, cwd: 'C:\\work' }, status: 400 },
      { body: { ...valid, cwd: '/srv/app\n' }, status: 400 },
      { body: { ...valid, source: { kind: 'adapter', adapter: 'BAD_ID' } }, status: 400 },
      { body: { ...valid, source: { kind: 'profile', profileId: 'p', extra: 1 } }, status: 400 },
      { body: { ...valid, permissions: 'sudo' }, status: 400 },
      { body: { ...valid, model: 'm\u0000x' }, status: 400 },
      { body: { ...valid, refresh: 'yes' }, status: 400 },
    ]
    for (const entry of cases) {
      const res = await bridge.options(entry.body)
      expect(res.status).toBe(entry.status)
    }
    // Then the service was never called
    expect(face.options).not.toHaveBeenCalled()
  })

  it('operator options forwards an SSH target and projects only remote model, effort, mode and warning fields', async () => {
    // Given an options face returning mixed probe metadata
    const face = fakeNativeService()
    const bridge = bridgeWith(face)
    // When a valid options request arrives
    const res = await bridge.options({
      alias: 'mac',
      cwd: ' /srv/app ',
      source: { kind: 'profile', profileId: 'claude-magpie' },
      model: 'sonnet-4-6',
      permissions: 'manual',
      refresh: true,
    })
    // Then the service receives sshHost/cwd/source without secret fields and the reply drops local/magpie catalogs
    expect(res.status).toBe(200)
    expect(face.options).toHaveBeenCalledWith({
      sshHost: 'mac',
      cwd: '/srv/app',
      source: { kind: 'profile', profileId: 'claude-magpie' },
      model: 'sonnet-4-6',
      permissions: 'manual',
    }, { refresh: true })
    const body = res.body as Record<string, unknown>
    expect(body.models).toEqual([{ value: 'm1', label: 'Model One', efforts: ['high', 'max'] }])
    expect(body.modes).toEqual([{ value: 'plan', label: 'Plan' }])
    expect(body.currentModel).toBe('m1')
    expect(body.warnings).toEqual(['probe note'])
    expect(body).not.toHaveProperty('settingsFiles')
    expect(body).not.toHaveProperty('magpieModels')
    expect(body).not.toHaveProperty('cliProfiles')
  })

  it('operator launch validates firstMessage and forwards target, pins and requestId to the native face', async () => {
    // Given a launch-capable face
    const face = fakeNativeService()
    const bridge = bridgeWith(face)
    const base = { alias: 'mac', cwd: '/srv/app', source: { kind: 'adapter', adapter: 'antigravity' } }
    // When invalid and valid launches run
    const blank = await bridge.launch({ ...base, firstMessage: '   ' })
    const oversized = await bridge.launch({ ...base, firstMessage: 'x'.repeat(32_001) })
    const badSource = await bridge.launch({ ...base, source: { kind: 'other' }, firstMessage: 'hello' })
    const good = await bridge.launch({ ...base, sessionMode: 'plan', firstMessage: 'hello', requestId: 'req-42' })
    // Then only the valid launch reaches the service
    expect(blank.status).toBe(400)
    expect(oversized.status).toBe(400)
    expect(badSource.status).toBe(400)
    expect(good).toEqual({ status: 200, body: { sessionId: 'session-harness-123' } })
    expect(face.launch).toHaveBeenCalledTimes(1)
    expect(face.launch).toHaveBeenCalledWith({
      sshHost: 'mac',
      cwd: '/srv/app',
      source: { kind: 'adapter', adapter: 'antigravity' },
      sessionMode: 'plan',
      firstMessage: 'hello',
      requestId: 'req-42',
    })
  })

  it('operator maps coded and uncoded launch errors to stable HTTP statuses', async () => {
    // Given faces rejecting with various coded and uncoded errors
    const cases: Array<{ code?: string; status: number }> = [
      { code: 'invalid-request', status: 400 },
      { code: 'harness-not-found', status: 404 },
      { code: 'harness-disabled', status: 409 },
      { code: 'harness-session-limit', status: 503 },
      { code: 'harness-start-failed', status: 502 },
      { status: 502 },
    ]
    // When each failing launch runs, then the route bridge maps its status
    for (const entry of cases) {
      const bridge = bridgeWith(fakeNativeService({
        launch: async () => {
          const error = new Error('launch failed detail') as Error & { code?: string }
          if (entry.code !== undefined) error.code = entry.code
          throw error
        },
      }))
      const res = await bridge.launch({ alias: 'mac', cwd: '/srv/app', source: { kind: 'adapter', adapter: 'codex' }, firstMessage: 'hi' })
      expect(res.status).toBe(entry.status)
      expect((res.body as Record<string, unknown>).error).toBe('launch failed detail')
    }
  })
})

function httpJson(port: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: {
        ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) as Record<string, unknown> : {} })
      })
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

describe('remote harness HTTP routes', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  const prevDshHome = process.env.DSH_HOME

  afterEach(async () => {
    for (const close of cleanups.splice(0).reverse()) await close()
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
  })

  it('operator HTTP routes enforce loopback/origin admission, method guard and strict JSON bodies', async () => {
    // Given a real route table mounted with an agentsHarnessNative face for SSH host alias mac
    const rootDir = mkdtempSync(join(tmpdir(), 'dsh-ssh-harness-routes-'))
    process.env.DSH_HOME = join(rootDir, 'dsh-home')
    const store = new HostStore(join(rootDir, 'hosts.json'), undefined, createTestSecretVault())
    store.create({ alias: 'mac', host: '192.168.1.20', port: 22, user: 'zcl', auth: { kind: 'agent' } })
    const manager = new RemoteProjectsManager(stubEngine(), { watchIdleIntervalMs: 60_000 })
    const face = fakeNativeService()
    const ctx = { get: (name: string) => (name === 'agentsHarnessNative' ? face : undefined) }
    const built = makeRoutes({
      store,
      engine: stubEngine(),
      stagingDir: join(rootDir, 'staging'),
      remoteProjects: manager,
      ctx,
    })
    expect(built.routes.filter(r => r.path.startsWith(SSH_API.projects + '/harness/'))).toHaveLength(3)
    for (const route of built.routes.filter(r => r.path.startsWith(SSH_API.projects + '/harness/'))) {
      expect(route.auth).toBe('anonymous')
    }
    const byPath = new Map(built.routes.map(r => [r.path, r.handler]))
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      const handler = byPath.get(path)
      if (handler === undefined) { res.writeHead(404); res.end(); return }
      void Promise.resolve(handler(req, res))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(async () => {
      manager.dispose()
      built.mirror?.dispose()
      await new Promise<void>(resolve => server.close(() => resolve()))
      rmSync(rootDir, { recursive: true, force: true })
    })
    const port = (server.address() as AddressInfo).port

    // When calling with cross-site origin, wrong method or bad body, then with valid loopback requests
    const crossOrigin = await httpJson(port, 'GET', SSH_API.projectsHarnessCatalog, undefined, { origin: 'https://evil.example' })
    const wrongMethod = await httpJson(port, 'POST', SSH_API.projectsHarnessCatalog, {})
    const badJson = await httpJson(port, 'POST', SSH_API.projectsHarnessOptions, [1, 2])
    const catalog = await httpJson(port, 'GET', SSH_API.projectsHarnessCatalog)
    const options = await httpJson(port, 'POST', SSH_API.projectsHarnessOptions, {
      alias: 'mac', cwd: '/srv/app', source: { kind: 'adapter', adapter: 'claude-code' },
    })
    const unknownAlias = await httpJson(port, 'POST', SSH_API.projectsHarnessLaunch, {
      alias: 'not-configured', cwd: '/srv/app', source: { kind: 'adapter', adapter: 'claude-code' }, firstMessage: 'hi',
    })
    const launch = await httpJson(port, 'POST', SSH_API.projectsHarnessLaunch, {
      alias: 'mac', cwd: '/srv/app', source: { kind: 'adapter', adapter: 'claude-code' }, firstMessage: 'hi',
    })

    // Then fences reject untrusted/wrong calls while valid loopback calls succeed
    expect(crossOrigin.status).toBe(403)
    expect(wrongMethod.status).toBe(405)
    expect(badJson.status).toBe(400)
    expect(catalog.status).toBe(200)
    expect((catalog.body as { available: boolean }).available).toBe(true)
    expect(options.status).toBe(200)
    expect(unknownAlias.status).toBe(404)
    expect(launch.status).toBe(200)
    expect(launch.body).toEqual({ sessionId: 'session-harness-123' })
  })
})
