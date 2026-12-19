import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentsError } from '../src/core/errors.ts'
import { HarnessAdapterRegistry, type HarnessAdapter } from '../src/host/harness-adapter.ts'
import { HarnessHostService } from '../src/host/harness-service.ts'

const agentSource = "let buf = ''\nlet promptId = null\nlet pendingPermission = false\nlet permissionSeq = 0\nlet currentModel = 'default-model'\nlet sessionClosed = false\nconst send = (value) => { process.stdout.write(JSON.stringify(value) + '\\n') }\nfunction finishPrompt() {\n  if (pendingPermission) {\n    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'file read' } }] } } })\n    pendingPermission = false\n  }\n  if (promptId !== null) { send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } }); promptId = null }\n}\nfunction handle(msg) {\n  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } }); return }\n  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-session-1', configOptions: [{ type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: 'default-model', options: [{ value: 'default-model', name: 'Default' }, { value: 'fast-model', name: 'Fast' }] }] } }); return }\n  if (msg.method === 'session/set_config_option') { const next = String(msg.params.value); if (next !== 'default-model' && next !== 'fast-model') { send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown model ' + next } }); return } currentModel = next; send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } }); return }\n  if (msg.method === 'session/prompt') {\n    promptId = msg.id\n    const text = msg.params.prompt.map((block) => block.text).join('')\n    if (text === 'slow') { send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'working slowly' } } } }); return }\n    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking about ' + text } } } })\n    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo: ' } } } })\n    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text + '|model:' + currentModel } } } })\n    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Read file', kind: 'read', status: 'in_progress' } } })\n    if (text.includes('ask')) {\n      permissionSeq += 1\n      pendingPermission = true\n      send({ jsonrpc: '2.0', id: 'perm-' + permissionSeq, method: 'session/request_permission', params: { sessionId: 'acp-session-1', toolCall: { toolCallId: 'tool-1', title: 'Read file' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } })\n      return\n    }\n    finishPrompt()\n    return\n  }\n  if (msg.method === 'session/cancel') { if (promptId !== null) { send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } }); promptId = null } send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'failed' } } }); return }\n  if (msg.method === 'session/close') { sessionClosed = true; send({ jsonrpc: '2.0', id: msg.id, result: {} }); return }\n}\nprocess.stdin.on('data', (chunk) => {\n  buf += chunk.toString('utf8')\n  let index = buf.indexOf('\\n')\n  while (index >= 0) {\n    const line = buf.slice(0, index).trim()\n    buf = buf.slice(index + 1)\n    if (line !== '') {\n      const msg = JSON.parse(line)\n      if (msg.method === undefined && msg.id !== undefined) { if (pendingPermission && msg.result !== undefined && msg.result.outcome !== undefined) finishPrompt() }\n      else handle(msg)\n    }\n    index = buf.indexOf('\\n')\n  }\n})\nprocess.stdin.on('end', () => { if (sessionClosed) process.exit(0); process.exit(0) })\nsetInterval(() => undefined, 60_000)"

const roots: string[] = []
const services: HarnessHostService[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-stream-e2e-'))
  roots.push(dir)
  return dir
}

function acpAdapter(): HarnessAdapter {
  return {
    id: 'acp-fake',
    label: 'Fake ACP',
    description: 'A fake ACP CLI used by the streaming end-to-end test',
    defaultCommand: 'unused',
    invocation: () => ({ argv: ['unused'] }),
    interpret: () => ({ ok: true, text: '' }),
    protocol: { kind: 'acp', launch: () => ({ argv: [process.execPath, scriptPath] }) },
  }
}

let scriptPath = ''

function ensureScript(): string {
  if (scriptPath === '') {
    const dir = tempDir()
    scriptPath = join(dir, 'fake-acp-agent.mjs')
    writeFileSync(scriptPath, agentSource, 'utf8')
  }
  return scriptPath
}

function build(): { service: HarnessHostService; dir: string } {
  ensureScript()
  const dir = tempDir()
  const adapters = new HarnessAdapterRegistry()
  adapters.register(acpAdapter())
  const service = new HarnessHostService({ dir, adapters, sessionIdleTtlMs: 600_000, sessionClosedTtlMs: 600_000 })
  services.push(service)
  return { service, dir }
}

async function codeOf(action: () => unknown): Promise<string> {
  try {
    await action()
  } catch (error) {
    if (error instanceof AgentsError) return error.code
    throw error
  }
  throw new Error('the operation did not refuse')
}

afterEach(() => {
  for (const service of services.splice(0)) service.dispose()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
  scriptPath = ''
})

describe('ACP streaming end to end', () => {
  it('operator streams ACP updates through a real local process, applies the model pin and answers a manual permission', async () => {
    // Given a fake ACP agent process and a manual profile pinning a model, When a turn asks for permission, Then updates stream, the model option applies and the answered permission lets the turn finish.
    const { service } = build()
    const profile = service.save({ name: 'ACP fake', adapter: 'acp-fake', permissions: 'manual', model: 'fast-model' })
    const handle = await service.openSession(profile, { parentSessionId: 'parent-e2e', callId: 'call-e2e' })
    expect(service.live({ callId: 'call-e2e' })[0]).toMatchObject({ status: 'idle', nativeSessionId: 'acp-session-1', protocol: 'acp' })
    const turn = service.runSessionTurn(handle.id, 'please ask me')
    await vi.waitFor(() => { expect(service.live({ id: handle.id })[0]?.status).toBe('waiting-permission') })
    const waiting = service.live({ id: handle.id })[0]!
    expect(waiting.permission).toMatchObject({ requestId: 'perm-1', title: 'Read file' })
    expect(waiting.transcript.some(entry => entry.kind === 'thought' && entry.text.includes('thinking about please ask me'))).toBe(true)
    expect(waiting.transcript.some(entry => entry.kind === 'assistant' && entry.text.includes('|model:fast-model'))).toBe(true)
    expect(waiting.transcript.some(entry => entry.kind === 'tool' && entry.tool?.id === 'tool-1' && entry.tool.status === 'in_progress')).toBe(true)
    await service.respondPermission(handle.id, 'perm-1', 'allow')
    const outcome = await turn
    expect(outcome).toMatchObject({ ok: true })
    expect(outcome.text).toContain('echo: please ask me|model:fast-model')
    const settled = service.live({ id: handle.id })[0]!
    expect(settled.status).toBe('idle')
    expect(settled.canFollowUp).toBe(true)
    expect(settled.transcript.find(entry => entry.kind === 'tool')?.tool).toMatchObject({ status: 'completed', content: 'file read' })
  })

  it('operator sends a follow-up through the same ACP session and cancels a slow turn without closing it', async () => {
    // Given a finished ACP turn, When a follow-up runs and a later turn is cancelled, Then the follow-up echoes, the cancel settles aborted and the session remains usable.
    const { service } = build()
    const profile = service.save({ name: 'ACP fake', adapter: 'acp-fake' })
    const handle = await service.openSession(profile)
    const first = service.runSessionTurn(handle.id, 'one')
    expect((await first).text).toBe('echo: one|model:default-model')
    const snapshot = service.message(handle.id, 'two')
    expect(snapshot.status).toBe('running')
    await vi.waitFor(() => { expect(service.live({ id: handle.id })[0]?.status).toBe('idle') })
    const afterTwo = service.live({ id: handle.id })[0]!
    expect(afterTwo.transcript.filter(entry => entry.kind === 'assistant').map(entry => entry.text)).toEqual(['echo: one|model:default-model', 'echo: two|model:default-model'])
    const slow = service.runSessionTurn(handle.id, 'slow')
    await vi.waitFor(() => {
      expect(service.live({ id: handle.id })[0]?.transcript.some(entry => entry.kind === 'thought' && entry.text === 'working slowly')).toBe(true)
    })
    await service.cancelSession(handle.id)
    const cancelled = await slow
    expect(cancelled).toMatchObject({ ok: false, aborted: true })
    expect(service.live({ id: handle.id })[0]?.status).toBe('idle')
    const again = service.runSessionTurn(handle.id, 'three')
    expect((await again).text).toBe('echo: three|model:default-model')
  })

  it('operator auto-approves ACP permissions in auto mode and refuses an unknown model pin', async () => {
    // Given an auto profile, When the agent asks for permission, Then the turn finishes without parking; a model pin the agent cannot match refuses the start.
    const { service } = build()
    const auto = service.save({ name: 'ACP auto', adapter: 'acp-fake' })
    const handle = await service.openSession(auto)
    const outcome = await service.runSessionTurn(handle.id, 'ask auto')
    expect(outcome).toMatchObject({ ok: true })
    expect(service.live({ id: handle.id })[0]?.transcript.find(entry => entry.kind === 'tool')?.tool?.status).toBe('completed')
    const bad = service.save({ id: 'bad-model', name: 'ACP bad', adapter: 'acp-fake', model: 'missing-model' })
    expect(await codeOf(() => service.openSession(bad))).toBe('harness-start-failed')
  })
})
