// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { HarnessWakeOverlay } from '../src/client/HarnessWakeOverlay.tsx'
import { createHarnessWakeStore } from '../src/client/harness-wake.ts'
import { t } from '../src/client/locales.ts'
import { click, flush, mount, unmountAll } from './render.tsx'
import { fakeTransport, liveSessionOf } from './agents-fixtures.ts'

afterEach(() => { unmountAll() })

function wakeOf(): ReturnType<typeof createHarnessWakeStore> {
  return createHarnessWakeStore()
}

describe('harness wake overlay', () => {
  it('operator sees the live transcript after a direct harness wake and dismisses the panel', async () => {
    // Given a wake target for one live session
    const wake = wakeOf()
    wake.open({ key: 'harness:live-1', profileName: 'Claude', query: { id: 'live-1' } })
    const session = liveSessionOf({
      id: 'live-1',
      profileName: 'Claude',
      status: 'idle',
      transcript: [
        { seq: 1, kind: 'user', text: '回复 linxin', createdAt: 1 },
        { seq: 2, kind: 'assistant', text: 'linxin', createdAt: 2 },
      ],
    })
    const transport = fakeTransport({ harnessLive: async () => ({ sessions: [session] }) })
    // When the overlay mounts
    const view = mount(<HarnessWakeOverlay transport={transport} wake={wake} />)
    await flush()
    // Then it shows the agent output and dismisses on the hide button
    const overlay = view.container.querySelector('[data-dsh-plugin="agents"][data-dsh-part="harness-wake"]')
    expect(overlay?.getAttribute('aria-label')).toBe(t('harness.wake.label', { name: 'Claude' }))
    expect(overlay?.textContent).toContain('Claude')
    expect(overlay?.textContent).toContain('linxin')
    expect(transport.harnessLiveQueries[0]).toEqual({ id: 'live-1' })
    click(overlay!.querySelector('button[aria-label="' + t('harness.wake.dismiss') + '"]')!)
    await flush()
    expect(view.container.querySelector('[data-dsh-part="harness-wake"]')).toBeNull()
    expect(wake.getSnapshot()).toBeUndefined()
  })

  it('operator cancels a running harness member wake from the overlay controls', async () => {
    // Given a run-id wake target showing a running turn
    const wake = wakeOf()
    wake.open({ key: 'run:run-10', profileName: 'Codex CLI', query: { runId: 'run-10' } })
    const session = liveSessionOf({
      id: 'live-2',
      runId: 'run-10',
      profileName: 'Codex CLI',
      status: 'running',
      activeTurn: { id: 1, startedAt: 10 },
      canFollowUp: false,
      transcript: [{ seq: 1, kind: 'assistant', text: 'working', createdAt: 2 }],
    })
    const transport = fakeTransport({
      harnessLive: async () => ({ sessions: [session] }),
      harnessCancel: async () => ({ session }),
    })
    const view = mount(<HarnessWakeOverlay transport={transport} wake={wake} />)
    await flush()
    // When the operator presses cancel
    expect(transport.harnessLiveQueries[0]).toEqual({ runId: 'run-10' })
    const cancel = view.container.querySelector('button[aria-label="' + t('harness.live.cancel') + '"]')
    expect(cancel?.textContent).toBe(t('harness.live.cancel'))
    click(cancel!)
    await flush()
    // Then the host cancels that live session
    expect(transport.harnessCancels).toEqual(['live-2'])
  })

  it('operator sees a refused live lookup instead of an endless loading line', async () => {
    // Given a wake target whose live lookup fails
    const wake = wakeOf()
    wake.open({ key: 'harness:live-9', profileName: 'Claude', query: { id: 'live-9' } })
    const transport = fakeTransport({ harnessLive: async () => { throw new Error('down') } })
    // When the overlay mounts
    const view = mount(<HarnessWakeOverlay transport={transport} wake={wake} />)
    await flush()
    // Then the panel announces the failure
    const alert = view.container.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain(t('error.unknown'))
  })
})
