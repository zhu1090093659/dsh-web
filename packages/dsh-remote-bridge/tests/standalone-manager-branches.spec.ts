import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readdirSync, lstatSync, mkdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  StandaloneRelayManager, makeStandaloneManagementRoutes, standaloneStateFile,
  type StandaloneConnectorHandle, type StandaloneJsonTransport, type StandaloneRelayManagerOptions,
} from '../src/host/standalone-relay.ts'
import type { StandaloneJsonResponse } from '../src/host/standalone-tls.ts'
import type { RelayBridgeConnectorOptions, RelayBridgeState } from '../src/host/relay-bridge-connector.ts'

const ORIGIN = 'wss://relay.example.org:8848'
const INSTANCE = '0123456789abcdef0123456789abcdef'
const SECRET_43 = 'K'.repeat(43)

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

class TestConnector implements StandaloneConnectorHandle {
  state: RelayBridgeState = { state: 'idle' }
  starts = 0
  stops = 0
  constructor(readonly opts: RelayBridgeConnectorOptions, private readonly behavior: 'connect' | 'manual' | 'throw-start' | 'wrong-instance' | 'auth-fail') {}
  start(): void {
    this.starts += 1
    if (this.behavior === 'throw-start') throw new Error('boom secret ' + SECRET_43)
    if (this.behavior === 'connect') { this.state = { state: 'connected', instance: this.opts.id }; this.opts.onState?.(this.state); return }
    if (this.behavior === 'wrong-instance') { this.state = { state: 'connected', instance: 'other-lease-id-99' }; this.opts.onState?.(this.state); return }
    if (this.behavior === 'auth-fail') { this.emit({ state: 'failed', error: 'refused with 403' }) }
  }
  stop(): void { this.stops += 1; this.state = { state: 'idle' } }
  emit(next: RelayBridgeState): void { this.state = next; this.opts.onState?.(next) }
}

interface Fixture {
  readonly home: string
  readonly calls: Array<{ path: string; method: string; origin: string; body?: Record<string, unknown>; pin?: string }>
  readonly connectors: TestConnector[]
  readonly manager: StandaloneRelayManager
  behavior: 'connect' | 'manual' | 'throw-start' | 'wrong-instance' | 'auth-fail'
  factoryThrows: boolean
  gateAvailable: boolean
  override: (call: { path: string; method: string; body?: Record<string, unknown> }) => StandaloneJsonResponse | undefined
  readonly stateFile: string
  setClock(ms: number): void
  readonly nowMs: () => number
}

const cleanups: Array<() => void> = []
afterEach(() => { vi.useRealTimers(); while (cleanups.length > 0) cleanups.pop()!() })

function makeFixture(initialState?: Record<string, unknown>, opts: Partial<StandaloneRelayManagerOptions> & { startMs?: number; routeId?: string } = {}): Fixture {
  const home = mkdtempSync(join(tmpdir(), 'whale-mgr-branch-'))
  const stateFile = standaloneStateFile('default', home)
  if (initialState !== undefined) {
    mkdirSync(join(home, 'remote-web-ui-standalone'), { recursive: true, mode: 0o700 })
    writeFileSync(stateFile, JSON.stringify(initialState), { mode: 0o600 })
  }
  let clock = opts.startMs ?? Date.now()
  const calls: Fixture['calls'] = []
  const connectors: TestConnector[] = []
  const transport: StandaloneJsonTransport = async (req) => {
    const parsedBody = req.body === undefined ? undefined : JSON.parse(req.body) as Record<string, unknown>
    calls.push({ path: req.path, method: req.method, origin: req.publicOrigin, ...(parsedBody ? { body: parsedBody } : {}), ...(req.pin ? { pin: req.pin } : {}) })
    const custom = fixture.override({ path: req.path, method: req.method, ...(parsedBody ? { body: parsedBody } : {}) })
    if (custom !== undefined) return custom
    if (req.path === '/healthz') return { ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: INSTANCE, publicOrigin: req.publicOrigin } }
    if (req.path === '/v1/relay/claim') {
      const b = parsedBody ?? {}
      return {
        ok: true, status: 200,
        body: {
          mode: 'bridge', instanceId: INSTANCE, publicOrigin: req.publicOrigin,
          routeId: opts.routeId ?? 'R'.repeat(22), expiresAt: Math.floor(clock / 1000) + 3600,
          bridge: { endpoint: req.publicOrigin + '/__relay/connector', instance: String(b.id), credential: 'lease-secret' },
        },
      }
    }
    return { ok: true, status: 200, body: { ok: true } }
  }
  const fixture: Fixture = {
    home, calls, connectors, stateFile, behavior: 'connect', factoryThrows: false, gateAvailable: true,
    override: () => undefined,
    manager: undefined as unknown as StandaloneRelayManager,
    setClock: ms => { clock = ms },
    nowMs: () => clock,
  }
  const manager = new StandaloneRelayManager({
    profile: 'default', home, now: () => clock, requestJson: transport,
    gatePort: () => fixture.gateAvailable ? 43999 : undefined,
    attachTimeoutMs: 40, baseRetryMs: 100, maxRetryMs: 600,
    ...Object.fromEntries(Object.entries(opts).filter(([k]) => k !== 'startMs' && k !== 'routeId')),
    connectorFactory: (co) => {
      if (fixture.factoryThrows) throw new Error('factory exploded ' + SECRET_43)
      const c = new TestConnector(co, fixture.behavior)
      connectors.push(c)
      return c
    },
  })
  // rebind routeId through opts by wrapping transport default
  ;(fixture as { manager: StandaloneRelayManager }).manager = manager
  cleanups.push(() => { manager.dispose(); removeLeafTree(home) })
  return fixture
}

function inviteFor(origin = ORIGIN, expiresAtSec = Math.floor(Date.now() / 1000) + 600): string {
  return JSON.stringify({ relay: 'standalone-v1', publicOrigin: origin, instanceId: INSTANCE, invite: SECRET_43, expiresAt: expiresAtSec })
}

function completeLease(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'abcd1234abcd1234', secret: SECRET_43, instanceId: INSTANCE, publicOrigin: ORIGIN,
    routeId: 'R'.repeat(22), expiresAt: Math.floor(Date.now() / 1000) + 3600, ...overrides,
  }
}

describe('StandaloneRelayManager recovery branches and connector fault paths', () => {
  it('operator recover releases leftover official binding on success or keeps it on failure and drops expired staged', async () => {
    // Given a persisted official state with leftover binding whose remote release fails first
    let releaseFails = true
    const f = makeFixture({ version: 1, activeProvider: 'official', binding: completeLease() })
    f.override = c => {
      if (c.path === '/v1/relay/release' && releaseFails) return { ok: false, status: 500, error: 'server-error' }
      return undefined
    }
    // When recover runs while release fails and then succeeds
    await f.manager.recover()
    const stillHasBinding = f.manager.status().releasePending
    releaseFails = false
    await f.manager.recover()
    const cleared = JSON.parse(await import('node:fs').then(m => m.readFileSync(f.stateFile, 'utf8'))) as Record<string, unknown>
    // Then leftover binding was retained until remote confirmed release then removed
    expect(stillHasBinding).toBe(true)
    expect(f.manager.status().releasePending).toBe(false)
    expect(cleared.binding).toBeUndefined()

    // And an expired staged lease on a fresh manager is released and dropped on recover
    f.setClock(Date.now())
    const expiredStaged = completeLease({ id: 'eeee1234eeee1234', routeId: 'S'.repeat(22), expiresAt: Math.floor(f.nowMs() / 1000) - 10 })
    f.manager.dispose()
    cleanups.pop()
    writeFileSync(f.stateFile, JSON.stringify({ version: 1, activeProvider: 'official', staged: expiredStaged }), { mode: 0o600 })
    const f2 = new StandaloneRelayManager({
      profile: 'default', home: f.home, now: f.nowMs,
      requestJson: async (req) => { f.calls.push({ path: req.path, method: req.method, origin: req.publicOrigin }); return { ok: true, status: 200, body: { ok: true } } },
    })
    cleanups.push(() => f2.dispose())
    await f2.recover()
    expect(f2.status().staged).toBeUndefined()
    expect(JSON.parse(await import('node:fs').then(m => m.readFileSync(f.stateFile, 'utf8'))).staged).toBeUndefined()
    expect(f.calls.some(c => c.path === '/v1/relay/release')).toBe(true)
  })

  it('user recoverPending keeps pending on ambiguous network or claim failure and drops pending on identity mismatch or claim refusal', async () => {
    // Given persisted pending lease on disk in four failure scenarios
    const pending = { id: completeLease().id, secret: SECRET_43, instanceId: INSTANCE, publicOrigin: ORIGIN }
    const results: string[] = []
    // Scenario 1: healthz status 0 network error -> pending kept, zero claim calls
    {
      const f = makeFixture({ version: 1, activeProvider: 'official', pending })
      f.override = c => c.path === '/healthz' ? { ok: false, status: 0, error: 'timeout' } : undefined
      await f.manager.recover()
      const claimCount = f.calls.filter(c => c.path === '/v1/relay/claim').length
      results.push(`s1:${String(f.manager.status().pending !== undefined)}:${String(claimCount)}`)
    }
    // Scenario 2: healthz returns wrong instanceId -> pending cleared without claim or release
    {
      const f = makeFixture({ version: 1, activeProvider: 'official', pending })
      f.override = c => c.path === '/healthz' ? { ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: 'b'.repeat(32), publicOrigin: ORIGIN } } : undefined
      await f.manager.recover()
      const secretsSent = f.calls.filter(c => c.method !== 'GET').length
      results.push(`s2:${String(f.manager.status().pending === undefined)}:${String(secretsSent)}`)
    }
    // Scenario 3: healthz ok, claim 403 auth-failed -> pending cleared
    {
      const f = makeFixture({ version: 1, activeProvider: 'official', pending })
      f.override = c => c.path === '/v1/relay/claim' ? { ok: false, status: 403, error: 'auth-failed' } : undefined
      await f.manager.recover()
      results.push(`s3:${String(f.manager.status().pending === undefined)}`)
    }
    // Scenario 4: healthz ok, claim network status 0 -> pending kept
    {
      const f = makeFixture({ version: 1, activeProvider: 'official', pending })
      f.override = c => c.path === '/v1/relay/claim' ? { ok: false, status: 0, error: 'network-error' } : undefined
      await f.manager.recover()
      results.push(`s4:${String(f.manager.status().pending !== undefined)}`)
    }
    // When all four recoveries complete, then expected keep/drop outcomes hold
    expect(results).toEqual(['s1:true:0', 's2:true:0', 's3:true', 's4:true'])
  })

  it('user claim 200 with mismatched origin or invalid routeId clears pending and never releases secrets', async () => {
    // When invoking the action under test
    // Given relay health ok and claim 200 returning wrong publicOrigin or malformed routeId
    const f1 = makeFixture()
    f1.override = c => c.path === '/v1/relay/claim' ? {
      ok: true, status: 200,
      body: { mode: 'bridge', instanceId: INSTANCE, publicOrigin: 'wss://other.example.org:8848', routeId: 'R'.repeat(22), expiresAt: Math.floor(f1.nowMs() / 1000) + 3600, bridge: { endpoint: 'wss://other.example.org:8848/__relay/connector', instance: 'abcd1234abcd1234', credential: 'lease-secret' } },
    } : undefined
    const r1 = await f1.manager.stage({ publicOrigin: ORIGIN, invite: inviteFor() })
    const f2 = makeFixture()
    f2.override = c => c.path === '/v1/relay/claim' ? {
      ok: true, status: 200,
      body: { mode: 'bridge', instanceId: INSTANCE, publicOrigin: ORIGIN, routeId: 'BAD', expiresAt: Math.floor(f2.nowMs() / 1000) + 3600, bridge: { endpoint: ORIGIN + '/__relay/connector', instance: 'abcd1234abcd1234', credential: 'lease-secret' } },
    } : undefined
    const r2 = await f2.manager.stage({ publicOrigin: ORIGIN, invite: inviteFor() })
    // Then origin mismatch reports originMismatch and route mismatch reports invalid-response, without release or pending left
    expect(r1.code).toBe('originMismatch')
    expect(r2.code).toBe('invalid-response')
    expect(r2.detail).toBe('invalid-response')
    for (const f of [f1, f2]) {
      expect(f.manager.status().pending).toBeUndefined()
      expect(f.calls.some(c => c.path === '/v1/relay/release')).toBe(false)
    }
  })

  it('user reuses pending identity on 404 unknown-id then falls back to invite or fails fast on 403 refusal', async () => {
    // Given a pre-existing pending identity in persisted state file for the same origin and instance
    const seedPending = { id: 'seed1234abcd1234', secret: 'Q'.repeat(43), instanceId: INSTANCE, publicOrigin: ORIGIN }
    const f1 = makeFixture({ version: 1, activeProvider: 'official', pending: seedPending })
    f1.override = (c) => {
      if (c.path !== '/v1/relay/claim') return undefined
      return c.body?.invite === undefined
        ? { ok: false, status: 404, error: 'unknown-id' }
        : {
          ok: true, status: 200,
          body: { mode: 'bridge', instanceId: INSTANCE, publicOrigin: ORIGIN, routeId: 'R'.repeat(22), expiresAt: Math.floor(f1.nowMs() / 1000) + 3600, bridge: { endpoint: ORIGIN + '/__relay/connector', instance: String(c.body?.id), credential: 'lease-secret' } },
        }
    }
    // When staging with reused pending whose renewal hits unknown-id, invite retries with SAME id/secret
    const ok = await f1.manager.stage({ publicOrigin: ORIGIN, invite: inviteFor() })
    const claims1 = f1.calls.filter(c => c.path === '/v1/relay/claim')
    // Then first reused call had no invite, second carried invite and same seeded id/secret
    expect(ok.ok).toBe(true)
    expect(claims1.length).toBe(2)
    expect(claims1[0]?.body?.invite).toBeUndefined()
    expect(claims1[1]?.body?.invite).toBe(SECRET_43)
    expect(claims1[0]?.body?.id).toBe(seedPending.id)
    expect(claims1[1]?.body?.secret).toBe(seedPending.secret)

    // And reused pending with hard 403 refusal on renewal does NOT consume invite and clears pending
    const f2 = makeFixture({ version: 1, activeProvider: 'official', pending: seedPending })
    f2.override = c => c.path === '/v1/relay/claim' ? { ok: false, status: 403, error: 'auth-failed' } : undefined
    const fail = await f2.manager.stage({ publicOrigin: ORIGIN, invite: inviteFor() })
    expect(fail.code).toBe('claim')
    expect(fail.detail).toBe('auth-failed')
    expect(f2.calls.filter(c => c.path === '/v1/relay/claim')).toHaveLength(1)
    expect(f2.manager.status().pending).toBeUndefined()
  })

  it('operator handles connectorFactory throw missing gatePort start throw wrong instance and auth-failed attach without hanging', async () => {
    // When invoking the action under test
    // Given four fault-injected managers staging with attachTimeoutMs 40
    vi.useFakeTimers()
    const runStage = async (setup: (f: Fixture) => void) => {
      const f = makeFixture(undefined, { startMs: Date.now() })
      setup(f)
      const p = f.manager.stage({ publicOrigin: ORIGIN, invite: inviteFor() })
      await vi.advanceTimersByTimeAsync(100)
      return { f, res: await p }
    }
    const facThrow = await runStage(f => { f.factoryThrows = true })
    const noGate = await runStage(f => { f.gateAvailable = false })
    const startThrow = await runStage(f => { f.behavior = 'throw-start' })
    const wrongInst = await runStage(f => { f.behavior = 'wrong-instance' })
    const authFail = await runStage(f => { f.behavior = 'auth-fail' })
    // Then all complete cleanly without emitting secrets in status error and clean up connector handles
    expect(facThrow.res.ok).toBe(false)
    expect(facThrow.f.manager.status().error === 'connector-failed' || facThrow.f.manager.status().error === 'attachTimeout').toBe(true)
    expect(noGate.res.code).toBe('attachTimeout')
    expect(noGate.f.connectors).toHaveLength(0)
    expect(startThrow.res.ok).toBe(false)
    expect(startThrow.f.connectors.length).toBeGreaterThanOrEqual(1)
    expect(wrongInst.res.ok).toBe(false)
    expect(wrongInst.f.manager.status().staged?.attached).toBe(false)
    expect(authFail.f.manager.status().detail).toBe('auth-failed')
    expect(authFail.f.manager.status().staged?.attached).toBe(false)
    // And no JSON status leaks the secret embedded in thrown errors
    expect(JSON.stringify(startThrow.f.manager.status())).not.toContain(SECRET_43)
    expect(JSON.stringify(facThrow.f.manager.status())).not.toContain(SECRET_43)
  })

  it('user retry backoff on 502 renewal eventually renews and clears prior claim error while keeping routeId', async () => {
    // Given a confirmed active binding whose next renewal answers 502 twice then 200
    vi.useFakeTimers({ now: Date.now() })
    const f = makeFixture(undefined, { startMs: Date.now(), refreshMs: 10_000 })
    await f.manager.stage({ publicOrigin: ORIGIN, invite: inviteFor() })
    await f.manager.confirm()
    let attempts = 0
    f.override = c => {
      if (c.path !== '/v1/relay/claim') return undefined
      attempts += 1
      if (attempts <= 2) return { ok: false, status: 502, error: 'connector-offline' }
      return undefined
    }
    // When refresh timer fires at 10s and backoff timers run over the following seconds
    const flushTimers = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); for (let i = 0; i < 10; i += 1) await Promise.resolve() }
    await flushTimers(10_000)
    const attemptsAfterFirst = attempts
    await flushTimers(150)
    const attemptsAfterShort = attempts
    await flushTimers(300)
    // Then retries obeyed exponential backoff and final 200 renewed lease with unchanged routeId
    expect(attemptsAfterFirst).toBe(1)
    expect(attemptsAfterShort).toBe(2)
    expect(attempts).toBe(3)
    expect(f.manager.pairFacts()).toMatchObject({ active: true, ready: true, routeId: 'R'.repeat(22) })
  })

  it('user cancel with unconfirmed release and release 404 unknown-id or 200 non-ok body map release confirmation accurately', async () => {
    // When invoking the action under test
    // Given staged lease whose release endpoint returns 200 with {ok:false} first, then 404 unknown-id, and cancel with network failure
    const f = makeFixture()
    await f.manager.stage({ publicOrigin: ORIGIN, invite: inviteFor() })
    f.override = c => c.path === '/v1/relay/release' ? { ok: true, status: 200, body: { ok: false } } : undefined
    const cancelBadBody = await f.manager.cancel()
    // First cancel removed staged locally even though remote release was unconfirmed
    expect(cancelBadBody.ok).toBe(true)
    expect(cancelBadBody.released).toBe(false)
    expect(cancelBadBody.detail).toBe('release-unconfirmed')
    expect(f.manager.status().error).toBe('release-unconfirmed')
    expect(f.manager.status().staged).toBeUndefined()

    // And release returning 404 unknown-id counts as released on unbind
    const f2 = makeFixture()
    await f2.manager.stage({ publicOrigin: ORIGIN, invite: inviteFor() })
    await f2.manager.confirm()
    f2.override = c => c.path === '/v1/relay/release' ? { ok: false, status: 404, error: 'unknown-id' } : undefined
    const unbind404 = await f2.manager.unbind()
    expect(unbind404.released).toBe(true)

    // And release transport throwing exception maps to released:false without throwing out of unbind
    const f3 = makeFixture()
    await f3.manager.stage({ publicOrigin: ORIGIN, invite: inviteFor() })
    await f3.manager.confirm()
    f3.override = (c) => { if (c.path === '/v1/relay/release') throw new Error('socket broken ' + SECRET_43); return undefined }
    const unbindThrow = await f3.manager.unbind()
    expect(unbindThrow.ok).toBe(true)
    expect(unbindThrow.released).toBe(false)
    expect(JSON.stringify(unbindThrow)).not.toContain(SECRET_43)
  })

  it('operator serializes concurrent confirm and unbind calls and routes reject throwing handlers with static 500 internal', async () => {
    // Given an attached staged lease
    const f = makeFixture()
    await f.manager.stage({ publicOrigin: ORIGIN, invite: inviteFor() })
    // When firing confirm and unbind concurrently without awaiting the first
    const p1 = f.manager.confirm()
    const p2 = f.manager.unbind()
    const [r1, r2] = await Promise.all([p1, p2])
    // Then operations serialized so final provider is official and neither torn
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    expect(f.manager.isStandaloneActive()).toBe(false)
    expect(f.manager.status().provider).toBe('official')

    // And when manager action throws internally, HTTP route responds 500 code internal with no exception text
    f.manager.confirm = async () => { throw new Error('kaboom secret=' + SECRET_43) }
    const routes = makeStandaloneManagementRoutes(f.manager)
    const sockets = new Set<import('node:net').Socket>()
    const server = http.createServer((req, res) => {
      const route = routes.find(r => r.path === (req.url ?? ''))
      if (route === undefined) { res.writeHead(404); res.end(); return }
      route.handler(req, res)
    })
    server.on('connection', s => { sockets.add(s); s.on('close', () => { sockets.delete(s) }) })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => { for (const s of sockets) s.destroy(); server.close() })
    const port = (server.address() as AddressInfo).port
    const post = (path: string, body: string, ct = 'application/json; charset=utf-8') => new Promise<{ status: number; text: string }>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': ct } }, res => {
        const chunks: Buffer[] = []
        res.on('data', c => chunks.push(Buffer.from(c)))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      })
      req.on('error', () => resolve({ status: 0, text: '' }))
      req.end(body)
    })
    const internal = await post('/remote-bridge/standalone/confirm', '{}')
    const charsetOk = await post('/remote-bridge/standalone/cancel', '{}')
    const badCancelKey = await post('/remote-bridge/standalone/cancel', '{"id":"x"}')
    const badUnbindKey = await post('/remote-bridge/standalone/unbind', '{"token":"x"}')
    const longOrigin = await post('/remote-bridge/standalone/stage', JSON.stringify({ publicOrigin: 'wss://' + 'a'.repeat(290) + '.example.org', invite: 'x' }))
    const emptyInvite = await post('/remote-bridge/standalone/stage', JSON.stringify({ publicOrigin: ORIGIN, invite: '' }))
    const stageExtraKey = await post('/remote-bridge/standalone/stage', JSON.stringify({ publicOrigin: ORIGIN, invite: 'x', token: 'y' }))
    expect(internal.status).toBe(500)
    expect(internal.text).toBe(JSON.stringify({ ok: false, code: 'internal' }))
    expect(charsetOk.status).toBe(200)
    expect(badCancelKey.status).toBe(400)
    expect(badUnbindKey.status).toBe(400)
    expect(longOrigin.status).toBe(400)
    expect(emptyInvite.status).toBe(400)
    expect(stageExtraKey.status).toBe(400)
  })
})
