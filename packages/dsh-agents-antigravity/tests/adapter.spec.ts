import { describe, expect, it } from 'vitest'
import { adapter } from '../src/adapter.ts'
import { ADAPTER_ID_RE, type HarnessProfile } from '../src/contract.ts'

function profile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    id: 'antigravity',
    name: 'Antigravity',
    adapter: 'antigravity',
    enabled: true,
    transport: 'local',
    ...overrides,
  }
}

describe('Antigravity adapter metadata', () => {
  it('operator reads the documented adapter identity and probe flags', () => {
    // Given the package adapter,
    // When its metadata is inspected,
    // Then the id is a valid contract slug and every documented fact matches.
    expect(adapter.id).toBe('antigravity')
    expect(ADAPTER_ID_RE.test(adapter.id)).toBe(true)
    expect(adapter.label).toBe('Antigravity')
    expect(adapter.defaultCommand).toBe('agy')
    expect(adapter.docsUrl).toBe('https://antigravity.google/docs/cli/headless/')
    expect(adapter.versionArgs).toEqual(['--version'])
    expect(adapter.description.length).toBeGreaterThan(0)
  })
})

describe('Antigravity invocation', () => {
  it('operator passes the prompt as an argv value and sends no stdin', () => {
    // Given a profile with no command, model or extra args,
    const given = profile()
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: 'Fix the build', cwd: '/work' })
    // Then the prompt is one argv value, the JSON flags follow, and stdin is absent.
    expect(result.argv).toEqual(['agy', '--prompt=Fix the build', '--output-format', 'json', '--dangerously-skip-permissions'])
    expect(result.stdin).toBeUndefined()
  })

  it('operator overrides command, model and args without mutating the profile', () => {
    // Given a profile with a padded command, a model and extra args,
    const args = ['--include-files', 'src']
    const given = profile({ command: '  /opt/bin/agy  ', model: 'gemini-3-pro', args })
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    // Then the trimmed command leads, the model and args follow the fixed flags, and the profile is untouched.
    expect(result.argv).toEqual(['/opt/bin/agy', '--prompt=go', '--output-format', 'json', '--dangerously-skip-permissions', '--model', 'gemini-3-pro', '--include-files', 'src'])
    expect(given.args).toEqual(['--include-files', 'src'])
    expect(given.model).toBe('gemini-3-pro')
    expect(given.command).toBe('  /opt/bin/agy  ')
  })

  it('operator omits the model flag for a blank model string', () => {
    // Given a profile whose model is only whitespace,
    const given = profile({ model: '   ' })
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    // Then no --model flag is added.
    expect(result.argv).toEqual(['agy', '--prompt=go', '--output-format', 'json', '--dangerously-skip-permissions'])
  })

  it('operator gets a refusal instead of a silent permission bypass on a manual one-shot invocation', () => {
    // Given a profile that asks for manual permissions, When the one-shot invocation is built, Then it refuses because the one-shot path cannot ask anybody.
    const given = profile({ permissions: 'manual' })
    expect(() => adapter.invocation(given, { prompt: 'go', cwd: '/work' })).toThrow(/one-shot invocation cannot ask for permissions/)
  })
})

describe('Antigravity prompt binding', () => {
  it('operator binds a prompt that starts with a hyphen as one prompt option token', () => {
    // Given a prompt that begins with a hyphen,
    const given = profile()
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: '--explain the flag', cwd: '/work' })
    // Then the prompt travels in one --prompt= token ahead of the fixed flags.
    expect(result.argv).toEqual(['agy', '--prompt=--explain the flag', '--output-format', 'json', '--dangerously-skip-permissions'])
  })
})

describe('Antigravity streaming protocol', () => {
  it('operator sees the adapter declare the acp protocol', () => {
    // Given the package adapter,
    // When its protocol descriptor is inspected,
    // Then the kind names the ACP protocol.
    expect(adapter.protocol?.kind).toBe('acp')
  })

  it('operator launches the default persistent session with the acp subcommand', () => {
    // Given a profile with no command, model or extra args,
    const given = profile()
    // When the persistent launch plan is built,
    const result = adapter.protocol?.launch(given)
    // Then the default command runs the acp subcommand without prompt or model flags.
    expect(result?.argv).toEqual(['agy', 'acp'])
  })

  it('operator overrides command and args without mutating the profile and keeps model and prompt off argv', () => {
    // Given a profile with a padded command, a model and extra args,
    const args = ['--include-files', 'src']
    const given = profile({ command: '  /opt/bin/agy  ', model: 'gemini-3-pro', args })
    // When the persistent launch plan is built,
    const result = adapter.protocol?.launch(given)
    // Then the trimmed command leads, the args follow the subcommand, and model and prompt never become argv flags.
    expect(result?.argv).toEqual(['/opt/bin/agy', 'acp', '--include-files', 'src'])
    expect(result?.argv).not.toContain('--model')
    expect(result?.argv).not.toContain('--prompt')
    expect(result?.argv).not.toContain('-p')
    expect(given.args).toEqual(['--include-files', 'src'])
    expect(given.model).toBe('gemini-3-pro')
    expect(given.command).toBe('  /opt/bin/agy  ')
  })
})

describe('Antigravity interpretation', () => {
  it('operator reads a SUCCESS envelope as the run text and conversation id', () => {
    // Given stdout carrying a SUCCESS envelope with a response and conversation id,
    const stdout = JSON.stringify({ conversation_id: 'conv-1', status: 'SUCCESS', response: 'All tests pass.' })
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the run succeeds with the response and conversation id.
    expect(result).toEqual({ ok: true, text: 'All tests pass.', sessionId: 'conv-1' })
  })

  it('operator reads an envelope with no status and no error as a success', () => {
    // Given stdout carrying an envelope with neither status nor error,
    const stdout = JSON.stringify({ conversation_id: 'conv-2', response: 'Done' })
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the run succeeds with the response and conversation id.
    expect(result).toEqual({ ok: true, text: 'Done', sessionId: 'conv-2' })
  })

  it('operator reads a non-SUCCESS envelope with an error as a failure', () => {
    // Given stdout carrying an ERROR status and an error message,
    const stdout = JSON.stringify({ conversation_id: 'conv-3', status: 'ERROR', response: 'Partial output', error: 'rate limited' })
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 1 })
    // Then the failure reports the response text, the error message and the conversation id.
    expect(result).toEqual({ ok: false, text: 'Partial output', error: 'rate limited', sessionId: 'conv-3' })
  })

  it('operator reads a non-SUCCESS envelope without an error as the fixed status message', () => {
    // Given stdout carrying a FAILED status and no error field,
    const stdout = JSON.stringify({ status: 'FAILED', response: '' })
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 1 })
    // Then the failure names the reported status.
    expect(result).toEqual({ ok: false, text: '', error: 'Antigravity reported status "FAILED"' })
  })

  it('operator reads an envelope with an error and no status as a failure', () => {
    // Given stdout carrying an error field and no status,
    const stdout = JSON.stringify({ error: 'bad credentials' })
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 1 })
    // Then the failure carries the error message.
    expect(result).toEqual({ ok: false, text: '', error: 'bad credentials' })
  })

  it('operator reads the first stderr line when stdout is not a JSON envelope', () => {
    // Given malformed stdout and a multi-line stderr,
    const input = { stdout: 'plain text', stderr: '\n  fatal: not logged in  \nmore detail', exitCode: 1 }
    // When the output is interpreted,
    const result = adapter.interpret(input)
    // Then the failure carries the first non-empty stderr line.
    expect(result).toEqual({ ok: false, text: '', error: 'fatal: not logged in' })
  })

  it('operator reads the fixed envelope error when stdout is malformed and stderr is blank', () => {
    // Given stdout that is a JSON array and blank stderr,
    const input = { stdout: '[]', stderr: '   ', exitCode: 0 }
    // When the output is interpreted,
    const result = adapter.interpret(input)
    // Then the fixed envelope message is returned without throwing.
    expect(result).toEqual({ ok: false, text: '', error: 'Antigravity printed no JSON result envelope' })
  })
})
