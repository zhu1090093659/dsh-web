import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { AcpHarnessDriver } from '../src/host/harness-driver-acp.ts'
import { ClaudeStreamJsonHarnessDriver } from '../src/host/harness-driver-claude.ts'
import { CodexAppServerHarnessDriver } from '../src/host/harness-driver-codex.ts'
import { HarnessAdapterRegistry } from '../src/host/harness-adapter.ts'
import { HarnessSessionManager } from '../src/host/harness-session.ts'
import { probeHarnessOptions } from '../src/host/harness-options.ts'
import { AgentsError } from '../src/core/errors.ts'
import type { HarnessDriver } from '../src/host/harness-driver.ts'
import type { HarnessSessionTransport } from '../src/host/harness-session-transport.ts'
import { isRecord } from '../src/host/harness-driver.ts'
import { gateHarnessDraft, gateMemberDraft, isValidHarnessSettings, parseHarnessConfigureBody, parseHarnessOptionsBody, parseNativeMirrorConfigureBody, parseNativeMirrorSwitchBody } from '../src/protocol.ts'
import { HarnessLedger } from '../src/host/harness-ledger.ts'
import { flattenCodexProfileOverrides, loadCodexProfileOverrides, parseCodexProfileToml } from '../src/host/codex-profile.ts'
import { FakeStdio, flushMicrotasks, makeAdapter, makeDriverFixture } from './driver-fake-stdio.ts'

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-harness-options-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function modelOption(current: string, values: readonly string[]) {
  return { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: current, options: values.map(value => ({ value, name: value.toUpperCase() })) }
}

function thoughtOption(current: string, values: readonly string[]) {
  return { id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: current, options: values.map(value => ({ value, name: value })) }
}

function modeOption(current: string) {
  return { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: current, options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] }
}

describe('ACP runtime configuration and authentication', () => {
  it('operator authenticates after session/new asks for login and applies configured pins in order', async () => {
    // Given an ACP server that requires non-interactive API-key auth before creating a session
    const fixture = makeDriverFixture({
      protocol: 'acp',
      cwd: '/work/repo',
      profile: { command: '/unique/bin/agy-auth-test-1', model: 'gemini-4-neon', reasoningEffort: 'xhigh', sessionMode: 'plan' },
    })
    let sessionAttempts = 0
    fixture.stdio.onWrite((_line, parsed) => {
      if (isRecord(parsed)) {
        const frame = parsed
        if (frame.method === 'initialize') {
          fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal', name: 'Google OAuth' }, { id: 'gemini-api-key', name: 'Gemini API key' }], agentCapabilities: { sessionCapabilities: { close: {} } } } })
        } else if (frame.method === 'session/new') {
          sessionAttempts += 1
          if (sessionAttempts === 1) fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: 'Authentication required' } })
          else fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'ses-auth-1', configOptions: [modelOption('gemini-3.1-pro', ['gemini-3.1-pro', 'gemini-4-neon']), thoughtOption('low', ['low', 'high']), modeOption('default')] } })
        } else if (frame.method === 'authenticate') {
          fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: {} })
        } else if (frame.method === 'session/set_config_option') {
          const params = frame.params as { configId: string; value: string }
          const next = params.configId === 'model'
            ? [modelOption('gemini-4-neon', ['gemini-3.1-pro', 'gemini-4-neon']), thoughtOption('low', ['low', 'medium', 'high', 'xhigh']), modeOption('default')]
            : params.configId === 'thought_level'
              ? [modelOption('gemini-4-neon', ['gemini-3.1-pro', 'gemini-4-neon']), thoughtOption(params.value, ['low', 'medium', 'high', 'xhigh']), modeOption('default')]
              : [modelOption('gemini-4-neon', ['gemini-3.1-pro', 'gemini-4-neon']), thoughtOption('xhigh', ['low', 'medium', 'high', 'xhigh']), modeOption(params.value)]
          fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { configOptions: next } })
        }
      }
    })
    const driver = new AcpHarnessDriver(fixture.ctx)
    // When the driver starts and authenticates then applies model, effort and mode
    await driver.start()
    const frames = fixture.stdio.writtenFrames()
    const methods = frames.map(frame => String(frame.method))
    const paramsOf = (method: string) => frames.filter(frame => frame.method === method).map(frame => frame.params as Record<string, unknown>)
    // Then authenticate ran before the second session/new and pins applied model -> effort -> mode
    expect(driver.sessionId).toBe('ses-auth-1')
    expect(sessionAttempts).toBe(2)
    expect(methods[0]).toBe('initialize')
    expect(methods[1]).toBe('session/new')
    expect(methods[2]).toBe('authenticate')
    expect(methods[3]).toBe('session/new')
    expect(paramsOf('authenticate').map(p => p.methodId)).toEqual(['gemini-api-key'])
    expect(paramsOf('session/set_config_option').map(p => [p.configId, p.value])).toEqual([
      ['model', 'gemini-4-neon'],
      ['thought_level', 'xhigh'],
      ['mode', 'plan'],
    ])
    const state = driver.runtimeState()
    expect(state.model).toBe('gemini-4-neon')
    expect(state.reasoningEffort).toBe('xhigh')
    expect(state.sessionMode).toBe('plan')
    expect(state.options.efforts).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(state.options.authMethods.map(item => item.value)).toEqual(['oauth-personal', 'gemini-api-key'])
  })

  it('operator receives Kimi terminal login guidance instead of Antigravity instructions', async () => {
    // Given Kimi advertises only its terminal device-code login and cannot create a session yet
    const fixture = makeDriverFixture({
      protocol: 'acp',
      profile: { adapter: 'kimi-code', command: '/unique/bin/kimi-terminal-auth' },
    })
    fixture.stdio.onWrite((_line, parsed) => {
      if (!isRecord(parsed)) return
      if (parsed.method === 'initialize') {
        fixture.stdio.pushLine({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: 1, authMethods: [{ id: 'login', type: 'terminal', name: 'Login with Kimi account' }] } })
      }
      if (parsed.method === 'session/new') {
        fixture.stdio.pushLine({ jsonrpc: '2.0', id: parsed.id, error: { code: -32000, message: 'Authentication required' } })
      }
    })
    const driver = new AcpHarnessDriver(fixture.ctx)
    // When automatic authentication cannot use the terminal-only method
    const failure = await driver.start().then(() => undefined, error => error as Error)
    // Then the failure names Kimi's own login command and never sends a non-interactive authenticate request
    expect(failure).toBeInstanceOf(Error)
    if (failure === undefined) throw new Error('expected Kimi session startup to fail without terminal login')
    expect(failure.message).toContain('for Kimi Code run kimi acp --login')
    expect(failure.message).not.toContain('Antigravity')
    expect(fixture.stdio.writtenFrames().filter(frame => frame.method === 'authenticate')).toEqual([])
  })

  it('operator refuses an unlisted ACP model without sending an invalid config value', async () => {
    // Given a running ACP session advertising only two model values
    const fixture = makeDriverFixture({ protocol: 'acp', profile: { command: '/unique/bin/agy-model-refuse' } })
    fixture.stdio.onWrite((_line, parsed) => {
      const frame = parsed as Record<string, unknown>
      if (frame.method === 'initialize') fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1 } })
      if (frame.method === 'session/new') fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'ses-known', configOptions: [modelOption('a', ['a', 'b'])] } })
    })
    const driver = new AcpHarnessDriver(fixture.ctx)
    await driver.start()
    // When switching to an unlisted model id
    await expect(driver.configure({ model: 'unknown-model-id' })).rejects.toThrow('ACP model "unknown-model-id" is not offered')
    // Then no session/set_config_option carried the invalid value
    const sentValues = fixture.stdio.writtenFrames().filter(frame => frame.method === 'session/set_config_option')
    expect(sentValues).toEqual([])
  })
})

describe('Claude and Codex runtime configuration', () => {
  function scriptClaude(fixture: ReturnType<typeof makeDriverFixture>, refuseModel: boolean): void {
    fixture.stdio.onWrite((_line, parsed) => {
      const frame = parsed as Record<string, unknown>
      if (frame.type !== 'control_request') return
      const req = frame.request as Record<string, unknown>
      if (req.subtype === 'initialize') {
        fixture.stdio.pushLine({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { models: [{ value: 'fable', displayName: 'Fable', supportedEffortLevels: ['low', 'high'] }], agents: [{ name: 'Explore', description: 'Read only' }] } } })
      } else if (req.subtype === 'set_model') {
        fixture.stdio.pushLine({ type: 'control_response', response: refuseModel ? { subtype: 'error', request_id: frame.request_id, error: 'model refused by endpoint' } : { subtype: 'success', request_id: frame.request_id, response: { model: req.model } } })
      } else if (req.subtype === 'apply_flag_settings') {
        fixture.stdio.pushLine({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id } })
      }
    })
  }

  it('operator switches Claude model then effort and reports initialize models and agents', async () => {
    // Given a started Claude stream-json session with catalog models
    const fixture = makeDriverFixture({ protocol: 'claude-stream-json' })
    scriptClaude(fixture, false)
    const driver = new ClaudeStreamJsonHarnessDriver(fixture.ctx)
    await driver.start()
    // When configuring a model and reasoning effort
    const snapshot = await driver.configure({ model: 'anyrouter/claude-fable-5-2', reasoningEffort: 'max' })
    const subtypes = fixture.stdio.writtenFrames().filter(frame => frame.type === 'control_request').map(frame => (frame.request as Record<string, unknown>).subtype)
    // Then set_model precedes apply_flag_settings and the snapshot reflects the live values
    expect(subtypes).toEqual(['initialize', 'set_model', 'apply_flag_settings'])
    expect(snapshot.model).toBe('anyrouter/claude-fable-5-2')
    expect(snapshot.reasoningEffort).toBe('max')
    expect(snapshot.options.models.map(item => item.value)).toEqual(['fable'])
    expect(snapshot.options.agents.map(item => item.value)).toEqual(['Explore'])
    await driver.close()
  })

  it('operator stops Claude configuration when set_model fails or sessionMode is unsupported', async () => {
    // Given a Claude CLI that refuses set_model
    const refused = makeDriverFixture({ protocol: 'claude-stream-json' })
    scriptClaude(refused, true)
    const refusedDriver = new ClaudeStreamJsonHarnessDriver(refused.ctx)
    await refusedDriver.start()
    // When applying a model and effort together
    await expect(refusedDriver.configure({ model: 'bad-model', reasoningEffort: 'high' })).rejects.toThrow('model refused by endpoint')
    // Then effort was not attempted after model failure
    const afterRefusal = refused.stdio.writtenFrames().filter(frame => frame.type === 'control_request').map(frame => (frame.request as Record<string, unknown>).subtype)
    expect(afterRefusal).toEqual(['initialize', 'set_model'])
    await refusedDriver.close()

    const unsupported = makeDriverFixture({ protocol: 'claude-stream-json' })
    scriptClaude(unsupported, false)
    const unsupportedDriver = new ClaudeStreamJsonHarnessDriver(unsupported.ctx)
    await unsupportedDriver.start()
    // Given a patch containing sessionMode, When configured, Then refused before model changes
    await expect(unsupportedDriver.configure({ model: 'fable', sessionMode: 'plan' })).rejects.toThrow('does not use sessionMode')
    expect(unsupported.stdio.writtenFrames().filter(frame => frame.type === 'control_request')).toHaveLength(1)
    await unsupportedDriver.close()
  })

  it('operator applies a Codex CLI profile file via thread/start config overrides and keeps explicit pins', async () => {
    // Given a temporary CODEX_HOME profile file plus explicit Harness model and effort pins
    const home = tempDir()
    writeFileSync(join(home, 'deep-review.config.toml'), 'model = "file-model"\nweb_search = "cached"\n[model_providers.corp]\nbase_url = "https://corp.example.test/v1"\n', 'utf8')
    const fixture = makeDriverFixture({ protocol: 'codex-app-server', cwd: home, profile: { model: 'gpt-5-codex', reasoningEffort: 'high', cliProfile: 'deep-review', env: { CODEX_HOME: home } } })
    fixture.stdio.onWrite((_line, parsed) => {
      const frame = parsed as Record<string, unknown>
      if (frame.method === 'initialize') fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: {} })
      if (frame.method === 'thread/start') fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { thread: { id: 'thr-cfg' } } })
      if (frame.method === 'model/list') fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { data: [{ model: 'gpt-5.1', displayName: 'GPT-5.1', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }] } })
      if (frame.method === 'turn/start') {
        fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { turn: { id: 'turn-new' } } })
        fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-cfg', turn: { id: 'turn-new', status: 'completed' } } })
      }
    })
    const driver = new CodexAppServerHarnessDriver(fixture.ctx)
    await driver.start()
    // When configuring a new model and effort and prompting
    const snapshot = await driver.configure({ model: 'gpt-5.1', reasoningEffort: 'low' })
    const outcome = await driver.prompt('next turn')
    // Then thread/start carries config overrides from the TOML file without a nonexistent profile key
    const byMethod = (method: string) => fixture.stdio.writtenFrames().find(frame => frame.method === method)?.params
    const threadStart = byMethod('thread/start') as Record<string, unknown>
    expect('profile' in threadStart).toBe(false)
    expect(threadStart).toEqual({ cwd: home, model: 'gpt-5-codex', config: { web_search: 'cached', 'model_providers.corp.base_url': 'https://corp.example.test/v1', model_reasoning_effort: 'high' }, approvalPolicy: 'never', sandbox: 'danger-full-access' })
    expect(byMethod('turn/start')).toEqual({ threadId: 'thr-cfg', input: [{ type: 'text', text: 'next turn' }], model: 'gpt-5.1', effort: 'low' })
    expect(snapshot.options.models.map(item => [item.value, item.efforts])).toEqual([['gpt-5.1', ['low', 'high']]])
    expect(outcome.ok).toBe(true)
    await driver.close()
  })

  it('operator inherits model, effort and nested provider settings from a Codex profile file when pins are unset', async () => {
    // Given a Codex v2 profile TOML with comments, nested provider tables, quoted keys and multiline arrays
    const home = tempDir()
    const lines = [
      '# profile defaults',
      'model = "gpt-5-profile"',
      'model_reasoning_effort = "medium"',
      '[model_providers.corp]',
      'base_url = "https://corp.example.test/v1" # inline comment',
      'label = "team #1"',
      '[model_providers.corp.http_headers]',
      'X-Team = "agents"',
      '"X-Note" = "literal # hash"',
      '[model_providers.corp.extra]',
      'tags = [',
      '  "fast",',
      '  "review", # trailing comment',
      ']',
    ]
    writeFileSync(join(home, 'review-2.config.toml'), lines.join('\n'), 'utf8')
    const fixture = makeDriverFixture({ protocol: 'codex-app-server', cwd: home, profile: { cliProfile: 'review-2', env: { CODEX_HOME: home } } })
    fixture.stdio.onWrite((_line, parsed) => {
      const frame = parsed as Record<string, unknown>
      if (frame.method === 'initialize') fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: {} })
      if (frame.method === 'thread/start') fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { thread: { id: 'thr-prof' } } })
      if (frame.method === 'turn/start') {
        fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { turn: { id: 'turn-p' } } })
        fixture.stdio.pushLine({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-prof', turn: { id: 'turn-p', status: 'completed' } } })
      }
    })
    const driver = new CodexAppServerHarnessDriver(fixture.ctx)
    // When starting and prompting without explicit Harness model or effort pins
    await driver.start()
    const runtime = driver.runtimeState()
    await driver.prompt('go')
    const frames = fixture.stdio.writtenFrames()
    const threadStart = frames.find(frame => frame.method === 'thread/start')?.params as Record<string, unknown>
    const turnStart = frames.find(frame => frame.method === 'turn/start')?.params as Record<string, unknown>
    // Then profile model/effort become thread model and turn defaults, and nested TOML keys flatten into config
    expect(threadStart.model).toBe('gpt-5-profile')
    expect(threadStart.config).toEqual({
      model_reasoning_effort: 'medium',
      'model_providers.corp.base_url': 'https://corp.example.test/v1',
      'model_providers.corp.label': 'team #1',
      'model_providers.corp.http_headers.X-Team': 'agents',
      'model_providers.corp.http_headers.X-Note': 'literal # hash',
      'model_providers.corp.extra.tags': ['fast', 'review'],
    })
    expect(runtime.model).toBe('gpt-5-profile')
    expect(runtime.reasoningEffort).toBe('medium')
    expect(turnStart.model).toBe('gpt-5-profile')
    expect(turnStart.effort).toBe('medium')
    await driver.close()
  })

  it('operator refuses Codex session start when the named CLI profile file is missing', async () => {
    // Given a CODEX_HOME without the requested profile file
    const home = tempDir()
    const fixture = makeDriverFixture({ protocol: 'codex-app-server', cwd: home, profile: { cliProfile: 'absent-prof', env: { CODEX_HOME: home } } })
    fixture.stdio.onWrite((_line, parsed) => {
      const frame = parsed as Record<string, unknown>
      if (frame.method === 'initialize') fixture.stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: {} })
    })
    const driver = new CodexAppServerHarnessDriver(fixture.ctx)
    // When starting the session, Then it fails explicitly and never sends thread/start
    await expect(driver.start()).rejects.toThrow('cannot read Codex CLI profile "absent-prof"')
    expect(fixture.stdio.writtenFrames().some(frame => frame.method === 'thread/start')).toBe(false)
    await driver.close()
  })

  it('operator parses TOML strings, numbers and array tables and refuses duplicate or __proto__ keys', () => {
    // Given a TOML text with multiline basic/literal strings, radix numbers, floats and array tables
    const text = [
      'title = """',
      'alpha \\',
      '   beta"""',
      "raw = 'C:\\tools\\codex'",
      'hex = 0x10',
      'oct = 0o10',
      'ratio = -1.25e2',
      'inline = { a = 1, b.c = "two" }',
      '[[hooks]]',
      'name = "first"',
      '[[hooks]]',
      'name = "second"',
    ].join('\n')
    // When parsed, Then values match TOML semantics
    const parsed = parseCodexProfileToml(text)
    expect(parsed.title).toBe('alpha beta')
    expect(parsed.raw).toBe('C:\\tools\\codex')
    expect(parsed.hex).toBe(16)
    expect(parsed.oct).toBe(8)
    expect(parsed.ratio).toBe(-125)
    expect(parsed.inline).toEqual({ a: 1, b: { c: 'two' } })
    expect(parsed.hooks).toEqual([{ name: 'first' }, { name: 'second' }])
    // And unsafe or duplicate keys are rejected
    expect(() => parseCodexProfileToml('__proto__.x = 1')).toThrow('forbidden TOML key')
    expect(() => parseCodexProfileToml('__proto__ = { a = 1 }')).toThrow('forbidden TOML key')
    expect(() => parseCodexProfileToml('a = 1\na = 2')).toThrow('duplicate TOML key')
  })
})

describe('Harness session manager live configuration', () => {
  it('operator serializes configure calls and refuses configuration during a running turn', async () => {
    // Given a session manager whose driver records configure order behind deferred gates
    const calls: string[] = []
    const releases: Array<() => void> = []
    const stubDriver: HarnessDriver = {
      kind: 'acp',
      sessionId: 'native-cfg',
      start: async () => undefined,
      prompt: async () => {
        await new Promise<void>((resolve) => { releases.push(resolve) })
        return { ok: true, text: 'done', sessionId: 'native-cfg' }
      },
      cancel: async () => undefined,
      close: async () => undefined,
      respondPermission: () => undefined,
      configure: async (patch) => {
        const model = patch.model ?? ''
        calls.push(model)
        await new Promise<void>((resolve) => { releases.push(resolve) })
        stubStateModel = model
        return { model, options: { models: [], efforts: [], modes: [], agents: [], authMethods: [], cliProfiles: [] } }
      },
      runtimeState: () => ({ ...(stubStateModel === '' ? {} : { model: stubStateModel }), options: { models: [], efforts: [], modes: [], agents: [], authMethods: [], cliProfiles: [] } }),
    }
    let stubStateModel = ''
    const manager = new HarnessSessionManager({
      transport: { open: async () => ({ cwd: '/repo', stdio: new FakeStdio() }) },
      driverFactory: () => stubDriver,
      idleTtlMs: 60_000,
    })
    const adapter = makeAdapter('acp')
    const handle = await manager.start({ id: 'h1', name: 'H1', adapter: 'fake', enabled: true, transport: 'local', createdAt: 1, updatedAt: 1 }, adapter)
    // When two model patches are queued back to back
    const first = manager.configure(handle.id, { model: 'm-one' })
    const second = manager.configure(handle.id, { model: 'm-two' })
    await flushMicrotasks()
    // Then only the first runs until released
    expect(calls).toEqual(['m-one'])
    releases.shift()?.()
    await flushMicrotasks()
    expect(calls).toEqual(['m-one', 'm-two'])
    releases.shift()?.()
    const [viewOne, viewTwo] = await Promise.all([first, second])
    expect(viewOne.model).toBe('m-one')
    expect(viewTwo.model).toBe('m-two')

    // Given a running turn, When configuring, Then busy refusal is raised
    void manager.turn(handle.id, 'busy')
    await flushMicrotasks()
    await expect(manager.configure(handle.id, { model: 'm-three' })).rejects.toThrow('cannot change harness model')
    releases.splice(0).forEach(release => release())
    await flushMicrotasks()
    manager.dispose()
  })

  it('operator refuses a turn while a configure RPC is in flight and runs it after configure settles', async () => {
    // Given a session whose driver configure blocks on a deferred gate
    let releaseConfigure: (() => void) | undefined
    let modelValue = ''
    const stubDriver: HarnessDriver = {
      kind: 'acp',
      sessionId: 'native-race',
      start: async () => undefined,
      prompt: async () => ({ ok: true, text: 'ok', sessionId: 'native-race' }),
      cancel: async () => undefined,
      close: async () => undefined,
      respondPermission: () => undefined,
      configure: async (patch) => {
        await new Promise<void>((resolve) => { releaseConfigure = resolve })
        modelValue = patch.model ?? ''
        return { model: modelValue, options: { models: [], efforts: [], modes: [], agents: [], authMethods: [], cliProfiles: [] } }
      },
    }
    const manager = new HarnessSessionManager({
      transport: { open: async () => ({ cwd: '/repo', stdio: new FakeStdio() }) },
      driverFactory: () => stubDriver,
    })
    const handle = await manager.start({ id: 'race-1', name: 'Race', adapter: 'fake', enabled: true, transport: 'local', createdAt: 1, updatedAt: 1 }, makeAdapter('acp'))
    // When a turn is requested before the pending configure resolves
    const pendingConfigure = manager.configure(handle.id, { model: 'm-live' })
    await flushMicrotasks()
    // Then turn is refused busy, and after configure settles turn runs on the updated model
    await expect(manager.turn(handle.id, 'early')).rejects.toThrow('while a model or reasoning effort change is being applied')
    expect(() => manager.send(handle.id, 'early-send')).toThrow('while a model or reasoning effort change is being applied')
    releaseConfigure?.()
    await pendingConfigure
    const outcome = await manager.turn(handle.id, 'after')
    expect(outcome.ok).toBe(true)
    manager.dispose()
  })

  it('operator surfaces driver configure failures as invalid-request domain errors with the original reason', async () => {
    // Given a session manager whose driver configure rejects with a plain Error
    const failingDriver: HarnessDriver = {
      kind: 'acp',
      sessionId: 'native-fail',
      start: async () => undefined,
      prompt: async () => ({ ok: true, text: '', sessionId: 'native-fail' }),
      cancel: async () => undefined,
      close: async () => undefined,
      respondPermission: () => undefined,
      configure: async () => { throw new Error('model "missing" is not offered; available values: a, b') },
    }
    const manager = new HarnessSessionManager({
      transport: { open: async () => ({ cwd: '/repo', stdio: new FakeStdio() }) },
      driverFactory: () => failingDriver,
    })
    const handle = await manager.start({ id: 'h2', name: 'H2', adapter: 'fake', enabled: true, transport: 'local', createdAt: 1, updatedAt: 1 }, makeAdapter('acp'))
    // When configuring a model and catching the rejection
    let caught: unknown
    try { await manager.configure(handle.id, { model: 'missing' }) } catch (error) { caught = error }
    manager.dispose()
    // Then rejection is an AgentsError with code invalid-request and the underlying message
    expect(caught).toBeInstanceOf(AgentsError)
    expect((caught as AgentsError).code).toBe('invalid-request')
    expect((caught as Error).message).toBe('model "missing" is not offered; available values: a, b')
  })
})

describe('Harness option probes and gates', () => {
  it('operator validates new profile fields and bounds inline settings objects', () => {
    // Given a draft with all new profile fields and malformed settings variants
    const draft = {
      name: 'Claude Magpie', adapter: 'claude-code', model: 'kimi/kimi-1218-preview', reasoningEffort: 'max',
      cliProfile: 'work', settingsPath: '/tmp/settings.json', settings: { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' } },
      appDataDir: 'antigravity-cli-magpie', agent: 'Explore', sessionMode: 'plan', authMethod: 'gemini-api-key',
    }
    // When gated
    const gated = gateHarnessDraft(draft)
    const tooLarge = gateHarnessDraft({ name: 'Big', adapter: 'claude-code', settings: { blob: 'x'.repeat(40_000) } })
    const protoPollution = gateHarnessDraft(JSON.parse('{"name":"P","adapter":"claude-code","settings":{"__proto__":{"x":1}}}'))
    const arraySettings = gateHarnessDraft({ name: 'Arr', adapter: 'claude-code', settings: [1] })
    // Then valid fields round-trip and invalid settings shapes are refused
    expect('value' in gated && gated.value).toMatchObject(draft)
    expect('reason' in tooLarge).toBe(true)
    expect('reason' in protoPollution).toBe(true)
    expect('reason' in arraySettings).toBe(true)
    expect(parseHarnessOptionsBody({ harness: { adapter: 'claude-code' } })?.harness.name).toBe('probe')
    expect(gateMemberDraft({ name: 'M', harness: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' })).toEqual({ value: { name: 'M', harness: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' } })
    expect('reason' in gateMemberDraft({ name: 'M', harness: 'agy', permission: 'read-only' })).toBe(true)
    expect(parseNativeMirrorConfigureBody({ localSessionId: 's1', model: 'm1' })).toEqual({ localSessionId: 's1', model: 'm1' })
    expect(parseNativeMirrorConfigureBody({ localSessionId: 's1' })).toBe(undefined)
    expect(parseNativeMirrorSwitchBody({ localSessionId: 's1', target: { kind: 'harness', harnessId: 'agy' } })).toEqual({ localSessionId: 's1', target: { kind: 'harness', harnessId: 'agy' } })
  })

  it('operator gates UTF-8 byte caps, deep __proto__ keys, NUL patches, unsafe CLI profiles and wrapper settings conflicts', () => {
    // Given multibyte settings just above 32 KiB in UTF-8 but below 32768 JS characters
    const multibyte = { blob: '汉'.repeat(12_000) }
    const deepProtoJson = '{"k":'.repeat(18) + '{"__proto__":{"polluted":true}}' + '}'.repeat(18)
    const deepProto = JSON.parse(deepProtoJson) as Record<string, unknown>
    // When gated, Then byte cap, deep __proto__, NUL and profile path traversal are refused
    expect('reason' in gateHarnessDraft({ name: 'M', adapter: 'claude-code', settings: multibyte })).toBe(true)
    expect(isValidHarnessSettings(multibyte)).toBe(false)
    expect(isValidHarnessSettings({ blob: '汉'.repeat(9_000) })).toBe(true)
    expect(isValidHarnessSettings(deepProto)).toBe(false)
    expect('reason' in gateHarnessDraft({ name: 'P', adapter: 'claude-code', settings: deepProto })).toBe(true)
    expect(parseHarnessConfigureBody({ id: 's1', model: 'bad\u0000model' }) === undefined).toBe(true)
    expect(parseNativeMirrorConfigureBody({ localSessionId: 's1', reasoningEffort: 'h\u0000i' }) === undefined).toBe(true)
    expect(parseHarnessOptionsBody({ harness: { name: 'H', adapter: 'codex' }, model: 'm\u0000' }) === undefined).toBe(true)
    expect(parseNativeMirrorSwitchBody({ localSessionId: 's1', target: { kind: 'harness', harnessId: 'agy' }, model: 'm\u0000' }) === undefined).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'C', adapter: 'codex', cliProfile: '../escape' })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'C', adapter: 'codex', cliProfile: 'a/b' })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'C', adapter: 'codex', cliProfile: 'foo.bar' })).toBe(true)
    expect('value' in gateHarnessDraft({ name: 'C', adapter: 'codex', cliProfile: 'deep-review_2' })).toBe(true)
    expect('value' in gateHarnessDraft({ name: 'C', adapter: 'codex', cliProfile: '-work_1' })).toBe(true)
    // And agy-magpie wrapper with custom settings or settingsPath is refused while native agy is allowed
    expect('reason' in gateHarnessDraft({ name: 'W', adapter: 'antigravity', command: '/home/zcl/.local/bin/agy-magpie', settings: { modelProvider: 'gemini' } })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'W', adapter: 'antigravity', command: 'agy-magpie', settingsPath: '/tmp/s.json' })).toBe(true)
    expect('value' in gateHarnessDraft({ name: 'W', adapter: 'antigravity', command: '/home/zcl/.local/bin/agy-magpie' })).toBe(true)
    const emptyWrapper = gateHarnessDraft({ name: 'EW', adapter: 'antigravity', command: 'agy-magpie', settings: {} })
    expect('value' in emptyWrapper && 'settings' in emptyWrapper.value).toBe(false)
    expect('value' in gateHarnessDraft({ name: 'N', adapter: 'antigravity', command: 'agy', settings: { a: 1 } })).toBe(true)
  })

  it('operator rejects persisted ledgers carrying unsafe settings, CLI profiles or wrapper settings rows', () => {
    // Given one clean row plus individual unsafe persisted rows
    const base = { name: 'Row', adapter: 'antigravity', enabled: true, transport: 'local', createdAt: 1, updatedAt: 1 }
    const clean = { ...base, id: 'good-row', command: 'agy' }
    const badRows = [
      { ...base, id: 'bad-utf8', command: 'agy', settings: { blob: '汉'.repeat(12_000) } },
      { ...base, id: 'bad-proto', command: 'agy', settings: JSON.parse('{"__proto__":{"x":1}}') },
      { ...base, id: 'bad-prof', adapter: 'codex', cliProfile: '../other' },
      { ...base, id: 'bad-wrap', command: '/home/zcl/.local/bin/agy-magpie', settingsPath: '/tmp/s.json' },
    ]
    // When opening each corrupted ledger via HarnessLedger
    // Then clean ledgers load and each unsafe row fails closed with ledger-corrupt
    const cleanDir = tempDir()
    writeFileSync(join(cleanDir, 'harnesses.json'), JSON.stringify({ schemaVersion: 1, revision: 1, harnesses: [clean] }), 'utf8')
    const cleanLedger = HarnessLedger.open({ dir: cleanDir, now: () => 2_000, pid: process.pid })
    try {
      expect(cleanLedger.snapshot().map(row => row.id)).toEqual(['good-row'])
    } finally {
      cleanLedger.dispose()
    }
    for (const bad of badRows) {
      const dir = tempDir()
      writeFileSync(join(dir, 'harnesses.json'), JSON.stringify({ schemaVersion: 1, revision: 1, harnesses: [bad] }), 'utf8')
      let code = ''
      try {
        const ledger = HarnessLedger.open({ dir, now: () => 2_000, pid: process.pid })
        ledger.dispose()
      } catch (error) {
        if (error instanceof AgentsError) code = error.code
      }
      expect(code).toBe('ledger-corrupt')
    }
  })

  it('operator flattens space-containing TOML keys verbatim and refuses dot-containing key segments', () => {
    // Given TOML tables keyed by a space name and a dot-containing name
    const spaced = parseCodexProfileToml('[model_providers."corp space"]\nbase_url = "https://s.test"\n')
    const dotted = parseCodexProfileToml('[model_providers."my.corp"]\nbase_url = "https://d.test"\n')
    // When flattening or loading overrides, Then space keys stay verbatim without quotes and dot keys fail explicitly
    expect(flattenCodexProfileOverrides(spaced)).toEqual({ 'model_providers.corp space.base_url': 'https://s.test' })
    expect(() => flattenCodexProfileOverrides(dotted)).toThrow('contain a dot')
    const home = tempDir()
    writeFileSync(join(home, 'dot-key.config.toml'), '[model_providers."my.corp"]\nbase_url = "x"\n', 'utf8')
    const prof = { id: 'c', name: 'C', adapter: 'codex', enabled: true, transport: 'local' as const, cliProfile: 'dot-key', env: { CODEX_HOME: home }, createdAt: 1, updatedAt: 1 }
    expect(() => loadCodexProfileOverrides(prof, home)).toThrow('contain a dot')
  })

  it('operator round-trips empty settings omissions and tolerates legacy empty settings on ledger reload', () => {
    // Given gate output for an agy-magpie profile with settings {} and a legacy on-disk row with settings {}
    const gated = gateHarnessDraft({ name: 'W', adapter: 'antigravity', command: 'agy-magpie', settings: {} })
    if (!('value' in gated)) throw new Error('expected empty settings {} to be accepted and normalized')
    expect('settings' in gated.value).toBe(false)
    const dir = tempDir()
    const gateRow = { ...gated.value, id: 'gate-empty', enabled: true, transport: 'local', createdAt: 1, updatedAt: 1 }
    const legacyRow = { id: 'legacy-empty', name: 'Legacy', adapter: 'antigravity', enabled: true, command: 'agy-magpie', settings: {}, transport: 'local', createdAt: 1, updatedAt: 1 }
    writeFileSync(join(dir, 'harnesses.json'), JSON.stringify({ schemaVersion: 1, revision: 1, harnesses: [gateRow, legacyRow] }), 'utf8')
    // When reloading through HarnessLedger
    const ledger = HarnessLedger.open({ dir, now: () => 2_000, pid: process.pid })
    try {
      const rows = ledger.snapshot()
      // Then both profiles load and neither carries a persisted empty settings object
      expect(rows.map(row => row.id)).toEqual(['gate-empty', 'legacy-empty'])
      expect(rows.every(row => row.settings === undefined)).toBe(true)
    } finally {
      ledger.dispose()
    }
  })

  it('operator probes ACP options with automatic auth and closes stdio without sending a prompt', async () => {
    // Given a fake ACP transport whose server requires auth and advertises model-dependent efforts
    const stdio = new FakeStdio()
    const registry = new HarnessAdapterRegistry()
    registry.register(makeAdapter('acp'))
    let newCount = 0
    stdio.onWrite((_line, parsed) => {
      const frame = parsed as Record<string, unknown>
      if (frame.method === 'initialize') {
        stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1, authMethods: [{ id: 'gemini-api-key', name: 'Gemini API key' }] } })
      } else if (frame.method === 'session/new') {
        newCount += 1
        if (newCount === 1) stdio.pushLine({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: 'Authentication required' } })
        else stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'probe-ses', configOptions: [modelOption('gemini-3.1-pro', ['gemini-3.1-pro', 'gemini-4-neon']), thoughtOption('low', ['low', 'high']), modeOption('default')] } })
      } else if (frame.method === 'authenticate') {
        stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: {} })
      } else if (frame.method === 'session/set_config_option') {
        stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { configOptions: [modelOption('gemini-4-neon', ['gemini-3.1-pro', 'gemini-4-neon']), thoughtOption('low', ['low', 'medium', 'high', 'xhigh']), modeOption('default')] } })
      } else if (frame.method === 'session/close') {
        stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: {} })
      }
    })
    const sessionTransport: HarnessSessionTransport = { open: async () => ({ cwd: '/work', stdio }) }
    // When probing options for gemini-4-neon
    const options = await probeHarnessOptions({
      draft: { name: 'AGY', adapter: 'fake', command: '/unique/probe-agy-wrapper' },
      adapters: registry,
      sessionTransport,
      model: 'gemini-4-neon',
      refresh: true,
    })
    const methods = stdio.writtenFrames().map(frame => String(frame.method))
    // Then model-specific efforts and modes are returned, prompt is never sent, and stdio closes
    expect(options.models.map(item => item.value)).toEqual(['gemini-3.1-pro', 'gemini-4-neon'])
    expect(options.efforts).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(options.modes.map(item => item.value)).toEqual(['default', 'plan'])
    expect(methods).toContain('authenticate')
    expect(methods).not.toContain('session/prompt')
    expect(stdio.closeCount).toBeGreaterThanOrEqual(1)
  })

  it('operator reads Codex cliProfiles from CODEX_HOME and Magpie models from the configured gateway', async () => {
    // Given an isolated CODEX_HOME with a profile file and a local fake Magpie gateway
    const home = tempDir()
    writeFileSync(join(home, 'deep-review.config.toml'), 'model = "gpt-5.5"\nmodel_reasoning_effort = "xhigh"\n', 'utf8')
    writeFileSync(join(home, 'bad.name.config.toml'), 'model = "bad"\n', 'utf8')
    writeFileSync(join(home, 'space name.config.toml'), 'model = "space"\n', 'utf8')
    writeFileSync(join(home, 'config.toml'), 'model = "base-model"\n', 'utf8')
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'anyrouter/test-model', display_name: 'Test Model', magpie_label: 'Test Model · AnyRouter', reasoning_levels: ['low', 'max'] }] }))
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()) })
    const address = server.address() as AddressInfo
    const origin = 'http://127.0.0.1:' + String(address.port)
    const previousBase = process.env.MAGPIE_BASE_URL
    process.env.MAGPIE_BASE_URL = origin
    try {
      const stdio = new FakeStdio()
      stdio.onWrite((_line, parsed) => {
        const frame = parsed as Record<string, unknown>
        if (frame.method === 'initialize') stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: {} })
        if (frame.method === 'model/list') stdio.pushLine({ jsonrpc: '2.0', id: frame.id, result: { data: [{ model: 'gpt-5.5', displayName: 'GPT-5.5', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }] }] } })
      })
      const registry = new HarnessAdapterRegistry()
      registry.register({ ...makeAdapter('codex-app-server'), id: 'codex', defaultCommand: 'codex' })
      const sessionTransport: HarnessSessionTransport = { open: async () => ({ cwd: '/work', stdio }) }
      // When probing Codex options
      const options = await probeHarnessOptions({
        draft: { name: 'Codex', adapter: 'codex', env: { CODEX_HOME: home } },
        adapters: registry,
        sessionTransport,
        refresh: true,
      })
      // Then only gate-valid cliProfile names appear and Magpie models stay separate from Codex model/list
      expect(options.cliProfiles).toEqual([{ value: 'deep-review', label: 'deep-review', description: 'gpt-5.5 · xhigh' }])
      expect(options.models.map(item => item.value)).toEqual(['gpt-5.5'])
      expect(options.magpieModels).toEqual([{ value: 'anyrouter/test-model', label: 'Test Model', description: 'Test Model · AnyRouter', efforts: ['low', 'max'] }])
      expect(options.magpieBaseUrl).toBe(origin)
      expect(stdio.closeCount).toBe(1)
    } finally {
      if (previousBase === undefined) delete process.env.MAGPIE_BASE_URL
      else process.env.MAGPIE_BASE_URL = previousBase
      await new Promise<void>((resolve) => { server.close(() => resolve()) })
    }
  })
})
