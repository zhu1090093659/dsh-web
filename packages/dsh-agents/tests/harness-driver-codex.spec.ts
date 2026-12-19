import { describe, expect, it } from 'vitest'
import { isRecord } from '../src/host/harness-driver.ts'
import { CodexAppServerHarnessDriver } from '../src/host/harness-driver-codex.ts'
import { flushMicrotasks, makeDriverFixture, type DriverFixture } from './driver-fake-stdio.ts'

function scriptCodexHandshake(
  fixture: DriverFixture,
  options: { threadId?: string; interrupt?: 'ok' | 'error' } = {},
): void {
  let turnCounter = 0
  fixture.stdio.onWrite((_line, parsed) => {
    if (!isRecord(parsed) || typeof parsed.method !== 'string') return
    if (parsed.method === 'initialize') {
      fixture.stdio.pushLine({ jsonrpc: '2.0', id: parsed.id, result: {} })
      return
    }
    if (parsed.method === 'thread/start') {
      fixture.stdio.pushLine({ jsonrpc: '2.0', id: parsed.id, result: { thread: { id: options.threadId ?? 'thr-1' } } })
      return
    }
    if (parsed.method === 'turn/start') {
      turnCounter += 1
      fixture.stdio.pushLine({ jsonrpc: '2.0', id: parsed.id, result: { turn: { id: 'turn-' + String(turnCounter) } } })
      return
    }
    if (parsed.method === 'turn/interrupt') {
      if (options.interrupt === 'error') {
        fixture.stdio.pushLine({ jsonrpc: '2.0', id: parsed.id, error: { code: -32000, message: 'cannot interrupt' } })
      } else {
        fixture.stdio.pushLine({ jsonrpc: '2.0', id: parsed.id, result: {} })
      }
    }
  })
}

describe('Codex app-server harness driver', () => {
  it('operator completes the Codex handshake with manual and auto permission policies', async () => {
    // Given a Codex profile in manual mode with a pinned model,
    const manual = makeDriverFixture({ protocol: 'codex-app-server', profile: { model: 'gpt-5-codex', permissions: 'manual' }, cwd: '/repo' })
    scriptCodexHandshake(manual)
    const manualDriver = new CodexAppServerHarnessDriver(manual.ctx)
    // When the driver starts,
    await manualDriver.start()
    // Then initialize and thread/start carry the manual approval policy and sandbox.
    expect(manualDriver.sessionId).toBe('thr-1')
    expect(manual.recorded[0]).toEqual({ type: 'sessionId', sessionId: 'thr-1' })
    const frames = manual.stdio.writtenFrames()
    expect(frames[0]).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'dsh-agents', title: 'DSH Agents', version: '1.0.0' }, capabilities: { experimentalApi: false } },
    })
    expect(frames[1]).toEqual({ jsonrpc: '2.0', method: 'initialized' })
    expect(frames[2]).toEqual({
      jsonrpc: '2.0',
      id: 2,
      method: 'thread/start',
      params: { cwd: '/repo', model: 'gpt-5-codex', approvalPolicy: 'on-request', sandbox: 'workspace-write' },
    })
    // Given an auto-mode profile without a model, When it starts,
    const auto = makeDriverFixture({ protocol: 'codex-app-server', cwd: '/repo' })
    scriptCodexHandshake(auto)
    const autoDriver = new CodexAppServerHarnessDriver(auto.ctx)
    await autoDriver.start()
    // Then thread/start omits the model and uses never plus danger-full-access.
    expect(auto.stdio.writtenFrames().find(frame => frame.method === 'thread/start')).toEqual({
      jsonrpc: '2.0',
      id: 2,
      method: 'thread/start',
      params: { cwd: '/repo', approvalPolicy: 'never', sandbox: 'danger-full-access' },
    })
  })

  it('operator refuses a Codex thread start that returns no thread id', async () => {
    // Given a Codex server whose thread/start result carries no thread id,
    const fixture = makeDriverFixture({ protocol: 'codex-app-server' })
    fixture.stdio.onWrite((_line, parsed) => {
      if (!isRecord(parsed) || typeof parsed.method !== 'string') return
      if (parsed.method === 'initialize') fixture.stdio.pushLine({ jsonrpc: '2.0', id: parsed.id, result: {} })
      else if (parsed.method === 'thread/start') fixture.stdio.pushLine({ jsonrpc: '2.0', id: parsed.id, result: {} })
    })
    const driver = new CodexAppServerHarnessDriver(fixture.ctx)
    // When start runs, Then it is refused.
    await expect(driver.start()).rejects.toThrow('the Codex app-server did not return a thread id')
  })

  it('operator streams Codex deltas, maps tool items, and settles each turn with its assistant text', async () => {
    // Given a started Codex session,
    const fixture = makeDriverFixture({ protocol: 'codex-app-server' })
    scriptCodexHandshake(fixture)
    const driver = new CodexAppServerHarnessDriver(fixture.ctx)
    await driver.start()
    // When a prompt starts and notifications arrive for this thread and another,
    const pending = driver.prompt('do it')
    expect(fixture.stdio.writtenFrames().find(frame => frame.method === 'turn/start')).toEqual({
      jsonrpc: '2.0',
      id: 3,
      method: 'turn/start',
      params: { threadId: 'thr-1', input: [{ type: 'text', text: 'do it' }] },
    })
    await expect(driver.prompt('busy')).rejects.toThrow('a turn is already running')
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId: 'turn-1', itemId: 'item-1', delta: 'Hello ' } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId: 'turn-1', itemId: 'item-1', delta: 'world' } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'item/reasoning/textDelta', params: { threadId: 'thr-1', turnId: 'turn-1', itemId: 'r-1', delta: 'Thinking' } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'item/started', params: { threadId: 'thr-1', turnId: 'turn-1', item: { type: 'commandExecution', id: 'cmd-1', command: 'ls -la', cwd: '/repo', status: 'inProgress' } } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr-1', turnId: 'turn-1', item: { type: 'commandExecution', id: 'cmd-1', command: 'ls -la', cwd: '/repo', status: 'completed', exitCode: 0, aggregatedOutput: 'total 0\nfile' } } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr-1', turnId: 'turn-1', item: { type: 'agentMessage', id: 'item-1', text: 'Hello world' } } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr-1', turnId: 'turn-1', item: { type: 'reasoning', id: 'r-1', content: ['Thinking more'] } } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr-1', turnId: 'turn-1', item: { type: 'reasoning', id: 'r-2', content: ['No deltas'] } } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'other', turnId: 'turn-9', itemId: 'item-9', delta: 'ignored' } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'other', turnId: 'turn-9', item: { type: 'agentMessage', id: 'item-9', text: 'ignored' } } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed' } } })
    // Then deltas, tool views, and assistant text follow the thread filter and merge by item.
    expect(await pending).toEqual({ ok: true, text: 'Hello world', sessionId: 'thr-1' })
    expect(fixture.recorded.filter(event => event.type === 'delta')).toEqual([
      { type: 'delta', kind: 'assistant', text: 'Hello ' },
      { type: 'delta', kind: 'assistant', text: 'world' },
      { type: 'delta', kind: 'thought', text: 'Thinking' },
    ])
    expect(fixture.recorded.filter(event => event.type === 'assistant')).toEqual([{ type: 'assistant', text: 'Hello world' }])
    expect(fixture.recorded.filter(event => event.type === 'thought')).toEqual([{ type: 'thought', text: 'No deltas' }])
    expect(fixture.recorded.filter(event => event.type === 'tool').map(event => event.tool)).toEqual([
      { id: 'cmd-1', title: 'ls -la', kind: 'commandExecution', status: 'in_progress', summary: 'cwd: /repo' },
      { id: 'cmd-1', title: 'ls -la', kind: 'commandExecution', status: 'completed', summary: 'cwd: /repo', content: 'total 0\nfile' },
    ])
    // When a second turn completes without new assistant text,
    const second = driver.prompt('again')
    expect(fixture.stdio.writtenFrames().findLast(frame => frame.method === 'turn/start')).toMatchObject({
      params: { threadId: 'thr-1', input: [{ type: 'text', text: 'again' }] },
    })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-2', status: 'completed' } } })
    // Then the outcome text resets per turn.
    expect(await second).toEqual({ ok: true, text: '', sessionId: 'thr-1' })
  })

  it('operator reports Codex approvals, answers unsupported requests, and settles interruptions', async () => {
    // Given a started Codex session with a running turn,
    const fixture = makeDriverFixture({ protocol: 'codex-app-server' })
    scriptCodexHandshake(fixture)
    const driver = new CodexAppServerHarnessDriver(fixture.ctx)
    await driver.start()
    const pending = driver.prompt('ship it')
    // When the server asks for command approval,
    fixture.stdio.pushLine({
      jsonrpc: '2.0',
      id: 5,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thr-1', turnId: 'turn-1', itemId: 'cmd-1', command: 'rm -rf build', cwd: '/repo', reason: 'delete build dir' },
    })
    await flushMicrotasks()
    // Then the permission view carries the command, context, and four decisions,
    expect(fixture.recorded.find(event => event.type === 'permission')).toEqual({
      type: 'permission',
      request: {
        requestId: '5',
        title: 'rm -rf build',
        summary: 'cwd: /repo · delete build dir · item: cmd-1',
        options: [
          { optionId: 'accept', name: 'Accept', kind: 'allow_once' },
          { optionId: 'acceptForSession', name: 'Accept for session', kind: 'allow_always' },
          { optionId: 'decline', name: 'Decline', kind: 'reject_once' },
          { optionId: 'cancel', name: 'Cancel', kind: 'reject_always' },
        ],
      },
    })
    // When the host chooses acceptForSession,
    const firstWrite = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.id === 5)
    driver.respondPermission('5', { optionId: 'acceptForSession' })
    // Then the JSON-RPC response carries that decision.
    expect(await firstWrite).toMatchObject({ result: { decision: 'acceptForSession' } })
    // When a file-change approval arrives and is declined,
    fixture.stdio.pushLine({
      jsonrpc: '2.0',
      id: 6,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'thr-1', turnId: 'turn-1', itemId: 'patch-1', reason: 'apply patch' },
    })
    await flushMicrotasks()
    expect(fixture.recorded.findLast(event => event.type === 'permission')).toMatchObject({
      type: 'permission',
      request: { requestId: '6', title: 'File change approval' },
    })
    const secondWrite = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.id === 6)
    driver.respondPermission('6', { optionId: 'decline' })
    expect(await secondWrite).toMatchObject({ result: { decision: 'decline' } })
    // When an unsupported server request arrives,
    const unsupportedWrite = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.id === 7)
    fixture.stdio.pushLine({ jsonrpc: '2.0', id: 7, method: 'item/tool/requestUserInput', params: { threadId: 'thr-1', turnId: 'turn-1', itemId: 'cmd-1' } })
    // Then it is answered with the JSON-RPC method-not-found error.
    expect(await unsupportedWrite).toMatchObject({ error: { code: -32601, message: 'dsh-agents does not support this server request' } })
    // When a pending approval is cancelled and the turn is interrupted,
    fixture.stdio.pushLine({
      jsonrpc: '2.0',
      id: 8,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thr-1', turnId: 'turn-1', itemId: 'cmd-2', command: 'ls' },
    })
    await flushMicrotasks()
    const cancelApprovalWrite = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.id === 8)
    const interruptWrite = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.method === 'turn/interrupt')
    await driver.cancel()
    // Then the approval resolves as cancel and turn/interrupt carries thread and turn ids.
    expect(await cancelApprovalWrite).toMatchObject({ result: { decision: 'cancel' } })
    expect(await interruptWrite).toMatchObject({ params: { threadId: 'thr-1', turnId: 'turn-1' } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'interrupted' } } })
    // Then the turn settles aborted.
    expect(await pending).toEqual({ ok: false, aborted: true, text: '', error: 'the harness turn was cancelled', sessionId: 'thr-1' })
    // When cancel is called with no active turn, Then no extra interrupt is sent.
    const lineCount = fixture.stdio.lines.length
    await driver.cancel()
    expect(fixture.stdio.lines.length).toBe(lineCount)
  })

  it('operator records Codex error notifications and fails the turn when it completes failed', async () => {
    // Given a started Codex session with a running turn,
    const fixture = makeDriverFixture({ protocol: 'codex-app-server' })
    scriptCodexHandshake(fixture)
    const driver = new CodexAppServerHarnessDriver(fixture.ctx)
    await driver.start()
    const pending = driver.prompt('go')
    let settled = false
    void pending.then(() => { settled = true })
    // When a retryable error arrives and then a non-retryable one,
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'error', params: { threadId: 'thr-1', turnId: 'turn-1', error: { message: 'retry soon' }, willRetry: true } })
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'error', params: { threadId: 'thr-1', turnId: 'turn-1', error: { message: 'rate limited' }, willRetry: false } })
    await flushMicrotasks()
    // Then the error does not settle the turn itself,
    expect(settled).toBe(false)
    // When the turn completes failed without its own error,
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'failed' } } })
    // Then the recorded last error becomes the outcome error.
    expect(await pending).toEqual({ ok: false, text: '', error: 'rate limited', sessionId: 'thr-1' })
    // When another turn completes failed with its own error,
    const second = driver.prompt('again')
    fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-2', status: 'failed', error: { message: 'model overloaded' } } } })
    // Then the turn error wins over the recorded notification.
    expect(await second).toEqual({ ok: false, text: '', error: 'model overloaded', sessionId: 'thr-1' })
  })

  it('operator settles a cancelled Codex turn as aborted when turn/interrupt errors', async () => {
    // Given a started Codex session whose interrupt request is refused,
    const fixture = makeDriverFixture({ protocol: 'codex-app-server' })
    scriptCodexHandshake(fixture, { interrupt: 'error' })
    const driver = new CodexAppServerHarnessDriver(fixture.ctx)
    await driver.start()
    const pending = driver.prompt('go')
    // When cancel is called and no turn/completed arrives,
    await driver.cancel()
    await flushMicrotasks()
    // Then the turn settles as aborted with the interrupt error.
    expect(await pending).toEqual({ ok: false, aborted: true, text: '', error: 'cannot interrupt', sessionId: 'thr-1' })
  })

  it('operator fails the prompt when the Codex turn cannot start', async () => {
    // Given a Codex server whose thread/start returns a threadId field and whose turn/start fails,
    const fixture = makeDriverFixture({ protocol: 'codex-app-server' })
    fixture.stdio.onWrite((_line, parsed) => {
      if (!isRecord(parsed) || typeof parsed.method !== 'string') return
      if (parsed.method === 'initialize') fixture.stdio.pushLine({ jsonrpc: '2.0', id: parsed.id, result: {} })
      else if (parsed.method === 'thread/start') fixture.stdio.pushLine({ jsonrpc: '2.0', id: parsed.id, result: { threadId: 'thr-2' } })
      else if (parsed.method === 'turn/start') fixture.stdio.pushLine({ jsonrpc: '2.0', id: parsed.id, error: { code: -32000, message: 'thread not found' } })
    })
    const driver = new CodexAppServerHarnessDriver(fixture.ctx)
    await driver.start()
    expect(driver.sessionId).toBe('thr-2')
    // When a prompt is sent, Then the turn/start error settles it as failed.
    expect(await driver.prompt('go')).toEqual({ ok: false, text: '', error: 'thread not found', sessionId: 'thr-2' })
  })

  it('operator settles a Codex turn on process exit with the stderr tail', async () => {
    // Given a started Codex session with a running turn,
    const fixture = makeDriverFixture({ protocol: 'codex-app-server' })
    scriptCodexHandshake(fixture)
    const driver = new CodexAppServerHarnessDriver(fixture.ctx)
    await driver.start()
    const pending = driver.prompt('long task')
    // When the process exits with stderr,
    fixture.stdio.pushStderr('codex crashed\n')
    fixture.stdio.exit({ code: 9 })
    // Then the prompt settles with the exit code and stderr tail.
    const outcome = await pending
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toContain('the harness process exited')
    expect(outcome.error).toContain('exit code 9')
    expect(outcome.error).toContain('codex crashed')
    expect(outcome.sessionId).toBe('thr-1')
    // When another prompt is attempted after exit, Then it settles with the exit detail.
    const after = await driver.prompt('after')
    expect(after.ok).toBe(false)
    expect(after.error).toContain('the harness process exited')
    // When close is called twice, Then stdio.close runs once.
    await driver.close()
    await driver.close()
    expect(fixture.stdio.closeCount).toBe(1)
  })
})