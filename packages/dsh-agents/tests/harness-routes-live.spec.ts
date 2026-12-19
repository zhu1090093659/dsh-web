import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Workspace } from '@deepseek-ai/dsh-workspace/types'
import { HarnessAdapterRegistry, type HarnessAdapter } from '../src/host/harness-adapter.ts'
import type { HarnessDriver, HarnessDriverContext, HarnessStdio, HarnessStdioExit, HarnessTurnOutcome } from '../src/host/harness-driver.ts'
import { HarnessHostService } from '../src/host/harness-service.ts'
import type { HarnessSessionTransport } from '../src/host/harness-session-transport.ts'
import type { MemberRunGateway } from '../src/host/run-gateway.ts'
import { makeAgentsRoutes } from '../src/host/routes.ts'
import { AgentsHostService } from '../src/host/service.ts'
import type { HarnessPermissionView } from '../src/protocol.ts'

const TRUSTED = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }

class FakeStdio implements HarnessStdio {
  closed = false
  private info: HarnessStdioExit | undefined
  private readonly exits = new Set<(info: HarnessStdioExit) => void>()
  write(): void { /* The fake driver ignores protocol bytes. */ }
  onData(): () => void { return () => undefined }
  onStderr(): () => void { return () => undefined }
  onExit(listener: (info: HarnessStdioExit) => void): () => void {
    if (this.info !== undefined) { listener(this.info); return () => undefined }
    this.exits.add(listener)
    return () => { this.exits.delete(listener) }
  }
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.info = { code: 0 }
    for (const listener of [...this.exits]) listener(this.info)
  }
  get exited(): boolean { return this.info !== undefined }
  get exitCode(): number | null { return this.info?.code ?? null }
  get exitSignal(): string | null { return null }
}

class FakeDriver implements HarnessDriver {
  readonly kind = 'acp' as const
  sessionId = 'native-1'
  readonly cancels: number[] = []
  readonly permissions: Array<{ requestId: string; optionId: string }> = []
  private readonly ctx: HarnessDriverContext
  private pending: ((outcome: HarnessTurnOutcome) => void) | undefined
  constructor(ctx: HarnessDriverContext) { this.ctx = ctx }
  async start(): Promise<void> { this.ctx.events.onSessionId(this.sessionId) }
  prompt(): Promise<HarnessTurnOutcome> {
    return new Promise<HarnessTurnOutcome>((resolve) => { this.pending = resolve })
  }
  async cancel(): Promise<void> {
    this.cancels.push(1)
    this.resolve({ ok: false, text: '', aborted: true, error: 'the harness turn was cancelled' })
  }
  respondPermission(requestId: string, decision: { optionId: string }): void {
    this.permissions.push({ requestId, optionId: decision.optionId })
  }
  async close(): Promise<void> { /* the transport closes separately */ }
  resolve(outcome: HarnessTurnOutcome): void {
    const pending = this.pending
    this.pending = undefined
    pending?.(outcome)
  }
  delta(text: string): void { this.ctx.events.onDelta('assistant', text) }
  permission(view: HarnessPermissionView): void { this.ctx.events.onPermission(view) }
}

let server: Server
let base: string
let dir: string
let service: AgentsHostService
let harnessService: HarnessHostService
let drivers: FakeDriver[]
let stdios: FakeStdio[]

const permissionView: HarnessPermissionView = {
  requestId: 'perm-9',
  title: 'Run the task script',
  summary: 'node task.mjs',
  options: [
    { optionId: 'yes-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'no', name: 'Reject', kind: 'reject_once' },
  ],
}

function gateway(): MemberRunGateway {
  return {
    listPresets: async () => [{ id: 'xundong' }],
    createSession: async () => ({ sessionId: 'session-1' }),
    renameSession: async () => undefined,
    applyPermission: async () => undefined,
    selectModel: async () => undefined,
    prompt: async () => undefined,
  }
}

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(base + path, { method: 'POST', headers: TRUSTED, body: JSON.stringify(body) })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

async function get(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(base + path, { headers: { 'sec-fetch-site': 'same-origin' } })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-agents-harness-live-routes-'))
  drivers = []
  stdios = []
  const adapter: HarnessAdapter = {
    id: 'fake',
    label: 'Fake CLI',
    description: 'A fake protocol adapter',
    defaultCommand: 'fake',
    invocation: () => ({ argv: ['fake'] }),
    interpret: () => ({ ok: true, text: '' }),
    protocol: { kind: 'acp', launch: profile => ({ argv: ['fake', ...(profile.args ?? [])] }) },
  }
  const adapters = new HarnessAdapterRegistry()
  adapters.register(adapter)
  const transport: HarnessSessionTransport = {
    async open() {
      const stdio = new FakeStdio()
      stdios.push(stdio)
      return { cwd: dir, stdio }
    },
  }
  harnessService = new HarnessHostService({
    dir,
    adapters,
    sessionTransport: transport,
    driverFactory: (ctx) => {
      const driver = new FakeDriver(ctx)
      drivers.push(driver)
      return driver
    },
    sessionIdleTtlMs: 600_000,
    sessionClosedTtlMs: 600_000,
  })
  service = new AgentsHostService({
    dir,
    gateway: gateway(),
    workspaces: () => ({ list: (): readonly Workspace[] => [{ id: 'ws-1', name: 'repo', path: dir } as unknown as Workspace] }),
    harness: harnessService,
  })
  const routes = makeAgentsRoutes(service)
  server = createServer((req, res) => {
    const route = routes.find(candidate => candidate.path === new URL(req.url ?? '/', 'http://local').pathname)
    if (route === undefined) { res.writeHead(404); res.end(); return }
    void Promise.resolve(route.handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end() })
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the test server did not bind')
  base = 'http://127.0.0.1:' + address.port
})

afterEach(async () => {
  await new Promise<void>((resolve, reject) => { server.close(error => { if (error) reject(error); else resolve() }) })
  service.dispose()
  harnessService.dispose()
  rmSync(dir, { recursive: true, force: true })
})

describe('harness live wire routes', () => {
  it('operator streams a session through live, message, permission, cancel and close routes', async () => {
    // Given a manual-permission profile, When its session runs, waits for permission, follows up, cancels and closes, Then each route answers the live snapshot.
    const saved = await post('/dsh-agents/api/harness', { harness: { name: 'Live', adapter: 'fake', permissions: 'manual' } })
    expect(saved.status).toBe(200)
    const profile = harnessService.get('live')!
    expect(profile.permissions).toBe('manual')
    const handle = await harnessService.openSession(profile, { parentSessionId: 'sess-1', callId: 'call-1' })
    const driver = drivers[0]!
    const firstTurn = harnessService.runSessionTurn(handle.id, 'first task')
    const allSessions = await get('/dsh-agents/api/harness/live')
    expect(allSessions.status).toBe(200)
    expect((allSessions.body.sessions as unknown[]).length).toBe(1)
    const live = await get('/dsh-agents/api/harness/live?callId=call-1')
    expect(live.status).toBe(200)
    const sessions = live.body.sessions as Array<Record<string, unknown>>
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({ id: handle.id, profileName: 'Live', status: 'running', permissions: 'manual', callId: 'call-1', parentSessionId: 'sess-1', canFollowUp: false })
    expect(sessions[0]?.transcript).toEqual([expect.objectContaining({ kind: 'user', text: 'first task' })])
    const byParent = await get('/dsh-agents/api/harness/live?parentSessionId=sess-1')
    expect((byParent.body.sessions as unknown[]).length).toBe(1)
    const busy = await post('/dsh-agents/api/harness/message', { id: handle.id, text: 'too early' })
    expect(busy.status).toBe(409)
    expect(busy.body).toMatchObject({ ok: false, code: 'harness-session-busy' })
    driver.permission(permissionView)
    const waiting = await get('/dsh-agents/api/harness/live?id=' + encodeURIComponent(handle.id))
    expect((waiting.body.sessions as Array<Record<string, unknown>>)[0]).toMatchObject({ status: 'waiting-permission', permission: { requestId: 'perm-9', title: 'Run the task script' } })
    const badPermission = await post('/dsh-agents/api/harness/permission', { id: handle.id, requestId: 'perm-9', optionId: 'not-offered' })
    expect(badPermission.status).toBe(409)
    expect(badPermission.body).toMatchObject({ ok: false, code: 'harness-permission-unknown' })
    const answered = await post('/dsh-agents/api/harness/permission', { id: handle.id, requestId: 'perm-9', optionId: 'yes-once' })
    expect(answered.status).toBe(200)
    expect(answered.body.session).toMatchObject({ status: 'running' })
    expect(driver.permissions).toEqual([{ requestId: 'perm-9', optionId: 'yes-once' }])
    driver.delta('first answer')
    driver.resolve({ ok: true, text: 'first answer' })
    expect((await firstTurn).ok).toBe(true)
    const followUp = await post('/dsh-agents/api/harness/message', { id: handle.id, text: 'follow up' })
    expect(followUp.status).toBe(200)
    expect(followUp.body.session).toMatchObject({ status: 'running' })
    expect((followUp.body.session as { transcript: Array<{ text: string }> }).transcript.at(-1)?.text).toBe('follow up')
    const cancelled = await post('/dsh-agents/api/harness/cancel', { id: handle.id })
    expect(cancelled.status).toBe(200)
    expect(driver.cancels).toHaveLength(1)
    await new Promise(resolve => setImmediate(resolve))
    const closed = await post('/dsh-agents/api/harness/close', { id: handle.id })
    expect(closed).toEqual({ status: 200, body: { ok: true } })
    const afterClose = await get('/dsh-agents/api/harness/live?id=' + encodeURIComponent(handle.id))
    expect((afterClose.body.sessions as Array<Record<string, unknown>>)[0]).toMatchObject({ status: 'closed', canFollowUp: false })
    const afterMessage = await post('/dsh-agents/api/harness/message', { id: handle.id, text: 'late' })
    expect(afterMessage.status).toBe(409)
    expect(afterMessage.body).toMatchObject({ ok: false, code: 'harness-session-closed' })
  })

  it('operator refuses malformed live queries, wrong methods and unknown session ids with stable codes', async () => {
    // Given the live routes, When malformed or unknown requests arrive, Then each answers its documented refusal without leaking stacks.
    const noQuery = await get('/dsh-agents/api/harness/live')
    expect(noQuery).toEqual({ status: 200, body: { sessions: [] } })
    const badQuery = await get('/dsh-agents/api/harness/live?bogus=1')
    expect(badQuery.status).toBe(400)
    const wrongMethod = await fetch(base + '/dsh-agents/api/harness/live', { method: 'POST', headers: TRUSTED, body: '{}' })
    expect(wrongMethod.status).toBe(405)
    const emptyLive = await get('/dsh-agents/api/harness/live?id=ghost')
    expect(emptyLive).toEqual({ status: 200, body: { sessions: [] } })
    const missingMessage = await post('/dsh-agents/api/harness/message', { id: 'ghost', text: 'hello' })
    expect(missingMessage.status).toBe(404)
    expect(missingMessage.body).toMatchObject({ ok: false, code: 'harness-session-not-found' })
    const blankMessage = await post('/dsh-agents/api/harness/message', { id: 'ghost', text: '   ' })
    expect(blankMessage.status).toBe(400)
    const badCancel = await post('/dsh-agents/api/harness/cancel', {})
    expect(badCancel.status).toBe(400)
    const badPermission = await post('/dsh-agents/api/harness/permission', { id: 'ghost' })
    expect(badPermission.status).toBe(400)
    const missingClose = await post('/dsh-agents/api/harness/close', { id: 'ghost' })
    expect(missingClose.status).toBe(404)
    expect(missingClose.body).toMatchObject({ ok: false, code: 'harness-session-not-found' })
  })
})
