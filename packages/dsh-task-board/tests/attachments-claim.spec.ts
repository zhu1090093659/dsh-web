import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'
import { afterEach, describe, expect, it } from 'vitest'
import { makeTaskBoardRoutes } from '../src/host-routes.ts'
import { TaskBoardHostService } from '../src/host-service.ts'
import { PowerInhibitor } from '../src/power-inhibitor.ts'
import { TaskBoardAttachmentError, type TaskBoardAttachmentStore } from '../src/host/attachments.ts'
import { STAGING_TTL_MS } from '../src/core/attachment-staging.ts'
import { fixtureWorkspaces } from './workspace-fixture.ts'

const roots: string[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fakeStore() {
  const files = new Map<string, { bytes: Uint8Array; name: string }>()
  const store: TaskBoardAttachmentStore = {
    imageLimits: {
      maxImageBytes: 10 * 1024 * 1024, maxImagesPerMessage: 8, maxMessageImageBytes: 32 * 1024 * 1024,
      maxImagePixels: 4_000_000, maxImageDimension: 4096, mediaTypes: ['image/png'],
    },
    async validateImage() { throw new TaskBoardAttachmentError('unsupported-type', 'images unused') },
    async saveImage() { throw new TaskBoardAttachmentError('unsupported-type', 'images unused') },
    async readImage() { throw new TaskBoardAttachmentError('not-found', 'unused') },
    async saveFileStream(input) {
      const chunks: Uint8Array[] = []
      for await (const chunk of input.data) chunks.push(chunk)
      const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
      const bytes = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
      const attachmentId = 'obj-' + String(files.size + 1)
      const name = input.name ?? 'file'
      files.set(attachmentId, { bytes, name })
      return { attachmentId: attachmentId as never, name, bytes: total }
    },
    readFileStream(ref) {
      const stored = files.get(String(ref.attachmentId))
      return (async function* () {
        if (stored === undefined) throw Object.assign(new Error('missing'), { code: 'ATTACHMENT_NOT_FOUND' })
        yield stored.bytes
      })()
    },
    fileHostPath: () => undefined,
  }
  return { store, files }
}

async function harness() {
  let now = 1_700_000_000_000
  const dir = mkdtempSync(join(tmpdir(), 'dsh-attach-claim-'))
  roots.push(dir)
  const storage = fakeStore()
  const gateway = { invoke: async () => ({}), stream: async () => ({ async *[Symbol.asyncIterator]() {} }) } as unknown as TypertGateway
  const { HostTaskLedger } = await import('../src/host-ledger.ts')
  const ledger = new HostTaskLedger(dir, () => now)
  const service = new TaskBoardHostService(gateway, {
    ledger,
    now: () => now,
    power: new PowerInhibitor({ platform: 'linux' }),
    workspaceRegistry: fixtureWorkspaces(),
    attachments: () => storage.store,
    timers: { timeout: () => () => {}, interval: () => () => {} },
  })
  const routes = makeTaskBoardRoutes(service, {}, { attachments: () => storage.store })
  const server = createServer((req, res) => {
    const route = routes.find(candidate => candidate.path === new URL(req.url ?? '/', 'http://local').pathname)
    if (route === undefined) { res.writeHead(404); res.end(); return }
    void route.handler(req, res)
  })
  servers.push(server)
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('server did not bind')
  const base = 'http://127.0.0.1:' + String(address.port)
  const headers = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }

  const upload = async (text: string, name = 'notes.txt'): Promise<{ status: number; body: { stagedId?: string; attachment?: { attachmentId: string } } }> => {
    const response = await fetch(base + '/api/task-board/attachments/upload?kind=file&name=' + name + '&mediaType=text/plain', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'sec-fetch-site': 'same-origin' },
      body: text,
    })
    return { status: response.status, body: await response.json() as { stagedId?: string; attachment?: { attachmentId: string } } }
  }

  const action = async (requestId: string, bodyAction: Record<string, unknown>): Promise<{ status: number; body: { ok?: boolean; error?: string; tasks?: Array<{ id: string; attachments?: unknown[] }> } }> => {
    const response = await fetch(base + '/api/task-board/action', {
      method: 'POST',
      headers,
      body: JSON.stringify({ requestId, action: bodyAction }),
    })
    return { status: response.status, body: await response.json() as { ok?: boolean; error?: string; tasks?: Array<{ id: string; attachments?: unknown[] }> } }
  }

  return { upload, action, service, ledger, advance: (ms: number) => { now += ms } }
}

describe('attachment staging upload and atomic claim routes', () => {
  it('user uploads to staging first and create claims the ticket atomically with Host-verified metadata', async () => {
    // Given an uploaded file waiting in staging
    const h = await harness()
    const up = await h.upload('hello staging', 'spec.txt')
    expect(up.status).toBe(200)
    expect(up.body.stagedId).toEqual(expect.any(String))
    // No card and no ledger entry exists before claim
    expect(h.ledger.allTasks()).toHaveLength(0)

    // When a card is created with attach naming the staged id
    const res = await h.action('req-create-1', {
      kind: 'create', id: 'card-1',
      input: { title: 'With file', description: '', prompt: 'read it', attach: [up.body.stagedId] },
    })

    // Then the card commits with the verified attachment metadata
    expect(res.status).toBe(200)
    const card = h.ledger.getTask('card-1')
    expect(card?.attachments).toHaveLength(1)
    expect(card?.attachments?.[0]?.name).toBe('spec.txt')
    expect(card?.attachments?.[0]?.bytes).toBe('hello staging'.length)
    h.service.dispose()
  })

  it('user claiming bad, duplicate, or already-claimed ids fails 400 and changes nothing', async () => {
    // Given two staged uploads one of which card-1 already claimed
    const h = await harness()
    const a = (await h.upload('alpha', 'a.txt')).body.stagedId as string
    const b = (await h.upload('beta', 'b.txt')).body.stagedId as string
    const first = await h.action('r1', { kind: 'create', id: 'card-1', input: { title: 'A', description: '', prompt: '', attach: [a] } })
    expect(first.status).toBe(200)

    // When a second card tries to claim the same id, a bad id, a mix, or duplicates
    const doubleClaim = await h.action('r2', { kind: 'create', id: 'card-2', input: { title: 'B', description: '', prompt: '', attach: [a] } })
    const mixBad = await h.action('r3', { kind: 'create', id: 'card-3', input: { title: 'C', description: '', prompt: '', attach: [b, 'missing-id'] } })
    const dupId = await h.action('r4', { kind: 'create', id: 'card-4', input: { title: 'D', description: '', prompt: '', attach: [b, b] } })

    // Then all fail 400 and no partial cards or partial ticket claims were written
    expect(doubleClaim.status).toBe(400)
    expect(mixBad.status).toBe(400)
    expect(dupId.status).toBe(400)
    expect(h.ledger.getTask('card-2')).toBeUndefined()
    expect(h.ledger.getTask('card-3')).toBeUndefined()
    expect(h.ledger.getTask('card-4')).toBeUndefined()
    expect(h.ledger.allTasks()).toHaveLength(1)

    // And b was not consumed by the failed mixed batch, so another card can still claim it
    const claimB = await h.action('r5', { kind: 'create', id: 'card-5', input: { title: 'E', description: '', prompt: '', attach: [b] } })
    expect(claimB.status).toBe(200)
    expect(h.ledger.getTask('card-5')?.attachments).toHaveLength(1)
    h.service.dispose()
  })

  it('operator unclaimed staging tickets expire after TTL and cannot be claimed', async () => {
    // Given a staged upload at clock t0
    const h = await harness()
    const stagedId = (await h.upload('expiring', 'e.txt')).body.stagedId as string

    // When unclaimed for a full day and then claimed
    h.advance(STAGING_TTL_MS)
    const res = await h.action('expired-claim', { kind: 'create', id: 'late-card', input: { title: 'Late', description: '', prompt: '', attach: [stagedId] } })

    // Then the claim is refused 400 and no card exists
    expect(res.status).toBe(400)
    expect(h.ledger.getTask('late-card')).toBeUndefined()
    h.service.dispose()
  })

  it('user non-verified in-process and tool paths refuse attach claims outright', async () => {
    // Given a staged upload
    const h = await harness()
    const stagedId = (await h.upload('bytes', 'f.txt')).body.stagedId as string

    // When an unverified caller tries to claim through apply
    let refused = false
    try {
      h.service.apply('unverified-attach', {
        kind: 'create', id: 'sneak', input: { title: 'Sneak', description: '', prompt: '', attach: [stagedId] },
      })
    } catch {
      refused = true
    }

    // Then it is refused and the ticket is still unclaimed for a real verified claim
    expect(refused).toBe(true)
    expect(h.ledger.getTask('sneak')).toBeUndefined()
    const ok = await h.action('verified-after', { kind: 'create', id: 'real', input: { title: 'Real', description: '', prompt: '', attach: [stagedId] } })
    expect(ok.status).toBe(200)
    h.service.dispose()
  })
})
