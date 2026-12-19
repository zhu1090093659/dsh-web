import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HarnessAdapterRegistry } from '../src/host/harness-adapter.ts'
import { HarnessHostService } from '../src/host/harness-service.ts'
import type { MemberRunGateway } from '../src/host/run-gateway.ts'
import { makeAgentsRoutes } from '../src/host/routes.ts'
import { AgentsHostService } from '../src/host/service.ts'
import type { Workspace } from '@deepseek-ai/dsh-workspace/types'
import { nodeAdapter, writeFakeCli } from './harness-helpers.ts'

const TRUSTED = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }

let server: Server
let base: string
let dir: string
let service: AgentsHostService
let harnessService: HarnessHostService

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
  dir = mkdtempSync(join(tmpdir(), 'dsh-agents-harness-routes-'))
  const script = writeFakeCli(dir)
  const adapters = new HarnessAdapterRegistry()
  adapters.register(nodeAdapter(script))
  harnessService = new HarnessHostService({ dir, adapters })
  service = new AgentsHostService({
    dir,
    gateway: gateway(),
    workspaces: () => ({ list: (): readonly Workspace[] => [{ id: 'ws-1', name: 'repo' } as unknown as Workspace] }),
    harness: harnessService,
  })
  const routes = makeAgentsRoutes(service)
  server = createServer((req, res) => {
    const route = routes.find(candidate => candidate.path === new URL(req.url ?? '/', 'http://local').pathname)
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    void Promise.resolve(route.handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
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

describe('harness wire routes', () => {
  it('operator creates, lists, probes and deletes a harness profile through the wire routes', async () => {
    // Given the harness routes, When one profile is created, probed, read back and deleted, Then every answer carries the expected harness state.
    const created = await post('/dsh-agents/api/harness', { harness: { name: 'Local', adapter: 'fake' } })
    expect(created.status).toBe(200)
    expect(created.body.harness).toMatchObject({ id: 'local', name: 'Local', adapter: 'fake', enabled: true, transport: 'local' })
    const state = await get('/dsh-agents/api/state')
    expect((state.body.harnesses as Array<{ id: string }>).map(profile => profile.id)).toEqual(['local'])
    expect((state.body.harnessAdapters as Array<{ label: string }>)[0]?.label).toBe('Fake CLI')
    expect(state.body.sshHosts).toBeUndefined()
    const probe = await post('/dsh-agents/api/harness/probe', { harnessId: 'local' })
    expect(probe).toEqual({ status: 200, body: { version: 'fake-cli 1.2.3' } })
    const deleted = await post('/dsh-agents/api/harness/delete', { harnessId: 'local', confirm: true })
    expect(deleted).toEqual({ status: 200, body: { ok: true } })
    const after = await get('/dsh-agents/api/state')
    expect(after.body.harnesses).toEqual([])
  })

  it('operator is refused a malformed harness draft, an unknown probe and an unconfirmed delete', async () => {
    // Given the harness routes, When malformed requests arrive, Then each keeps its stable refusal code.
    const malformed = await post('/dsh-agents/api/harness', { harness: { name: '', adapter: 'fake' } })
    expect(malformed.status).toBe(400)
    expect(malformed.body).toMatchObject({ ok: false, code: 'invalid-request' })
    const missing = await post('/dsh-agents/api/harness/probe', { harnessId: 'ghost' })
    expect(missing.status).toBe(404)
    expect(missing.body).toMatchObject({ ok: false, code: 'harness-not-found' })
    await post('/dsh-agents/api/harness', { harness: { name: 'Local', adapter: 'fake' } })
    const unconfirmed = await post('/dsh-agents/api/harness/delete', { harnessId: 'local' })
    expect(unconfirmed.status).toBe(400)
    expect(unconfirmed.body).toMatchObject({ ok: false, code: 'invalid-request' })
  })

  it('operator discovers local CLIs through the read-only discovery route', async () => {
    // Given one registered working adapter and no saved profiles, When the discovery route is read, Then it reports the command and version without writing a profile.
    const discovered = await get('/dsh-agents/api/harness/discover')
    expect(discovered).toEqual({ status: 200, body: { candidates: [{ adapter: 'fake', label: 'Fake CLI', command: process.execPath, available: true, version: 'fake-cli 1.2.3' }] } })
    const state = await get('/dsh-agents/api/state')
    expect(state.body.harnesses).toEqual([])
  })
})
