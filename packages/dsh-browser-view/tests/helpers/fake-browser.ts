/**
 * Only the process boundary is faked; tab management, actions, broadcast, and
 * disposal run production code over the scripted transport.
 */

import { BrowserViewService, type BrowserSession, type BrowserViewServiceOptions } from '../../src/host/service.ts'
import { TabManager } from '../../src/core/tabs.ts'
import { FakeTransport } from './fake-cdp.ts'

const FAKE_NODES = [
  { tag: 'body', depth: 0, selector: 'body' },
  { tag: 'h1', depth: 1, selector: 'body > h1', text: 'ok', role: 'heading', name: 'ok' },
  { tag: 'button', depth: 1, selector: 'body > button', role: 'button', name: 'Go' },
]

export interface FakeBrowser {
  service: BrowserViewService
  transport: FakeTransport
  disposed: () => boolean
  opens: () => number
}

export interface FakeBrowserOptions {
  failLaunch?: () => Error | undefined
  /** Mirror production isolated mode: one CDP browser context per DSH session. */
  isolateSessions?: boolean
  now?: () => number
  idleCloseDays?: () => number
  /** Pin the viewport like an isolated session; false models an adopted tab. */
  pinViewport?: boolean
  layoutViewport?: { width: number; height: number }
  serviceOptions?: Partial<BrowserViewServiceOptions>
}

export function createFakeBrowser(options: FakeBrowserOptions = {}): FakeBrowser {
  const transport = new FakeTransport()
  let tabCounter = 0
  let opens = 0
  let disposed = false

  transport.responses.set('Target.createTarget', () => ({ targetId: `tab-${++tabCounter}` }))
  transport.responses.set('Target.attachToTarget', () => ({ sessionId: `session-${tabCounter}` }))
  let contextCounter = 0
  if (options.isolateSessions === true) {
    transport.responses.set('Target.createBrowserContext', () => ({ browserContextId: `ctx-${++contextCounter}` }))
  }
  transport.responses.set('Page.captureScreenshot', { data: 'JPEG-BYTES' })
  const layoutViewport = options.layoutViewport ?? { width: 1600, height: 1000 }
  transport.responses.set('Page.getLayoutMetrics', {
    cssLayoutViewport: { clientWidth: layoutViewport.width, clientHeight: layoutViewport.height },
  })
  transport.responses.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params.expression ?? '')
    if (expression.includes('document.querySelector')) {
      return { result: { value: { ok: true, x: 12, y: 34, tag: 'button', name: 'Go', box: { x: 4, y: 24, width: 16, height: 20 } } } }
    }
    if (expression.includes('JSON.stringify({ url')) {
      return { result: { value: JSON.stringify({ url: 'https://a.test/', title: 'A' }) } }
    }
    return { result: { value: { url: 'https://a.test/', title: 'A', nodes: FAKE_NODES, truncated: false } } }
  })
  transport.onSend = (call) => {
    // The fake settles navigation immediately so tests skip the load grace period.
    if (call.method === 'Page.navigate') transport.emit('Page.loadEventFired', {}, call.sessionId)
  }

  const service = new BrowserViewService({
    now: options.now ?? (() => 500),
    idleCloseDays: options.idleCloseDays,
    ...options.serviceOptions,
    openSession: async (opts): Promise<BrowserSession> => {
      opens += 1
      const failure = options.failLaunch?.()
      if (failure !== undefined) throw failure
      const tabs = new TabManager({
        transport,
        jpegQuality: opts.jpegQuality,
        viewport: opts.viewport,
        now: options.now ?? (() => 500),
        pinViewport: options.pinViewport ?? true,
        isolateSessions: options.isolateSessions ?? false,
        onFrame: opts.onFrame,
        onTabsChanged: opts.onTabsChanged,
      })
      return {
        mode: 'isolated',
        transport,
        tabs,
        async dispose() { disposed = true },
      }
    },
  })

  return {
    service,
    transport,
    disposed: () => disposed,
    opens: () => opens,
  }
}
