import { describe, expect, it } from 'vitest'
import { isRecord } from '../src/host/harness-driver.ts'
import { AcpHarnessDriver } from '../src/host/harness-driver-acp.ts'
import { ClaudeStreamJsonHarnessDriver } from '../src/host/harness-driver-claude.ts'
import { CodexAppServerHarnessDriver } from '../src/host/harness-driver-codex.ts'
import { createHarnessDriver } from '../src/host/harness-driver-index.ts'
import { flushMicrotasks, makeAdapter, makeDriverFixture, type DriverFixture } from './driver-fake-stdio.ts'

function scriptAcpHandshake(
  fixture: DriverFixture,
  options: { sessionId?: string; configOptions?: unknown; close?: boolean } = {},
): void {
  fixture.stdio.onWrite((_line, parsed) => {
    if (!isRecord(parsed) || typeof parsed.method !== 'string') return
    if (parsed.method === 'initialize') {
      fixture.stdio.pushLine({
        jsonrpc: '2.0',
        id: parsed.id,
        result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: options.close === true ? { close: {} } : {} } },
      })
      return
    }
    if (parsed.method === 'session/new') {
      fixture.stdio.pushLine({
        jsonrpc: '2.0',
        id: parsed.id,
        result: {
          sessionId: options.sessionId ?? 'ses-1',
          ...(options.configOptions === undefined ? {} : { configOptions: options.configOptions }),
        },
      })
      return
    }
    if (parsed.method === 'session/set_config_option' || parsed.method === 'session/close') {
      fixture.stdio.pushLine({ jsonrpc: '2.0', id: parsed.id, result: {} })
    }
  })
}

describe('ACP harness driver', () => {
  it('operator completes the ACP handshake, captures the session id, and applies a pinned model', async () => {
    // Given an ACP agent that advertises a model selector and a profile pinning another model,
    const fixture = makeDriverFixture({ protocol: 'acp', profile: { model: 'kimi-k2' }, cwd: '/work/repo' })
    scriptAcpHandshake(fixture, {
      sessionId: 'ses-1',
      configOptions: [{
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'kimi-k1',
        options: [{ value: 'kimi-k1', name: 'Kimi K1' }, { value: 'kimi-k2', name: 'Kimi K2' }],
      }],
    })
    const driver = new AcpHarnessDriver(fixture.ctx)
    // When the driver starts,
    await driver.start()
    // Then the handshake creates a session, reports it once, and switches the model option.
    expect(driver.sessionId).toBe('ses-1')
    expect(fixture.recorded[0]).toEqual({ type: 'sessionId', sessionId: 'ses-1' })
    const frames = fixture.stdio.writtenFrames()
    expect(frames[0]).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false } },
        clientInfo: { name: 'dsh-agents', version: '1.0.0' },
      },
    })
    expect(frames[1]).toEqual({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/work/repo', mcpServers: [] } })
    expect(frames[2]).toEqual({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/set_config_option',
      params: { sessionId: 'ses-1', configId: 'model', value: 'kimi-k2' },
    })
  })

  it('operator refuses a model pin without an ACP model selector and accepts an already current model', async () => {
    // Given one ACP agent with no model selector and one whose current model already matches,
    const missing = makeDriverFixture({ protocol: 'acp', profile: { model: 'kimi-k2' } })
    scriptAcpHandshake(missing)
    const missingDriver = new AcpHarnessDriver(missing.ctx)
    const current = makeDriverFixture({ protocol: 'acp', profile: { model: 'Kimi K2' } })
    scriptAcpHandshake(current, {
      configOptions: [{
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'kimi-k2',
        options: [{ value: 'kimi-k2', name: 'Kimi K2' }, { value: 'kimi-k1', name: 'Kimi K1' }],
      }],
    })
    const currentDriver = new AcpHarnessDriver(current.ctx)
    // When each starts,
    await expect(missingDriver.start()).rejects.toThrow('the ACP agent does not advertise a model selector, so model pin "kimi-k2" cannot be applied')
    await currentDriver.start()
    // Then the missing selector is refused while the current match sends no config request.
    expect(current.stdio.writtenFrames().some(frame => frame.method === 'session/set_config_option')).toBe(false)
    expect(currentDriver.sessionId).toBe('ses-1')
  })

  it('operator streams ACP text and thought chunks and merges tool call updates', async () => {
    // Given a started ACP session,
    const fixture = makeDriverFixture({ protocol: 'acp' })
    scriptAcpHandshake(fixture)
    const driver = new AcpHarnessDriver(fixture.ctx)
    await driver.start()
    const promptWritten = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.method === 'session/prompt')
    const pending = driver.prompt('hello')
    const promptFrame = await promptWritten as Record<string, unknown>
    // When updates for this session and another session arrive,
    expect(promptFrame.params).toEqual({ sessionId: 'ses-1', prompt: [{ type: 'text', text: 'hello' }] })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hel' } } } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Think' } } } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo' } } } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses-1', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read file', kind: 'read', status: 'pending', rawInput: { path: 'a.ts' } } } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'file body' } }] } } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'other', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ignored' } } } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', id: promptFrame.id, result: { stopReason: 'end_turn' } })
    // Then deltas, tool upserts, and the accumulated outcome match the session.
    const outcome = await pending
    expect(outcome).toEqual({ ok: true, text: 'Hello', sessionId: 'ses-1' })
    expect(fixture.recorded.filter(event => event.type === 'delta')).toEqual([
      { type: 'delta', kind: 'assistant', text: 'Hel' },
      { type: 'delta', kind: 'thought', text: 'Think' },
      { type: 'delta', kind: 'assistant', text: 'lo' },
    ])
    const tools = fixture.recorded.filter(event => event.type === 'tool').map(event => event.tool)
    expect(tools).toEqual([
      { id: 't1', title: 'Read file', kind: 'read', status: 'pending', summary: '{"path":"a.ts"}' },
      { id: 't1', title: 'Read file', kind: 'read', status: 'completed', summary: '{"path":"a.ts"}', content: 'file body' },
    ])
  })

  it('operator maps ACP stop reasons to failed outcomes that name the reason', async () => {
    // Given a started ACP session,
    const fixture = makeDriverFixture({ protocol: 'acp' })
    scriptAcpHandshake(fixture)
    const driver = new AcpHarnessDriver(fixture.ctx)
    await driver.start()
    // When the agent stops turns with max_tokens, max_turn_requests, and refusal,
    for (const stopReason of ['max_tokens', 'max_turn_requests', 'refusal']) {
      const written = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.method === 'session/prompt')
      const pending = driver.prompt('turn ' + stopReason)
      const request = await written as Record<string, unknown>
      fixture.stdio.pushLine({ jsonrpc: '2.0', id: request.id, result: { stopReason } })
      const outcome = await pending
      // Then each failed outcome names its stop reason.
      expect(outcome.ok).toBe(false)
      expect(outcome.error).toContain(stopReason)
      expect(outcome.sessionId).toBe('ses-1')
    }
  })

  it('operator rejects a concurrent ACP prompt and supports a second turn after the first settles', async () => {
    // Given a started ACP session with a running turn,
    const fixture = makeDriverFixture({ protocol: 'acp' })
    scriptAcpHandshake(fixture)
    const driver = new AcpHarnessDriver(fixture.ctx)
    await driver.start()
    const firstWritten = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.method === 'session/prompt')
    const first = driver.prompt('one')
    const firstFrame = await firstWritten as Record<string, unknown>
    // When a second prompt is attempted concurrently and the first turn then completes,
    await expect(driver.prompt('two')).rejects.toThrow('a turn is already running')
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first' } } } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', id: firstFrame.id, result: { stopReason: 'end_turn' } })
    expect(await first).toEqual({ ok: true, text: 'first', sessionId: 'ses-1' })
    // Then the follow-up turn starts fresh and resolves on its own response.
    const secondWritten = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.method === 'session/prompt')
    const second = driver.prompt('two')
    const secondFrame = await secondWritten as Record<string, unknown>
    expect(secondFrame.params).toEqual({ sessionId: 'ses-1', prompt: [{ type: 'text', text: 'two' }] })
    fixture.stdio.pushLine({ jsonrpc: '2.0', id: secondFrame.id, result: { stopReason: 'end_turn' } })
    expect(await second).toEqual({ ok: true, text: '', sessionId: 'ses-1' })
  })

  it('operator reports ACP permission requests and responds with the selected option', async () => {
    // Given a started ACP session with a running turn,
    const fixture = makeDriverFixture({ protocol: 'acp' })
    scriptAcpHandshake(fixture)
    const driver = new AcpHarnessDriver(fixture.ctx)
    await driver.start()
    const promptWritten = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.method === 'session/prompt')
    const pending = driver.prompt('run')
    const promptFrame = await promptWritten as Record<string, unknown>
    // When the agent requests permission with typed and unknown option kinds,
    fixture.stdio.pushLine({
      jsonrpc: '2.0',
      id: 77,
      method: 'session/request_permission',
      params: {
        sessionId: 'ses-1',
        toolCall: { title: 'Run command', kind: 'execute', rawInput: { command: 'ls' } },
        options: [
          { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'always-1', name: 'Always', kind: 'allow_always' },
          { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
          { optionId: 'weird', name: 'Weird', kind: 'unknown-kind' },
        ],
      },
    })
    await flushMicrotasks()
    // Then the view advertises the ACP options and respondPermission sends the selected outcome.
    expect(fixture.recorded.find(event => event.type === 'permission')).toEqual({
      type: 'permission',
      request: {
        requestId: '77',
        title: 'Run command',
        summary: 'execute',
        options: [
          { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'always-1', name: 'Always', kind: 'allow_always' },
          { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
          { optionId: 'weird', name: 'Weird', kind: 'reject_once' },
        ],
      },
    })
    const responseWrite = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.id === 77)
    driver.respondPermission('77', { optionId: 'always-1' })
    driver.respondPermission('unknown-id', { optionId: 'allow-1' })
    const response = await responseWrite as Record<string, unknown>
    expect(response.result).toEqual({ outcome: { outcome: 'selected', optionId: 'always-1' } })
    // When a second permission request stays pending until the turn ends,
    fixture.stdio.pushLine({
      jsonrpc: '2.0',
      id: 78,
      method: 'session/request_permission',
      params: { sessionId: 'ses-1', toolCall: { title: 'Write file' }, options: [{ optionId: 'ok', name: 'OK', kind: 'allow_once' }] },
    })
    await flushMicrotasks()
    const cancelledWrite = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.id === 78)
    fixture.stdio.pushLine({ jsonrpc: '2.0', id: promptFrame.id, result: { stopReason: 'end_turn' } })
    expect(await pending).toEqual({ ok: true, text: '', sessionId: 'ses-1' })
    // Then the leftover permission is answered as cancelled.
    const cancelled = await cancelledWrite as Record<string, unknown>
    expect(cancelled.result).toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('operator cancels an ACP turn with session/cancel and settles it as aborted', async () => {
    // Given a started ACP session with a running turn,
    const fixture = makeDriverFixture({ protocol: 'acp' })
    scriptAcpHandshake(fixture)
    const driver = new AcpHarnessDriver(fixture.ctx)
    await driver.start()
    const promptWritten = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.method === 'session/prompt')
    const pending = driver.prompt('stop me')
    const promptFrame = await promptWritten as Record<string, unknown>
    const cancelWritten = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.method === 'session/cancel')
    // When cancel is requested,
    await driver.cancel()
    // Then session/cancel is notified and the cancelled stop reason settles the turn as aborted.
    const cancelFrame = await cancelWritten as Record<string, unknown>
    expect(cancelFrame.params).toEqual({ sessionId: 'ses-1' })
    fixture.stdio.pushLine({ jsonrpc: '2.0', id: promptFrame.id, result: { stopReason: 'cancelled' } })
    expect(await pending).toEqual({ ok: false, aborted: true, text: '', error: 'the harness turn was cancelled', sessionId: 'ses-1' })
    const lineCount = fixture.stdio.lines.length
    await driver.cancel()
    expect(fixture.stdio.lines.length).toBe(lineCount)
    // When a later turn is aborted through its AbortSignal,
    const controller = new AbortController()
    const secondWritten = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.method === 'session/prompt')
    const second = driver.prompt('abort me', controller.signal)
    const secondFrame = await secondWritten as Record<string, unknown>
    const secondCancel = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.method === 'session/cancel')
    controller.abort()
    await secondCancel
    fixture.stdio.pushLine({ jsonrpc: '2.0', id: secondFrame.id, result: { stopReason: 'end_turn' } })
    // Then the aborted flag still settles the turn as cancelled.
    expect(await second).toMatchObject({ ok: false, aborted: true, error: 'the harness turn was cancelled' })
  })

  it('operator settles an ACP prompt with the exit detail when the harness exits mid-turn', async () => {
    // Given a started ACP session with a running turn,
    const fixture = makeDriverFixture({ protocol: 'acp' })
    scriptAcpHandshake(fixture)
    const driver = new AcpHarnessDriver(fixture.ctx)
    await driver.start()
    const promptWritten = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.method === 'session/prompt')
    const pending = driver.prompt('run long')
    await promptWritten
    fixture.stdio.pushStderr('acp crashed hard\n')
    // When the process exits,
    fixture.stdio.exit({ code: 2 })
    // Then the prompt settles with the exit code and stderr tail.
    const outcome = await pending
    expect(outcome.ok).toBe(false)
    expect(outcome.text).toBe('')
    expect(outcome.aborted).toBeUndefined()
    expect(outcome.error).toContain('the harness process exited')
    expect(outcome.error).toContain('exit code 2')
    expect(outcome.error).toContain('acp crashed hard')
    expect(outcome.sessionId).toBe('ses-1')
  })

  it('operator answers unsupported ACP server requests with method-not-found', async () => {
    // Given a started ACP session,
    const fixture = makeDriverFixture({ protocol: 'acp' })
    scriptAcpHandshake(fixture)
    const driver = new AcpHarnessDriver(fixture.ctx)
    await driver.start()
    // When the agent sends a server request the driver does not support,
    const responseWrite = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.id === 91)
    fixture.stdio.pushLine({ jsonrpc: '2.0', id: 91, method: 'fs/read_text_file', params: { path: '/x' } })
    // Then the JSON-RPC error response reports method-not-found.
    const response = await responseWrite as Record<string, unknown>
    expect(response.error).toEqual({ code: -32601, message: 'dsh-agents does not support this server request' })
  })

  it('operator closes the ACP session and the stdio transport', async () => {
    // Given a started ACP session whose agent advertised session/close,
    const fixture = makeDriverFixture({ protocol: 'acp' })
    scriptAcpHandshake(fixture, { close: true })
    const driver = new AcpHarnessDriver(fixture.ctx)
    await driver.start()
    // When the driver closes twice,
    await driver.close()
    await driver.close()
    // Then session/close is requested once and stdio.close runs once.
    expect(fixture.stdio.writtenFrames().filter(frame => frame.method === 'session/close')).toHaveLength(1)
    expect(fixture.stdio.writtenFrames().find(frame => frame.method === 'session/close')).toMatchObject({ params: { sessionId: 'ses-1' } })
    expect(fixture.stdio.closeCount).toBe(1)
    // Given an agent without the close capability, When it closes, Then no session/close is sent.
    const plain = makeDriverFixture({ protocol: 'acp' })
    scriptAcpHandshake(plain)
    const plainDriver = new AcpHarnessDriver(plain.ctx)
    await plainDriver.start()
    await plainDriver.close()
    expect(plain.stdio.writtenFrames().some(frame => frame.method === 'session/close')).toBe(false)
    expect(plain.stdio.closeCount).toBe(1)
  })
})

describe('harness driver factory', () => {
  it('operator creates the driver named by the adapter protocol kind and refuses a missing protocol', () => {
    // Given fixtures for each protocol and one adapter without a protocol,
    const acpDriver = createHarnessDriver(makeDriverFixture({ protocol: 'acp' }).ctx)
    const claudeDriver = createHarnessDriver(makeDriverFixture({ protocol: 'claude-stream-json' }).ctx)
    const codexDriver = createHarnessDriver(makeDriverFixture({ protocol: 'codex-app-server' }).ctx)
    const fixture = makeDriverFixture({ protocol: 'acp' })
    const adapter = makeAdapter(undefined)
    // When the factory selects a driver and an adapter carries no protocol,
    expect(acpDriver).toBeInstanceOf(AcpHarnessDriver)
    expect(claudeDriver).toBeInstanceOf(ClaudeStreamJsonHarnessDriver)
    expect(codexDriver).toBeInstanceOf(CodexAppServerHarnessDriver)
    expect(acpDriver.kind).toBe('acp')
    expect(claudeDriver.kind).toBe('claude-stream-json')
    expect(codexDriver.kind).toBe('codex-app-server')
    // Then the missing protocol is refused with the documented error.
    expect(() => createHarnessDriver({ ...fixture.ctx, adapter })).toThrow('the adapter declares no persistent streaming protocol')
  })
})