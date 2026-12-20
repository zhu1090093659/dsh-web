import { describe, expect, it } from 'vitest'
import { adapter } from '../src/adapter.ts'
import { ADAPTER_ID_RE, type HarnessProfile } from '../src/contract.ts'

function profile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    id: 'codex',
    name: 'Codex',
    adapter: 'codex',
    enabled: true,
    transport: 'local',
    ...overrides,
  }
}

function lines(events: readonly unknown[]): string {
  return events.map(event => JSON.stringify(event)).join('\n')
}

describe('Codex adapter metadata', () => {
  it('operator reads the documented adapter identity and probe flags', () => {
    // Given the package adapter,
    // When its metadata is inspected,
    // Then the id is a valid contract slug and every documented fact matches.
    expect(adapter.id).toBe('codex')
    expect(ADAPTER_ID_RE.test(adapter.id)).toBe(true)
    expect(adapter.label).toBe('Codex')
    expect(adapter.defaultCommand).toBe('codex')
    expect(adapter.docsUrl).toBe('https://developers.openai.com/codex/cli/reference')
    expect(adapter.versionArgs).toEqual(['--version'])
    expect(adapter.description.length).toBeGreaterThan(0)
  })
})

describe('Codex invocation', () => {
  it('operator runs the default command with exec flags and the prompt on stdin', () => {
    // Given a profile with no command, model or extra args,
    const given = profile()
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: 'Fix the build', cwd: '/work' })
    // Then the documented argv ends with the stdin marker and the prompt travels on stdin.
    expect(result.argv).toEqual(['codex', 'exec', '--json', '--sandbox', 'danger-full-access', '--skip-git-repo-check', '-'])
    expect(result.stdin).toBe('Fix the build')
  })

  it('operator overrides command, model and args without mutating the profile', () => {
    // Given a profile with a padded command, a model and extra args,
    const args = ['--cd', '/work/repo']
    const given = profile({ command: '  /usr/local/bin/codex  ', model: 'gpt-5-codex', args })
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    // Then the trimmed command leads, model and args sit before the stdin marker, and the profile is untouched.
    expect(result.argv).toEqual(['/usr/local/bin/codex', 'exec', '--json', '--sandbox', 'danger-full-access', '--skip-git-repo-check', '--model', 'gpt-5-codex', '--cd', '/work/repo', '-'])
    expect(result.stdin).toBe('go')
    expect(given.args).toEqual(['--cd', '/work/repo'])
    expect(given.model).toBe('gpt-5-codex')
    expect(given.command).toBe('  /usr/local/bin/codex  ')
  })

  it('operator omits the model flag for a blank model string', () => {
    // Given a profile whose model is only whitespace,
    const given = profile({ model: '  ' })
    // When the invocation is built,
    const result = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    // Then no --model flag appears before the stdin marker.
    expect(result.argv).toEqual(['codex', 'exec', '--json', '--sandbox', 'danger-full-access', '--skip-git-repo-check', '-'])
  })

  it('operator gets a refusal instead of a silent permission bypass on a manual one-shot invocation', () => {
    // Given a profile that asks for manual permissions, When the one-shot invocation is built, Then it refuses because the one-shot path cannot ask anybody.
    const given = profile({ permissions: 'manual' })
    expect(() => adapter.invocation(given, { prompt: 'go', cwd: '/work' })).toThrow(/one-shot invocation cannot ask for permissions/)
  })
})

describe('Codex streaming protocol', () => {
  it('operator sees the adapter declare the codex-app-server protocol', () => {
    // Given the package adapter,
    // When its protocol descriptor is inspected,
    // Then the kind names the Codex app-server protocol.
    expect(adapter.protocol?.kind).toBe('codex-app-server')
  })

  it('operator launches the default persistent session with the app-server subcommand', () => {
    // Given a profile with no command, model or extra args,
    const given = profile()
    // When the persistent launch plan is built,
    const result = adapter.protocol?.launch(given)
    // Then the default command runs app-server without model or sandbox flags.
    expect(result?.argv).toEqual(['codex', 'app-server'])
  })

  it('operator overrides command and args without mutating the profile and keeps the model off argv', () => {
    // Given a profile with a padded command, a model and extra args,
    const args = ['--cd', '/work/repo']
    const given = profile({ command: '  /usr/local/bin/codex  ', model: 'gpt-5-codex', args })
    // When the persistent launch plan is built,
    const result = adapter.protocol?.launch(given)
    // Then the trimmed command leads, the args follow the subcommand, and the model never becomes an argv flag.
    expect(result?.argv).toEqual(['/usr/local/bin/codex', 'app-server', '--cd', '/work/repo'])
    expect(result?.argv).not.toContain('--model')
    expect(result?.argv).not.toContain('gpt-5-codex')
    expect(given.args).toEqual(['--cd', '/work/repo'])
    expect(given.model).toBe('gpt-5-codex')
    expect(given.command).toBe('  /usr/local/bin/codex  ')
  })
})

describe('Codex interpretation', () => {
  it('operator reads the last agent message and thread id from a successful event stream', () => {
    // Given a JSONL stream with a thread start and two agent messages,
    const stdout = lines([
      { type: 'thread.started', thread_id: 'thread-42' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'item-1', type: 'agent_message', text: 'First draft' } },
      { type: 'item.completed', item: { id: 'item-2', type: 'agent_message', text: 'Final answer' } },
      { type: 'turn.completed' },
    ])
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the last agent message is the run text and the thread id is the session id.
    expect(result).toEqual({ ok: true, text: 'Final answer', sessionId: 'thread-42' })
  })

  it('operator skips non-JSON lines and non-message items in the event stream', () => {
    // Given a stream with a warning line, a command item and one agent message,
    const stdout = ['warning: retrying', JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', text: 'ls' } }), JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done' } })].join('\n')
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then only the agent message becomes the run text.
    expect(result).toEqual({ ok: true, text: 'Done' })
  })

  it('operator reads a turn.failed event as a failure with its nested error message', () => {
    // Given a stream whose turn fails with a nested error message,
    const stdout = lines([
      { type: 'thread.started', thread_id: 'thread-7' },
      { type: 'turn.failed', error: { message: 'model overloaded' } },
    ])
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 1 })
    // Then the failure carries the nested error message.
    expect(result).toEqual({ ok: false, text: '', error: 'model overloaded' })
  })

  it('operator reads an error event with a direct message as a failure', () => {
    // Given a stream with an error event carrying a top-level message,
    const stdout = JSON.stringify({ type: 'error', message: 'stream disconnected' })
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 1 })
    // Then the failure carries the event message.
    expect(result).toEqual({ ok: false, text: '', error: 'stream disconnected' })
  })

  it('operator keeps the last agent message as failure text when a turn later fails', () => {
    // Given a stream with an agent message followed by a failed turn,
    const stdout = lines([
      { type: 'item.completed', item: { type: 'agent_message', text: 'Partial output' } },
      { type: 'turn.failed', message: 'quota exhausted' },
    ])
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 1 })
    // Then the failure reports the partial text and the failure message.
    expect(result).toEqual({ ok: false, text: 'Partial output', error: 'quota exhausted' })
  })

  it('operator reads a stream without an agent message as a failure', () => {
    // Given a stream with only a thread start and an unrelated event,
    const stdout = lines([
      { type: 'thread.started', thread_id: 'thread-9' },
      { type: 'turn.completed' },
    ])
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the fixed no-message error is returned.
    expect(result).toEqual({ ok: false, text: '', error: 'the Codex event stream ended without an agent message' })
  })

  it('operator ignores a transient error event once a later agent message succeeds', () => {
    // Given a stream with a retryable error event followed by a delivered agent message,
    const stdout = lines([
      { type: 'thread.started', thread_id: 'thread-10' },
      { type: 'error', message: 'stream disconnected; retrying' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'Recovered answer' } },
      { type: 'turn.completed' },
    ])
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the delivered message wins and the error is cleared.
    expect(result).toEqual({ ok: true, text: 'Recovered answer', sessionId: 'thread-10' })
  })

  it('operator surfaces the last error event when no agent message ever arrives', () => {
    // Given a stream with an error event and no agent message,
    const stdout = lines([
      { type: 'error', message: 'stream disconnected' },
      { type: 'error', message: 'retry exhausted' },
    ])
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 1 })
    // Then the last error event is the failure text.
    expect(result).toEqual({ ok: false, text: '', error: 'retry exhausted' })
  })

  it('operator gets a failure rather than an exception for malformed event lines', () => {
    // Given stdout that is not JSONL at all,
    const stdout = 'not json\nalso not json'
    // When the output is interpreted,
    const result = adapter.interpret({ stdout, stderr: '', exitCode: 0 })
    // Then the fixed no-message error is returned without throwing.
    expect(result).toEqual({ ok: false, text: '', error: 'the Codex event stream ended without an agent message' })
  })
})

describe('Codex HarnessProfile options', () => {
  it('operator places profile, model and reasoning effort before args and the stdin marker in exec invocation', () => {
    // Given a profile with cliProfile, model, reasoningEffort and extra args,
    const given = profile({ cliProfile: 'work', model: 'gpt-5.1-codex', reasoningEffort: 'high', args: ['--cd', '/repo'] })
    // When the one-shot invocation is built,
    const result = adapter.invocation(given, { prompt: 'fix tests', cwd: '/work' })
    // Then profile precedes model, effort is a quoted TOML config override, args follow, and stdin carries the prompt.
    expect(result.argv).toEqual(['codex', 'exec', '--json', '--sandbox', 'danger-full-access', '--skip-git-repo-check', '--profile', 'work', '--model', 'gpt-5.1-codex', '--config', 'model_reasoning_effort="high"', '--cd', '/repo', '-'])
    expect(result.stdin).toBe('fix tests')
  })

  it('operator serializes reasoning effort as a JSON-quoted TOML string value', () => {
    // Given a profile with only a reasoning effort,
    const given = profile({ reasoningEffort: 'xhigh' })
    // When the one-shot invocation is built,
    const result = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    // Then the config override uses JSON.stringify quoting.
    expect(result.argv).toEqual(['codex', 'exec', '--json', '--sandbox', 'danger-full-access', '--skip-git-repo-check', '--config', 'model_reasoning_effort="xhigh"', '-'])
  })

  it('operator omits profile and effort flags when cliProfile or reasoningEffort are blank', () => {
    // Given a profile with whitespace cliProfile and empty reasoningEffort,
    const given = profile({ cliProfile: '   ', reasoningEffort: '' })
    // When the one-shot invocation is built,
    const result = adapter.invocation(given, { prompt: 'go', cwd: '/work' })
    // Then no --profile or --config flag appears.
    expect(result.argv).toEqual(['codex', 'exec', '--json', '--sandbox', 'danger-full-access', '--skip-git-repo-check', '-'])
    expect(result.stdin).toBe('go')
  })

  it('operator keeps app-server launch argv free of cliProfile, model and reasoningEffort flags', () => {
    // Given a profile with cliProfile, model, reasoningEffort and extra args,
    const given = profile({ cliProfile: 'work', model: 'gpt-5-codex', reasoningEffort: 'low', args: ['--cd', '/repo'] })
    // When the persistent launch plan is built,
    const result = adapter.protocol?.launch(given)
    // Then launch argv carries only command, app-server and profile args.
    expect(result?.argv).toEqual(['codex', 'app-server', '--cd', '/repo'])
    expect(given.cliProfile).toBe('work')
    expect(given.reasoningEffort).toBe('low')
  })

  it('operator still refuses a manual one-shot invocation carrying cliProfile and reasoningEffort', () => {
    // Given a manual permissions profile with cliProfile and reasoningEffort,
    const given = profile({ permissions: 'manual', cliProfile: 'work', reasoningEffort: 'medium' })
    // When the one-shot invocation is built,
    // Then it refuses because the one-shot path cannot ask for permissions.
    expect(() => adapter.invocation(given, { prompt: 'go', cwd: '/work' })).toThrow(/one-shot invocation cannot ask for permissions/)
  })
})
