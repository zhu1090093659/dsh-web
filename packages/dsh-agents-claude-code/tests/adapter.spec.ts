import { describe, expect, it } from 'vitest'
import { adapter } from '../src/adapter.ts'
import { ADAPTER_ID_RE, type HarnessProfile } from '../src/contract.ts'

function profile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    id: 'claude',
    name: 'Claude',
    adapter: 'claude-code',
    enabled: true,
    transport: 'local',
    ...overrides,
  }
}

describe('Claude Code adapter metadata', () => {
  it('operator reads the documented adapter identity and probe flags', () => {
    // Given the package adapter,
    // When its metadata is inspected,
    // Then the id is a valid contract slug and every documented fact matches.
    expect(adapter.id).toBe('claude-code')
    expect(ADAPTER_ID_RE.test(adapter.id)).toBe(true)
    expect(adapter.label).toBe('Claude Code')
    expect(adapter.defaultCommand).toBe('claude')
    expect(adapter.docsUrl).toBe('https://code.claude.com/docs/en/headless')
    expect(adapter.versionArgs).toEqual(['--version'])
    expect(adapter.description.length).toBeGreaterThan(0)
  })
})

describe('Claude Code invocation', () => {
  it('operator runs the default command with the prompt on stdin', () => {
    // Given a profile with no command, model or extra args,
    const given = profile()
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: 'Summarize the diff', cwd: '/work' })
    // Then the documented argv is used and the prompt travels on stdin.
    expect(result.argv).toEqual(['claude', '-p', '--output-format', 'json', '--dangerously-skip-permissions'])
    expect(result.stdin).toBe('Summarize the diff')
  })

  it('operator overrides command, model and args without mutating the profile', () => {
    // Given a profile with a padded custom command, a model and extra args,
    const args = ['--max-turns', '4']
    const given = profile({ command: '  /opt/bin/claude  ', model: 'claude-opus-4-6', args })
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    // Then the trimmed command leads, the model and args follow the fixed flags, and the profile is untouched.
    expect(result.argv).toEqual(['/opt/bin/claude', '-p', '--output-format', 'json', '--dangerously-skip-permissions', '--model', 'claude-opus-4-6', '--max-turns', '4'])
    expect(result.stdin).toBe('go')
    expect(given.args).toEqual(['--max-turns', '4'])
    expect(given.model).toBe('claude-opus-4-6')
    expect(given.command).toBe('  /opt/bin/claude  ')
  })

  it('operator omits the model flag for a blank model string', () => {
    // Given a profile whose model is only whitespace,
    const given = profile({ model: '   ' })
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    // Then no --model flag is added.
    expect(result.argv).toEqual(['claude', '-p', '--output-format', 'json', '--dangerously-skip-permissions'])
  })

  it('operator gets a refusal instead of a silent permission bypass on a manual one-shot invocation', () => {
    // Given a profile that asks for manual permissions, When the one-shot invocation is built, Then it refuses because the one-shot path cannot ask anybody.
    const given = profile({ permissions: 'manual' })
    expect(() => adapter.invocation(given, { prompt: 'go', cwd: '/work' })).toThrow(/one-shot invocation cannot ask for permissions/)
  })
})

describe('Claude Code streaming protocol', () => {
  it('operator sees the adapter declare the claude-stream-json protocol', () => {
    // Given the package adapter,
    // When its protocol descriptor is inspected,
    // Then the kind names the Claude stream-json protocol.
    expect(adapter.protocol?.kind).toBe('claude-stream-json')
  })

  it('operator launches the default persistent session in stream-json mode with auto permissions', () => {
    // Given a profile with no command, model, permissions or extra args,
    const given = profile()
    // When the persistent launch plan is built,
    const result = adapter.protocol?.launch(given)
    // Then the stream-json flags and the auto skip flag are used and no prompt is placed in argv.
    expect(result?.argv).toEqual(['claude', '-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--include-partial-messages', '--dangerously-skip-permissions'])
  })

  it('operator overrides command, model, manual permissions and args without mutating the profile', () => {
    // Given a profile with a padded command, a model, manual permissions and extra args,
    const args = ['--max-turns', '4']
    const given = profile({ command: '  /opt/bin/claude  ', model: 'claude-opus-4-6', permissions: 'manual', args })
    // When the persistent launch plan is built,
    const result = adapter.protocol?.launch(given)
    // Then the trimmed command leads, the manual permission flags replace the skip flag, the model follows and args come last.
    expect(result?.argv).toEqual(['/opt/bin/claude', '-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--include-partial-messages', '--permission-prompt-tool=stdio', '--permission-mode', 'default', '--model', 'claude-opus-4-6', '--max-turns', '4'])
    expect(given.args).toEqual(['--max-turns', '4'])
    expect(given.model).toBe('claude-opus-4-6')
    expect(given.permissions).toBe('manual')
    expect(given.command).toBe('  /opt/bin/claude  ')
  })

  it('operator omits the model flag for a blank model string in the persistent launch', () => {
    // Given a profile whose model is only whitespace and permissions explicitly auto,
    const given = profile({ model: '   ', permissions: 'auto' })
    // When the persistent launch plan is built,
    const result = adapter.protocol?.launch(given)
    // Then the auto skip flag is used and no --model flag is added.
    expect(result?.argv).toEqual(['claude', '-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--include-partial-messages', '--dangerously-skip-permissions'])
  })
})

describe('Claude Code interpretation', () => {
  it('operator reads a successful result envelope as the run text', () => {
    // Given stdout carrying a result envelope with is_error false,
    const stdout = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'All tests pass.', session_id: 'sess-1' })
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the run succeeds with the result text and the session id.
    expect(result).toEqual({ ok: true, text: 'All tests pass.', sessionId: 'sess-1' })
  })

  it('operator reads a success envelope without a session id', () => {
    // Given stdout carrying a result envelope with no session_id,
    const stdout = JSON.stringify({ type: 'result', subtype: 'success', result: 'Done' })
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the run succeeds with only the result text.
    expect(result).toEqual({ ok: true, text: 'Done' })
  })

  it('operator reads an error envelope as a failure carrying its result text', () => {
    // Given stdout carrying a result envelope with is_error true and a result message,
    const stdout = JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API key missing', session_id: 'sess-2' })
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 1 })
    // Then the run fails with the result text as the error.
    expect(result).toEqual({ ok: false, text: 'API key missing', error: 'API key missing', sessionId: 'sess-2' })
  })

  it('operator reads the subtype message when an error envelope has no result text', () => {
    // Given stdout carrying an error envelope with an empty result,
    const stdout = JSON.stringify({ type: 'result', subtype: 'max_turns', is_error: true, result: '', session_id: 'sess-3' })
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 1 })
    // Then the error names the reported subtype.
    expect(result).toEqual({ ok: false, text: '', error: 'Claude Code reported subtype "max_turns"', sessionId: 'sess-3' })
  })

  it('operator reads the first stderr line when stdout is not a result envelope', () => {
    // Given malformed stdout and a multi-line stderr,
    const input = { stdout: 'plain text', stderr: '\n  warning: bad auth  \nmore detail', exitCode: 1 }
    // When the output is interpreted,
    const result = adapter.interpret(input)
    // Then the failure carries the first non-empty stderr line.
    expect(result).toEqual({ ok: false, text: '', error: 'warning: bad auth' })
  })

  it('operator reads the fixed envelope error when stdout is not a result envelope and stderr is blank', () => {
    // Given stdout that parses as a non-result JSON object and blank stderr,
    const input = { stdout: '{"type":"other"}', stderr: '  ', exitCode: 0 }
    // When the output is interpreted,
    const result = adapter.interpret(input)
    // Then the fixed envelope message is reported.
    expect(result).toEqual({ ok: false, text: '', error: 'Claude Code printed no JSON result envelope' })
  })

  it('operator gets a failure rather than an exception for empty stdout', () => {
    // Given empty stdout and empty stderr,
    const input = { stdout: '', stderr: '', exitCode: 0 }
    // When the output is interpreted,
    const result = adapter.interpret(input)
    // Then the fixed envelope message is returned without throwing.
    expect(result).toEqual({ ok: false, text: '', error: 'Claude Code printed no JSON result envelope' })
  })
})

describe('Claude Code HarnessProfile options', () => {
  it('operator passes effort and agent flags to one-shot and stream-json launches while ignoring cliProfile', () => {
    // Given a profile with model, padded reasoning effort, padded agent and a vendor cliProfile,
    const given = profile({ model: 'claude-sonnet-4-5', reasoningEffort: '  high  ', agent: '  reviewer  ', cliProfile: 'codex-only' })
    // When both launch plans are built,
    const once = adapter.invocation(given, { prompt: 'review', cwd: '/work' })
    const stream = adapter.protocol?.launch(given)
    // Then effort and agent follow model in both plans and cliProfile produces no flag.
    expect(once.argv).toEqual(['claude', '-p', '--output-format', 'json', '--dangerously-skip-permissions', '--model', 'claude-sonnet-4-5', '--effort', 'high', '--agent', 'reviewer'])
    expect(once.stdin).toBe('review')
    expect(stream?.argv).toEqual(['claude', '-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--include-partial-messages', '--dangerously-skip-permissions', '--model', 'claude-sonnet-4-5', '--effort', 'high', '--agent', 'reviewer'])
  })

  it('operator omits effort and agent flags when they are blank', () => {
    // Given a profile with blank reasoningEffort and agent strings,
    const given = profile({ reasoningEffort: '   ', agent: '' })
    // When both launch plans are built,
    const once = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    const stream = adapter.protocol?.launch(given)
    // Then neither plan carries --effort or --agent.
    expect(once.argv).toEqual(['claude', '-p', '--output-format', 'json', '--dangerously-skip-permissions'])
    expect(stream?.argv).toEqual(['claude', '-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--include-partial-messages', '--dangerously-skip-permissions'])
  })

  it('operator prefers inline settings over settingsPath in both launch plans', () => {
    // Given a profile carrying both an inline settings object and a settingsPath,
    const settings = { alwaysThinkingEnabled: false, env: { SAMPLE: '1' } }
    const given = profile({ settings, settingsPath: '/tmp/ignored-settings.json' })
    // When both launch plans are built,
    const once = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    const stream = adapter.protocol?.launch(given)
    // Then both plans pass the JSON-serialized settings object and never the file path.
    expect(once.argv).toEqual(['claude', '-p', '--output-format', 'json', '--dangerously-skip-permissions', '--settings', JSON.stringify(settings)])
    expect(stream?.argv).toEqual(['claude', '-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--include-partial-messages', '--dangerously-skip-permissions', '--settings', JSON.stringify(settings)])
  })

  it('operator uses trimmed settingsPath when settings is absent or an array and omits settings when path is blank', () => {
    // Given a padded settingsPath with array settings, then a blank settingsPath,
    const arraySettings = profile({ settings: [] as unknown as Record<string, unknown>, settingsPath: '  /tmp/claude-settings.json  ' })
    const blankPath = profile({ settingsPath: '   ' })
    // When the one-shot invocation is built for each,
    const fromPath = adapter.invocation(arraySettings, { prompt: 'go', cwd: '/work' })
    const fromBlank = adapter.invocation(blankPath, { prompt: 'go', cwd: '/work' })
    // Then the path case emits trimmed --settings and the blank case emits none.
    expect(fromPath.argv).toEqual(['claude', '-p', '--output-format', 'json', '--dangerously-skip-permissions', '--settings', '/tmp/claude-settings.json'])
    expect(fromBlank.argv).toEqual(['claude', '-p', '--output-format', 'json', '--dangerously-skip-permissions'])
  })

  it('operator places effort, agent and settings after manual permission flags in stream-json launch', () => {
    // Given a manual-permission profile with effort, agent, settings and extra args,
    const given = profile({ permissions: 'manual', reasoningEffort: 'max', agent: 'planner', settings: {}, args: ['--max-turns', '3'] })
    // When the persistent launch plan is built,
    const stream = adapter.protocol?.launch(given)
    // Then permission flags lead the optional adapter flags, args come last, and one-shot manual stays refused.
    expect(stream?.argv).toEqual(['claude', '-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--include-partial-messages', '--permission-prompt-tool=stdio', '--permission-mode', 'default', '--effort', 'max', '--agent', 'planner', '--settings', '{}', '--max-turns', '3'])
    expect(() => adapter.invocation(given, { prompt: 'go', cwd: '/work' })).toThrow(/one-shot invocation cannot ask for permissions/)
  })
})
