import { afterEach, describe, expect, it } from 'vitest'
import { deltaOfFollowFrame, MessageIndex, ToolCallIndex } from '../src/core/dsh-frames.ts'
import {
  CAP_DIAGNOSTICS, CAP_FILES_READ, CAP_PROMPT_FILE, CAP_SESSION_FILE_REFERENCES,
} from '../src/core/protocol.ts'
import { FILES_READ_BYTES_MAX, FILES_SEARCH_MAX_EXCLUSIONS, PROMPT_FILE_MAX_BASE64_BYTES, PROMPT_FILE_MAX_RECEIPTS } from '../src/core/ops.ts'
import { answerOf, makeConnection, requestFrame, type ConnectionHarness } from './support/harness.ts'

const open: Array<{ dispose(): void }> = []
afterEach(() => { for (const c of open.splice(0)) c.dispose() })

async function setup(caps: readonly string[], ops?: Parameters<typeof makeConnection>[0] extends infer T ? T extends { ops?: infer O } ? O : never : never): Promise<ConnectionHarness> {
  const harness = makeConnection({ paired: true, ...(ops === undefined ? {} : { ops }) })
  open.push(harness.connection)
  await harness.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: caps }))
  harness.transport.sent.length = 0
  harness.gateway.handler = async call => {
    if (call.namespace === 'session' && call.method === 'list') return { items: [] }
    return { ok: true }
  }
  await harness.connection.handleText(requestFrame(2, 'session.list', {}))
  harness.gateway.invocations.length = 0
  harness.transport.sent.length = 0
  return harness
}

describe('session.file-references.v1 session.fileReferences', () => {
  it('operator passes agentId/query flat to fileReferences/list and projects candidates', async () => {
    // Given the host and client fixtures for: passes agentId/query flat to fileReferences/list and projects candidates
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const harness = await setup([CAP_SESSION_FILE_REFERENCES])
    harness.gateway.handler = async () => [{ path: 'src/index.ts', kind: 'file', extra: 'drop' }, { path: 'src', kind: 'directory' }, { kind: 'file' }]
    await harness.connection.handleText(requestFrame(10, 'session.fileReferences', { agentId: 's-1', query: 'src/' }))
    expect(harness.gateway.lastArgs('fileReferences', 'list')).toEqual({ agentId: 's-1', query: 'src/' })
    expect(answerOf(harness, 10).r).toEqual({
      agentId: 's-1',
      items: [{ path: 'src/index.ts', kind: 'file' }, { path: 'src', kind: 'directory' }],
    })
  })

  it('operator rejects invalid agentId/query and unmounted fileReferences with no RPC, and maps delegated child scope', async () => {

    // Given the host and client fixtures for: rejects invalid agentId/query and unmounted fileReferences with no RPC, and maps delegated child scope

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = await setup([CAP_SESSION_FILE_REFERENCES])
    for (const bad of [{ query: 'a' }, { agentId: '' }, { agentId: 's' }, { agentId: 's', query: 'x'.repeat(513) }]) {
      await harness.connection.handleText(requestFrame(11, 'session.fileReferences', bad))
      expect(answerOf(harness, 11).e?.code).toBe('invalid-args')
    }
    expect(harness.gateway.invocations).toEqual([])

    const unmounted = await setup([CAP_SESSION_FILE_REFERENCES], { hasEndpoint: () => false })
    await unmounted.connection.handleText(requestFrame(12, 'session.fileReferences', { agentId: 's-1', query: '' }))
    expect(answerOf(unmounted, 12).e?.code).toBe('file-references-unavailable')
    expect(unmounted.gateway.invocations).toEqual([])

    harness.gateway.handler = async call => call.method === 'list' ? { items: [{ sessionId: 'kid', origin: 'subagent', parentSessionId: 'unknown-parent' }] } : []
    await harness.connection.handleText(requestFrame(13, 'session.list', {}))
    harness.gateway.invocations.length = 0
    await harness.connection.handleText(requestFrame(14, 'session.fileReferences', { agentId: 'kid', query: 'a' }))
    expect(answerOf(harness, 14).e?.code).toBe('session-not-followable')
    expect(harness.gateway.invocations).toEqual([])
  })
})

describe('prompt.file.v1 file staging, prompt receipts and attachment projection', () => {
  const data = Buffer.from('hello file bytes', 'utf8').toString('base64')

  it('operator stages a file through fileUploads/upload with {agentId, request} wire and returns receipt + file ref', async () => {

    // Given the host and client fixtures for: stages a file through fileUploads/upload with {agentId, request} wire and returns receipt + file ref

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = await setup([CAP_PROMPT_FILE])
    const file = { attachmentId: 'att-file-1', name: 'notes.txt', bytes: 16, extra: 'omit' }
    harness.gateway.handler = async () => ({ receiptId: 'rcpt-1', file })
    await harness.connection.handleText(requestFrame(10, 'session.fileStage', { sessionId: 's-1', data, name: 'notes.txt' }))
    expect(harness.gateway.lastArgs('fileUploads', 'upload')).toEqual({ agentId: 's-1', request: { data, name: 'notes.txt' } })
    expect(answerOf(harness, 10).r).toEqual({ receiptId: 'rcpt-1', file: { attachmentId: 'att-file-1', name: 'notes.txt', bytes: 16 } })
    // Legacy positional alias agentId is accepted when sessionId absent.
    await harness.connection.handleText(requestFrame(11, 'session.fileStage', { agentId: 's-2', data }))
    expect(harness.gateway.lastArgs('fileUploads', 'upload')).toEqual({ agentId: 's-2', request: { data } })
  })

  it('operator rejects invalid base64, oversized payloads, control-char names and unmounted upload without RPC', async () => {

    // Given the host and client fixtures for: rejects invalid base64, oversized payloads, control-char names and unmounted upload without RPC

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = await setup([CAP_PROMPT_FILE])
    for (const bad of [
      { sessionId: 's-1' },
      { data },
      { sessionId: 's-1', data: '' },
      { sessionId: 's-1', data: 'not base64!!!' },
      { sessionId: 's-1', data: '====' },
      { sessionId: 's-1', data: 'A'.repeat(PROMPT_FILE_MAX_BASE64_BYTES + 4) },
      { sessionId: 's-1', data, name: 'bad\u0000name' },
      { sessionId: 's-1', data, name: 'x'.repeat(256) },
    ]) {
      await harness.connection.handleText(requestFrame(10, 'session.fileStage', bad))
      expect(answerOf(harness, 10).e?.code).toBe('invalid-args')
    }
    expect(harness.gateway.invocations).toEqual([])

    const unmounted = await setup([CAP_PROMPT_FILE], { hasEndpoint: () => false })
    await unmounted.connection.handleText(requestFrame(11, 'session.fileStage', { sessionId: 's-1', data }))
    expect(answerOf(unmounted, 11).e?.code).toBe('file-stage-unavailable')
    expect(unmounted.gateway.invocations).toEqual([])
  })

  it('operator session.fileStage never blind-retries service-unavailable on write', async () => {

    // Given the host and client fixtures for: session.fileStage never blind-retries service-unavailable on write

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = await setup([CAP_PROMPT_FILE])
    harness.gateway.handler = async () => { const e = new Error('busy') as Error & { code?: string }; e.code = 'gateway/service-unavailable'; throw e }
    await harness.connection.handleText(requestFrame(10, 'session.fileStage', { sessionId: 's-1', data }))
    expect(answerOf(harness, 10).ok).toBe(false)
    expect(harness.gateway.countOf('fileUploads', 'upload')).toBe(1)
  })

  it('operator session.prompt carries file receipt content parts only for clients declaring prompt.file.v1', async () => {

    // Given the host and client fixtures for: session.prompt carries file receipt content parts only for clients declaring prompt.file.v1

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = await setup([CAP_PROMPT_FILE])
    harness.gateway.handler = async () => ({ accepted: true })
    await harness.connection.handleText(requestFrame(20, 'session.prompt', { sessionId: 's-1', requestId: 'req-f1', files: ['rcpt-1', 'rcpt-2'] }))
    expect(answerOf(harness, 20).r).toEqual({ accepted: true })
    const promptCall = harness.gateway.lastArgs('session', 'prompt') as { request: { content: unknown[] } }
    expect(promptCall.request.content).toEqual([{ type: 'file', receiptId: 'rcpt-1' }, { type: 'file', receiptId: 'rcpt-2' }])

    await harness.connection.handleText(requestFrame(21, 'session.prompt', {
      sessionId: 's-1', requestId: 'req-f2', text: 'look at these',
      attachments: [{ type: 'file', receiptId: 'rcpt-3' }, { mediaType: 'image/png', data: 'aGVsbG8=' }],
    }))
    const mixed = harness.gateway.lastArgs('session', 'prompt') as { request: { content: unknown[] } }
    expect(mixed.request.content).toEqual([
      { type: 'text', text: 'look at these' },
      { type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' },
      { type: 'file', receiptId: 'rcpt-3' },
    ])

    // Without prompt.file.v1 declared, file receipts are refused before any host prompt call.
    const undeclared = await setup([])
    await undeclared.connection.handleText(requestFrame(22, 'session.prompt', { sessionId: 's-1', requestId: 'req-f3', text: 'hi', files: ['rcpt-9'] }))
    expect(answerOf(undeclared, 22).e?.code).toBe('invalid-args')
    expect(undeclared.gateway.countOf('session', 'prompt')).toBe(0)

    for (const bad of [{ sessionId: 's', requestId: 'r', files: [''] }, { sessionId: 's', requestId: 'r', files: Array.from({ length: PROMPT_FILE_MAX_RECEIPTS + 1 }, (_, i) => 'r' + String(i)) }]) {
      await harness.connection.handleText(requestFrame(23, 'session.prompt', bad))
      expect(answerOf(harness, 23).e?.code).toBe('invalid-args')
    }
  })

  it('operator projects durable file blocks alongside images in user-message deltas', () => {

    // Given the host and client fixtures for: projects durable file blocks alongside images in user-message deltas

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const delta = deltaOfFollowFrame({
      type: 'event',
      event: { type: 'user/message', seq: 12, time: 100, data: {
        id: 'm-file',
        source: { kind: 'user', rpcId: 'rpc-1' },
        content: [
          { type: 'text', text: 'Attached files' },
          { type: 'file', attachment: { attachmentId: 'file-att-1', name: 'design.pdf', bytes: 2048 } },
          { type: 'image', attachment: { attachmentId: 'img-att-1', mediaType: 'image/png', name: 'shot.png' } },
        ],
      } },
    }, new ToolCallIndex(), new MessageIndex()) as Record<string, unknown> | undefined
    expect(delta?.kind).toBe('user-message')
    expect(delta?.text).toBe('Attached files')
    expect(delta?.files).toEqual([{ attachmentId: 'file-att-1', name: 'design.pdf', bytes: 2048 }])
    expect(delta?.attachments).toHaveLength(1)
  })
})

describe('files.read.v1 strict workspaceFileScopeId methods', () => {
  it('operator files.list / stat / read / search forward exact WIRE_TABLE args and results', async () => {
    // Given the host and client fixtures for: files.list / stat / read / search forward exact WIRE_TABLE args and results
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const harness = await setup([CAP_FILES_READ])
    harness.gateway.handler = async () => ({ entries: [], truncated: false, path: '/w', absolutePath: '/w/a.txt', version: 'v1', bytes: 10, text: 'line', offset: 1, lines: 1, eof: true })
    await harness.connection.handleText(requestFrame(10, 'files.list', { workspaceFileScopeId: 's-1', path: '/w' }))
    expect(harness.gateway.lastArgs('workspaceFiles', 'list')).toEqual({ workspaceFileScopeId: 's-1', location: { path: '/w' } })

    await harness.connection.handleText(requestFrame(11, 'files.stat', { workspaceFileScopeId: 's-1', path: '/w/a.txt' }))
    expect(harness.gateway.lastArgs('workspaceFiles', 'stat')).toEqual({ workspaceFileScopeId: 's-1', location: { path: '/w/a.txt' } })

    await harness.connection.handleText(requestFrame(12, 'files.read', { workspaceFileScopeId: 's-1', path: '/w/a.txt', offset: 2, limit: 20 }))
    expect(harness.gateway.lastArgs('workspaceFiles', 'read')).toEqual({ workspaceFileScopeId: 's-1', location: { path: '/w/a.txt' }, range: { offset: 2, limit: 20 } })
    await harness.connection.handleText(requestFrame(13, 'files.read', { workspaceFileScopeId: 's-1', path: '/w/a.txt' }))
    expect(harness.gateway.lastArgs('workspaceFiles', 'read')).toEqual({ workspaceFileScopeId: 's-1', location: { path: '/w/a.txt' }, range: {} })

    await harness.connection.handleText(requestFrame(14, 'files.search', { workspaceFileScopeId: 's-1', path: '/w', query: ' TODO ' }))
    expect(harness.gateway.lastArgs('workspaceFiles', 'search')).toEqual({
      workspaceFileScopeId: 's-1',
      location: { path: '/w' },
      request: { query: 'TODO', excludedPaths: [], includeHidden: false, respectGitignore: true },
    })
    await harness.connection.handleText(requestFrame(15, 'files.search', { workspaceFileScopeId: 's-1', path: '/w', query: 'x', excludedPaths: ['node_modules'], includeHidden: true, respectGitignore: false }))
    expect((harness.gateway.lastArgs('workspaceFiles', 'search') as { location: { path: string }; request: unknown }).request).toEqual({
      query: 'x', excludedPaths: ['node_modules'], includeHidden: true, respectGitignore: false,
    })
  })

  it('operator files.readBytes decodes Uint8Array to bounded base64 with byte range options', async () => {

    // Given the host and client fixtures for: files.readBytes decodes Uint8Array to bounded base64 with byte range options

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = await setup([CAP_FILES_READ])
    const raw = new Uint8Array([0, 1, 2, 253, 254, 255])
    harness.gateway.handler = async () => ({ absolutePath: '/w/bin', version: 'v9', offset: 4, eof: false, data: raw })
    await harness.connection.handleText(requestFrame(10, 'files.readBytes', { workspaceFileScopeId: 's-1', path: '/w/bin', offset: 4, length: 6 }))
    expect(harness.gateway.lastArgs('workspaceFiles', 'readBytes')).toEqual({
      workspaceFileScopeId: 's-1',
      location: { path: '/w/bin' },
      options: { range: { offset: 4, length: 6 } },
    })
    expect(answerOf(harness, 10).r).toEqual({ absolutePath: '/w/bin', version: 'v9', offset: 4, eof: false, bytes: 6, data: Buffer.from(raw).toString('base64') })
  })

  it('operator strictly requires workspaceFileScopeId (never sessionId) and validates ranges/paths before RPC', async () => {

    // Given the host and client fixtures for: strictly requires workspaceFileScopeId (never sessionId) and validates ranges/paths before RPC

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = await setup([CAP_FILES_READ])
    const methods = ['files.list', 'files.read', 'files.stat', 'files.readBytes', 'files.search']
    for (const method of methods) {
      // Passing legacy sessionId alone must be refused.
      await harness.connection.handleText(requestFrame(20, method, { sessionId: 's-1', path: '/w', query: 'q' }))
      expect(answerOf(harness, 20).e?.code).toBe('invalid-args')
    }
    const invalid: Array<[string, Record<string, unknown>]> = [
      ['files.list', { workspaceFileScopeId: 's-1' }],
      ['files.read', { workspaceFileScopeId: 's-1', path: '/w', offset: -1 }],
      ['files.read', { workspaceFileScopeId: 's-1', path: '/w', limit: 0 }],
      ['files.read', { workspaceFileScopeId: 's-1', path: '/w', limit: 20_001 }],
      ['files.readBytes', { workspaceFileScopeId: 's-1', path: '/w', length: 0 }],
      ['files.readBytes', { workspaceFileScopeId: 's-1', path: '/w', length: FILES_READ_BYTES_MAX + 1 }],
      ['files.readBytes', { workspaceFileScopeId: 's-1', path: '/w', offset: 1.5 }],
      ['files.search', { workspaceFileScopeId: 's-1', path: '/w', query: '  ' }],
      ['files.search', { workspaceFileScopeId: 's-1', path: '/w', query: 'q', excludedPaths: Array.from({ length: FILES_SEARCH_MAX_EXCLUSIONS + 1 }, (_, i) => 'p' + String(i)) }],
      ['files.search', { workspaceFileScopeId: 's-1', path: '/w', query: 'q', includeHidden: 'yes' }],
    ]
    for (const [method, payload] of invalid) {
      await harness.connection.handleText(requestFrame(21, method, payload))
      expect(answerOf(harness, 21).e?.code).toBe('invalid-args')
    }
    expect(harness.gateway.invocations).toEqual([])
  })

  it('operator maps unmounted workspaceFiles to files-unavailable and preserves outside-workspace host refusal codes', async () => {

    // Given the host and client fixtures for: maps unmounted workspaceFiles to files-unavailable and preserves outside-workspace host refusal codes

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const unmounted = await setup([CAP_FILES_READ], { hasEndpoint: () => false })
    await unmounted.connection.handleText(requestFrame(10, 'files.list', { workspaceFileScopeId: 's-1', path: '/w' }))
    expect(answerOf(unmounted, 10).e?.code).toBe('files-unavailable')
    expect(unmounted.gateway.invocations).toEqual([])

    const harness = await setup([CAP_FILES_READ])
    harness.gateway.handler = async () => { const e = new Error('outside workspace') as Error & { code?: string }; e.code = 'workspace-file/outside-workspace'; throw e }
    await harness.connection.handleText(requestFrame(11, 'files.read', { workspaceFileScopeId: 's-1', path: '/etc/passwd' }))
    expect(answerOf(harness, 11).e?.code).toBe('workspace-file/outside-workspace')
  })

  it('operator writes bytes via files.writeBytes with create/replace, strict validation, single invoke, and capability gate', async () => {
    // Given a paired connection declaring files.write.v1
    const payload = Buffer.from('hello write', 'utf8').toString('base64')
    const harness = await setup(['files.write.v1'])
    harness.gateway.handler = async () => ({ absolutePath: '/ws/a.txt', version: 'v2', bytes: 11 })

    // When creating a file and replacing a file with baseVersion
    await harness.connection.handleText(requestFrame(20, 'files.writeBytes', {
      workspaceFileScopeId: 's-1',
      location: undefined,
      path: 'a.txt',
      data: payload,
      options: { kind: 'create' },
    }))
    // Then the four flat wire arguments and stat result match the contract
    expect(harness.gateway.lastArgs('workspaceFiles', 'writeBytes')).toEqual({
      workspaceFileScopeId: 's-1',
      location: { path: 'a.txt' },
      data: payload,
      options: { kind: 'create' },
    })
    expect(answerOf(harness, 20).r).toEqual({ absolutePath: '/ws/a.txt', version: 'v2', bytes: 11 })

    // Empty file content is valid on replace
    await harness.connection.handleText(requestFrame(21, 'files.writeBytes', {
      workspaceFileScopeId: 's-1',
      path: 'a.txt',
      data: '',
      options: { kind: 'replace', baseVersion: 'v2' },
    }))
    expect(harness.gateway.lastArgs('workspaceFiles', 'writeBytes')).toEqual({
      workspaceFileScopeId: 's-1',
      location: { path: 'a.txt' },
      data: '',
      options: { kind: 'replace', baseVersion: 'v2' },
    })

    // Host conflict, too-large, and not-regular-file errors pass through verbatim
    for (const [index, code] of ['workspace-file/conflict', 'workspace-file/too-large', 'workspace-file/not-regular-file'].entries()) {
      const reqId = 120 + index
      harness.gateway.handler = async () => { throw Object.assign(new Error(code), { code }) }
      await harness.connection.handleText(requestFrame(reqId, 'files.writeBytes', {
        workspaceFileScopeId: 's-1',
        path: 'a.txt',
        data: payload,
        options: { kind: 'replace', baseVersion: 'v1' },
      }))
      expect(answerOf(harness, reqId).e?.code).toBe(code)
    }

    // Invalid requests fail before reaching the gateway
    harness.gateway.invocations.length = 0
    for (const [index, bad] of [
      { sessionId: 's-1', path: 'a.txt', data: payload, options: { kind: 'create' } },
      { workspaceFileScopeId: 's-1', path: 'a.txt', data: 'not base64!!!', options: { kind: 'create' } },
      { workspaceFileScopeId: 's-1', path: 'a.txt', data: 'A'.repeat(6 * 1024 * 1024 + 4), options: { kind: 'create' } },
      { workspaceFileScopeId: 's-1', path: 'a.txt', data: payload, options: { kind: 'replace' } },
      { workspaceFileScopeId: 's-1', path: 'a.txt', data: payload, options: { kind: 'create', baseVersion: 'v1' } },
      { workspaceFileScopeId: 's-1', path: 'a.txt', data: payload, options: { kind: 'append' } },
    ].entries()) {
      const reqId = 130 + index
      await harness.connection.handleText(requestFrame(reqId, 'files.writeBytes', bad))
      expect(answerOf(harness, reqId).e?.code).toBe('invalid-args')
    }
    expect(harness.gateway.invocations).toEqual([])

    // Unauthorized subagent scope fails with 0 RPC
    harness.gateway.handler = async call => call.method === 'list' ? { items: [{ sessionId: 'kid', origin: 'subagent', parentSessionId: 'unknown-parent' }] } : []
    await harness.connection.handleText(requestFrame(24, 'session.list', {}))
    harness.gateway.invocations.length = 0
    await harness.connection.handleText(requestFrame(25, 'files.writeBytes', {
      workspaceFileScopeId: 'kid',
      path: 'a.txt',
      data: payload,
      options: { kind: 'create' },
    }))
    expect(answerOf(harness, 25).e?.code).toBe('session-not-followable')
    expect(harness.gateway.invocations).toEqual([])

    // Single write attempt — never blind-retry service-unavailable
    harness.gateway.handler = async () => { throw Object.assign(new Error('down'), { code: 'gateway/service-unavailable' }) }
    await harness.connection.handleText(requestFrame(26, 'files.writeBytes', {
      workspaceFileScopeId: 's-1',
      path: 'a.txt',
      data: payload,
      options: { kind: 'create' },
    }))
    expect(harness.gateway.countOf('workspaceFiles', 'writeBytes')).toBe(1)

    // Read-only capability cannot invoke writeBytes
    const readOnly = await setup([CAP_FILES_READ])
    await readOnly.connection.handleText(requestFrame(27, 'files.writeBytes', {
      workspaceFileScopeId: 's-1',
      path: 'a.txt',
      data: payload,
      options: { kind: 'create' },
    }))
    expect(answerOf(readOnly, 27).e?.code).toBe('unknown-method')

    // Older host without workspaceFiles/writeBytes reports files.write = false and refuses with files-unavailable
    const older = await setup(['files.write.v1', 'host.ops.v1'], { hasEndpoint: ep => ep === 'workspaceFiles/list' })
    await older.connection.handleText(requestFrame(28, 'host.readiness', {}))
    expect(((answerOf(older, 28).r as { domains: { files: { write: boolean } } }).domains.files.write)).toBe(false)
    await older.connection.handleText(requestFrame(29, 'files.writeBytes', {
      workspaceFileScopeId: 's-1',
      path: 'a.txt',
      data: payload,
      options: { kind: 'create' },
    }))
    expect(answerOf(older, 29).e?.code).toBe('files-unavailable')
    expect(older.gateway.invocations).toEqual([])
  })
})

describe('diagnostics.v1 diagnostics.link and plugins.list', () => {
  it('operator diagnostics.link reports host/link facts with gateway latency and no secrets, and plugins.list forwards pluginInventory/list', async () => {
    // Given the host and client fixtures for: diagnostics.link reports host/link facts with gateway latency and no secrets, and plugins.list forwards pluginInventory/list
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const present = new Set(['session/list', 'pluginInventory/list'])
    const harness = await setup([CAP_DIAGNOSTICS], { hostTag: 'ops-host', hasEndpoint: ep => present.has(ep) })
    harness.gateway.handler = async () => ({ items: [] })
    await harness.connection.handleText(requestFrame(10, 'diagnostics.link', {}))
    const link = answerOf(harness, 10).r as Record<string, unknown>
    expect(link).toMatchObject({ server: 'dsh-remote-bridge', minor: 24, proto: 1, hostTag: 'ops-host', paired: true, deviceId: 'dev_harness' })
    expect(link.gateway).toMatchObject({ ok: true })
    expect((link.endpoints as Record<string, boolean>).schedule).toBe(false)
    expect((link.endpoints as Record<string, boolean>).plugins).toBe(true)
    expect((link.endpoints as Record<string, boolean>).filesWrite).toBe(false)
    expect((link.endpoints as Record<string, boolean>).sessionDelete).toBe(false)

    const snapshot = { managementAvailable: true, entries: [{ moduleName: '@dsh/foo', enabled: true, fiberPhase: 'active' }] }
    harness.gateway.handler = async () => snapshot
    await harness.connection.handleText(requestFrame(11, 'plugins.list', {}))
    expect(answerOf(harness, 11).r).toEqual(snapshot)
    expect(harness.gateway.lastArgs('pluginInventory', 'list')).toEqual({})
    await harness.connection.handleText(requestFrame(12, 'plugins.list', { verbose: true }))
    expect(answerOf(harness, 12).e?.code).toBe('invalid-args')
  })

  it('operator reports gateway failure in diagnostics.link without throwing and maps unmounted plugins.list', async () => {

    // Given the host and client fixtures for: reports gateway failure in diagnostics.link without throwing and maps unmounted plugins.list

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = await setup([CAP_DIAGNOSTICS])
    harness.gateway.handler = async () => { throw new Error('gateway down') }
    await harness.connection.handleText(requestFrame(10, 'diagnostics.link', {}))
    expect(answerOf(harness, 10).ok).toBe(true)
    expect((answerOf(harness, 10).r as { gateway: { ok: boolean; errorCode?: string } }).gateway.ok).toBe(false)

    const unmounted = await setup([CAP_DIAGNOSTICS], { hasEndpoint: () => false })
    await unmounted.connection.handleText(requestFrame(11, 'plugins.list', {}))
    expect(answerOf(unmounted, 11).e?.code).toBe('plugins-unavailable')
    expect(unmounted.gateway.invocations).toEqual([])
  })
})
