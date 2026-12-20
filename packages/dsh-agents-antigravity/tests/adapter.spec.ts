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

describe('Antigravity HarnessProfile options', () => {
  it('operator maps settings, appDataDir, model, effort and agent in one-shot argv order', () => {
    // Given a profile with inline settings, settingsPath, appDataDir, model, effort, agent and extra args,
    const given = profile({ settings: { theme: 'dark' }, settingsPath: '/tmp/ignored.json', appDataDir: '/tmp/agy-data', model: 'gemini-3-pro', reasoningEffort: 'high', agent: 'researcher', args: ['--include-files', 'src'] })
    // When the one-shot invocation is built,
    const result = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    // Then settings win over settingsPath and all flags appear in the documented order with no stdin.
    expect(result.argv).toEqual(['agy', '--prompt=go', '--output-format', 'json', '--dangerously-skip-permissions', '--settings', '{"theme":"dark"}', '--app-data-dir', '/tmp/agy-data', '--model', 'gemini-3-pro', '--effort', 'high', '--agent', 'researcher', '--include-files', 'src'])
    expect(result.stdin).toBeUndefined()
  })

  it('operator uses trimmed settingsPath when settings is absent or an array and omits blank optional fields', () => {
    // Given array settings with a padded settingsPath and blank appDataDir, effort and agent,
    const given = profile({ settings: [] as unknown as Record<string, unknown>, settingsPath: '  /tmp/agy-settings.json  ', appDataDir: '   ', reasoningEffort: ' ', agent: '' })
    // When one-shot and ACP launch plans are built,
    const once = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    const acp = adapter.protocol?.launch(given)
    // Then both use trimmed --settings before their fixed tail and omit blank flags.
    expect(once.argv).toEqual(['agy', '--prompt=go', '--output-format', 'json', '--dangerously-skip-permissions', '--settings', '/tmp/agy-settings.json'])
    expect(acp?.argv).toEqual(['agy', '--settings', '/tmp/agy-settings.json', 'acp'])
  })

  it('operator keeps acp at argv index 1 without settings and puts app-data-dir and agent after acp', () => {
    // Given a profile with blank settings, padded appDataDir and agent, plus model and effort,
    const given = profile({ settingsPath: '  ', appDataDir: ' /tmp/agy-data ', agent: ' reviewer ', model: 'gemini-3-pro', reasoningEffort: 'max', args: ['--include-files', 'src'] })
    // When the ACP launch plan is built,
    const result = adapter.protocol?.launch(given)
    // Then acp stays at index 1, app-data-dir and agent follow it, and model and effort stay off argv.
    expect(result?.argv).toEqual(['agy', 'acp', '--app-data-dir', '/tmp/agy-data', '--agent', 'reviewer', '--include-files', 'src'])
    expect(result?.argv[1]).toBe('acp')
    expect(result?.argv).not.toContain('--model')
    expect(result?.argv).not.toContain('--effort')
  })

  it('operator puts inline settings before acp in persistent launch and keeps model and effort over ACP', () => {
    // Given a profile with inline settings, a model and a reasoning effort,
    const given = profile({ settings: { permissions: { allow: ['read'] } }, model: 'gemini-3-pro', reasoningEffort: 'low' })
    // When the ACP launch plan is built,
    const result = adapter.protocol?.launch(given)
    // Then --settings precedes acp and neither model nor effort appears in argv.
    expect(result?.argv).toEqual(['agy', '--settings', '{"permissions":{"allow":["read"]}}', 'acp'])
  })

  it('operator still refuses a manual one-shot invocation carrying new option fields', () => {
    // Given a manual permissions profile with settings, appDataDir and agent,
    const given = profile({ permissions: 'manual', settings: { a: 1 }, appDataDir: '/tmp/a', agent: 'b' })
    // When the one-shot invocation is attempted,
    // Then it throws the permission refusal.
    expect(() => adapter.invocation(given, { prompt: 'go', cwd: '/work' })).toThrow(/one-shot invocation cannot ask for permissions/)
  })
})

describe('Antigravity wrapper command compatibility', () => {
  it('operator refuses combining agy-magpie wrapper with custom settings and keeps acp at index 1 without them', () => {
    // Given the agy-magpie wrapper command with and without custom settings or settingsPath
    const withObject = profile({ command: '/home/zcl/.local/bin/agy-magpie', settings: { customModelsConfig: {} } })
    const withPath = profile({ command: 'agy-magpie', settingsPath: '/tmp/user-settings.json' })
    const cleanWrapper = profile({ command: '/home/zcl/.local/bin/agy-magpie', appDataDir: '/tmp/agy-data' })
    // When building launch or invocation plans, Then wrapper plus custom settings throws explicitly
    expect(() => adapter.protocol?.launch(withObject)).toThrow(/agy-magpie wrapper supplies its own --settings/)
    expect(() => adapter.protocol?.launch(withPath)).toThrow(/agy-magpie wrapper supplies its own --settings/)
    expect(() => adapter.invocation(withObject, { prompt: 'go', cwd: '/work' })).toThrow(/agy-magpie wrapper supplies its own --settings/)
    // And clean wrapper keeps acp at argv[1], while native agy keeps settings before acp
    expect(adapter.protocol?.launch(cleanWrapper).argv).toEqual(['/home/zcl/.local/bin/agy-magpie', 'acp', '--app-data-dir', '/tmp/agy-data'])
    expect(adapter.protocol?.launch(profile({ settings: { a: 1 } }))?.argv).toEqual(['agy', '--settings', '{"a":1}', 'acp'])
  })
})

