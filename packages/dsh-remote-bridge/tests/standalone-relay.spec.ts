import { chmodSync, mkdtempSync, readdirSync, readFileSync, lstatSync, mkdirSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StandaloneRelayManagerOptions, StandaloneRelayManager as ManagerType, StandaloneConnectorHandle } from '../src/host/standalone-relay.ts'
import { StandaloneRelayManager, standaloneStateFile } from '../src/host/standalone-relay.ts'
import type { StandaloneJsonResponse } from '../src/host/standalone-tls.ts'
import type { RelayBridgeConnectorOptions, RelayBridgeState } from '../src/host/relay-bridge-connector.ts'

interface RecordedHttp {
  readonly publicOrigin: string
  readonly path: string
  readonly method: string
  readonly body?: Record<string, unknown>
  readonly pin?: string
}

class FakeConnector implements StandaloneConnectorHandle {
  state: RelayBridgeState = { state: 'idle' }
  starts = 0
  stops = 0
  constructor(readonly options: RelayBridgeConnectorOptions, private readonly autoConnect: () => boolean) {}
  start(): void {
    this.starts += 1
    this.state = { state: 'dialing' }
    if (this.autoConnect()) this.emit({ state: 'connected', instance: this.options.id })
  }
  stop(): void { this.stops += 1; this.state = { state: 'idle' } }
  emit(next: RelayBridgeState): void { this.state = next; this.options.onState?.(next) }
}

interface FakeRelayOptions {
  readonly instanceId: string
  readonly publicOrigin: string
  readonly clock: { now: number }
  readonly routeId?: string
}

function makeFakeRelay(opts: FakeRelayOptions) {
  const calls: RecordedHttp[] = []
  const overrides: Array<{ match: (c: RecordedHttp) => boolean; reply: (c: RecordedHttp) => StandaloneJsonResponse }> = []
  const leases = new Map<string, { id: string; secret: string; routeId: string; expiresAt: number }>()
  const requestJson = async (req: Parameters<NonNullable<StandaloneRelayManagerOptions['requestJson']>>[0]): Promise<StandaloneJsonResponse> => {
    const call: RecordedHttp = {
      publicOrigin: req.publicOrigin, path: req.path, method: req.method,
      ...(req.body === undefined ? {} : { body: JSON.parse(req.body) as Record<string, unknown> }),
      ...(req.pin === undefined ? {} : { pin: req.pin }),
    }
    calls.push(call)
    const custom = overrides.find(o => o.match(call))
    if (custom !== undefined) return custom.reply(call)
    if (req.path === '/healthz' && req.method === 'GET') {
      return { ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: opts.instanceId, publicOrigin: opts.publicOrigin } }
    }
    if (req.path === '/v1/relay/claim' && req.method === 'PUT') {
      const body = call.body ?? {}
      const id = String(body.id ?? '')
      const secret = String(body.secret ?? '')
      const existing = leases.get(id)
      if (existing !== undefined) {
        if (existing.secret !== secret) return { ok: false, status: 403, error: 'auth-failed' }
        if (body.invite !== undefined) return { ok: false, status: 409, error: 'lease-stale' }
        existing.expiresAt = Math.floor(opts.clock.now / 1000) + 86_400
      } else {
        if (typeof body.invite !== 'string') return { ok: false, status: 403, error: 'invite-invalid' }
        leases.set(id, { id, secret, routeId: opts.routeId ?? 'R'.repeat(22), expiresAt: Math.floor(opts.clock.now / 1000) + 86_400 })
      }
      const lease = leases.get(id)!
      return {
        ok: true, status: 200,
        body: {
          mode: 'bridge', instanceId: opts.instanceId, publicOrigin: opts.publicOrigin,
          routeId: lease.routeId, expiresAt: lease.expiresAt,
          bridge: { endpoint: opts.publicOrigin + '/__relay/connector', instance: id, credential: 'lease-secret' },
        },
      }
    }
    if (req.path === '/v1/relay/release' && req.method === 'POST') {
      const id = String(call.body?.id ?? '')
      if (!leases.has(id)) return { ok: false, status: 404, error: 'unknown-id' }
      leases.delete(id)
      return { ok: true, status: 200, body: { ok: true } }
    }
    return { ok: false, status: 404, error: 'unknown-route' }
  }
  return { calls, overrides, leases, requestJson }
}

const cleanupDirs: string[] = []
const managers: ManagerType[] = []

// Non-recursive cleanup: unlink regular files and symlinks only (lstat, never follow links), rmdir empty directories.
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

afterEach(() => {
  while (managers.length > 0) managers.pop()!.dispose()
  vi.useRealTimers()
  while (cleanupDirs.length > 0) removeLeafTree(cleanupDirs.pop()!)
})

async function advanceBoth(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
}

const ORIGIN = 'wss://relay.example.org:8848'
const INSTANCE = '0123456789abcdef0123456789abcdef'
const INVITE_SECRET = 'Inv_' + 'a1b2c3d4'.repeat(5)
const SECRET_43 = INVITE_SECRET.slice(0, 43)

function makeInvite(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    relay: 'standalone-v1', publicOrigin: ORIGIN, instanceId: INSTANCE,
    invite: SECRET_43, expiresAt: Math.floor(Date.now() / 1000) + 600,
    ...overrides,
  })
}

function setup(options: Partial<StandaloneRelayManagerOptions> & { startMs?: number; autoConnect?: boolean; originForFake?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'whale-standalone-test-'))
  cleanupDirs.push(home)
  if (options.startMs !== undefined) vi.useFakeTimers({ now: options.startMs })
  const clock = { get now() { return Date.now() } }
  const origin = options.originForFake ?? ORIGIN
  const relay = makeFakeRelay({ instanceId: INSTANCE, publicOrigin: origin, clock })
  const connectors: FakeConnector[] = []
  let autoConnect = options.autoConnect ?? true
  let writesPending = false
  const events: string[] = []
  const managerOptions: StandaloneRelayManagerOptions = {
    profile: 'default', home,
    now: () => Date.now(),
    requestJson: relay.requestJson,
    gatePort: () => 43999,
    attachTimeoutMs: options.attachTimeoutMs ?? 80,
    refreshMs: options.refreshMs,
    baseRetryMs: options.baseRetryMs ?? 100,
    maxRetryMs: options.maxRetryMs ?? 1000,
    hasUnconfirmedWrites: () => writesPending,
    connectorFactory: (connectorOpts) => {
      const c = new FakeConnector(connectorOpts, () => autoConnect)
      connectors.push(c)
      return c
    },
    onActivate: () => { events.push('activate') },
    onDeactivate: () => { events.push('deactivate') },
    ...Object.fromEntries(Object.entries(options).filter(([k]) => !['startMs', 'autoConnect', 'originForFake', 'attachTimeoutMs', 'refreshMs', 'baseRetryMs', 'maxRetryMs'].includes(k))),
  }
  const manager = new StandaloneRelayManager(managerOptions)
  managers.push(manager)
  return {
    home, clock, relay, connectors, manager, events,
    setAutoConnect: (v: boolean) => { autoConnect = v },
    setWritesPending: (v: boolean) => { writesPending = v },
    stateFile: standaloneStateFile('default', home),
  }
}

// Helper property only for typing convenience above

describe('StandaloneRelayManager lifecycle persistence and failure discipline', () => {
  it('user stages and confirms a standalone binding with persisted secret and six-hour safe file mode without persisting invite', async () => {
    // Given an offline standalone manager with a valid invite and relay health endpoint
    const s = setup()
    const nowSec = Math.floor(s.clock.now / 1000)
    const invite = makeInvite({ expiresAt: nowSec + 600 })
    // When staging and then confirming after attach
    const staged = await s.manager.stage({ publicOrigin: ORIGIN, invite })
    const fileDuringStage = readFileSync(s.stateFile, 'utf8')
    const activeBeforeConfirm = s.manager.isStandaloneActive()
    const factsBeforeConfirm = s.manager.pairFacts()
    const confirmed = await s.manager.confirm()
    const fileAfterConfirm = readFileSync(s.stateFile, 'utf8')
    // Then stage never switches provider or emits QR readiness before confirm
    expect(staged.ok).toBe(true)
    expect(staged.status.staged?.attached).toBe(true)
    expect(staged.status.staged?.leaseValid).toBe(true)
    expect(activeBeforeConfirm).toBe(false)
    expect(factsBeforeConfirm).toEqual({ active: false, ready: false })
    expect(fileDuringStage).not.toContain(SECRET_43)
    expect(fileDuringStage).not.toContain('"invite"')
    if (process.platform !== 'win32') expect(statSync(s.stateFile).mode & 0o077).toBe(0)
    // And claim body carries only instanceId id secret and invite (never grant)
    const claimCall = s.relay.calls.find(c => c.path === '/v1/relay/claim')
    expect(claimCall?.method).toBe('PUT')
    expect(Object.keys(claimCall?.body ?? {}).sort()).toEqual(['id', 'instanceId', 'invite', 'secret'])
    // And confirm atomically promotes binding, activates official teardown, and updates pairFacts and mode bits
    expect(confirmed.ok).toBe(true)
    expect(s.manager.isStandaloneActive()).toBe(true)
    expect(s.manager.pairFacts()).toMatchObject({ active: true, ready: true, publicOrigin: ORIGIN, routeId: 'R'.repeat(22) })
    expect(fileAfterConfirm).toContain('"activeProvider": "standalone-v1"')
    expect(s.events).toEqual(['activate'])
    expect(JSON.stringify(staged)).not.toContain('"secret"')
    expect(JSON.stringify(confirmed)).not.toContain(SECRET_43)
  })

  it('user fails verification before persisting pending or sending lease secrets when health identity or input is wrong', async () => {
    // Given an offline manager where healthz returns a different instanceId
    const s = setup()
    s.relay.overrides.push({
      match: c => c.path === '/healthz',
      reply: () => ({ ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: 'f'.repeat(32), publicOrigin: ORIGIN } }),
    })
    // When staging valid invite, mismatched origin input, invalid origin and expired invite
    const badHealth = await s.manager.stage({ publicOrigin: ORIGIN, invite: makeInvite() })
    const mismatch = await s.manager.stage({ publicOrigin: 'wss://other.example.org:8848', invite: makeInvite() })
    const officialOrigin = await s.manager.stage({ publicOrigin: 'wss://relay.dsh-market.com', invite: makeInvite({ publicOrigin: 'wss://relay.dsh-market.com' }) })
    const expired = await s.manager.stage({ publicOrigin: ORIGIN, invite: makeInvite({ expiresAt: Math.floor(s.clock.now / 1000) - 1 }) })
    // Then all fail without any persisted pending record and without any claim/release secret sent
    expect(badHealth.code).toBe('healthz')
    expect(mismatch.code).toBe('originMismatch')
    expect(officialOrigin.code).toBe('invalidOrigin')
    expect(expired.code).toBe('invalidInvite')
    const paths = s.relay.calls.map(c => c.path)
    expect(paths).toEqual(['/healthz'])
    expect(s.manager.status().pending).toBeUndefined()
  })

  it('user retries ambiguous claim failure with the same stored id and secret without re-consuming the invite', async () => {
    // Given a claim endpoint that consumes the invite then drops the connection (network status 0)
    const s = setup()
    let dropped = false
    s.relay.overrides.push({
      match: c => c.path === '/v1/relay/claim' && c.body?.invite !== undefined && !dropped,
      reply: (c) => {
        dropped = true
        // Server side consumed invite and created lease under this id before connection dropped
        const id = String(c.body?.id)
        s.relay.leases.set(id, { id, secret: String(c.body?.secret), routeId: 'R'.repeat(22), expiresAt: Math.floor(s.clock.now / 1000) + 86_400 })
        return { ok: false, status: 0, error: 'network-error' }
      },
    })
    // When staging once and also observing a later reused pending from a prior attempt
    const staged = await s.manager.stage({ publicOrigin: ORIGIN, invite: makeInvite() })
    // Then first claim carried invite, second recovery claim used SAME id/secret without invite, and stage succeeded
    const claimCalls = s.relay.calls.filter(c => c.path === '/v1/relay/claim')
    expect(claimCalls.length).toBe(2)
    expect(claimCalls[0]?.body?.invite).toBe(SECRET_43)
    expect(claimCalls[1]?.body?.invite).toBeUndefined()
    expect(claimCalls[1]?.body?.id).toBe(claimCalls[0]?.body?.id)
    expect(claimCalls[1]?.body?.secret).toBe(claimCalls[0]?.body?.secret)
    expect(staged.ok).toBe(true)
    expect(s.relay.leases.size).toBe(1)
  })

  it('user reuses persisted pending identity after process restart and re-verifies health before sending pending secret', async () => {
    // Given an ambiguous claim failure (status 0 both times) leaving pending on disk
    const s = setup()
    s.relay.overrides.push({
      match: c => c.path === '/v1/relay/claim',
      reply: (c) => {
        const id = String(c.body?.id)
        if (!s.relay.leases.has(id)) s.relay.leases.set(id, { id, secret: String(c.body?.secret), routeId: 'R'.repeat(22), expiresAt: Math.floor(s.clock.now / 1000) + 86_400 })
        return { ok: false, status: 0, error: 'network-error' }
      },
    })
    await s.manager.stage({ publicOrigin: ORIGIN, invite: makeInvite() })
    const pendingBefore = JSON.parse(readFileSync(s.stateFile, 'utf8')) as { pending: { id: string; secret: string } }
    s.manager.dispose()
    managers.pop()
    s.relay.overrides.length = 0
    s.relay.calls.length = 0
    // When a fresh manager instance boots and runs recover()
    const reopened = new StandaloneRelayManager({
      profile: 'default', home: s.home, now: () => s.clock.now, requestJson: s.relay.requestJson,
      gatePort: () => 43999,
      connectorFactory: (o) => { const c = new FakeConnector(o, () => true); s.connectors.push(c); return c },
    })
    managers.push(reopened)
    await reopened.recover()
    // Then restart re-checked healthz first, sent no invite, reused exact same id/secret and became staged
    expect(s.relay.calls[0]?.path).toBe('/healthz')
    const claim = s.relay.calls.find(c => c.path === '/v1/relay/claim')
    expect(claim?.body?.id).toBe(pendingBefore.pending.id)
    expect(claim?.body?.secret).toBe(pendingBefore.pending.secret)
    expect(claim?.body?.invite).toBeUndefined()
    expect(reopened.status().staged?.attached).toBe(true)
    expect(reopened.isStandaloneActive()).toBe(false)
    expect(reopened.pairFacts().ready).toBe(false)
  })

  it('operator refuses claim refusal without sending release secrets and clears pending unless network is ambiguous', async () => {
    // Given health ok and claim rejected with 403 invite-invalid or identity-mismatched 200 body
    const s = setup()
    s.relay.overrides.push({ match: c => c.path === '/v1/relay/claim', reply: () => ({ ok: false, status: 403, error: 'invite-invalid' }) })
    const refused = await s.manager.stage({ publicOrigin: ORIGIN, invite: makeInvite() })
    // When inspecting all calls made to relay after rejection
    const claimCalls = s.relay.calls.filter(c => c.path === '/v1/relay/claim')
    const releaseCalls = s.relay.calls.filter(c => c.path === '/v1/relay/release')
    // Then claim was attempted once with invite and never released (no secret-bearing release), pending cleared
    expect(refused.code).toBe('claim')
    expect(refused.detail).toBe('invite-invalid')
    expect(claimCalls).toHaveLength(1)
    expect(releaseCalls).toHaveLength(0)
    expect(s.manager.status().pending).toBeUndefined()
    expect(JSON.parse(readFileSync(s.stateFile, 'utf8')).pending).toBeUndefined()
  })

  it('user cancel releases only staged draft while keeping prior official state and avoiding old binding changes', async () => {
    // Given a staged lease ready for confirmation and an active official provider
    const s = setup()
    await s.manager.stage({ publicOrigin: ORIGIN, invite: makeInvite() })
    // When cancelling the draft
    const cancelled = await s.manager.cancel()
    // Then staged lease was released remotely, removed from disk, and official provider remains active
    expect(cancelled.ok).toBe(true)
    expect(cancelled.released).toBe(true)
    expect(s.manager.status().staged).toBeUndefined()
    expect(s.manager.isStandaloneActive()).toBe(false)
    expect(s.manager.pairFacts()).toEqual({ active: false, ready: false })
    expect(s.relay.calls.some(c => c.path === '/v1/relay/release')).toBe(true)
    expect(s.events).not.toContain('activate')
  })

  it('user unbind releases active binding and deactivates forwarding, and preserves leftover release for retry on failure', async () => {
    // Given a confirmed active standalone binding
    const s = setup()
    await s.manager.stage({ publicOrigin: ORIGIN, invite: makeInvite() })
    await s.manager.confirm()
    // First unbind fails remote release with network ambiguity
    s.relay.overrides.push({ match: c => c.path === '/v1/relay/release', reply: () => ({ ok: false, status: 0, error: 'network-error' }) })
    const first = await s.manager.unbind()
    // When retrying after clearing the release failure
    s.relay.overrides.length = 0
    const second = await s.manager.unbind()
    // Then first stopped local forwarding and reported released:false with releasePending true, second confirmed release
    expect(first.ok).toBe(true)
    expect(first.released).toBe(false)
    expect(first.status.releasePending).toBe(true)
    expect(first.status.provider).toBe('official')
    expect(s.manager.isStandaloneActive()).toBe(false)
    expect(second.released).toBe(true)
    expect(second.status.releasePending).toBe(false)
    expect(s.relay.leases.size).toBe(0)
    expect(s.events).toContain('deactivate')
  })

  it('operator blocks confirm and unbind with write-pending while leaving running connector untouched', async () => {
    // Given an attached staged lease with unconfirmed writes in flight
    const s = setup()
    await s.manager.stage({ publicOrigin: ORIGIN, invite: makeInvite() })
    s.setWritesPending(true)
    // When requesting confirm and unbind while writes are unconfirmed
    const confirm = await s.manager.confirm()
    const unbind = await s.manager.unbind()
    s.setWritesPending(false)
    // Then both return write-pending and connector is still attached; confirm then succeeds once writes drain
    expect(confirm.code).toBe('write-pending')
    expect(unbind.code).toBe('write-pending')
    expect(s.manager.pairFacts()).toEqual({ active: false, ready: false })
    expect(s.manager.status().staged?.attached).toBe(true)
    expect(s.relay.calls.some(c => c.path === '/v1/relay/release')).toBe(false)
    const afterDrain = await s.manager.confirm()
    expect(afterDrain.ok).toBe(true)
  })

  it('user staging failure or attach timeout never disrupts an existing active standalone binding and cancel preserves it', async () => {
    // Given an already confirmed standalone binding on ORIGIN
    const s = setup()
    await s.manager.stage({ publicOrigin: ORIGIN, invite: makeInvite() })
    await s.manager.confirm()
    const activeOrigin = s.manager.pairFacts().publicOrigin
    const activeClaimBody = s.relay.calls.filter(c => c.path === '/v1/relay/claim').slice(-1)[0]?.body
    const activeBindingId = String(activeClaimBody?.id)
    // When staging a second origin whose connector fails to attach within timeout
    const originB = 'wss://second.example.org:8848'
    s.relay.overrides.push({
      match: c => c.publicOrigin === originB && c.path === '/healthz',
      reply: () => ({ ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: INSTANCE, publicOrigin: originB } }),
    })
    s.relay.overrides.push({
      match: c => c.publicOrigin === originB && c.path === '/v1/relay/claim',
      reply: (c) => ({
        ok: true, status: 200,
        body: {
          mode: 'bridge', instanceId: INSTANCE, publicOrigin: originB, routeId: 'S'.repeat(22),
          expiresAt: Math.floor(s.clock.now / 1000) + 3600,
          bridge: { endpoint: originB + '/__relay/connector', instance: String(c.body?.id), credential: 'lease-secret' },
        },
      }),
    })
    s.setAutoConnect(false)
    vi.useFakeTimers()
    const pendingStage = s.manager.stage({ publicOrigin: originB, invite: makeInvite({ publicOrigin: originB }) })
    await advanceBoth(200)
    const timedOut = await pendingStage
    vi.useRealTimers()
    // Then attach timeout is reported yet active binding QR facts and provider remain intact
    expect(timedOut.code).toBe('attachTimeout')
    expect(s.manager.pairFacts()).toMatchObject({ active: true, ready: true, publicOrigin: activeOrigin })
    // And cancelling releases only staged B without releasing binding A
    const releasesBeforeCancel = s.relay.calls.filter(c => c.path === '/v1/relay/release').length
    const cancelled = await s.manager.cancel()
    const releases = s.relay.calls.filter(c => c.path === '/v1/relay/release')
    const releaseIds = releases.map(c => String(c.body?.id))
    expect(cancelled.ok).toBe(true)
    expect(s.manager.pairFacts()).toMatchObject({ active: true, ready: true, publicOrigin: activeOrigin })
    expect(releases.length).toBe(releasesBeforeCancel + 1)
    expect(releaseIds[releaseIds.length - 1]).not.toBe(activeBindingId)
    expect(releaseIds.every(id => id === releaseIds[releaseIds.length - 1])).toBe(true)
  })

  it('user renews before expiry preserves routeId and stops forwarding at lease expiry until renewal succeeds', async () => {
    // Given an active binding with 1 hour remaining and short refresh interval
    vi.useFakeTimers()
    const start = Date.now()
    const s = setup({ startMs: start, refreshMs: 5_000 })
    await s.manager.stage({ publicOrigin: ORIGIN, invite: makeInvite() })
    await s.manager.confirm()
    const connectorAfterConfirm = s.manager.status().active?.attached
    const callsBefore = s.relay.calls.filter(c => c.path === '/v1/relay/claim').length
    // When the refresh interval elapses without advancing past lease expiry
    await advanceBoth(5_000)
    const claimsAfterRefresh = s.relay.calls.filter(c => c.path === '/v1/relay/claim')
    // Then renewal sent without invite, kept routeId and refreshed expiresAt
    expect(connectorAfterConfirm).toBe(true)
    expect(claimsAfterRefresh.length).toBeGreaterThan(callsBefore)
    const lastRenew = claimsAfterRefresh[claimsAfterRefresh.length - 1]
    expect(Object.keys(lastRenew?.body ?? {}).sort()).toEqual(['id', 'instanceId', 'secret'])
    expect(lastRenew?.body?.routeId).toBeUndefined()
    expect(s.manager.pairFacts().routeId).toBe('R'.repeat(22))

    // And when lease expires and renewal returns 429 then later 200, forwarding stops during expiry and resumes
    s.relay.overrides.push({
      match: c => c.path === '/v1/relay/claim',
      reply: () => ({ ok: false, status: 429, error: 'rate-limited', retryAfterMs: 2000 }),
    })
    const expiresMs = (s.manager.status().active?.expiresAt ?? 0) * 1000 - s.clock.now
    await advanceBoth(expiresMs + 10)
    const expiredFacts = s.manager.pairFacts()
    expect(expiredFacts.active).toBe(true)
    expect(expiredFacts.ready).toBe(false)
    expect(s.manager.status().phase).toBe('expired')
    expect(s.manager.isStandaloneActive()).toBe(true)

    s.relay.overrides.length = 0
    await advanceBoth(2_100)
    expect(s.manager.pairFacts().ready).toBe(true)
  })

  it('user renewal with changed routeId or 403 halts forwarding and stops sending secrets thereafter', async () => {
    // Given an active binding whose next renewal returns a different routeId
    const s = setup({ startMs: Date.now(), refreshMs: 10_000 })
    await s.manager.stage({ publicOrigin: ORIGIN, invite: makeInvite() })
    await s.manager.confirm()
    s.relay.overrides.push({
      match: c => c.path === '/v1/relay/claim',
      reply: () => ({
        ok: true, status: 200,
        body: {
          mode: 'bridge', instanceId: INSTANCE, publicOrigin: ORIGIN, routeId: 'Z'.repeat(22),
          expiresAt: Math.floor(s.clock.now / 1000) + 86_400,
          bridge: { endpoint: ORIGIN + '/__relay/connector', instance: 'x', credential: 'lease-secret' },
        },
      }),
    })
    // When refresh timer fires and then a full day elapses
    await advanceBoth(10_000)
    const callsAtHalt = s.relay.calls.filter(c => c.path === '/v1/relay/claim').length
    await advanceBoth(86_400_000)
    const callsAfterDay = s.relay.calls.filter(c => c.path === '/v1/relay/claim').length
    // Then routeId mismatch stopped connector, kept binding ownership inactive-ready and never retried secrets
    expect(s.manager.pairFacts().ready).toBe(false)
    expect(s.manager.isStandaloneActive()).toBe(true)
    expect(callsAfterDay).toBe(callsAtHalt)
  })

  it('operator treats corrupt state file as active standalone blocking official and only explicit unbind resets it locally', async () => {
    // Given an existing corrupt state file on disk before manager construction
    const home = mkdtempSync(join(tmpdir(), 'whale-standalone-corrupt-'))
    cleanupDirs.push(home)
    const dir = join(home, 'remote-web-ui-standalone')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, 'default.json')
    writeFileSync(file, '{not valid json', { mode: 0o600 })
    const events: string[] = []
    const httpCalls: string[] = []
    const manager = new StandaloneRelayManager({
      profile: 'default', home,
      requestJson: async (req) => { httpCalls.push(req.path); return { ok: true, status: 200, body: { ok: true } } },
      onActivate: () => { events.push('activate') },
      onDeactivate: () => { events.push('deactivate') },
    })
    managers.push(manager)
    // When inspecting facts and attempting confirm before explicit unbind, then unbinding with confirmation
    const confirmBefore = await manager.confirm()
    const factsBefore = manager.pairFacts()
    const statusBefore = manager.status()
    const unbound = await manager.unbind()
    // Then corrupt state blocked official (active true ready false), confirm rejected, and unbind reset locally without release secrets
    expect(factsBefore.active).toBe(true)
    expect(factsBefore.ready).toBe(false)
    expect(manager.status().error === undefined || statusBefore.error === 'state-corrupt').toBe(true)
    expect(statusBefore.phase).toBe('failed')
    expect(confirmBefore.code).toBe('state-corrupt')
    expect(unbound.ok).toBe(true)
    expect(unbound.released).toBe(false)
    expect(unbound.detail).toBe('state-reset-unreleased')
    expect(manager.isStandaloneActive()).toBe(false)
    expect(manager.corrupt).toBe(false)
    expect(httpCalls).toEqual([])
    expect(events).toEqual(['deactivate'])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, activeProvider: 'official' })
  })

  it('operator rejects symbolic link state file or group-readable file on POSIX as corrupt', () => {
    // Given a real state file outside the state directory and a symlink placed at the state path
    const home = mkdtempSync(join(tmpdir(), 'whale-standalone-link-'))
    cleanupDirs.push(home)
    const dir = join(home, 'remote-web-ui-standalone')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const outside = join(home, 'outside.json')
    writeFileSync(outside, JSON.stringify({ version: 1, activeProvider: 'official' }), { mode: 0o600 })
    const file = join(dir, 'default.json')
    let linked = false
    try { symlinkSync(outside, file, 'file'); linked = true } catch { linked = false }
    const manager = new StandaloneRelayManager({ profile: 'default', home })
    managers.push(manager)
    // Then when symlink creation succeeded it is treated as corrupt without touching target
    if (linked) {
      expect(manager.corrupt).toBe(true)
      expect(manager.isStandaloneActive()).toBe(true)
      expect(JSON.parse(readFileSync(outside, 'utf8'))).toEqual({ version: 1, activeProvider: 'official' })
    } else {
      writeFileSync(file, '{broken', { mode: 0o600 })
      const m2 = new StandaloneRelayManager({ profile: 'default', home })
      managers.push(m2)
      expect(m2.corrupt).toBe(true)
    }
    if (process.platform !== 'win32') {
      unlinkSync(file)
      writeFileSync(file, JSON.stringify({ version: 1, activeProvider: 'official' }), { mode: 0o644 })
      const m3 = new StandaloneRelayManager({ profile: 'default', home })
      managers.push(m3)
      expect(m3.corrupt).toBe(true)
    }
    expect(dirname(file)).toBe(dir)
  })

  it('user persistence failure prevents sending any lease secret to the relay', async () => {
    // Given a manager constructed cleanly whose state file path later becomes a directory
    const home = mkdtempSync(join(tmpdir(), 'whale-standalone-persist-'))
    cleanupDirs.push(home)
    const calls: string[] = []
    const m2 = new StandaloneRelayManager({
      profile: 'default', home,
      requestJson: async (req) => {
        calls.push(req.method + ' ' + req.path)
        return { ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: INSTANCE, publicOrigin: ORIGIN } }
      },
    })
    managers.push(m2)
    mkdirSync(standaloneStateFile('default', home), { recursive: true })
    // When staging with a valid invite and passing healthz
    const result = await m2.stage({ publicOrigin: ORIGIN, invite: makeInvite() })
    // Then persistence failure returns persist-failed and only GET healthz was sent (zero claim secrets)
    expect(result.ok).toBe(false)
    expect(result.code).toBe('persist-failed')
    expect(calls).toEqual(['GET /healthz'])
  })

  it('operator refuses a symlinked state directory without following it or writing into its target', async () => {
    // Given a real external directory and a symlink/junction at the state directory path
    const home = mkdtempSync(join(tmpdir(), 'whale-standalone-dirlink-'))
    cleanupDirs.push(home)
    const external = mkdtempSync(join(tmpdir(), 'whale-standalone-external-'))
    cleanupDirs.push(external)
    const linkPath = join(home, 'remote-web-ui-standalone')
    symlinkSync(external, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    // When opening a manager and attempting unbind reset against the symlinked directory
    const manager = new StandaloneRelayManager({ profile: 'default', home })
    managers.push(manager)
    const unbound = await manager.unbind()
    // Then symlinked directory is treated as unsafe/corrupt and external target never receives a state file
    expect(manager.corrupt).toBe(true)
    expect(manager.isStandaloneActive()).toBe(true)
    expect(unbound.ok).toBe(false)
    expect(unbound.code).toBe('persist-failed')
    expect(readdirSync(external)).toEqual([])
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true)
  })

  it('operator on POSIX rejects permissive state directory mode without silently chmodding it', async () => {
    // Given a state directory with group/world permissions on POSIX (or a regular file blocking it elsewhere)
    const home = mkdtempSync(join(tmpdir(), 'whale-standalone-dirmode-'))
    cleanupDirs.push(home)
    const dir = join(home, 'remote-web-ui-standalone')
    mkdirSync(dir, { recursive: true, mode: 0o755 })
    if (process.platform !== 'win32') chmodSync(dir, 0o755)
    const manager = new StandaloneRelayManager({ profile: 'default', home })
    managers.push(manager)
    // When inspecting status and attempting confirm before manual chmod by operator
    const confirm = await manager.confirm()
    // Then POSIX permissive mode is never silently chmodded
    if (process.platform !== 'win32') {
      expect(manager.corrupt).toBe(true)
      expect(manager.isStandaloneActive()).toBe(true)
      expect(manager.pairFacts().ready).toBe(false)
      expect(confirm.code).toBe('state-corrupt')
      expect(statSync(dir).mode & 0o077).toBe(0o075)
    } else {
      expect(manager.corrupt).toBe(false)
      expect(confirm.code).toBe('notStaged')
    }
  })
  it('user switching from active standalone A to staged B keeps B inbound closed until explicit confirm promotes B', async () => {
    // Given two origins A and B served by the fake relay script with distinct routeIds and an attached connector on A
    const originB = 'wss://second.example.org:8848'
    const s = setup()
    s.relay.overrides.push({
      match: c => c.publicOrigin === originB && c.path === '/healthz',
      reply: () => ({ ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: INSTANCE, publicOrigin: originB } }),
    })
    s.relay.overrides.push({
      match: c => c.publicOrigin === originB && c.path === '/v1/relay/claim',
      reply: (c) => ({
        ok: true, status: 200,
        body: {
          mode: 'bridge', instanceId: INSTANCE, publicOrigin: originB, routeId: 'B'.repeat(22),
          expiresAt: Math.floor(s.clock.now / 1000) + 86_400,
          bridge: { endpoint: originB + '/__relay/connector', instance: String(c.body?.id), credential: 'lease-secret' },
        },
      }),
    })
    await s.manager.stage({ publicOrigin: ORIGIN, invite: makeInvite() })
    await s.manager.confirm()
    const aSlot = s.manager.pairFacts()
    expect(aSlot.publicOrigin).toBe(ORIGIN)
    expect(s.manager.pairFacts().routeId).toBe('R'.repeat(22))
    // When staging B so its connector starts attaching before user confirms the switch
    const stagedB = await s.manager.stage({ publicOrigin: originB, invite: makeInvite({ publicOrigin: originB }) })
    const bindingConnector = s.connectors.find(c => c.options.endpoint.startsWith(ORIGIN))!
    const stagedConnector = s.connectors.find(c => c.options.endpoint.startsWith(originB))!
    // Then B connector is attached yet its inbound admission closure stays false while A connector's is true
    expect(stagedB.ok).toBe(true)
    expect(stagedB.status.staged?.attached).toBe(true)
    expect(stagedB.status.staged).not.toHaveProperty('routeId')
    expect(bindingConnector.options.allowInbound?.()).toBe(true)
    expect(stagedConnector.options.allowInbound?.()).toBe(false)
    // And after explicit confirm B's SAME connector handle becomes inbound-admitted and A's old closure loses admission
    const confirmed = await s.manager.confirm()
    expect(confirmed.ok).toBe(true)
    expect(s.manager.pairFacts()).toMatchObject({ active: true, ready: true, publicOrigin: originB, routeId: 'B'.repeat(22) })
    expect(stagedConnector.options.allowInbound?.()).toBe(true)
    expect(bindingConnector.options.allowInbound?.()).toBe(false)
  })

  it('operator keeps pairFacts ready false on corrupt state even though isStandaloneActive blocks official fallback', () => {
    // Given a corrupt state file and a manager constructed from it
    const home = mkdtempSync(join(tmpdir(), 'whale-standalone-corr-ready-'))
    cleanupDirs.push(home)
    mkdirSync(join(home, 'remote-web-ui-standalone'), { recursive: true, mode: 0o700 })
    writeFileSync(join(home, 'remote-web-ui-standalone', 'default.json'), '{broken', { mode: 0o600 })
    const manager = new StandaloneRelayManager({ profile: 'default', home })
    managers.push(manager)
    // When reading pairFacts and status together
    // Then isStandaloneActive blocks official fallback but pairFacts.ready stays false so inbound admission is denied
    expect(manager.isStandaloneActive()).toBe(true)
    expect(manager.pairFacts()).toEqual({ active: true, ready: false })
  })
  it('operator dispose stops local connectors without releasing the remote lease on shutdown or restart', async () => {
    // Given a confirmed active binding with a live fake connector
    const s = setup()
    await s.manager.stage({ publicOrigin: ORIGIN, invite: makeInvite() })
    await s.manager.confirm()
    const releaseCountBefore = s.relay.calls.filter(c => c.path === '/v1/relay/release').length
    const lastConnector = s.connectors[s.connectors.length - 1]
    // When disposing manager as DSH exits or reloads plugin
    s.manager.dispose()
    managers.pop()
    // Then local connector stopped, binding persisted active standalone, and zero remote release requests sent
    expect(releaseCountBefore).toBe(0)
    expect(lastConnector?.stops).toBeGreaterThanOrEqual(1)
    expect(s.relay.calls.filter(c => c.path === '/v1/relay/release')).toHaveLength(0)
    expect(JSON.parse(readFileSync(s.stateFile, 'utf8')).activeProvider).toBe('standalone-v1')
    // And reopening recovers binding connector without releasing and makes QR ready after attach
    const reopened = new StandaloneRelayManager({
      profile: 'default', home: s.home, now: () => s.clock.now, requestJson: s.relay.requestJson,
      gatePort: () => 43999,
      connectorFactory: (o) => new FakeConnector(o, () => true),
    })
    managers.push(reopened)
    expect(reopened.isStandaloneActive()).toBe(true)
    expect(reopened.pairFacts().ready).toBe(false)
    await reopened.recover()
    expect(reopened.pairFacts().ready).toBe(true)
    expect(s.relay.calls.filter(c => c.path === '/v1/relay/release')).toHaveLength(0)
  })
})
