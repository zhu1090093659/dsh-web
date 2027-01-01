// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createBrowserViewCloseGuard, supportsOccurrenceLifecycle, type SidebarRightLifecycleFace } from '../src/client/close-guard.ts'
import { BrowserViewPanel, type BrowserViewSocketFactory } from '../src/client/panel.tsx'
import type { BrowserViewSocketHandlers } from '../src/client/socket.ts'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { zh } from '../src/client/locales.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const t = ((key: string): string => (zh as Record<string, string>)[key] ?? key) as unknown as PropsLocale<'browser-view'>['t']

let mountedRoot: Root | null = null
let hostEl: HTMLDivElement | null = null

afterEach(() => {
  if (mountedRoot !== null) {
    act(() => { mountedRoot?.unmount() })
    mountedRoot = null
  }
  hostEl?.remove()
  hostEl = null
})

function renderPanel(props: Parameters<typeof BrowserViewPanel>[0]) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  hostEl = document.createElement('div')
  document.body.appendChild(hostEl)
  mountedRoot = createRoot(hostEl)
  act(() => { mountedRoot?.render(createElement(BrowserViewPanel, props)) })
  return hostEl
}

describe('browser-view right-pane lifecycle guard', () => {
  it('user keeps active created page mounted with dirty dot, sees inline banner on close, and closes on confirm', () => {
    // Given a DSH 0.4.1-alpha.2 sidebarRight double with retain and markDirty
    let retains = 0
    let dirties = 0
    const closes: Array<{ sessionId: string; tabId: string }> = []
    const sidebarRight: SidebarRightLifecycleFace = {
      mounted: { getSnapshot: () => 's-1' },
      closeIn: (sessionId, tabId) => { closes.push({ sessionId, tabId }) },
      tabDomain: {
        occurrence: () => ({
          retain: () => {
            retains += 1
            return () => { retains -= 1 }
          },
          markDirty: () => {
            dirties += 1
            return () => { dirties -= 1 }
          },
        }),
      },
    }
    const closeGuard = createBrowserViewCloseGuard()
    let handlers!: BrowserViewSocketHandlers
    const socketFactory: BrowserViewSocketFactory = (h) => {
      handlers = h
      return { send: vi.fn(), close: vi.fn(), status: () => 'open' }
    }
    const useTabInfo = () => ({ tab: { id: 'tab-1' } })
    const el = renderPanel({ t, sessionId: 's-1', closeGuard, sidebarRight, useTabInfo, socketFactory })

    // When idle without tabs, neither retain nor dirty holds are active and close passes
    expect(retains).toBe(0)
    expect(dirties).toBe(0)
    expect(closeGuard.shouldInterceptClose('s-1', 'tab-1')).toBe(false)

    // When a running created tab opens, retain and dirty light up
    act(() => {
      handlers.onStatus?.('open')
      handlers.onState?.({
        running: true,
        activeTabId: 'p-1',
        tabs: [{ id: 'p-1', url: 'https://example.com', title: 'Example', origin: 'created', loading: false }],
      })
    })
    expect(retains).toBe(1)
    expect(dirties).toBe(1)

    // When the user attempts to close the tab, an inline banner appears instead of window.confirm
    let intercepted = false
    act(() => { intercepted = closeGuard.shouldInterceptClose('s-1', 'tab-1') })
    // Then the close is intercepted with an inline alertdialog naming the confirmation title
    expect(intercepted).toBe(true)
    expect(el.querySelector('[role="alertdialog"]')?.getAttribute('aria-label')).toBe(zh['panel.closeConfirm.title'])

    // Keeping open dismisses the banner; confirming invokes closeIn and lets the second close pass
    const buttons = [...el.querySelectorAll('[role="alertdialog"] button')] as HTMLButtonElement[]
    act(() => { buttons[0]?.click() })
    expect(el.querySelector('[role="alertdialog"]')).toBeNull()

    act(() => { closeGuard.shouldInterceptClose('s-1', 'tab-1') })
    const buttonsAgain = [...el.querySelectorAll('[role="alertdialog"] button')] as HTMLButtonElement[]
    act(() => { buttonsAgain[1]?.click() })
    expect(closes).toEqual([{ sessionId: 's-1', tabId: 'tab-1' }])
    expect(closeGuard.shouldInterceptClose('s-1', 'tab-1')).toBe(false)
  })

  it('operator on older hosts lacking occurrence retain/markDirty sees silent degradation', () => {
    // Given a DSH 0.4.0-rc.2 sidebarRight double without retain/markDirty
    const legacySidebar: SidebarRightLifecycleFace = {
      mounted: { getSnapshot: () => 's-1' },
      tabDomain: { occurrence: () => ({}) },
    }
    // When probing lifecycle support
    const supported = supportsOccurrenceLifecycle(legacySidebar, 's-1', 'tab-1')
    // Then both legacy and absent sidebar surfaces report unsupported
    expect(supported).toBe(false)
    expect(supportsOccurrenceLifecycle(undefined, 's-1', 'tab-1')).toBe(false)
  })
})
