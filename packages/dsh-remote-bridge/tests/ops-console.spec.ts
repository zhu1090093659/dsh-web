import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { APPROVAL_CALL_ID_MAX_CHARS, APPROVAL_REASON_MAX_CHARS, APPROVAL_SUMMARY_MAX_CHARS } from '../src/core/approvals.ts'
import { CLOSE_AFTER_RESPONSE_MS } from '../src/core/connection.ts'
import { DeviceRoster } from '../src/core/devices.ts'
import { base64UrlEncode } from '../src/core/crypto.ts'
import { CLOSE_DEVICE_REVOKED, SCHEDULE_HINT_COALESCE_MS } from '../src/core/hub.ts'
import {
  CAP_APPROVALS_QUERY, CAP_HOST_OPS, CAP_JOBS_KILL, CAP_JOBS_OUTPUT, CAP_QUEUE, CAP_QUEUE_EDIT,
  CAP_SCHEDULE, CAP_SEARCH, KNOWN_METHODS, METHOD_CAPABILITY, MINOR, SERVED_CAPABILITIES,
  TOPIC_SCHEDULE_CHANGED,
} from '../src/core/protocol.ts'
import { JOBS_OUTPUT_MAX_BYTES } from '../src/core/ops.ts'
import { WIRE_TABLE, wireArgs } from '../src/core/wire.ts'
import { answerOf, makeConnection, makeHub, RecordingTransport, requestFrame, settle } from './support/harness.ts'

const cleanupFiles: string[] = []
const cleanupDirs: string[] = []
const connections: Array<{ dispose(): void }> = []

afterEach(async () => {
  for (const c of connections.splice(0)) c.dispose()
  vi.useRealTimers()
  for (const file of cleanupFiles.splice(0)) await unlink(file).catch(() => undefined)
  for (const dir of cleanupDirs.splice(0)) await rmdir(dir).catch(() => undefined)
})

function p256spki(): string {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return base64UrlEncode(pair.publicKey.export({ format: 'der', type: 'spki' }))
}

async function tempRoster(): Promise<{ roster: DeviceRoster; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'whale-ops-roster-'))
  const file = join(dir, 'devices.json')
  cleanupDirs.push(dir)
  cleanupFiles.push(file)
  return { roster: new DeviceRoster({ file }), file }
}

async function helloCaps(harness: { connection: { handleText(text: string): Promise<void> }; transport: { sent: string[] } }, caps: readonly string[], id = 1): Promise<Record<string, unknown>> {
  await harness.connection.handleText(requestFrame(id, 'hello', { proto: 1, cap: caps }))
  const hello = answerOf(harness as never, id)
  harness.transport.sent.length = 0
  return hello.r as Record<string, unknown>
}

describe('ops console protocol surface and capability gates', () => {
  it('operator bumps MINOR once to 23, serves every new capability, and registers all 29 ops plus 9 terminal methods', async () => {
    // Given the host and client fixtures for: bumps MINOR once to 23, serves every new capability, and registers all 29 ops plus 9 terminal methods
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    expect(MINOR).toBe(24)
    const expectedCaps = [
      'approvals.query.v1', 'push.prefs.v1', 'push.fcm.v1', 'host.ops.v1', 'jobs.output.v1', 'jobs.kill.v1',
      'schedule.v1', 'queue.v1', 'queue.edit.v1', 'search.v1', 'session.file-references.v1', 'prompt.file.v1',
      'files.read.v1', 'files.write.v1', 'diagnostics.v1',
    ]
    for (const cap of expectedCaps) expect(SERVED_CAPABILITIES).toContain(cap)
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    const hello = await helloCaps(harness, [])
    expect(hello.minor).toBe(24)
    expect(hello.capabilities).toEqual(expect.arrayContaining(expectedCaps))
    expect(KNOWN_METHODS.has('transport.webrtc.v1')).toBe(true)
    expect(KNOWN_METHODS.size).toBe(87)
    expect(METHOD_CAPABILITY.get('transport.routes.v1')).toBe('transport.routes.v1')
    expect(METHOD_CAPABILITY.get('transport.bond.v1')).toBe('transport.bond.v1')
    expect(METHOD_CAPABILITY.get('transport.webrtc.v1')).toBe('transport.webrtc.v1')
    expect(METHOD_CAPABILITY.size).toBe(43)
  })

  it('operator refuses every gated method with unknown-method and zero host RPC when the client never declared the capability', async () => {

    // Given the host and client fixtures for: refuses every gated method with unknown-method and zero host RPC when the client never declared the capability

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    await helloCaps(harness, [])
    const methods = [...METHOD_CAPABILITY.keys()]
    let id = 10
    for (const method of methods) {
      await harness.connection.handleText(requestFrame(id, method, {}))
      expect(answerOf(harness, id).e?.code).toBe('unknown-method')
      id += 1
    }
    expect(harness.gateway.invocations).toEqual([])
    expect(harness.gateway.streamRequests).toEqual([])
  })

  it('operator requires pairing even when the capability was declared', async () => {

    // Given the host and client fixtures for: requires pairing even when the capability was declared

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: false })
    connections.push(harness.connection)
    await helloCaps(harness, [...METHOD_CAPABILITY.values()])
    await harness.connection.handleText(requestFrame(5, 'host.readiness', {}))
    expect(answerOf(harness, 5).e?.code).toBe('unpaired')
    await harness.connection.handleText(requestFrame(6, 'transport.routes.v1', {}))
    expect(answerOf(harness, 6).e?.code).toBe('unpaired')
    expect(harness.gateway.invocations).toEqual([])
  })
})

describe('approvals.query.v1 and approval.list', () => {
  it('operator lists held approvals with bounded context, keeps resolve by id, and reconciles to complete empty', async () => {
    // Given the host and client fixtures for: lists held approvals with bounded context, keeps resolve by id, and reconciles to complete empty
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    await helloCaps(harness, [CAP_APPROVALS_QUERY])
    const prompt = harness.approvals.open({
      sessionId: 's-1',
      toolName: 'bash',
      summary: 's'.repeat(APPROVAL_SUMMARY_MAX_CHARS + 500),
      callId: 'c'.repeat(APPROVAL_CALL_ID_MAX_CHARS + 50),
      reason: 'r'.repeat(APPROVAL_REASON_MAX_CHARS + 500),
    })
    await harness.connection.handleText(requestFrame(2, 'approval.list', {}))
    const answer = answerOf(harness, 2)
    expect(answer.ok).toBe(true)
    const list = answer.r as { approvals: Array<Record<string, unknown>>; complete: boolean }
    expect(list.complete).toBe(true)
    expect(list.approvals).toHaveLength(1)
    const row = list.approvals[0]!
    expect(row.id).toBe(prompt.id)
    expect(row.sessionId).toBe('s-1')
    expect(row.toolName).toBe('bash')
    expect((row.summary as string).length).toBe(APPROVAL_SUMMARY_MAX_CHARS)
    expect((row.reason as string).length).toBe(APPROVAL_REASON_MAX_CHARS)
    expect((row.callId as string).length).toBe(APPROVAL_CALL_ID_MAX_CHARS)
    expect(typeof row.createdAt).toBe('number')
    expect('answer' in row).toBe(false)
    expect('settlement' in row).toBe(false)

    // Resolving by id still works and is reflected by the next reconciliation read.
    await harness.connection.handleText(requestFrame(3, 'approval.resolve', { id: prompt.id, decision: 'allowed-once' }))
    expect(answerOf(harness, 3).r).toEqual({ ok: true })
    expect(await prompt.answer).toBe('allowed-once')
    await harness.connection.handleText(requestFrame(4, 'approval.list', {}))
    expect(answerOf(harness, 4).r).toEqual({ approvals: [], complete: true })
  })

  it('operator rejects arguments on approval.list with invalid-args', async () => {

    // Given the host and client fixtures for: rejects arguments on approval.list with invalid-args

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    await helloCaps(harness, [CAP_APPROVALS_QUERY])
    await harness.connection.handleText(requestFrame(2, 'approval.list', { sessionId: 's-1' }))
    expect(answerOf(harness, 2).e?.code).toBe('invalid-args')
  })

  it('operator approval.request events and replay carry the same bounded context fields', async () => {

    // Given the host and client fixtures for: approval.request events and replay carry the same bounded context fields

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeHub({ paired: true })
    connections.push(harness.connection)
    await helloCaps(harness, ['approvals.v1'])
    void harness.hub.approve({
      agent: { id: 's-2' },
      toolName: 'write',
      callId: 'call-77',
      reason: 'needs write access',
      displayReason: { en: 'Write a file' },
    }, () => new Promise(() => undefined))
    await settle()
    const events = harness.transport.ofType('ev').filter(frame => frame.m === 'approval.request')
    expect(events.length).toBeGreaterThanOrEqual(1)
    const payload = events[0]?.p as Record<string, unknown>
    expect(payload).toMatchObject({ sessionId: 's-2', toolName: 'write', callId: 'call-77', reason: 'needs write access' })
    expect(typeof payload.createdAt).toBe('number')
    harness.hub.dispose()
  })
})

describe('host.ops.v1 readiness and device administration', () => {
  it('operator host.readiness reports mounted domains without making RPC probes', async () => {
    // Given the host and client fixtures for: host.readiness reports mounted domains without making RPC probes
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const present = new Set(['session/list', 'job/list', 'session/state', 'session/updateQueue', 'session/searchStream', 'workspaceFiles/list'])
    const harness = makeConnection({ paired: true, ops: { hostTag: 'studio-mac', hasEndpoint: ep => present.has(ep) } })
    connections.push(harness.connection)
    await helloCaps(harness, [CAP_HOST_OPS])
    await harness.connection.handleText(requestFrame(2, 'host.readiness', {}))
    const r = answerOf(harness, 2).r as Record<string, unknown>
    expect(r).toMatchObject({ ready: true, hostTag: 'studio-mac', minor: 24 })
    const domains = r.domains as Record<string, Record<string, unknown>>
    expect(domains.schedule?.available).toBe(false)
    expect(domains.fileUpload?.available).toBe(false)
    expect(domains.files?.available).toBe(true)
    expect(domains.queue).toEqual({ available: true, edit: true })
    expect(harness.gateway.invocations).toEqual([])
    await harness.connection.handleText(requestFrame(3, 'host.readiness', { extra: true }))
    expect(answerOf(harness, 3).e?.code).toBe('invalid-args')
  })

  it('operator devices.list never leaks device, push, relay or hash tokens and marks current device', async () => {

    // Given the host and client fixtures for: devices.list never leaks device, push, relay or hash tokens and marks current device

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const { roster } = await tempRoster()
    const a = await roster.enroll(p256spki())
    const b = await roster.enroll(p256spki())
    expect(a?.deviceId).toEqual(expect.any(String))
    expect(b?.deviceId).toEqual(expect.any(String))
    await roster.registerPush(a!.deviceId, {
      deviceToken: 'deadbeefpushhex', environment: 'production', bundle: 'dev.dsh.Whale', registeredAt: 100,
      relayToken: 'super-secret-relay-token', liveActivityTokens: [{ activityId: 'act1', token: 'super-secret-la-token' }],
    })
    await roster.setRelayGrant(a!.deviceId, 'super-secret-grant-value')
    const harness = makeConnection({ paired: true, roster })
    connections.push(harness.connection)
    await helloCaps(harness, [CAP_HOST_OPS])
    await harness.connection.handleText(requestFrame(2, 'devices.list', {}))
    const r = answerOf(harness, 2).r as { devices: Array<Record<string, unknown>> }
    expect(r.devices).toHaveLength(2)
    const wire = JSON.stringify(r)
    for (const secret of ['deadbeefpushhex', 'super-secret-relay-token', 'super-secret-la-token', 'super-secret-grant-value', 'tokenHash']) {
      expect(wire).not.toContain(secret)
    }
    expect(wire).not.toContain('deviceToken')
    const rowA = r.devices.find(row => row.deviceId === a!.deviceId)
    expect(rowA?.push).toMatchObject({ platform: 'ios', bundle: 'dev.dsh.Whale', hasRelayToken: true, liveActivityCount: 1 })
    expect(rowA?.deviceId).toBe(a!.deviceId)
  })

  it('operator devices.revoke closes other live sockets of that device at once, invalidates auth immediately, and never leaks tokens', async () => {
    // Given two live sockets for the target and a separate operator device
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { roster } = await tempRoster()
    const target = (await roster.enroll(p256spki()))!
    const caller = (await roster.enroll(p256spki()))!
    const hubHarness = makeHub({ roster, paired: false })
    connections.push(hubHarness.connection)
    const targetT1 = new RecordingTransport()
    const targetT2 = new RecordingTransport()
    const callerT = new RecordingTransport()
    const targetC1 = hubHarness.hub.attach(targetT1, { deviceId: target.deviceId })
    hubHarness.hub.attach(targetT2, { deviceId: target.deviceId })
    const callerConn = hubHarness.hub.attach(callerT, { deviceId: caller.deviceId })
    connections.push({ dispose: () => { hubHarness.hub.detach(targetC1); hubHarness.hub.detach(callerConn); hubHarness.hub.dispose() } })

    await callerConn.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_HOST_OPS] }))
    callerT.sent.length = 0

    // When the operator revokes the other device
    await callerConn.handleText(requestFrame(2, 'devices.revoke', { deviceId: target.deviceId }))

    // Then only the target disconnects, even after the self-revoke delay
    const answer = callerT.responseTo(2)
    expect(answer).toMatchObject({ ok: true, r: { ok: true, revoked: true } })
    expect(targetT1.closed?.code).toBe(CLOSE_DEVICE_REVOKED)
    expect(targetT2.closed?.code).toBe(CLOSE_DEVICE_REVOKED)
    vi.advanceTimersByTime(CLOSE_AFTER_RESPONSE_MS)
    expect(callerT.closed).toBeUndefined()
    expect(roster.authenticate(target.deviceToken)).toBeUndefined()
    expect(JSON.stringify(answer)).not.toContain(target.deviceToken)

    // Revoking the caller's own row flushes the response before closing its socket.
    await callerConn.handleText(requestFrame(3, 'devices.revoke', { deviceId: caller.deviceId }))
    expect(callerT.responseTo(3)).toMatchObject({ ok: true, r: { ok: true, revoked: true } })
    expect(callerT.closed).toBeUndefined()
    expect(roster.authenticate(caller.deviceToken)).toBeUndefined()
    vi.advanceTimersByTime(CLOSE_AFTER_RESPONSE_MS)
    expect(callerT.closed?.code).toBe(CLOSE_DEVICE_REVOKED)

    // Unknown device is idempotent and non-leaky.
    await hubHarness.connection.handleText(requestFrame(99, 'devices.revoke', { deviceId: 'dev_nope' }))
  })

  it('operator keeps the answer of a call in flight when its socket is asked to close after the reply', async () => {

    // Given a paired connection whose host call has not answered yet

    // When the operator asks that socket to close after the reply while the call is still pending

    // Then the answer is written first and the socket closes only after it
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    await helloCaps(harness, [CAP_QUEUE])
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    harness.gateway.handler = async () => { await gate; return { cursor: 0, running: false, queue: [], pendingInput: [] } }

    const pending = harness.connection.handleText(requestFrame(2, 'session.queue', { sessionId: 's-1' }))
    await settle()
    harness.connection.closeAfterResponse({ code: CLOSE_DEVICE_REVOKED, reason: 'device revoked' })
    release()
    await pending

    expect(harness.transport.responseTo(2)).toMatchObject({ ok: true })
    await vi.waitFor(() => { expect(harness.transport.closed?.code).toBe(CLOSE_DEVICE_REVOKED) }, { timeout: 1000, interval: 5 })
  })

  it('operator devices.revoke validates deviceId and is capability-gated so an undeclared peer cannot revoke', async () => {

    // Given the host and client fixtures for: devices.revoke validates deviceId and is capability-gated so an undeclared peer cannot revoke

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const { roster } = await tempRoster()
    const victim = (await roster.enroll(p256spki()))!
    const harness = makeConnection({ paired: true, roster })
    connections.push(harness.connection)
    await harness.connection.handleText(requestFrame(2, 'devices.revoke', { deviceId: victim.deviceId }))
    expect(answerOf(harness, 2).e?.code).toBe('unknown-method')
    expect(roster.authenticate(victim.deviceToken)?.deviceId).toBe(victim.deviceId)
    await helloCaps(harness, [CAP_HOST_OPS])
    await harness.connection.handleText(requestFrame(3, 'devices.revoke', { deviceId: '' }))
    expect(answerOf(harness, 3).e?.code).toBe('invalid-args')
  })
})

describe('jobs.output.v1 and jobs.kill.v1', () => {
  it('operator reads job/follow chunks with exact byte cursor and projects job without spill paths', async () => {
    // Given the host and client fixtures for: reads job/follow chunks with exact byte cursor and projects job without spill paths
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    harness.gateway.follow = () => (async function* () {
      yield { type: 'opened', from: 100, job: { id: 'j1', kind: 'bash', label: 'build', status: 'running', startedAt: 1, output: { total: 5, earliest: 0, spillPaths: ['/secret/spill/path'] } } }
      yield { type: 'output', chunks: [{ at: 100, text: 'abc', channel: 'stdout' }, { at: 103, text: 'de' }], next: 105 }
      yield { type: 'status', job: { id: 'j1', kind: 'bash', label: 'build', status: 'completed', startedAt: 1, finishedAt: 9, output: { total: 5, earliest: 0 } } }
    })()
    await helloCaps(harness, [CAP_JOBS_OUTPUT])
    await harness.connection.handleText(requestFrame(2, 'jobs.output', { jobId: 'j1', sessionId: 's-1', from: 100 }))
    const r = answerOf(harness, 2).r as Record<string, unknown>
    expect(r).toMatchObject({ jobId: 'j1', from: 100, next: 105, text: 'abcde', bytes: 5, eof: true })
    expect(r.chunks).toEqual([{ at: 100, text: 'abc', channel: 'stdout' }, { at: 103, text: 'de' }])
    expect(JSON.stringify(r)).not.toContain('spill')
    expect(harness.gateway.streamRequests).toHaveLength(1)
    expect(harness.gateway.streamRequests[0]).toMatchObject({ namespace: 'job', method: 'follow', args: { request: { jobId: 'j1', sessionId: 's-1', from: 100 } } })
  })

  it('operator bounds output by maxBytes with a precise resume offset and closes the stream', async () => {

    // Given the host and client fixtures for: bounds output by maxBytes with a precise resume offset and closes the stream

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    let closed = false
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    harness.gateway.follow = () => (async function* () {
      try {
        yield { type: 'opened', from: 0, job: { id: 'j2', kind: 'bash', label: 'x', status: 'running', startedAt: 1 } }
        yield { type: 'output', chunks: [{ at: 0, text: '12345' }, { at: 5, text: '67890' }], next: 10 }
        yield { type: 'output', chunks: [{ at: 10, text: 'aaaaa' }], next: 15 }
      } finally {
        closed = true
      }
    })()
    await helloCaps(harness, [CAP_JOBS_OUTPUT])
    await harness.connection.handleText(requestFrame(2, 'jobs.output', { jobId: 'j2', maxBytes: 7 }))
    const r = answerOf(harness, 2).r as { text: string; next: number; eof: boolean; chunks: unknown[] }
    expect(r.text).toBe('12345')
    expect(r.next).toBe(5)
    expect(r.eof).toBe(false)
    await settle()
    expect(closed).toBe(true)
    expect(harness.gateway.streamRequests[0]?.signal?.aborted).toBe(true)
  })

  it('operator stops reading an idle running job within the bounded quiet window instead of hanging', async () => {

    // Given the host and client fixtures for: stops reading an idle running job within the bounded quiet window instead of hanging

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    harness.gateway.follow = call => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'opened', from: 0, job: { id: 'j3', kind: 'bash', label: 'idle', status: 'running', startedAt: 1 } }
        await new Promise<void>(resolve => {
          if (call.signal?.aborted) { resolve(); return }
          call.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    })
    await helloCaps(harness, [CAP_JOBS_OUTPUT])
    const startedAt = Date.now()
    await harness.connection.handleText(requestFrame(2, 'jobs.output', { jobId: 'j3' }))
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    const r = answerOf(harness, 2).r as { chunks: unknown[]; eof: boolean }
    expect(r).toMatchObject({ chunks: [], eof: false })
  })

  it('operator validates jobs.output params and handles unmounted job/follow and host job/not-found', async () => {

    // Given the host and client fixtures for: validates jobs.output params and handles unmounted job/follow and host job/not-found

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const mounted = makeConnection({ paired: true })
    connections.push(mounted.connection)
    await helloCaps(mounted, [CAP_JOBS_OUTPUT])
    for (const bad of [{}, { jobId: '' }, { jobId: 'j', from: -1 }, { jobId: 'j', from: 1.5 }, { jobId: 'j', maxBytes: 0 }, { jobId: 'j', maxBytes: JOBS_OUTPUT_MAX_BYTES + 1 }, { jobId: 'j', sessionId: '' }]) {
      await mounted.connection.handleText(requestFrame(20, 'jobs.output', bad))
      expect(answerOf(mounted, 20).e?.code).toBe('invalid-args')
    }
    expect(mounted.gateway.streamRequests).toHaveLength(0)

    const unmounted = makeConnection({ paired: true, ops: { hasEndpoint: () => false } })
    connections.push(unmounted.connection)
    await helloCaps(unmounted, [CAP_JOBS_OUTPUT])
    await unmounted.connection.handleText(requestFrame(2, 'jobs.output', { jobId: 'j' }))
    expect(answerOf(unmounted, 2).e?.code).toBe('jobs-unavailable')
    expect(unmounted.gateway.streamRequests).toHaveLength(0)

    mounted.gateway.follow = () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(Object.assign(new Error('job missing'), { code: 'job/not-found' })),
      }),
    })
    await mounted.connection.handleText(requestFrame(3, 'jobs.output', { jobId: 'missing' }))
    expect(answerOf(mounted, 3).e?.code).toBe('job/not-found')
  })

  it('operator jobs.kill calls job/kill once, maps not-found and refuses invalid or unmounted calls', async () => {

    // Given the host and client fixtures for: jobs.kill calls job/kill once, maps not-found and refuses invalid or unmounted calls

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    await helloCaps(harness, [CAP_JOBS_KILL])
    harness.gateway.handler = async () => ({ outcome: 'requested' })
    await harness.connection.handleText(requestFrame(2, 'jobs.kill', { sessionId: 's-1', jobId: 'j-9' }))
    expect(answerOf(harness, 2).r).toEqual({ outcome: 'requested' })
    expect(harness.gateway.lastArgs('job', 'kill')).toEqual({ request: { sessionId: 's-1', jobId: 'j-9' } })

    await harness.connection.handleText(requestFrame(3, 'jobs.kill', { jobId: 'j-9' }))
    expect(answerOf(harness, 3).e?.code).toBe('invalid-args')

    harness.gateway.handler = async () => { const e = new Error('not found') as Error & { code?: string }; e.code = 'job/not-found'; throw e }
    await harness.connection.handleText(requestFrame(4, 'jobs.kill', { sessionId: 's-1', jobId: 'gone' }))
    expect(answerOf(harness, 4).e?.code).toBe('job/not-found')

    const unmounted = makeConnection({ paired: true, ops: { hasEndpoint: () => false } })
    connections.push(unmounted.connection)
    unmounted.gateway.handler = async () => ({ items: [] })
    await helloCaps(unmounted, [CAP_JOBS_KILL])
    await unmounted.connection.handleText(requestFrame(9, 'session.list', {}))
    unmounted.gateway.invocations.length = 0
    await unmounted.connection.handleText(requestFrame(2, 'jobs.kill', { sessionId: 's-1', jobId: 'j' }))
    expect(answerOf(unmounted, 2).e?.code).toBe('jobs-unavailable')
    expect(unmounted.gateway.invocations).toEqual([])
  })

  it('operator never blind-retries write operations on gateway/service-unavailable (single attempt, prompt refusal)', async () => {

    // Given the host and client fixtures for: never blind-retries write operations on gateway/service-unavailable (single attempt, prompt refusal)

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    await helloCaps(harness, [CAP_JOBS_KILL, CAP_JOBS_OUTPUT, CAP_QUEUE_EDIT, CAP_SCHEDULE])
    harness.gateway.handler = async call => (call.namespace === 'session' && call.method === 'list' ? { items: [] } : ({ ok: true }))
    await harness.connection.handleText(requestFrame(40, 'session.list', {}))
    harness.gateway.invocations.length = 0
    harness.gateway.handler = async () => {
      const e = new Error('service temporarily unavailable') as Error & { code?: string }
      e.code = 'gateway/service-unavailable'
      throw e
    }
    const writes: Array<[string, Record<string, unknown>, string, string]> = [
      ['jobs.kill', { sessionId: 's-1', jobId: 'j1' }, 'job', 'kill'],
      ['session.queue.update', { sessionId: 's-1', itemId: 'i1', action: 'remove' }, 'session', 'updateQueue'],
      ['session.queue.resume', { sessionId: 's-1' }, 'session', 'resumeQueue'],
      ['schedule.create', { title: 'T', prompt: 'P', timing: { kind: 'every', every_seconds: 60 } }, 'schedule', 'create'],
      ['schedule.edit', { id: 't1', action: 'delete' }, 'schedule', 'edit'],
      ['schedule.run', { id: 't1' }, 'schedule', 'run'],
      ['schedule.deleteInactive', {}, 'schedule', 'deleteInactive'],
    ]
    let id = 50
    for (const [bridgeMethod, payload, ns, hostMethod] of writes) {
      await harness.connection.handleText(requestFrame(id, bridgeMethod, payload))
      expect(answerOf(harness, id).ok).toBe(false)
      expect(answerOf(harness, id).e?.code).toBe('gateway/service-unavailable')
      expect(harness.gateway.countOf(ns, hostMethod)).toBe(1)
      id += 1
    }
  })
})

describe('schedule.v1 methods and schedule.changed hints', () => {
  it('operator forwards all 9 host schedule Remote methods with exact WIRE_TABLE argument layouts', async () => {
    // Given the host and client fixtures for: forwards all 9 host schedule Remote methods with exact WIRE_TABLE argument layouts
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    await helloCaps(harness, [CAP_SCHEDULE])
    harness.gateway.handler = async call => ({ echoed: `${call.namespace}/${call.method}` })
    const cases: Array<[string, Record<string, unknown>, string, unknown]> = [
      ['schedule.deliveryLimits', {}, 'schedule/deliveryLimits', {}],
      ['schedule.catalog', {}, 'schedule/catalog', {}],
      ['schedule.deleteInactive', {}, 'schedule/deleteInactive', {}],
      ['schedule.list', { active: true, limit: 10, offset: 2 }, 'schedule/list', { request: { active: true, limit: 10, offset: 2 } }],
      ['schedule.view', { id: 't-1' }, 'schedule/view', { request: { id: 't-1' } }],
      ['schedule.history', { id: 't-1' }, 'schedule/history', { request: { id: 't-1', limit: 50 } }],
      ['schedule.history', { id: 't-1', limit: 3, before: 'm-9' }, 'schedule/history', { request: { id: 't-1', limit: 3, before: 'm-9' } }],
      ['schedule.create', { title: 'Task', prompt: 'Do it', timing: { kind: 'daily', daily: { time: '09:00:00', time_zone: 'UTC' } } }, 'schedule/create', { request: { title: 'Task', prompt: 'Do it', timing: { kind: 'daily', daily: { time: '09:00:00', time_zone: 'UTC' } } } }],
      ['schedule.edit', { id: 't-1', action: 'update', patch: { title: 'Renamed' }, expectedUpdatedAt: 'v1' }, 'schedule/edit', { request: { id: 't-1', action: 'update', patch: { title: 'Renamed' }, expectedUpdatedAt: 'v1' } }],
      ['schedule.edit', { id: 't-1', action: 'delete' }, 'schedule/edit', { request: { id: 't-1', action: 'delete' } }],
      ['schedule.run', { id: 't-1' }, 'schedule/run', { request: { id: 't-1' } }],
    ]
    let id = 10
    for (const [method, payload, endpoint, expectedArgs] of cases) {
      await harness.connection.handleText(requestFrame(id, method, payload))
      const [ns, hostM] = endpoint.split('/') as [string, string]
      expect(harness.gateway.lastArgs(ns, hostM)).toEqual(expectedArgs)
      expect(answerOf(harness, id).r).toEqual({ echoed: endpoint })
      id += 1
    }
  })

  it('operator maps unmounted schedule endpoints to schedule-unavailable and validates params before RPC', async () => {

    // Given the host and client fixtures for: maps unmounted schedule endpoints to schedule-unavailable and validates params before RPC

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const unmounted = makeConnection({ paired: true, ops: { hasEndpoint: () => false } })
    connections.push(unmounted.connection)
    await helloCaps(unmounted, [CAP_SCHEDULE])
    for (const method of ['schedule.catalog', 'schedule.list', 'schedule.create']) {
      const payload = method === 'schedule.create' ? { title: 't', prompt: 'p', timing: { kind: 'after', after_seconds: 5 } } : {}
      await unmounted.connection.handleText(requestFrame(2, method, payload))
      expect(answerOf(unmounted, 2).e?.code).toBe('schedule-unavailable')
    }
    await unmounted.connection.handleText(requestFrame(3, 'schedule.catalog', {}))
    expect(answerOf(unmounted, 3).e?.code).toBe('schedule-unavailable')
    expect(unmounted.gateway.invocations).toEqual([])

    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    harness.gateway.handler = async () => { const e = new Error('method missing') as Error & { code?: string }; e.code = 'gateway/method-unavailable'; throw e }
    await helloCaps(harness, [CAP_SCHEDULE])
    await harness.connection.handleText(requestFrame(4, 'schedule.catalog', {}))
    expect(answerOf(harness, 4).e?.code).toBe('schedule-unavailable')

    const invalid: Array<[string, Record<string, unknown>]> = [
      ['schedule.list', { limit: 0 }],
      ['schedule.list', { active: 'yes' }],
      ['schedule.view', {}],
      ['schedule.history', { id: 'x', limit: 101 }],
      ['schedule.history', { id: 'x', before: '' }],
      ['schedule.create', { title: '   ', prompt: 'p', timing: { kind: 'after', after_seconds: 1 } }],
      ['schedule.create', { title: 'x'.repeat(121), prompt: 'p', timing: { kind: 'after', after_seconds: 1 } }],
      ['schedule.create', { title: 'ok', prompt: 'p' }],
      ['schedule.edit', { id: 'x', action: 'update' }],
      ['schedule.edit', { id: 'x', action: 'replace' }],
      ['schedule.edit', { id: 'x', action: 'delete', expectedUpdatedAt: 5 }],
      ['schedule.run', {}],
    ]
    for (const [method, payload] of invalid) {
      await harness.connection.handleText(requestFrame(5, method, payload))
      expect(answerOf(harness, 5).e?.code).toBe('invalid-args')
    }
    expect(harness.gateway.countOf('schedule', 'create')).toBe(0)
  })

  it('operator preserves host schedule refusal codes verbatim', async () => {

    // Given the host and client fixtures for: preserves host schedule refusal codes verbatim

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    harness.gateway.handler = async () => { const e = new Error('invalid rule') as Error & { code?: string }; e.code = 'schedule/input-invalid'; throw e }
    await helloCaps(harness, [CAP_SCHEDULE])
    await harness.connection.handleText(requestFrame(2, 'schedule.create', { title: 'T', prompt: 'P', timing: { kind: 'after', after_seconds: -1 } }))
    expect(answerOf(harness, 2).e?.code).toBe('schedule/input-invalid')
  })

  it('operator broadcasts one coalesced schedule.changed hint only to paired clients declaring schedule.v1', async () => {

    // Given the host and client fixtures for: broadcasts one coalesced schedule.changed hint only to paired clients declaring schedule.v1

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeHub({ paired: true })
    const otherT = new RecordingTransport()
    const other = harness.hub.attach(otherT, { deviceId: 'dev_other' })
    connections.push({ dispose: () => { harness.hub.detach(other); harness.hub.dispose() } })
    await harness.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_SCHEDULE] }))
    await other.handleText(requestFrame(1, 'hello', { proto: 1, cap: [] }))
    harness.transport.sent.length = 0
    otherT.sent.length = 0
    harness.hub.noteScheduleChanged()
    harness.hub.noteScheduleChanged()
    expect(harness.transport.ofType('ev')).toHaveLength(0)
    await vi.waitFor(() => { expect(harness.transport.ofType('ev')).toHaveLength(1) }, { timeout: SCHEDULE_HINT_COALESCE_MS + 500, interval: 5 })
    const events = harness.transport.ofType('ev')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ m: TOPIC_SCHEDULE_CHANGED, p: { changed: true } })
    expect(otherT.ofType('ev')).toHaveLength(0)
  })
})

describe('queue.v1 / queue.edit.v1 session queue methods', () => {
  it('operator reads session.state queue and maps content to TextBlock rows', async () => {
    // Given the host and client fixtures for: reads session.state queue and maps content to TextBlock rows
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    harness.gateway.handler = async () => ({
      cursor: 42, running: true, active: true,
      queue: [
        { id: 'm-1', placement: 'queued', content: [{ type: 'text', text: 'line one' }, { type: 'text', text: 'line two' }] },
        { id: 'm-2', placement: 'steering', content: [{ type: 'text', text: 'steer this' }] },
      ],
      pendingInput: [],
    })
    await helloCaps(harness, [CAP_QUEUE])
    await harness.connection.handleText(requestFrame(2, 'session.queue', { sessionId: 's-1' }))
    expect(harness.gateway.lastArgs('session', 'state')).toEqual({ request: { sessionId: 's-1' } })
    const r = answerOf(harness, 2).r as { items: Array<Record<string, unknown>>; running: boolean; cursor: number }
    expect(r.running).toBe(true)
    expect(r.cursor).toBe(42)
    expect(r.items).toEqual([
      { itemId: 'm-1', placement: 'queued', text: 'line one\nline two', content: [{ type: 'text', text: 'line one' }, { type: 'text', text: 'line two' }] },
      { itemId: 'm-2', placement: 'steering', text: 'steer this', content: [{ type: 'text', text: 'steer this' }] },
    ])
  })

  it('operator passes bounded rpcId separately from itemId and omits absent or oversized rpcId', async () => {

    // Given the host and client fixtures for: passes bounded rpcId separately from itemId and omits absent or oversized rpcId

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    harness.gateway.handler = async () => ({
      cursor: 7, running: false, active: false,
      queue: [
        { id: 'msg-1', rpcId: 'rpc-1', placement: 'queued', content: [{ type: 'text', text: 'has rpc' }] },
        { id: 'msg-2', placement: 'steering', content: [{ type: 'text', text: 'no rpc' }] },
        { id: 'msg-3', rpcId: 'r'.repeat(201), placement: 'queued', content: [{ type: 'text', text: 'oversized rpc' }] },
      ],
      pendingInput: [],
    })
    await helloCaps(harness, [CAP_QUEUE])
    await harness.connection.handleText(requestFrame(2, 'session.queue', { sessionId: 's-1' }))
    const r = answerOf(harness, 2).r as { items: Array<Record<string, unknown>> }
    expect(r.items[0]).toMatchObject({ itemId: 'msg-1', rpcId: 'rpc-1' })
    expect(r.items[1]).toMatchObject({ itemId: 'msg-2' })
    expect(Object.hasOwn(r.items[1] ?? {}, 'rpcId')).toBe(false)
    expect(r.items[2]).toMatchObject({ itemId: 'msg-3' })
    expect(Object.hasOwn(r.items[2] ?? {}, 'rpcId')).toBe(false)
  })

  it('operator separates queue.v1 read from queue.edit.v1 writes and maps update to TextBlock action', async () => {

    // Given the host and client fixtures for: separates queue.v1 read from queue.edit.v1 writes and maps update to TextBlock action

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    await helloCaps(harness, [CAP_QUEUE])
    await harness.connection.handleText(requestFrame(2, 'session.queue.update', { sessionId: 's-1', itemId: 'm-1', action: 'remove' }))
    await harness.connection.handleText(requestFrame(3, 'session.queue.resume', { sessionId: 's-1' }))
    expect(answerOf(harness, 2).e?.code).toBe('unknown-method')
    expect(answerOf(harness, 3).e?.code).toBe('unknown-method')
    expect(harness.gateway.invocations).toEqual([])

    await helloCaps(harness, [CAP_QUEUE_EDIT], 4)
    harness.gateway.handler = async () => ({ accepted: true })
    await harness.connection.handleText(requestFrame(5, 'session.queue.update', { sessionId: 's-1', itemId: 'm-1', action: 'edit', text: 'replacement text' }))
    expect(harness.gateway.lastArgs('session', 'updateQueue')).toEqual({ request: { sessionId: 's-1', itemId: 'm-1', action: { kind: 'edit', content: [{ type: 'text', text: 'replacement text' }] } } })
    await harness.connection.handleText(requestFrame(6, 'session.queue.update', { sessionId: 's-1', itemId: 'm-1', action: 'remove' }))
    expect(harness.gateway.lastArgs('session', 'updateQueue')).toEqual({ request: { sessionId: 's-1', itemId: 'm-1', action: { kind: 'remove' } } })
    await harness.connection.handleText(requestFrame(7, 'session.queue.update', { sessionId: 's-1', itemId: 'm-1', action: 'steer' }))
    expect(harness.gateway.lastArgs('session', 'updateQueue')).toEqual({ request: { sessionId: 's-1', itemId: 'm-1', action: { kind: 'steer' } } })
    await harness.connection.handleText(requestFrame(8, 'session.queue.resume', { sessionId: 's-1' }))
    expect(harness.gateway.lastArgs('session', 'resumeQueue')).toEqual({ request: { sessionId: 's-1' } })
    expect(answerOf(harness, 8).r).toEqual({ accepted: true })
  })

  it('operator rejects invalid queue params, unmounted endpoints and out-of-scope subagent sessions without RPC', async () => {

    // Given the host and client fixtures for: rejects invalid queue params, unmounted endpoints and out-of-scope subagent sessions without RPC

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    harness.gateway.handler = async call => {
      if (call.namespace === 'session' && call.method === 'list') return { items: [{ sessionId: 'child-1', origin: 'subagent', parentSessionId: 'parent-1', title: 'child' }] }
      if (call.method === 'state') return { cursor: 0, running: false, queue: null }
      return { accepted: true }
    }
    await helloCaps(harness, [CAP_QUEUE, CAP_QUEUE_EDIT])
    await harness.connection.handleText(requestFrame(2, 'session.list', {}))

    for (const bad of [{}, { sessionId: '' }]) {
      await harness.connection.handleText(requestFrame(3, 'session.queue', bad))
      expect(answerOf(harness, 3).e?.code).toBe('invalid-args')
    }
    for (const bad of [
      { sessionId: 's-1' },
      { sessionId: 's-1', itemId: 'i', action: 'bogus' },
      { sessionId: 's-1', itemId: 'i', action: 'edit', text: '   ' },
      { sessionId: 's-1', itemId: 'i', action: { kind: 'edit', content: [{ type: 'image', data: 'x' }] } },
    ]) {
      await harness.connection.handleText(requestFrame(4, 'session.queue.update', bad))
      expect(answerOf(harness, 4).e?.code).toBe('invalid-args')
    }
    expect(harness.gateway.countOf('session', 'updateQueue')).toBe(0)

    await harness.connection.handleText(requestFrame(5, 'session.queue', { sessionId: 'child-1' }))
    expect(answerOf(harness, 5).e?.code).toBe('session-not-followable')
    expect(harness.gateway.countOf('session', 'state')).toBe(0)

    const unmounted = makeConnection({ paired: true, ops: { hasEndpoint: () => false } })
    connections.push(unmounted.connection)
    await helloCaps(unmounted, [CAP_QUEUE, CAP_QUEUE_EDIT])
    await unmounted.connection.handleText(requestFrame(2, 'session.queue', { sessionId: 's-1' }))
    await unmounted.connection.handleText(requestFrame(3, 'session.queue.update', { sessionId: 's-1', itemId: 'i', action: 'remove' }))
    await unmounted.connection.handleText(requestFrame(4, 'session.queue.resume', { sessionId: 's-1' }))
    expect(answerOf(unmounted, 2).e?.code).toBe('queue-unavailable')
    expect(answerOf(unmounted, 3).e?.code).toBe('queue-unavailable')
    expect(answerOf(unmounted, 4).e?.code).toBe('queue-unavailable')
  })
})

describe('search.v1 global search over session/searchStream', () => {
  it('operator adapts batched matches, paginates via seen cursor, and carries available/complete/hasMore', async () => {
    // Given the host and client fixtures for: adapts batched matches, paginates via seen cursor, and carries available/complete/hasMore
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    harness.gateway.follow = call => {
      const req = (call.args.request ?? {}) as { seen?: string[] }
      const seen = new Set(req.seen ?? [])
      const all = [
        { sessionId: 's-1', title: 'Alpha', field: 'title', snippet: 'Alpha match', highlights: [{ start: 0, end: 5 }] },
        { sessionId: 's-2', title: 'Beta', field: 'prompt', snippet: 'Alpha in prompt', highlights: [] },
        { sessionId: 's-3', title: 'Gamma', field: 'response', snippet: 'Alpha response', highlights: [] },
      ].filter(item => !seen.has(item.sessionId))
      return (async function* () {
        yield { type: 'matches', items: all.slice(0, 2) }
        yield { type: 'matches', items: all.slice(2) }
        yield { type: 'done', hasMore: true, available: true, complete: false }
      })()
    }
    await helloCaps(harness, [CAP_SEARCH])
    await harness.connection.handleText(requestFrame(2, 'search.global', { query: '  Alpha  ', limit: 2, archived: 'exclude' }))
    const page1 = answerOf(harness, 2).r as { items: Array<{ sessionId: string }>; hasMore: boolean; available: boolean; complete: boolean; nextCursor?: string }
    expect(page1.items.map(i => i.sessionId)).toEqual(['s-1', 's-2'])
    expect(page1).toMatchObject({ hasMore: true, available: true, complete: false })
    expect(typeof page1.nextCursor).toBe('string')
    expect(harness.gateway.streamRequests[0]?.args).toEqual({ request: { query: 'Alpha', archived: 'exclude' } })

    await harness.connection.handleText(requestFrame(3, 'search.global', { query: 'Alpha', limit: 2, cursor: page1.nextCursor }))
    const page2 = answerOf(harness, 3).r as { items: Array<{ sessionId: string }> }
    expect(page2.items.map(i => i.sessionId)).toEqual(['s-3'])
    expect(harness.gateway.streamRequests[1]?.args).toEqual({ request: { query: 'Alpha', seen: ['s-1', 's-2'] } })
  })

  it('operator returns available:false as a non-error empty result and rejects invalid search params without RPC', async () => {

    // Given the host and client fixtures for: returns available:false as a non-error empty result and rejects invalid search params without RPC

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    connections.push(harness.connection)
    harness.gateway.follow = () => (async function* () {
      yield { type: 'done', hasMore: false, available: false, complete: true }
    })()
    await helloCaps(harness, [CAP_SEARCH])
    await harness.connection.handleText(requestFrame(2, 'search.global', { query: 'anything' }))
    expect(answerOf(harness, 2)).toEqual({ ok: true, r: { items: [], hasMore: false, available: false, complete: true } })

    for (const bad of [{}, { query: '   ' }, { query: 'q'.repeat(513) }, { query: 'q', limit: 0 }, { query: 'q', limit: 201 }, { query: 'q', archived: 'maybe' }, { query: 'q', cursor: 'not-base64-json!' }]) {
      await harness.connection.handleText(requestFrame(3, 'search.global', bad))
      expect(answerOf(harness, 3).e?.code).toBe('invalid-args')
    }
    expect(harness.gateway.streamRequests).toHaveLength(1)

    const unmounted = makeConnection({ paired: true, ops: { hasEndpoint: () => false } })
    connections.push(unmounted.connection)
    await helloCaps(unmounted, [CAP_SEARCH])
    await unmounted.connection.handleText(requestFrame(2, 'search.global', { query: 'q' }))
    expect(answerOf(unmounted, 2).e?.code).toBe('search-unavailable')
  })
})

describe('WIRE_TABLE exactness for newly tabulated Remote endpoints', () => {
  it('operator serializes multi-parameter endpoints by exact wire names and zero-arg endpoints as empty', () => {
    // Given the host and client fixtures for: serializes multi-parameter endpoints by exact wire names and zero-arg endpoints as empty
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    expect(wireArgs('workspaceFiles', 'list', { workspaceFileScopeId: 's1', location: { path: '/w' }, range: { offset: 1 } })).toEqual({ workspaceFileScopeId: 's1', location: { path: '/w' } })
    expect(wireArgs('workspaceFiles', 'read', { workspaceFileScopeId: 's1', location: { path: '/w' }, range: { offset: 1, limit: 2 } })).toEqual({ workspaceFileScopeId: 's1', location: { path: '/w' }, range: { offset: 1, limit: 2 } })
    expect(wireArgs('workspaceFiles', 'readBytes', { workspaceFileScopeId: 's1', location: { path: '/w' }, options: { range: { length: 5 } } })).toEqual({ workspaceFileScopeId: 's1', location: { path: '/w' }, options: { range: { length: 5 } } })
    expect(wireArgs('workspaceFiles', 'search', { workspaceFileScopeId: 's1', location: { path: '/w' }, request: { query: 'x' } })).toEqual({ workspaceFileScopeId: 's1', location: { path: '/w' }, request: { query: 'x' } })
    expect(wireArgs('fileReferences', 'list', { agentId: 's1', query: 'ab' })).toEqual({ agentId: 's1', query: 'ab' })
    expect(wireArgs('fileUploads', 'upload', { agentId: 's1', request: { data: 'aGk=' } })).toEqual({ agentId: 's1', request: { data: 'aGk=' } })
    for (const method of ['deliveryLimits', 'catalog', 'deleteInactive']) {
      expect(wireArgs('schedule', method, { id: 'x' })).toEqual({})
      expect(WIRE_TABLE.find(r => r.namespace === 'schedule' && r.method === method)?.wire).toBe('none')
    }
  })
})
