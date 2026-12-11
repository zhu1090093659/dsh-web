import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { PanelController } from '../src/client/panel/controller.ts'
import {
  registerSshSessionActivity,
  SSH_ACTIVITY_ID,
} from '../src/client/session-activity.tsx'

describe('dsh-ssh session island activity source', () => {
  it('user sees active SSH terminals and forwarding tunnels in sessionActivities with stable snapshot identity', async () => {
    // Given an SSH PanelController and a fake sessionActivities service
    const controller = new PanelController()
    const registered: Array<{ id: string; title: () => string; observe: (id: unknown) => { getSnapshot(): unknown; subscribe(fn: () => void): () => void } }> = []
    const unregistered = vi.fn()
    const panelRegistered: Array<{
      id: string
      title: () => string
      observe: (id: unknown) => { getSnapshot(): ReadonlyArray<{ id: string; status: string; text: string }> }
    }> = []
    const unregisteredPanel = vi.fn()
    const iconKeys: string[] = []
    const root = new Context()
    class StubSessionActivities extends Service {
      constructor(ctx: Context) { super(ctx, 'sessionActivities') }
      registerSource(source: (typeof registered)[number]) {
        registered.push(source)
        return unregistered
      }
    }
    await root.plugin(StubSessionActivities)
    class StubSessionPanelActivities extends Service {
      constructor(ctx: Context) { super(ctx, 'sessionPanelActivities') }
      register(source: (typeof panelRegistered)[number]) {
        panelRegistered.push(source)
        return unregisteredPanel
      }
    }
    await root.plugin(StubSessionPanelActivities)
    ;(root as unknown as { slots: unknown }).slots = {
      inject: (_name: string, register: () => () => void) => register(),
      register: (opts: { key: string }, component: () => unknown) => {
        iconKeys.push(opts.key)
        expect((component() as { type?: unknown } | null)?.type).toBe('svg')
        return () => {}
      },
    }

    try {
      // When registering the activity source and opening a terminal plus mirroring tunnels
      const dispose = registerSshSessionActivity(root, controller)
      await Promise.resolve()
      expect(iconKeys).toEqual([SSH_ACTIVITY_ID])
      expect(registered).toHaveLength(1)
      expect(registered[0].id).toBe(SSH_ACTIVITY_ID)
      expect(registered[0].title().length).toBeGreaterThan(0)
      expect(panelRegistered).toHaveLength(1)

      const obs = registered[0].observe('s-1')
      const onChange = vi.fn()
      const unsub = obs.subscribe(onChange)
      expect(obs.getSnapshot()).toEqual([])

      const tabId = controller.openTerminalTab('prod')
      controller.setActiveTunnels([
        { id: 'tun-1', alias: 'prod', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 80, state: 'forwarding', startedAt: 1 },
        { id: 'tun-2', alias: 'prod', localPort: 8081, remoteHost: '127.0.0.1', remotePort: 81, state: 'failed', startedAt: 2 },
      ])

      // Then connecting/connected terminals and forwarding tunnels report running while failed tunnels are excluded
      const active = obs.getSnapshot()
      expect(active).toEqual([
        { id: `terminal:${tabId}`, status: 'running' },
        { id: 'tunnel:tun-1', status: 'running' },
      ])
      expect(panelRegistered[0].observe('s-1').getSnapshot()).toEqual([
        { id: `terminal:${tabId}`, status: 'running', text: 'prod' },
        { id: 'tunnel:tun-1', status: 'running', text: 'prod' },
      ])
      expect(obs.getSnapshot()).toBe(active)
      expect(onChange).toHaveBeenCalled()

      controller.setActiveTunnels([
        { id: 'tun-1', alias: 'renamed', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 80, state: 'forwarding', startedAt: 1 },
      ])
      expect(panelRegistered[0].observe('s-1').getSnapshot()).toEqual([
        { id: `terminal:${tabId}`, status: 'running', text: 'prod' },
        { id: 'tunnel:tun-1', status: 'running', text: 'renamed' },
      ])

      controller.failTerminalTab(tabId, 'closed')
      controller.setActiveTunnels([])
      expect(obs.getSnapshot()).toEqual([])

      unsub()
      dispose()
      await Promise.resolve()
      expect(unregistered).toHaveBeenCalledTimes(1)
      expect(unregisteredPanel).toHaveBeenCalledTimes(1)
    } finally {
      await root.fiber.dispose()
    }
  })
})
