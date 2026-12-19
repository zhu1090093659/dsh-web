import { describe, expect, it } from 'vitest'
import { isRecord } from '../src/host/harness-driver.ts'
import { ClaudeStreamJsonHarnessDriver } from '../src/host/harness-driver-claude.ts'
import { makeDriverFixture, type DriverFixture } from './driver-fake-stdio.ts'

function scriptClaudeInitialize(fixture: DriverFixture): void {
  fixture.stdio.onWrite((_line, parsed) => {
    if (!isRecord(parsed) || parsed.type !== 'control_request') return
    const request = isRecord(parsed.request) ? parsed.request : undefined
    if (request?.subtype !== 'initialize') return
    fixture.stdio.pushLine({
      type: 'control_response',
      response: { subtype: 'success', request_id: parsed.request_id, response: {} },
    })
  })
}

describe('Claude stream-json harness driver', () => {
  it('operator performs the Claude initialize handshake and captures the session id once', async () => {
    // Given a scripted Claude CLI that answers initialize,
    const fixture = makeDriverFixture({ protocol: 'claude-stream-json' })
    scriptClaudeInitialize(fixture)
    const driver = new ClaudeStreamJsonHarnessDriver(fixture.ctx)
    // When start runs and system init frames carry session ids,
    const started = driver.start()
    fixture.stdio.pushLine({ type: 'system', subtype: 'init', session_id: 'claude-session-1' })
    await started
    fixture.stdio.pushLine({ type: 'system', subtype: 'init', session_id: 'claude-session-2' })
    // Then initialize was sent exactly and the first session id is reported once.
    expect(driver.sessionId).toBe('claude-session-1')
    expect(fixture.recorded.filter(event => event.type === 'sessionId')).toEqual([
      { type: 'sessionId', sessionId: 'claude-session-1' },
    ])
    expect(fixture.stdio.writtenFrames()[0]).toEqual({
      type: 'control_request',
      request_id: 'dsh-agents-init',
      request: { subtype: 'initialize' },
    })
  })

  it('operator rejects start when the Claude CLI answers initialize with an error', async () => {
    // Given a Claude CLI that refuses initialize,
    const fixture = makeDriverFixture({ protocol: 'claude-stream-json' })
    fixture.stdio.onWrite((_line, parsed) => {
      if (!isRecord(parsed) || parsed.type !== 'control_request') return
      fixture.stdio.pushLine({
        type: 'control_response',
        response: { subtype: 'error', request_id: parsed.request_id, error: 'initialize refused' },
      })
    })
    const driver = new ClaudeStreamJsonHarnessDriver(fixture.ctx)
    // When start runs, Then it rejects with the CLI error text.
    await expect(driver.start()).rejects.toThrow('initialize refused')
  })

  it('operator streams Claude text, thoughts, and tool updates, then falls back to result text', async () => {
    // Given a started Claude session,
    const fixture = makeDriverFixture({ protocol: 'claude-stream-json' })
    scriptClaudeInitialize(fixture)
    const driver = new ClaudeStreamJsonHarnessDriver(fixture.ctx)
    await driver.start()
    // When a prompt is sent and streaming frames arrive,
    const pending = driver.prompt('hello')
    expect(fixture.stdio.writtenFrames().find(frame => frame.type === 'user')).toEqual({
      type: 'user',
      session_id: '',
      message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      parent_tool_use_id: null,
    })
    await expect(driver.prompt('busy')).rejects.toThrow('a turn is already running')
    fixture.stdio.pushLine({ type: 'system', subtype: 'init', session_id: 'claude-1' })
    fixture.stdio.pushLine({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi ' } }, session_id: 'claude-1' })
    fixture.stdio.pushLine({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'Hmm' } }, session_id: 'claude-1' })
    fixture.stdio.pushLine({ type: 'stream_event', event: { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} } }, session_id: 'claude-1' })
    fixture.stdio.pushLine({ type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' } }, session_id: 'claude-1' })
    fixture.stdio.pushLine({ type: 'stream_event', event: { type: 'content_block_stop', index: 2 }, session_id: 'claude-1' })
    fixture.stdio.pushLine({
      type: 'assistant',
      message: {
        id: 'msg_1',
        content: [
          { type: 'text', text: 'Hi there' },
          { type: 'thinking', thinking: 'Hmm more' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { path: 'a.ts' } },
        ],
      },
      session_id: 'claude-1',
    })
    fixture.stdio.pushLine({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false, content: [{ type: 'text', text: 'file content' }] }],
      },
      session_id: 'claude-1',
    })
    fixture.stdio.pushLine({ type: 'result', subtype: 'success', is_error: false, result: 'Hi there', session_id: 'claude-1' })
    // Then deltas, complete messages, and merged tool views are recorded.
    expect(await pending).toEqual({ ok: true, text: 'Hi there', sessionId: 'claude-1' })
    expect(fixture.recorded.filter(event => event.type === 'delta')).toEqual([
      { type: 'delta', kind: 'assistant', text: 'Hi ' },
      { type: 'delta', kind: 'thought', text: 'Hmm' },
    ])
    expect(fixture.recorded.filter(event => event.type === 'assistant')).toEqual([{ type: 'assistant', text: 'Hi there' }])
    expect(fixture.recorded.filter(event => event.type === 'thought')).toEqual([{ type: 'thought', text: 'Hmm more' }])
    expect(fixture.recorded.filter(event => event.type === 'tool').map(event => event.tool)).toEqual([
      { id: 'toolu_1', title: 'Read', status: 'in_progress', summary: 'Read' },
      { id: 'toolu_1', title: 'Read', status: 'in_progress', summary: '{"path":"a.ts"}' },
      { id: 'toolu_1', title: 'Read', status: 'completed', summary: '{"path":"a.ts"}', content: 'file content' },
    ])
    // When a second turn yields only a result frame,
    const second = driver.prompt('again')
    fixture.stdio.pushLine({ type: 'result', subtype: 'success', is_error: false, result: 'Final answer', session_id: 'claude-1' })
    // Then the result text is surfaced as the assistant message and outcome.
    expect(await second).toEqual({ ok: true, text: 'Final answer', sessionId: 'claude-1' })
    expect(fixture.recorded.filter(event => event.type === 'assistant')).toEqual([
      { type: 'assistant', text: 'Hi there' },
      { type: 'assistant', text: 'Final answer' },
    ])
  })

  it('operator reports Claude tool permissions and writes allow and deny control responses', async () => {
    // Given a started Claude session with a running turn,
    const fixture = makeDriverFixture({ protocol: 'claude-stream-json' })
    scriptClaudeInitialize(fixture)
    const driver = new ClaudeStreamJsonHarnessDriver(fixture.ctx)
    await driver.start()
    fixture.stdio.pushLine({ type: 'system', subtype: 'init', session_id: 'claude-1' })
    const pending = driver.prompt('do things')
    // When the CLI asks for permission with a blocked path,
    fixture.stdio.pushLine({
      type: 'control_request',
      request_id: 'perm-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf tmp' }, blocked_path: '/tmp/x' },
    })
    // Then the permission view advertises allow and deny,
    expect(fixture.recorded.filter(event => event.type === 'permission')).toEqual([{
      type: 'permission',
      request: {
        requestId: 'perm-1',
        title: 'Bash — /tmp/x',
        summary: '{"command":"rm -rf tmp"}',
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    }])
    // When respondPermission allows it,
    const allowWrite = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.type === 'control_response' && isRecord(parsed.response) && parsed.response.request_id === 'perm-1')
    driver.respondPermission('perm-1', { optionId: 'allow' })
    // Then the allow response echoes the input.
    expect(await allowWrite).toEqual({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'perm-1', response: { behavior: 'allow', updatedInput: { command: 'rm -rf tmp' } } },
    })
    // When a second request is denied and an unknown id is answered,
    fixture.stdio.pushLine({
      type: 'control_request',
      request_id: 'perm-2',
      request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { path: 'a.ts' }, decision_reason: 'sandbox override' },
    })
    const denyWrite = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.type === 'control_response' && isRecord(parsed.response) && parsed.response.request_id === 'perm-2')
    driver.respondPermission('perm-2', { optionId: 'deny' })
    driver.respondPermission('missing', { optionId: 'allow' })
    // Then the deny response carries the rejected message.
    expect(await denyWrite).toEqual({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'perm-2', response: { behavior: 'deny', message: 'The user rejected this tool call.' } },
    })
    // When an unsupported control request arrives,
    const unsupportedWrite = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.type === 'control_response' && isRecord(parsed.response) && parsed.response.request_id === 'dlg-1')
    fixture.stdio.pushLine({ type: 'control_request', request_id: 'dlg-1', request: { subtype: 'request_user_dialog', dialog_kind: 'x' } })
    // Then it is answered with an error so the CLI never hangs.
    expect(await unsupportedWrite).toEqual({
      type: 'control_response',
      response: { subtype: 'error', request_id: 'dlg-1', error: 'dsh-agents does not support this control request' },
    })
    fixture.stdio.pushLine({ type: 'result', subtype: 'success', is_error: false, result: '', session_id: 'claude-1' })
    expect(await pending).toEqual({ ok: true, text: '', sessionId: 'claude-1' })
  })

  it('operator cancels a Claude turn, denies pending permissions, and interrupts through the control channel', async () => {
    // Given a started Claude session with a running turn and a pending permission,
    const fixture = makeDriverFixture({ protocol: 'claude-stream-json' })
    scriptClaudeInitialize(fixture)
    const driver = new ClaudeStreamJsonHarnessDriver(fixture.ctx)
    await driver.start()
    fixture.stdio.pushLine({ type: 'system', subtype: 'init', session_id: 'claude-1' })
    const pending = driver.prompt('stop')
    fixture.stdio.pushLine({
      type: 'control_request',
      request_id: 'perm-cancel',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'sleep 9' } },
    })
    // When cancel is requested,
    const denyWrite = fixture.stdio.waitForLine(parsed => isRecord(parsed) && parsed.type === 'control_response' && isRecord(parsed.response) && parsed.response.request_id === 'perm-cancel')
    const interruptWrite = fixture.stdio.waitForLine(parsed => isRecord(parsed) && isRecord(parsed.request) && parsed.request.subtype === 'interrupt')
    await driver.cancel()
    // Then the pending permission is denied with interrupt and an interrupt control request is sent.
    expect(await denyWrite).toEqual({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'perm-cancel', response: { behavior: 'deny', message: 'The turn was cancelled.', interrupt: true } },
    })
    const interrupt = await interruptWrite as Record<string, unknown>
    expect(interrupt.type).toBe('control_request')
    expect(String(interrupt.request_id)).toMatch(/^dsh-agents-interrupt-/)
    // When the result frame arrives after cancellation,
    fixture.stdio.pushLine({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: 'claude-1' })
    // Then the turn settles aborted.
    expect(await pending).toEqual({ ok: false, aborted: true, text: '', error: 'the harness turn was cancelled', sessionId: 'claude-1' })
    // When a second turn is aborted through its AbortSignal,
    const controller = new AbortController()
    const second = driver.prompt('abort me', controller.signal)
    const secondInterrupt = fixture.stdio.waitForLine(parsed => isRecord(parsed) && isRecord(parsed.request) && parsed.request.subtype === 'interrupt')
    controller.abort()
    await secondInterrupt
    fixture.stdio.pushLine({ type: 'result', subtype: 'success', is_error: false, result: '', session_id: 'claude-1' })
    // Then it also settles as aborted.
    expect(await second).toMatchObject({ ok: false, aborted: true, error: 'the harness turn was cancelled' })
  })

  it('operator reports Claude error results and settles a turn when the process exits', async () => {
    // Given a started Claude session,
    const fixture = makeDriverFixture({ protocol: 'claude-stream-json' })
    scriptClaudeInitialize(fixture)
    const driver = new ClaudeStreamJsonHarnessDriver(fixture.ctx)
    await driver.start()
    fixture.stdio.pushLine({ type: 'system', subtype: 'init', session_id: 'claude-1' })
    // When a turn ends with an error result carrying details,
    const first = driver.prompt('fail')
    fixture.stdio.pushLine({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'too many turns', errors: ['turn limit reached', 'retry later'], session_id: 'claude-1' })
    // Then the joined errors become the outcome error.
    expect(await first).toEqual({ ok: false, text: 'too many turns', error: 'turn limit reached; retry later', sessionId: 'claude-1' })
    // When a later turn is running and the process exits with stderr,
    const second = driver.prompt('crash')
    fixture.stdio.pushStderr('claude exploded\n')
    fixture.stdio.exit({ code: 7, signal: 'SIGTERM' })
    // Then the prompt settles with the exit signal and stderr tail.
    const exited = await second
    expect(exited.ok).toBe(false)
    expect(exited.error).toContain('the harness process exited')
    expect(exited.error).toContain('signal SIGTERM')
    expect(exited.error).toContain('claude exploded')
    // When another prompt is attempted after exit, Then it settles immediately with the exit detail.
    const afterExit = await driver.prompt('after')
    expect(afterExit.ok).toBe(false)
    expect(afterExit.error).toContain('the harness process exited')
  })

  it('operator excludes sidechain subagent frames and prefers the canonical result text', async () => {
    // Given a started Claude session with a running turn,
    const fixture = makeDriverFixture({ protocol: 'claude-stream-json' })
    scriptClaudeInitialize(fixture)
    const driver = new ClaudeStreamJsonHarnessDriver(fixture.ctx)
    await driver.start()
    const pending = driver.prompt('hello')
    // When main and sidechain frames interleave before a successful result,
    fixture.stdio.pushLine({ type: 'assistant', message: { content: [{ type: 'text', text: 'main intermediate' }] }, session_id: 'claude-1' })
    fixture.stdio.pushLine({ type: 'assistant', parent_tool_use_id: 'toolu_task', message: { content: [{ type: 'text', text: 'sidechain narration' }] }, session_id: 'claude-1' })
    fixture.stdio.pushLine({ type: 'stream_event', parent_tool_use_id: 'toolu_task', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'sidechain thought' } }, session_id: 'claude-1' })
    fixture.stdio.pushLine({ type: 'result', subtype: 'success', is_error: false, result: 'canonical final', session_id: 'claude-1' })
    // Then sidechain content is ignored and the outcome uses the canonical result text.
    expect(await pending).toEqual({ ok: true, text: 'canonical final', sessionId: 'claude-1' })
    expect(fixture.recorded.filter(event => event.type === 'assistant')).toEqual([{ type: 'assistant', text: 'main intermediate' }])
    expect(fixture.recorded.filter(event => event.type === 'thought')).toEqual([])
    expect(fixture.recorded.filter(event => event.type === 'delta')).toEqual([])
  })

  it('operator reports a withdrawn Claude permission request to the session', async () => {
    // Given a started Claude session with a pending manual permission,
    const fixture = makeDriverFixture({ protocol: 'claude-stream-json', profile: { permissions: 'manual' } })
    scriptClaudeInitialize(fixture)
    const driver = new ClaudeStreamJsonHarnessDriver(fixture.ctx)
    await driver.start()
    const pending = driver.prompt('work')
    fixture.stdio.pushLine({
      type: 'control_request',
      request_id: 'perm-withdrawn',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } },
    })
    expect(fixture.recorded.some(event => event.type === 'permission' && event.request.requestId === 'perm-withdrawn')).toBe(true)
    // When the CLI withdraws that request,
    fixture.stdio.pushLine({ type: 'control_cancel_request', request_id: 'perm-withdrawn' })
    // Then the cancellation is reported and answering it later is ignored.
    expect(fixture.recorded.filter(event => event.type === 'permissionCancelled')).toEqual([{ type: 'permissionCancelled', requestId: 'perm-withdrawn' }])
    driver.respondPermission('perm-withdrawn', { optionId: 'allow' })
    expect(fixture.stdio.writtenFrames().some(frame => frame.type === 'control_response')).toBe(false)
    fixture.stdio.pushLine({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'claude-1' })
    expect(await pending).toEqual({ ok: true, text: 'done', sessionId: 'claude-1' })
  })

  it('operator rejects a pending Claude initialize when the process exits', async () => {
    // Given a Claude driver whose start is waiting for the initialize reply,
    const fixture = makeDriverFixture({ protocol: 'claude-stream-json' })
    const driver = new ClaudeStreamJsonHarnessDriver(fixture.ctx)
    const started = driver.start()
    // When the process exits with stderr,
    fixture.stdio.pushStderr('startup failed')
    fixture.stdio.exit({ code: 3 })
    // Then start rejects with the exit detail.
    await expect(started).rejects.toThrow('the harness process exited: exit code 3')
  })

  it('operator closes the Claude transport once and settles a running turn', async () => {
    // Given a started Claude session with a running turn,
    const fixture = makeDriverFixture({ protocol: 'claude-stream-json' })
    scriptClaudeInitialize(fixture)
    const driver = new ClaudeStreamJsonHarnessDriver(fixture.ctx)
    await driver.start()
    const pending = driver.prompt('hang')
    // When close is called twice,
    await driver.close()
    await driver.close()
    // Then the running turn settles with a close error and stdio.close ran once.
    const outcome = await pending
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toContain('closed')
    expect(fixture.stdio.closeCount).toBe(1)
  })
})