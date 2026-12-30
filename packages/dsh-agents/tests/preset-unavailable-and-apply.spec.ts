import { describe, expect, it, vi } from 'vitest'
import { createHostRunGateway, loadOfferedPresets, resolvePinnedPreset } from '../src/host/run-gateway.ts'
import { applyAgentPreset } from '../src/index.ts'

describe('dsh-agents 0.4.1-alpha.1 unavailable preset resolution and applyAgentPreset', () => {
  it('operator resolves pinned unavailable presets while picker omits them and rejects broken ones', async () => {
    // Given a host gateway returning ptc in presets and standard/broken in unavailable
    const gateway = createHostRunGateway({
      gateway: {
        invoke: async () => ({
          presets: [{ id: 'ptc' }],
          unavailable: [
            { id: 'standard' },
            { id: 'broken-legacy', broken: 'missing plugin' },
          ],
        }),
      } as never,
    })

    // When loading offered presets for UI pickers
    const offered = await loadOfferedPresets(gateway)
    // Then unavailable presets stay out of the picker
    expect(offered).toEqual({ ok: true, value: ['ptc'] })

    // When resolving a saved squad pinned to standard (unavailable but not broken)
    // Then it resolves cleanly
    await expect(resolvePinnedPreset(gateway, 'standard')).resolves.toBe('standard')

    // When resolving a broken unavailable preset
    // Then it fails closed
    await expect(resolvePinnedPreset(gateway, 'broken-legacy')).rejects.toThrow(/missing plugin/)
  })

  it('operator switches presets with select, absorbs agent-preset/locked, and falls back to recompose on rc.2', async () => {
    // Given a 0.4.1-alpha.1 host exposing presets.select
    const agent = { ctx: { tag: 'agent-ctx' } }
    const select = vi.fn(async () => 'ptc')
    const recompose = vi.fn(async () => 'ptc')
    const ctxSelect = {
      get: (name: string) => name === 'agents'
        ? { get: () => agent }
        : name === 'agentPresets'
          ? { select, recompose }
          : undefined,
    }
    // When applying a preset
    await applyAgentPreset(ctxSelect as never, 's1', 'ptc')
    // Then select is called instead of recompose
    expect(select).toHaveBeenCalledWith(agent, 'ptc')
    expect(recompose).not.toHaveBeenCalled()

    // Given presets.select rejects with agent-preset/locked
    const warnLog = vi.fn()
    const lockedSelect = vi.fn(async () => {
      throw Object.assign(new Error('locked'), { code: 'agent-preset/locked' })
    })
    const ctxLocked = {
      get: (name: string) => name === 'agents'
        ? { get: () => agent }
        : name === 'agentPresets'
          ? { select: lockedSelect }
          : undefined,
      logger: { warn: warnLog },
    }
    // When applying a preset on a locked session
    await expect(applyAgentPreset(ctxLocked as never, 's1', 'ptc')).resolves.toBeUndefined()
    // Then a locked warning is recorded instead of rejecting
    expect(warnLog.mock.calls[0]?.[0]).toContain('locked')

    // Given an older host exposing only presets.recompose
    const legacyRecompose = vi.fn(async () => 'standard')
    const ctxLegacy = {
      get: (name: string) => name === 'agents'
        ? { get: () => agent }
        : name === 'agentPresets'
          ? { recompose: legacyRecompose }
          : undefined,
    }
    // When applying a preset
    await applyAgentPreset(ctxLegacy as never, 's1', 'standard')
    // Then it falls back to recompose(agent.ctx, presetId)
    expect(legacyRecompose).toHaveBeenCalledWith(agent.ctx, 'standard')
  })
})
