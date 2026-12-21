import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentsHarnessNativeFace } from '../../dsh-agents/src/host/remote-harness.ts'
import type { HarnessHostFace } from '../../dsh-agents/src/host/harness-service.ts'
import type { NativeAgentMirror } from '../../dsh-agents/src/host/native-mirror.ts'
import type { HarnessOptionSet, HarnessProfile } from '../../dsh-agents/src/protocol.ts'
import { createRemoteHarnessBridge } from '../src/remote-projects/harness.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
})

function buildRealProducer(options: { promptError?: Error & { code?: string } } = {}) {
  const savedProfile: HarnessProfile = {
    id: 'saved-ssh',
    name: 'Saved SSH Claude',
    adapter: 'claude-code',
    enabled: true,
    transport: 'ssh',
    sshHost: 'mac',
    command: '/opt/remote/claude-wrapper',
    model: 'saved-model',
    env: { SECRET_TOKEN: 'do-not-leak-token', PATH: '/remote/bin' },
    settings: { env: { ANTHROPIC_API_KEY: 'do-not-leak-key' } },
    createdAt: 1,
    updatedAt: 1,
  }
  const optionSet: HarnessOptionSet = {
    models: [{ value: 'claude-a', label: 'Claude A', efforts: ['high'] }],
    efforts: ['high'],
    modes: [],
    agents: [],
    authMethods: [],
    cliProfiles: [],
  }
  const optionsSpy = vi.fn(async (_draft: unknown, _model?: string) => optionSet)
  const harness: HarnessHostFace = {
    profiles: () => [savedProfile],
    adapterInfos: () => [
      { id: 'claude-code', label: 'Claude Code', description: 'Claude', defaultCommand: 'claude', defaultArgs: [], protocol: 'claude-stream-json' },
      { id: 'antigravity', label: 'Antigravity', description: 'Antigravity', defaultCommand: 'agy', defaultArgs: [], protocol: 'acp' },
      { id: 'one-shot', label: 'One Shot', description: 'One shot', defaultCommand: 'once', defaultArgs: [] },
    ],
    get: id => (id === 'saved-ssh' ? savedProfile : undefined),
    save: () => savedProfile,
    delete: () => undefined,
    probe: async () => '1.0.0',
    options: optionsSpy as unknown as NonNullable<HarnessHostFace['options']>,
    startRun: async () => { throw new Error('not used') },
    supportsProtocol: () => true,
    openSession: async () => ({ id: 'hs-contract' } as never),
    message: () => ({ accepted: true } as never),
    sshHosts: () => ['mac'],
    toolNameFor: () => 'subagent_saved_ssh',
    adapterLabel: id => (id === 'claude-code' ? 'Claude Code' : id),
    onChange: () => () => undefined,
  }
  const openMirror = vi.fn(async (_input: { profile: HarnessProfile; title: string; baseCwd: string }) => ({ sessionId: 'session-contract-1' }))
  const promptMirror = vi.fn(async () => {
    if (options.promptError !== undefined) throw options.promptError
    return { accepted: true as const }
  })
  const discardMirror = vi.fn(async () => undefined)
  const mirror = { open: openMirror, prompt: promptMirror, discard: discardMirror } as unknown as NativeAgentMirror
  const face = createAgentsHarnessNativeFace({ harness, mirror })
  return { face, optionsSpy, openMirror, promptMirror, discardMirror }
}

describe('dsh-ssh bridge over real dsh-agents agentsHarnessNative face and real Cordis Context', () => {
  it('operator bridging a real producer over a real Cordis service lifetime aligns every field and withdraws and remounts cleanly', async () => {
    // Given a real Cordis root Context publishing the real dsh-agents native face
    const { face, optionsSpy, openMirror, promptMirror } = buildRealProducer()
    const root = new Context()
    cleanups.push(async () => { await root.fiber.dispose() })
    let unprovide = root.provide('agentsHarnessNative', face)
    const bridge = createRemoteHarnessBridge({
      ctx: { get: (name: string, strict?: boolean) => root.get(name, strict) },
      aliasKnown: alias => alias === 'mac',
    })

    // When the consumer bridge reads catalog, probes options and launches a saved profile over the Cordis service
    const catalog = bridge.catalog()
    const options = await bridge.options({
      alias: 'mac',
      cwd: '/remote/work',
      source: { kind: 'adapter', adapter: 'claude-code' },
      model: 'claude-a',
    })
    const launch = await bridge.launch({
      alias: 'mac',
      cwd: '/remote/work',
      source: { kind: 'profile', profileId: 'saved-ssh' },
      permissions: 'manual',
      firstMessage: '契约测试提示',
      requestId: 'req-contract-1',
    })

    // Then catalog/options/launch all agree on runtime keys and secrets never cross into HTTP projections
    expect(root.get('agentsHarnessNative', true)).toBe(face)
    expect(catalog.status).toBe(200)
    const catBody = catalog.body as { available: boolean; adapters: Array<{ id: string }>; profiles: Array<Record<string, unknown>> }
    expect(catBody.available).toBe(true)
    expect(catBody.adapters.map(a => a.id)).toEqual(['claude-code', 'antigravity'])
    expect(catBody.profiles).toEqual([{ id: 'saved-ssh', name: 'Saved SSH Claude', adapter: 'claude-code', adapterLabel: 'Claude Code', model: 'saved-model' }])
    expect(JSON.stringify(catalog.body)).not.toContain('do-not-leak')
    expect(options.status).toBe(200)
    expect((options.body as { models: Array<{ value: string }> }).models).toEqual([{ value: 'claude-a', label: 'Claude A', efforts: ['high'] }])
    expect(optionsSpy).toHaveBeenCalledTimes(1)
    const probedProfile = optionsSpy.mock.calls[0]![0] as HarnessProfile
    expect(probedProfile).toMatchObject({ transport: 'ssh', sshHost: 'mac', cwd: '/remote/work', model: 'claude-a' })
    expect(launch).toEqual({ status: 200, body: { sessionId: 'session-contract-1' } })
    expect(openMirror).toHaveBeenCalledTimes(1)
    const openArgs = openMirror.mock.calls[0]![0] as unknown as { profile: HarnessProfile; baseCwd: string }
    expect(openArgs.baseCwd).toBe('/remote/work')
    expect(openArgs.profile).toMatchObject({ transport: 'ssh', sshHost: 'mac', cwd: '/remote/work', command: '/opt/remote/claude-wrapper', permissions: 'manual' })
    expect(promptMirror).toHaveBeenCalledWith({ localSessionId: 'session-contract-1', text: '契约测试提示', requestId: 'req-contract-1' })

    // When Cordis withdraws the service (unload) and later publishes a fresh face (remount)
    await unprovide()
    const afterUnloadCatalog = bridge.catalog()
    const afterUnloadLaunch = await bridge.launch({ alias: 'mac', cwd: '/remote/work', source: { kind: 'adapter', adapter: 'claude-code' }, firstMessage: 'x' })
    const rebuilt = buildRealProducer()
    unprovide = root.provide('agentsHarnessNative', rebuilt.face)
    const afterRemountCatalog = bridge.catalog()

    // Then unavailable bridge degrades to empty catalog and 503, and remount recovers without registration conflict
    expect(root.get('agentsHarnessNative', true)).toBe(rebuilt.face)
    expect(afterUnloadCatalog.body).toEqual({ available: false, adapters: [], profiles: [] })
    expect(afterUnloadLaunch.status).toBe(503)
    expect(afterRemountCatalog.status).toBe(200)
    expect((afterRemountCatalog.body as { available: boolean }).available).toBe(true)
    await unprovide()
  })

  it('operator propagating first-prompt rollback and coded domain errors from the real producer into bridge status codes', async () => {
    // Given a real producer whose mirror prompt fails with harness-session-busy
    const promptError = new Error('mirror queue full') as Error & { code?: string }
    promptError.code = 'harness-session-busy'
    const { face, openMirror, discardMirror } = buildRealProducer({ promptError })
    const bridge = createRemoteHarnessBridge({
      ctx: { get: (name: string) => (name === 'agentsHarnessNative' ? face : undefined) },
      aliasKnown: alias => alias === 'mac',
    })

    // When the consumer launches through the bridge and a prompt rolls back
    const result = await bridge.launch({
      alias: 'mac',
      cwd: '/remote/work',
      source: { kind: 'adapter', adapter: 'claude-code' },
      firstMessage: 'hello',
    })

    // Then real producer discarded its opened mirror and bridge mapped the domain code to 409
    expect(openMirror).toHaveBeenCalledTimes(1)
    expect(discardMirror).toHaveBeenCalledWith('session-contract-1')
    expect(result.status).toBe(409)
    expect(result.body).toEqual({ error: 'mirror queue full', code: 'harness-session-busy' })
  })
})
