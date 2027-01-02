import { mkdtempSync, readdirSync, readFileSync, lstatSync, mkdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  StandaloneRelayManager, standaloneStateFile,
  type StandaloneConnectorHandle, type StandaloneRelayManagerOptions,
} from '../src/host/standalone-relay.ts'
import type { StandaloneJsonResponse } from '../src/host/standalone-tls.ts'
import type { RelayBridgeConnectorOptions, RelayBridgeState } from '../src/host/relay-bridge-connector.ts'

const ORIGIN_A = 'wss://a.example.org:8848'
const ORIGIN_B = 'wss://b.example.org:8848'
const INST_A = '0123456789abcdef0123456789abcdef'
const INST_B = 'fedcba9876543210fedcba9876543210'
const SECRET_A = 'S'.repeat(43)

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

class AutoHandle implements StandaloneConnectorHandle {
  state: RelayBridgeState = { state: 'idle' }
  constructor(private readonly co: RelayBridgeConnectorOptions) {}
  start(): void { this.emit({ state: 'connected', instance: this.co.id }) }
  stop(): void { this.state = { state: 'idle' } }
  emit(s: RelayBridgeState): void { this.state = s; this.co.onState?.(s) }
}

interface ClaimRecord { origin: string; body: Record<string, unknown> }

function makeRig(initialState?: Record<string, unknown>) {
  const home = mkdtempSync(join(tmpdir(), 'whale-pending-rec-'))
  const stateFile = standaloneStateFile('default', home)
  if (initialState !== undefined) {
    mkdirSync(join(home, 'remote-web-ui-standalone'), { recursive: true, mode: 0o700 })
    writeFileSync(stateFile, JSON.stringify(initialState), { mode: 0o600 })
  }
  const clock = { now: Date.now() }
  const claimCalls: ClaimRecord[] = []
  const releaseCalls: Array<Record<string, unknown>> = []
  const connectors: AutoHandle[] = []
  const instances: Record<string, string> = { [ORIGIN_A]: INST_A, [ORIGIN_B]: INST_B }
  let claimOverride: ((body: Record<string, unknown>, origin: string) => StandaloneJsonResponse | undefined) | undefined
  let healthOverride: ((origin: string) => StandaloneJsonResponse | undefined) | undefined
  let releaseOverride: ((body: Record<string, unknown>, origin: string) => StandaloneJsonResponse | undefined) | undefined

  const requestJson: NonNullable<StandaloneRelayManagerOptions['requestJson']> = async (req) => {
    const body = req.body === undefined ? {} : JSON.parse(req.body) as Record<string, unknown>
    if (req.path === '/healthz') {
      const custom = healthOverride?.(req.publicOrigin)
      if (custom !== undefined) return custom
      return { ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: instances[req.publicOrigin] ?? INST_A, publicOrigin: req.publicOrigin } }
    }
    if (req.path === '/v1/relay/claim') {
      claimCalls.push({ origin: req.publicOrigin, body })
      const custom = claimOverride?.(body, req.publicOrigin)
      if (custom !== undefined) return custom
      const inst = instances[req.publicOrigin] ?? INST_A
      const routeId = req.publicOrigin === ORIGIN_B ? 'B'.repeat(22) : 'A'.repeat(22)
      return {
        ok: true, status: 200,
        body: {
          mode: 'bridge', instanceId: inst, publicOrigin: req.publicOrigin, routeId,
          expiresAt: Math.floor(clock.now / 1000) + 3600,
          bridge: { endpoint: req.publicOrigin + '/__relay/connector', instance: String(body.id), credential: 'lease-secret' },
        },
      }
    }
    if (req.path === '/v1/relay/release') {
      releaseCalls.push({ origin: req.publicOrigin, ...body })
      const custom = releaseOverride?.(body, req.publicOrigin)
      if (custom !== undefined) return custom
      return { ok: true, status: 200, body: { ok: true } }
    }
    return { ok: false, status: 404, error: 'unknown-route' }
  }

  const buildManager = (overrides: Partial<StandaloneRelayManagerOptions> = {}): StandaloneRelayManager => {
    const m = new StandaloneRelayManager({
      profile: 'default', home, now: () => clock.now, requestJson,
      gatePort: () => 43999, attachTimeoutMs: 200,
      connectorFactory: (co) => { const h = new AutoHandle(co); connectors.push(h); return h },
      ...overrides,
    })
    managers.push(m)
    return m
  }
  const manager = buildManager()
  const cleanupHome = () => removeLeafTree(home)
  cleanups.push(cleanupHome)
  const readState = () => JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, { id: string; secret: string } | string | undefined>
  return {
    home, stateFile, manager, buildManager, claimCalls, releaseCalls, connectors, clock, readState,
    setClaimOverride(fn: typeof claimOverride) { claimOverride = fn },
    setHealthOverride(fn: typeof healthOverride) { healthOverride = fn },
    setReleaseOverride(fn: typeof releaseOverride) { releaseOverride = fn },
  }
}

const managers: StandaloneRelayManager[] = []
const cleanups: Array<() => void> = []
afterEach(() => {
  while (managers.length > 0) managers.pop()!.dispose()
  while (cleanups.length > 0) { try { cleanups.pop()!() } catch {} }
})

function validLease(origin: string, id: string, routeId: string, secret = SECRET_A): Record<string, unknown> {
  return {
    id, secret, instanceId: origin === ORIGIN_B ? INST_B : INST_A, publicOrigin: origin,
    routeId, expiresAt: Math.floor(Date.now() / 1000) + 3600,
  }
}

function inviteStr(origin: string, inst: string, secretChar = 'I', expiresInSec = 600): string {
  return JSON.stringify({ relay: 'standalone-v1', publicOrigin: origin, instanceId: inst, invite: secretChar.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + expiresInSec })
}

describe('ambiguous and throttled claim identity preservation', () => {
  it('user first 503 then renewal 503 keeps pending id and secret and reuses same identity without re-sending invite', async () => {
    // Given claim with invite returns 503 and no-invite query also returns 503
    const rig = makeRig()
    rig.setClaimOverride(() => ({ ok: false, status: 503, error: 'server-error' }))
    // When staging fails twice with 503
    const r1 = await rig.manager.stage({ publicOrigin: ORIGIN_A, invite: inviteStr(ORIGIN_A, INST_A, 'I') })
    const afterFirst = rig.readState().pending as { id: string; secret: string }
    // Then pending was kept on disk with exact claimed id/secret and only two requests made (invite then no invite)
    expect(r1.ok).toBe(false)
    expect(r1.code).toBe('claim')
    expect(afterFirst !== undefined).toBe(true)
    expect(rig.claimCalls).toHaveLength(2)
    expect(rig.claimCalls[0]?.body.invite).toBe('I'.repeat(43))
    expect(rig.claimCalls[1]?.body.invite).toBeUndefined()
    expect(afterFirst.id).toBe(rig.claimCalls[0]?.body.id)
    expect(afterFirst.secret).toBe(rig.claimCalls[0]?.body.secret)
    expect(r1.status.pending?.publicOrigin).toBe(ORIGIN_A)

    // When user stages again with a fresh invite while still 503, reused pending only queries without invite
    const r2 = await rig.manager.stage({ publicOrigin: ORIGIN_A, invite: inviteStr(ORIGIN_A, INST_A, 'J') })
    // Then exactly one additional invite-free request used the SAME id and secret and invite was never sent
    expect(r2.ok).toBe(false)
    expect(rig.claimCalls).toHaveLength(3)
    expect(rig.claimCalls[2]?.body.invite).toBeUndefined()
    expect(rig.claimCalls[2]?.body.id).toBe(afterFirst.id)
    expect(rig.claimCalls[2]?.body.secret).toBe(afterFirst.secret)
    expect((rig.readState().pending as { id: string }).id).toBe(afterFirst.id)

    // When server recovers and next stage runs, recovery reconciles same lease without consuming fresh invite
    rig.setClaimOverride(() => undefined)
    const r3 = await rig.manager.stage({ publicOrigin: ORIGIN_A, invite: inviteStr(ORIGIN_A, INST_A, 'K') })
    const finalDisk = rig.readState()
    const stagedStored = finalDisk.staged as { id: string; secret: string }
    // Then recovered staged lease has the exact original id/secret and pending is cleared after success
    expect(r3.ok).toBe(true)
    expect(stagedStored.id).toBe(afterFirst.id)
    expect(stagedStored.secret).toBe(afterFirst.secret)
    expect(finalDisk.pending).toBeUndefined()
    expect(rig.claimCalls[rig.claimCalls.length - 1]?.body.invite).toBeUndefined()
  })

  it('user first 503 followed by status 0 on no-invite check retains persisted identity across restart', async () => {
    // Given first invite claim answers 503 and follow-up query fails at network layer with status 0
    const rig = makeRig()
    rig.setClaimOverride((_body, _origin) => (_body.invite !== undefined
      ? { ok: false, status: 503, error: 'server-error' }
      : { ok: false, status: 0, error: 'network-error' }))
    // When staging fails ambiguously
    const r = await rig.manager.stage({ publicOrigin: ORIGIN_A, invite: inviteStr(ORIGIN_A, INST_A, 'I') })
    const disk = rig.readState().pending as { id: string; secret: string }
    // Then status 0 outcome still kept pending and sent no second invite
    expect(r.ok).toBe(false)
    expect(rig.claimCalls).toHaveLength(2)
    expect(rig.claimCalls[1]?.body.invite).toBeUndefined()
    expect(disk.id).toBe(rig.claimCalls[0]?.body.id)
    expect(disk.secret).toBe(rig.claimCalls[0]?.body.secret)
    // And reopening a manager on the same disk sees non-corrupt pending with identical identity
    const reopened = rig.buildManager()
    expect(reopened.corrupt).toBe(false)
    expect(reopened.status().pending).toEqual({ publicOrigin: ORIGIN_A, instanceId: INST_A })
  })

  it('user reused pending renewal on status 0 503 or 429 never falls back to sending invite', async () => {
    // Given seeded pending records and three transient/throttled statuses tested in isolated homes
    const statuses = [0, 503, 429]
    const results: Array<{ status: number; callCount: number; inviteSent: boolean; keptSameId: boolean; keptSameSecret: boolean }> = []
    // When staging against each transient renewal failure on a reused pending
    for (const st of statuses) {
      const seed = { id: 'abcd1234abcd1234', secret: 'Q'.repeat(43), instanceId: INST_A, publicOrigin: ORIGIN_A }
      const rig = makeRig({ version: 1, activeProvider: 'official', pending: seed })
      rig.setClaimOverride(() => ({ ok: false, status: st, error: st === 0 ? 'network-error' : st === 429 ? 'rate-limited' : 'server-error' }))
      const res = await rig.manager.stage({ publicOrigin: ORIGIN_A, invite: inviteStr(ORIGIN_A, INST_A, 'Z') })
      const diskPending = rig.readState().pending as { id: string; secret: string } | undefined
      results.push({
        status: st,
        callCount: rig.claimCalls.length,
        inviteSent: rig.claimCalls.some(c => c.body.invite !== undefined),
        keptSameId: res.ok === false && diskPending?.id === seed.id,
        keptSameSecret: res.ok === false && diskPending?.secret === seed.secret,
      })
    }
    // Then none of 0, 503 or 429 sent an invite and all preserved the exact seeded id and secret on disk
    expect(results).toEqual([
      { status: 0, callCount: 1, inviteSent: false, keptSameId: true, keptSameSecret: true },
      { status: 503, callCount: 1, inviteSent: false, keptSameId: true, keptSameSecret: true },
      { status: 429, callCount: 1, inviteSent: false, keptSameId: true, keptSameSecret: true },
    ])
  })

  it('user reused pending sends invite only on explicit 404 unknown-id with unexpired invite using same identity', async () => {
    // Given non-unknown-id 404 and throttled 429 must not fall back to invite
    const seed = { id: 'abcd1234abcd1234', secret: 'Q'.repeat(43), instanceId: INST_A, publicOrigin: ORIGIN_A }
    const rOther404 = makeRig({ version: 1, activeProvider: 'official', pending: seed })
    rOther404.setClaimOverride(() => ({ ok: false, status: 404, error: 'route-required' }))
    const res404Other = await rOther404.manager.stage({ publicOrigin: ORIGIN_A, invite: inviteStr(ORIGIN_A, INST_A, 'Z') })
    // When server answers 404 route-required or 429, no invite is sent and 404 deterministic refusal clears pending
    expect(rOther404.claimCalls).toHaveLength(1)
    expect(rOther404.claimCalls[0]?.body.invite).toBeUndefined()
    expect(res404Other.ok).toBe(false)

    // And explicit 404 unknown-id with valid invite does retry once with invite and the SAME id and secret
    const rMissing = makeRig({ version: 1, activeProvider: 'official', pending: seed })
    rMissing.setClaimOverride((body) => body.invite === undefined
      ? { ok: false, status: 404, error: 'unknown-id' }
      : undefined)
    const resMissing = await rMissing.manager.stage({ publicOrigin: ORIGIN_A, invite: inviteStr(ORIGIN_A, INST_A, 'Z') })
    // Then second call carried the invite and reused exact stored identity
    expect(resMissing.ok).toBe(true)
    expect(rMissing.claimCalls).toHaveLength(2)
    expect(rMissing.claimCalls[0]?.body.invite).toBeUndefined()
    expect(rMissing.claimCalls[1]?.body.invite).toBe('Z'.repeat(43))
    expect(rMissing.claimCalls[1]?.body.id).toBe(seed.id)
    expect(rMissing.claimCalls[1]?.body.secret).toBe(seed.secret)
    expect((rMissing.readState().staged as { id: string }).id).toBe(seed.id)
  })

  it('user 429 on initial invite claim is treated as ambiguous keeping identity while deterministic 403 clears it without release', async () => {
    // Given invite claim returns 429 and no-invite query also returns 429
    const rig = makeRig()
    rig.setClaimOverride(() => ({ ok: false, status: 429, error: 'rate-limited', retryAfterMs: 5000 }))
    const r429 = await rig.manager.stage({ publicOrigin: ORIGIN_A, invite: inviteStr(ORIGIN_A, INST_A, 'I') })
    const savedPending = rig.readState().pending as { id: string; secret: string }
    // Then 429 kept pending and made only one invite attempt
    expect(r429.ok).toBe(false)
    expect(rig.claimCalls).toHaveLength(2)
    expect(rig.claimCalls.filter(c => c.body.invite !== undefined)).toHaveLength(1)
    expect(savedPending.id).toBe(rig.claimCalls[0]?.body.id)

    // When next stage on that reused pending receives deterministic 403 auth-failed on no-invite renewal
    rig.setClaimOverride(() => ({ ok: false, status: 403, error: 'auth-failed' }))
    const r403 = await rig.manager.stage({ publicOrigin: ORIGIN_A, invite: inviteStr(ORIGIN_A, INST_A, 'J') })
    // Then deterministic 403 clears pending, sends no invite and never calls remote release
    expect(r403.ok).toBe(false)
    expect(r403.code).toBe('claim')
    expect(rig.claimCalls[rig.claimCalls.length - 1]?.body.invite).toBeUndefined()
    expect(rig.readState().pending).toBeUndefined()
    expect(rig.releaseCalls).toHaveLength(0)
  })

  it('operator recoverPending survives healthz 503 and claim 429 across restarts then recovers same identity on recovery', async () => {
    // Given a persisted pending identity on disk
    const seed = { id: 'abcd1234abcd1234', secret: 'R'.repeat(43), instanceId: INST_A, publicOrigin: ORIGIN_A }
    const rig = makeRig({ version: 1, activeProvider: 'official', pending: seed })
    rig.manager.dispose()
    // When restarting while healthz returns 503 unavailable, recover() runs
    rig.setHealthOverride(() => ({ ok: false, status: 503, error: 'server-error' }))
    const m1 = rig.buildManager()
    await m1.recover()
    // Then no claim secret sent and pending retained
    expect(m1.status().pending?.publicOrigin).toBe(ORIGIN_A)
    expect(rig.claimCalls).toHaveLength(0)
    m1.dispose()

    // Restart 2: healthz ok but no-invite claim throttled with 429
    rig.setHealthOverride(() => undefined)
    rig.setClaimOverride(() => ({ ok: false, status: 429, error: 'rate-limited', retryAfterMs: 1000 }))
    const m2 = rig.buildManager()
    await m2.recover()
    const midDisk = rig.readState()
    // Then pending kept with exact seed id and secret and zero invites sent
    expect(rig.claimCalls).toHaveLength(1)
    expect(rig.claimCalls[0]?.body.invite).toBeUndefined()
    expect((midDisk.pending as { id: string }).id).toBe(seed.id)
    expect((midDisk.pending as { secret: string }).secret).toBe(seed.secret)
    m2.dispose()

    // Restart 3: server recovered, healthz and no-invite claim both succeed
    rig.setClaimOverride(() => undefined)
    const m3 = rig.buildManager()
    await m3.recover()
    const finalDisk = rig.readState()
    const staged = finalDisk.staged as { id: string; secret: string }
    // Then pending recovered to staged with exact seed identity and activeProvider still official until user confirms
    expect((finalDisk.staged !== undefined)).toBe(true)
    expect(staged.id).toBe(seed.id)
    expect(staged.secret).toBe(seed.secret)
    expect(finalDisk.pending).toBeUndefined()
    expect(finalDisk.activeProvider).toBe('official')
    expect(rig.claimCalls[rig.claimCalls.length - 1]?.body.invite).toBeUndefined()
    expect(m3.isStandaloneActive()).toBe(false)
    const reopened = rig.buildManager()
    expect(reopened.corrupt).toBe(false)
  })
})

describe('recover leftover release preserves staged or pending B', () => {
  it('user leftover A release success during recover removes only binding A and recovers pending B into staged', async () => {
    // Given persisted official state carrying leftover A binding and pending B on origin B
    const leaseA = validLease(ORIGIN_A, 'aaaaaaaaaaaa1111', 'A'.repeat(22))
    const pendingB = { id: 'bbbbbbbbbbbb2222', secret: 'P'.repeat(43), instanceId: INST_B, publicOrigin: ORIGIN_B }
    const rig = makeRig({ version: 1, activeProvider: 'official', binding: leaseA, pending: pendingB })
    rig.manager.dispose()
    // When a fresh manager runs recover() and remote release of A succeeds
    const m = rig.buildManager()
    await m.recover()
    const disk = rig.readState()
    const staged = disk.staged as { id: string; secret: string }
    // Then A binding was released and removed while B pending survived the write and became attached staged B
    expect(rig.releaseCalls.some(r => r.id === leaseA.id)).toBe(true)
    expect(disk.binding).toBeUndefined()
    expect(disk.activeProvider).toBe('official')
    expect(staged !== undefined).toBe(true)
    expect(staged.id).toBe(pendingB.id)
    expect(staged.secret).toBe(pendingB.secret)
    expect(disk.pending).toBeUndefined()
    expect(m.status().staged?.attached).toBe(true)
    expect(m.isStandaloneActive()).toBe(false)
    expect(rig.buildManager().corrupt).toBe(false)
  })

  it('user leftover A release success during recover removes only binding A and keeps staged B attached', async () => {
    // Given persisted official state with leftover A binding and already staged B
    const leaseA = validLease(ORIGIN_A, 'aaaaaaaaaaaa1111', 'A'.repeat(22))
    const stagedB = validLease(ORIGIN_B, 'bbbbbbbbbbbb2222', 'B'.repeat(22), 'T'.repeat(43))
    const rig = makeRig({ version: 1, activeProvider: 'official', binding: leaseA, staged: stagedB })
    rig.manager.dispose()
    // When recover() releases leftover A successfully
    const m = rig.buildManager()
    await m.recover()
    const disk = rig.readState()
    const staged = disk.staged as { id: string; secret: string }
    // Then only binding A disappeared from disk; staged B kept its exact identity and is attached
    expect(disk.binding).toBeUndefined()
    expect(staged.id).toBe(stagedB.id)
    expect(staged.secret).toBe(stagedB.secret)
    expect(disk.activeProvider).toBe('official')
    expect(m.status().staged?.attached).toBe(true)
    expect(rig.buildManager().corrupt).toBe(false)
  })

  it('user leftover A release failure during recover retains binding A and still recovers pending B without schema conflict', async () => {
    // Given persisted leftover A and pending B where remote release of A fails with 503
    const leaseA = validLease(ORIGIN_A, 'aaaaaaaaaaaa1111', 'A'.repeat(22))
    const pendingB = { id: 'bbbbbbbbbbbb2222', secret: 'P'.repeat(43), instanceId: INST_B, publicOrigin: ORIGIN_B }
    const rig = makeRig({ version: 1, activeProvider: 'official', binding: leaseA, pending: pendingB })
    rig.manager.dispose()
    rig.setReleaseOverride((body) => body.id === leaseA.id ? { ok: false, status: 503, error: 'server-error' } : undefined)
    // When recover() runs
    const m = rig.buildManager()
    await m.recover()
    const disk = rig.readState()
    const keepBinding = disk.binding as { id: string }
    const staged = disk.staged as { id: string }
    // Then leftover A binding retained for later release and B staged recovered side by side in a valid file
    expect(keepBinding.id).toBe(leaseA.id)
    expect(staged.id).toBe(pendingB.id)
    expect(disk.pending).toBeUndefined()
    expect(disk.activeProvider).toBe('official')
    expect(rig.buildManager().corrupt).toBe(false)
  })
})
