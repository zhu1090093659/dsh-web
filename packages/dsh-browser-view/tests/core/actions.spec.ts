import { describe, expect, it } from 'vitest'
import { clickElement } from '../../src/core/actions.ts'
import { TabManager } from '../../src/core/tabs.ts'
import { FakeTransport } from '../helpers/fake-cdp.ts'

async function opened() {
  const transport = new FakeTransport()
  transport.responses.set('Target.createTarget', { targetId: 'tab-1' })
  transport.responses.set('Target.attachToTarget', { sessionId: 'session-1' })
  transport.responses.set('Page.captureScreenshot', { data: 'JPEG' })
  const manager = new TabManager({ transport })
  await manager.createTab()
  manager.setSnapshotRefs('tab-1', new Map([[0, 'button']]))
  return { transport, manager }
}

describe('actionability waiting', () => {
  it('operator clicks after an initially covered element becomes actionable and only one click is dispatched', async () => {
    // Given the first probe reports a cover and the next reports a visible button
    // When the click waits for actionability
    // Then it retries the probe and dispatches exactly one three-event click
    const { transport, manager } = await opened()
    let probes = 0
    transport.responses.set('Runtime.evaluate', () => ({ result: { value: ++probes === 1 ? { ok: false, reason: 'another element covers the click point' } : { ok: true, x: 12, y: 34, tag: 'button', name: 'Go' } } }))
    await clickElement({ transport, tabs: manager }, 'tab-1', { ref: 0 }, 200)
    expect(probes).toBe(2)
    expect(transport.callsOf('Input.dispatchMouseEvent')).toHaveLength(3)
  })

  it('operator clicks a covered element with zero wait and the call refuses without any input event', async () => {
    // Given a probe that never becomes actionable
    // When the timeout is zero
    // Then the error names the obstruction and no mouse event is sent
    const { transport, manager } = await opened()
    transport.responses.set('Runtime.evaluate', { result: { value: { ok: false, reason: 'another element covers the click point' } } })
    await expect(clickElement({ transport, tabs: manager }, 'tab-1', { ref: 0 }, 0)).rejects.toThrow(/covers the click point/)
    expect(transport.callsOf('Input.dispatchMouseEvent')).toHaveLength(0)
  })
})
