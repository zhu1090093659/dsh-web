import { describe, expect, it } from 'vitest'
import { adapter } from '../src/adapter.ts'
import { ADAPTER_ID_RE, type HarnessProfile } from '../src/contract.ts'

function profile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    id: 'kimi',
    name: 'Kimi',
    adapter: 'kimi-code',
    enabled: true,
    transport: 'local',
    ...overrides,
  }
}

function lines(events: readonly unknown[]): string {
  return events.map(event => JSON.stringify(event)).join('\n')
}

describe('Kimi Code adapter metadata', () => {
  it('operator reads the documented adapter identity and probe flags', () => {
    // Given the package adapter,
    // When its metadata is inspected,
    // Then the id is a valid contract slug and every documented fact matches.
    expect(adapter.id).toBe('kimi-code')
    expect(ADAPTER_ID_RE.test(adapter.id)).toBe(true)
    expect(adapter.label).toBe('Kimi Code')
    expect(adapter.defaultCommand).toBe('kimi')
    expect(adapter.docsUrl).toBe('https://www.kimi.com/code/docs/kimi-code-cli/reference/kimi-command.html')
    expect(adapter.versionArgs).toEqual(['--version'])
    expect(adapter.description.length).toBeGreaterThan(0)
  })
})

describe('Kimi Code invocation', () => {
  it('operator passes the prompt as an argv value and sends no stdin', () => {
    // Given a profile with no command, model or extra args,
    const given = profile()
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: 'Fix the build', cwd: '/work' })
    // Then the prompt is one argv value, the stream-json flags follow, and stdin is absent.
    expect(result.argv).toEqual(['kimi', '--prompt=Fix the build', '--output-format', 'stream-json'])
    expect(result.stdin).toBeUndefined()
  })

  it('operator overrides command, model and args without mutating the profile', () => {
    // Given a profile with a padded command, a model and extra args,
    const args = ['--thinking']
    const given = profile({ command: '  /opt/bin/kimi  ', model: 'kimi-k2', args })
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    // Then the trimmed command leads, the prompt stays in argv, and the profile is untouched.
    expect(result.argv).toEqual(['/opt/bin/kimi', '--prompt=go', '--output-format', 'stream-json', '--model', 'kimi-k2', '--thinking'])
    expect(given.args).toEqual(['--thinking'])
    expect(given.model).toBe('kimi-k2')
    expect(given.command).toBe('  /opt/bin/kimi  ')
  })

  it('operator omits the model flag for a blank model string', () => {
    // Given a profile whose model is only whitespace,
    const given = profile({ model: '   ' })
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    // Then no --model flag is added.
    expect(result.argv).toEqual(['kimi', '--prompt=go', '--output-format', 'stream-json'])
  })
})

describe('Kimi Code prompt binding', () => {
  it('operator binds a prompt that starts with a hyphen and never passes --auto with the prompt option', () => {
    // Given a prompt that begins with a hyphen,
    const given = profile()
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: '--explain the flag', cwd: '/work' })
    // Then the prompt travels in one --prompt= token and no --auto flag is added.
    expect(result.argv).toEqual(['kimi', '--prompt=--explain the flag', '--output-format', 'stream-json'])
    expect(result.argv).not.toContain('--auto')
  })
})

describe('Kimi Code streaming protocol', () => {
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
    // Then the default command runs the acp subcommand without prompt or auto flags.
    expect(result?.argv).toEqual(['kimi', 'acp'])
  })

  it('operator overrides command and args without mutating the profile and keeps model and prompt off argv', () => {
    // Given a profile with a padded command, a model and extra args,
    const args = ['--thinking']
    const given = profile({ command: '  /opt/bin/kimi  ', model: 'kimi-k2', args })
    // When the persistent launch plan is built,
    const result = adapter.protocol?.launch(given)
    // Then the trimmed command leads, the args follow the subcommand, and model and prompt never become argv flags.
    expect(result?.argv).toEqual(['/opt/bin/kimi', 'acp', '--thinking'])
    expect(result?.argv).not.toContain('--model')
    expect(result?.argv).not.toContain('--prompt')
    expect(result?.argv).not.toContain('-p')
    expect(result?.argv).not.toContain('--auto')
    expect(given.args).toEqual(['--thinking'])
    expect(given.model).toBe('kimi-k2')
    expect(given.command).toBe('  /opt/bin/kimi  ')
  })
})

describe('Kimi Code interpretation', () => {
  it('operator reads the last plain assistant message and the resume session id', () => {
    // Given a stream with a resume hint, a tool-call assistant turn and a plain answer,
    const stdout = lines([
      { type: 'session.resume_hint', session_id: 'kimi-sess-1' },
      { role: 'assistant', content: 'Let me check the files.', tool_calls: [{ id: 'call-1' }] },
      { role: 'assistant', content: 'All done.' },
    ])
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the final plain answer is the run text and the resume id is the session id.
    expect(result).toEqual({ ok: true, text: 'All done.', sessionId: 'kimi-sess-1' })
  })

  it('operator keeps the last plain assistant message even when a tool-call turn follows', () => {
    // Given a stream whose last assistant event carries tool calls,
    const stdout = lines([
      { role: 'assistant', content: 'Answer', tool_calls: [] },
      { role: 'assistant', content: 'Working on it', tool_calls: [{ id: 'call-2' }] },
    ])
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the plain answer wins over the tool-call turn.
    expect(result).toEqual({ ok: true, text: 'Answer' })
  })

  it('operator falls back to the last assistant content when every turn carries tool calls', () => {
    // Given a stream whose assistant events all carry tool calls,
    const stdout = lines([
      { role: 'assistant', content: 'First pass', tool_calls: [{ id: 'call-1' }] },
      { role: 'assistant', content: 'Second pass', tool_calls: [{ id: 'call-2' }] },
    ])
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the last assistant content becomes the run text.
    expect(result).toEqual({ ok: true, text: 'Second pass' })
  })

  it('operator skips non-JSON lines and reads the remaining assistant message', () => {
    // Given a stream with a warning line before a JSON event,
    const stdout = 'warning: retrying\n' + JSON.stringify({ role: 'assistant', content: 'Recovered' })
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the valid assistant message is returned.
    expect(result).toEqual({ ok: true, text: 'Recovered' })
  })

  it('operator reads a stream without an assistant message as a failure', () => {
    // Given a stream with only a resume hint and a user event,
    const stdout = lines([
      { type: 'session.resume_hint', session_id: 'kimi-sess-2' },
      { role: 'user', content: 'hi' },
    ])
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the fixed no-assistant error is returned.
    expect(result).toEqual({ ok: false, text: '', error: 'the Kimi Code event stream ended without an assistant message' })
  })

  it('operator gets a failure rather than an exception for malformed output', () => {
    // Given stdout that is not JSONL at all,
    const stdout = 'not json\nalso not json'
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the fixed no-assistant error is returned without throwing.
    expect(result).toEqual({ ok: false, text: '', error: 'the Kimi Code event stream ended without an assistant message' })
  })
})

describe('Kimi Code HarnessProfile options', () => {
  it('operator keeps one-shot and ACP argv unchanged when protocol-level fields are set', () => {
    // Given a profile with reasoningEffort, sessionMode, authMethod and fields unused by this adapter,
    const given = profile({ reasoningEffort: 'high', sessionMode: 'plan', authMethod: 'oauth', cliProfile: 'work', settingsPath: '/tmp/s.json', settings: { a: 1 }, appDataDir: '/tmp/data', agent: 'helper' })
    // When one-shot invocation and ACP launch plans are built,
    const once = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    const acp = adapter.protocol?.launch(given)
    // Then neither argv gains extra flags and one-shot stdin stays absent.
    expect(once.argv).toEqual(['kimi', '--prompt=go', '--output-format', 'stream-json'])
    expect(once.stdin).toBeUndefined()
    expect(acp?.argv).toEqual(['kimi', 'acp'])
  })

  it('operator keeps model and args mapping unchanged alongside session config fields', () => {
    // Given a profile with model, args, reasoningEffort, sessionMode and authMethod,
    const given = profile({ model: 'kimi-k2', reasoningEffort: 'max', sessionMode: 'default', authMethod: 'api-key', args: ['--thinking'] })
    // When one-shot invocation and ACP launch plans are built,
    const once = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    const acp = adapter.protocol?.launch(given)
    // Then one-shot still passes --model and args while ACP passes only acp and args.
    expect(once.argv).toEqual(['kimi', '--prompt=go', '--output-format', 'stream-json', '--model', 'kimi-k2', '--thinking'])
    expect(acp?.argv).toEqual(['kimi', 'acp', '--thinking'])
  })
})
