import { describe, expect, it } from 'vitest'
import type { SubagentProvider } from '@deepseek-ai/dsh-subagent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { HarnessAdapterRegistry, type HarnessAdapter } from '../src/host/harness-adapter.ts'
import type { HarnessTurnOutcome } from '../src/host/harness-driver.ts'
import { HarnessSubagentRuntime, harnessProviderName, type HarnessSubagentsFace, type HarnessToolsFace } from '../src/host/harness-subagent.ts'
import { fakeProfile, nodeAdapter } from './harness-helpers.ts'

function fakeSubagents(): { face: HarnessSubagentsFace; providers: Map<string, SubagentProvider>; calls: Array<Record<string, unknown>> } {
  const providers = new Map<string, SubagentProvider>()
  const calls: Array<Record<string, unknown>> = []
  return {
    providers,
    calls,
    face: {
      registerProvider(provider) {
        if (providers.has(provider.name)) throw new Error('provider "' + provider.name + '" is already registered')
        providers.set(provider.name, provider)
        return () => { providers.delete(provider.name) }
      },
      async startActivation(spec) {
        calls.push(spec as unknown as Record<string, unknown>)
        return { name: 'child-1' }
      },
    },
  }
}

function fakeTools(): { face: HarnessToolsFace; definitions: Map<string, ToolDefinition> } {
  const definitions = new Map<string, ToolDefinition>()
  return {
    definitions,
    face: {
      register(tool) {
        definitions.set(tool.name, tool)
        return () => { definitions.delete(tool.name) }
      },
    },
  }
}

function buildRuntime(profiles: () => ReturnType<typeof fakeProfile>[], options: { result?: Promise<unknown>; onCancel?: () => void } = {}) {
  const adapters = new HarnessAdapterRegistry()
  adapters.register(nodeAdapter('/tmp/fake-cli.mjs'))
  const subagents = fakeSubagents()
  const tools = fakeTools()
  const runtime = new HarnessSubagentRuntime({
    profiles,
    adapters,
    startRun: async () => ({
      result: (options.result ?? Promise.resolve({ ok: true, text: 'done' })) as never,
      cancel: async () => { options.onCancel?.() },
    }),
    subagents: () => subagents.face,
    tools: () => tools.face,
  })
  return { adapters, subagents, tools, runtime }
}

function protocolAdapter(): HarnessAdapter {
  return {
    id: 'fake',
    label: 'Fake CLI',
    description: 'A fake protocol adapter',
    defaultCommand: 'fake',
    invocation: () => ({ argv: ['fake'] }),
    interpret: () => ({ ok: true, text: '' }),
    protocol: { kind: 'acp', launch: profile => ({ argv: ['fake', ...(profile.args ?? [])] }) },
  }
}

describe('harness subagent streaming protocol path', () => {
  it('operator opens a persistent session, maps its turn outcome and only cancels on dispose', async () => {
    // Given a protocol-capable adapter and runtime hooks, When the provider starts, Then it opens one session, runs one turn and dispose cancels without closing it.
    const adapters = new HarnessAdapterRegistry()
    adapters.register(protocolAdapter())
    const opened: unknown[] = []
    const cancelled: string[] = []
    let resolveTurn!: (outcome: HarnessTurnOutcome) => void
    const turn = new Promise<HarnessTurnOutcome>((resolve) => { resolveTurn = resolve })
    const subagents = fakeSubagents()
    const tools = fakeTools()
    const runtime = new HarnessSubagentRuntime({
      profiles: () => [fakeProfile({ id: 'claude', name: 'Claude' })],
      adapters,
      startRun: async () => { throw new Error('the headless path must not run for a protocol adapter') },
      supportsProtocol: () => true,
      openSession: async (_profile, options) => { opened.push(options); return { id: 'live-1' } },
      runTurn: async (_sessionId, _prompt) => await turn,
      cancelSession: async (id) => { cancelled.push(id); return { id } as never },
      tagActivation: () => undefined,
      subagents: () => subagents.face,
      tools: () => tools.face,
    })
    runtime.attachSubagents(subagents.face)
    const provider = subagents.providers.get(harnessProviderName('claude'))!
    const run = await provider.start!({ prompt: [{ type: 'text', text: 'stream me' }], parent: { id: 'parent-1' }, signal: new AbortController().signal, cwd: '/workspace' } as never)
    expect(opened).toEqual([{ baseCwd: '/workspace' }])
    const first = run.dispose()
    resolveTurn({ ok: true, text: 'streamed answer' })
    await first
    await run.dispose()
    const result = await run.result
    expect(result).toMatchObject({ stopReason: 'completed', output: [{ type: 'text', text: 'streamed answer' }] })
    expect(cancelled).toEqual(['live-1'])
    runtime.dispose()
  })

  it('operator passes the calling session and tool call to the session and tags the activation name', async () => {
    // Given a model tool call inside a DSH session, When the runtime starts the harness provider, Then the live session carries parentSessionId and callId and is tagged with the activation name.
    const adapters = new HarnessAdapterRegistry()
    adapters.register(protocolAdapter())
    let opened: unknown
    let tagged: unknown
    const subagents = fakeSubagents()
    const tools = fakeTools()
    let started: Promise<unknown> | undefined
    subagents.face.startActivation = async (spec) => {
      const provider = subagents.providers.get(String(spec.provider))!
      const run = await provider.start!({ prompt: spec.prompt, parent: spec.parent, signal: spec.signal, cwd: '/workspace' } as never)
      started = run.result
      return { name: 'child-42' }
    }
    const runtime = new HarnessSubagentRuntime({
      profiles: () => [fakeProfile({ id: 'claude', name: 'Claude' })],
      adapters,
      startRun: async () => { throw new Error('unused') },
      supportsProtocol: () => true,
      openSession: async (_profile, options) => { opened = options; return { id: 'live-2' } },
      runTurn: async () => ({ ok: true, text: 'done' }),
      cancelSession: async (id) => ({ id } as never),
      tagActivation: (query, name) => { tagged = { query, name } },
      subagents: () => subagents.face,
      tools: () => tools.face,
    })
    runtime.attachSubagents(subagents.face)
    const tool = tools.definitions.get('subagent_claude')!
    const value = await tool.execute(
      { description: 'Review', prompt: 'do it' },
      { agent: { id: 'parent-session' }, callId: 'call-7', signal: new AbortController().signal } as never,
    )
    expect(value).toEqual({ kind: 'activation', name: 'child-42' })
    expect(opened).toMatchObject({ baseCwd: '/workspace', parentSessionId: 'parent-session', callId: 'call-7' })
    expect(tagged).toEqual({ query: { callId: 'call-7', parentSessionId: 'parent-session' }, name: 'child-42' })
    await started
    runtime.dispose()
  })
})

describe('harness subagent registration', () => {
  it('operator publishes one provider and one tool per enabled profile and skips disabled or uninstalled adapters', () => {
    // Given a registry with the fake adapter and three profiles, When the runtime syncs, Then only the enabled installed profile gets a provider and a tool.
    const profiles = [
      fakeProfile({ id: 'claude', name: 'Claude' }),
      fakeProfile({ id: 'off', enabled: false }),
      fakeProfile({ id: 'missing', adapter: 'nope' }),
    ]
    const { runtime, subagents, tools } = buildRuntime(() => profiles)
    runtime.attachSubagents(subagents.face)
    expect([...subagents.providers.keys()]).toEqual([harnessProviderName('claude')])
    expect([...tools.definitions.keys()]).toEqual(['subagent_claude'])
    runtime.sync()
    expect(subagents.providers.size).toBe(1)
    runtime.dispose()
    expect(subagents.providers.size).toBe(0)
    expect(tools.definitions.size).toBe(0)
  })

  it('operator registers a harness provider declaring outputSchema false so pre-alpha.1 runtimes still refuse structured output', () => {
    // Given an enabled harness profile and a runtime attached to a subagent registry
    const { runtime, subagents } = buildRuntime(() => [fakeProfile({ id: 'claude', name: 'Claude' })])
    const capabilities = { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false }

    // When the provider is registered
    runtime.attachSubagents(subagents.face)
    const provider = subagents.providers.get(harnessProviderName('claude'))

    // Then its runtime capability map still carries outputSchema false alongside the other unsupported capabilities
    expect(provider?.capabilities).toMatchObject(capabilities)
    runtime.dispose()
  })
})

describe('harness subagent provider', () => {
  it('operator maps a harness outcome into a completed, error or aborted SubagentResult', async () => {
    // Given three harness outcomes, When the provider starts each, Then each SubagentResult carries the matching stop reason and text.
    const signal = new AbortController().signal
    const profiles = [fakeProfile({ id: 'claude', name: 'Claude' })]
    for (const [outcome, stopReason] of [
      [{ ok: true, text: 'done' }, 'completed'],
      [{ ok: false, text: '', error: 'failed text' }, 'error'],
      [{ ok: false, text: '', aborted: true, error: 'cancelled' }, 'aborted'],
    ] as const) {
      const { runtime, subagents } = buildRuntime(() => profiles, { result: Promise.resolve(outcome) })
      runtime.attachSubagents(subagents.face)
      const provider = subagents.providers.get(harnessProviderName('claude'))!
      const run = await provider.start!({
        prompt: [{ type: 'text', text: 'do it' }],
        parent: { id: 'parent' },
        signal,
        cwd: '/tmp',
      } as never)
      const result = await run.result
      expect(result.stopReason).toBe(stopReason)
      if (stopReason === 'completed') expect(result.output).toEqual([{ type: 'text', text: 'done' }])
      if (stopReason === 'error') expect(result.diagnostic).toBe('failed text')
      if (stopReason === 'aborted') expect(result.diagnostic).toBe('cancelled')
      runtime.dispose()
    }
  })

  it('operator disposes a run by cancelling the harness handle and waiting for its result', async () => {
    // Given an unresolved harness handle, When dispose runs twice, Then the handle is cancelled once and both calls resolve.
    const profiles = [fakeProfile({ id: 'claude', name: 'Claude' })]
    let cancellations = 0
    let resolveResult!: (value: { ok: boolean; text: string }) => void
    const pending = new Promise<{ ok: boolean; text: string }>((resolve) => { resolveResult = resolve })
    const { runtime, subagents } = buildRuntime(() => profiles, { result: pending as never, onCancel: () => { cancellations += 1 } })
    runtime.attachSubagents(subagents.face)
    const provider = subagents.providers.get(harnessProviderName('claude'))!
    const run = await provider.start!({ prompt: [{ type: 'text', text: 'x' }], parent: { id: 'p' }, signal: new AbortController().signal, cwd: '/tmp' } as never)
    const first = run.dispose()
    resolveResult({ ok: true, text: 'late' })
    await first
    await run.dispose()
    expect(cancellations).toBe(1)
    runtime.dispose()
  })
})

describe('harness model tool', () => {
  it('operator runs the harness tool and starts one parent-delivered activation on the profile provider', async () => {
    // Given a synced runtime, When the model tool executes with description, name and prompt, Then one activation starts on the harness provider and returns its name.
    const profiles = [fakeProfile({ id: 'claude', name: 'Claude' })]
    const { runtime, subagents, tools } = buildRuntime(() => profiles)
    runtime.attachSubagents(subagents.face)
    const tool = tools.definitions.get('subagent_claude')!
    const value = await tool.execute(
      { description: 'Review the diff', name: 'rev', prompt: 'Please review' },
      { agent: { id: 'parent-session' }, signal: new AbortController().signal } as never,
    )
    expect(value).toEqual({ kind: 'activation', name: 'child-1' })
    expect(subagents.calls[0]).toMatchObject({
      provider: harnessProviderName('claude'),
      label: 'Review the diff',
      name: 'rev',
      prompt: [{ type: 'text', text: 'Please review' }],
      delivery: 'parent',
    })
    const rendered = tool.output.render({} as never, value as never)
    expect(rendered).toEqual([{ type: 'text', text: 'started subagent child-1' }])
    runtime.dispose()
  })

  it('operator refuses a harness prompt above the shared character cap', async () => {
    // Given a synced runtime, When the model tool receives a prompt past the cap, Then it refuses before starting any activation.
    const profiles = [fakeProfile({ id: 'claude', name: 'Claude' })]
    const { runtime, subagents, tools } = buildRuntime(() => profiles)
    runtime.attachSubagents(subagents.face)
    const tool = tools.definitions.get('subagent_claude')!
    await expect(tool.execute(
      { description: 'Too big', prompt: 'x'.repeat(32_001) },
      { agent: { id: 'parent' }, signal: new AbortController().signal } as never,
    )).rejects.toThrow(/cap is 32000/)
    expect(subagents.calls).toEqual([])
    runtime.dispose()
  })

  it('operator refuses a harness tool call that has no calling agent', async () => {
    // Given a synced runtime, When the model tool runs without exec.agent, Then it refuses instead of starting an unowned activation.
    const profiles = [fakeProfile({ id: 'claude', name: 'Claude' })]
    const { runtime, subagents, tools } = buildRuntime(() => profiles)
    runtime.attachSubagents(subagents.face)
    const tool = tools.definitions.get('subagent_claude')!
    await expect(tool.execute({ description: 'x', prompt: 'y' }, { signal: new AbortController().signal } as never)).rejects.toThrow(/calling agent/)
    expect(subagents.calls).toEqual([])
    runtime.dispose()
  })
})
