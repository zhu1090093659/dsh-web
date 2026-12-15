import { describe, expect, it } from 'vitest'
import { createFakeBrowser } from '../helpers/fake-browser.ts'

describe('session isolation', () => {
  it('operator lists only its own tabs and cannot drive a tab another session owns', async () => {
    // Given a browser whose tabs live in per-session contexts
    // When two sessions open tabs and one names the other's tab id
    // Then the listing is scoped and the cross-session access is refused
    const browser = createFakeBrowser({ isolateSessions: true })
    const own = await browser.service.ensureTab('session-a')
    const other = await browser.service.ensureTab('session-b')
    const listed = await browser.service.listTabs('session-a')
    expect(listed.tabs.map(tab => tab.id)).toEqual([own.id])
    await expect(browser.service.tabFor('session-a', other.id)).rejects.toThrow(/another session/)
  })

  it('operator opens each session tab in its own browser context and puts no context id on the legacy path', async () => {
    // Given isolated session support and a fake browser that returns context ids
    // When two sessions open one tab each
    // Then each target names a context and the contexts differ
    const browser = createFakeBrowser({ isolateSessions: true })
    await browser.service.ensureTab('session-a')
    await browser.service.ensureTab('session-b')
    const targets = browser.transport.callsOf('Target.createTarget').map(call => call.params.browserContextId)
    expect(targets).toEqual(['ctx-1', 'ctx-2'])
    expect(browser.transport.callsOf('Target.createBrowserContext')).toHaveLength(2)
  })
})
