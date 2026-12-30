import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { resolveOfficialSubagentBridge } from '../src/core/official-subagent-bridge.ts'
import { AgentsDelegationRuntime } from '../src/host/delegation.ts'
import type { HarnessHostFace } from '../src/host/harness-service.ts'
import type { HarnessProfile } from '../src/protocol.ts'

function baseProfile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    id: 'claude-one',
    name: 'Claude Local',
    adapter: 'claude-code',
    enabled: true,
    transport: 'local',
    permissions: 'auto',
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

describe('official subagent bridge gate', () => {
  it('operator bridges a local auto one-shot profile when the official provider is registered', () => {
    // Given a local auto Claude Code or Codex profile with no unsupported overrides
    const claudeDecision = resolveOfficialSubagentBridge({
      profile: baseProfile({ adapter: 'claude-code', cwd: '/repo/wt' }),
      executionMode: 'one-shot',
      hasOwnAdapter: true,
      hasProvider: name => name === 'claude-code',
    })
    const codexDecision = resolveOfficialSubagentBridge({
      profile: baseProfile({ id: 'codex-one', adapter: 'codex', cwd: '/repo/wt' }),
      executionMode: 'one-shot',
      hasOwnAdapter: true,
      hasProvider: name => name === 'codex',
    })

    // When the bridge decision runs
    // Then both map to the official provider and tolerate cwd forwarding
    expect(claudeDecision).toEqual({ useOfficial: true, provider: 'claude-code', reason: 'one-shot-local-auto' })
    expect(codexDecision).toEqual({ useOfficial: true, provider: 'codex', reason: 'one-shot-local-auto' })
  })

  it('operator falls back to the official provider in session mode when the own adapter is absent', () => {
    // Given a local auto profile whose own adapter sub-plugin is not installed
    const decision = resolveOfficialSubagentBridge({
      profile: baseProfile({ adapter: 'codex' }),
      executionMode: 'session',
      hasOwnAdapter: false,
      hasProvider: name => name === 'codex',
    })

    // When the bridge decision runs
    // Then it safely falls back to the official codex provider
    expect(decision).toEqual({ useOfficial: true, provider: 'codex', reason: 'fallback-missing-own-adapter' })
  })

  it('operator stays on the own adapter whenever any of the five gates fails', () => {
    // Given cases violating provider presence, session mode, transport, permissions, or overrides
    const providerMissing = resolveOfficialSubagentBridge({
      profile: baseProfile(),
      executionMode: 'one-shot',
      hasOwnAdapter: true,
      hasProvider: () => false,
    })
    const sessionWithAdapter = resolveOfficialSubagentBridge({
      profile: baseProfile(),
      executionMode: 'session',
      hasOwnAdapter: true,
      hasProvider: () => true,
    })
    const sshTransport = resolveOfficialSubagentBridge({
      profile: baseProfile({ transport: 'ssh', sshHost: 'box' }),
      executionMode: 'one-shot',
      hasOwnAdapter: true,
      hasProvider: () => true,
    })
    const manualPerms = resolveOfficialSubagentBridge({
      profile: baseProfile({ permissions: 'manual' }),
      executionMode: 'one-shot',
      hasOwnAdapter: true,
      hasProvider: () => true,
    })

    // When the bridge decision runs for each gate failure
    // Then every gate keeps the own persistent adapter path
    expect(providerMissing.useOfficial).toBe(false)
    expect(sessionWithAdapter.useOfficial).toBe(false)
    expect(sshTransport.useOfficial).toBe(false)
    expect(manualPerms.useOfficial).toBe(false)

    const unsupportedProfiles: HarnessProfile[] = [
      baseProfile({ command: '/custom/claude' }),
      baseProfile({ model: 'sonnet' }),
      baseProfile({ reasoningEffort: 'high' }),
      baseProfile({ cliProfile: 'work' }),
      baseProfile({ settingsPath: '/tmp/settings.json' }),
      baseProfile({ settings: { foo: 'bar' } }),
      baseProfile({ agent: 'reviewer' }),
      baseProfile({ args: ['--verbose'] }),
      baseProfile({ env: { FOO: '1' } }),
    ]
    for (const profile of unsupportedProfiles) {
      expect(resolveOfficialSubagentBridge({
        profile,
        executionMode: 'one-shot',
        hasOwnAdapter: true,
        hasProvider: () => true,
      }).useOfficial).toBe(false)
    }

    expect(resolveOfficialSubagentBridge({
      profile: baseProfile(),
      executionMode: 'one-shot',
      hasOwnAdapter: true,
      hasProvider: () => true,
      overrides: { model: 'opus' },
    }).useOfficial).toBe(false)
    expect(resolveOfficialSubagentBridge({
      profile: baseProfile(),
      executionMode: 'one-shot',
      hasOwnAdapter: true,
      hasProvider: () => true,
      overrides: { reasoningEffort: 'max' },
    }).useOfficial).toBe(false)
  })
})

describe('AgentsDelegationRuntime official subagent bridge', () => {
  const parent = { id: 'lead-1' } as unknown as Agent
  const signal = new AbortController().signal

  it('operator delegates one-shot local auto harness runs via subagents.startActivation with cwd', async () => {
    // Given an enabled local auto Claude Code profile without an own adapter installed
    const profile = baseProfile({ cwd: '/repo/worktree-a' })
    const harness = {
      profiles: () => [profile],
      get: (id: string) => (id === profile.id ? profile : undefined),
      adapterLabel: () => undefined,
    } as unknown as HarnessHostFace
    const startActivation = vi.fn(async () => ({ name: 'claude-one-shot' }))
    const startForTool = vi.fn(async () => ({ name: 'own-adapter' }))
    const runtime = new AgentsDelegationRuntime({
      view: () => ({ teams: [] }),
      harness: () => harness,
      harnessStarter: () => ({ startForTool }),
      hasOwnAdapter: () => false,
      subagents: () => ({
        getProvider: name => (name === 'claude-code' ? {} as never : undefined),
        startActivation,
      }),
    })

    // When delegate runs with executionMode one-shot
    const result = await runtime.delegate({
      target: 'harness:claude-one',
      prompt: 'Audit this patch',
      description: 'audit',
      name: 'auditor',
      executionMode: 'one-shot',
    }, { parent, signal })

    // Then the official provider activation runs directly with cwd forwarded
    expect(result).toEqual({ name: 'claude-one-shot' })
    expect(startForTool).not.toHaveBeenCalled()
    expect(startActivation).toHaveBeenCalledWith({
      provider: 'claude-code',
      label: 'audit',
      name: 'auditor',
      prompt: [{ type: 'text', text: 'Audit this patch' }],
      parent,
      cwd: '/repo/worktree-a',
      signal,
      delivery: 'parent',
    })
  })

  it('operator keeps own harnessStarter when session mode or overrides disqualify the official bridge', async () => {
    // Given an enabled local profile with a model override and an installed own adapter
    const profile = baseProfile({ model: 'claude-sonnet-4-5' })
    const harness = {
      profiles: () => [profile],
      get: (id: string) => (id === profile.id ? profile : undefined),
      adapterLabel: () => 'Claude Code',
    } as unknown as HarnessHostFace
    const startActivation = vi.fn(async () => ({ name: 'official' }))
    const startForTool = vi.fn(async () => ({ name: 'own-adapter' }))
    const runtime = new AgentsDelegationRuntime({
      view: () => ({ teams: [] }),
      harness: () => harness,
      harnessStarter: () => ({ startForTool }),
      hasOwnAdapter: () => true,
      subagents: () => ({
        getProvider: () => ({} as never),
        startActivation,
      }),
    })

    // When delegate runs even with executionMode one-shot
    const result = await runtime.delegate({
      target: 'harness:claude-one',
      prompt: 'Audit this patch',
      executionMode: 'one-shot',
    }, { parent, signal })

    // Then the own persistent adapter path handles the call
    expect(result).toEqual({ name: 'own-adapter' })
    expect(startActivation).not.toHaveBeenCalled()
    expect(startForTool).toHaveBeenCalledTimes(1)
  })
})
