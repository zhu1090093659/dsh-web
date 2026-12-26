/**
 * Start the browser lazily, bind one tab per agent session, and isolate panel
 * fan-out so one dead socket cannot stop the others.
 */

import { CdpClient } from '../core/cdp.ts'
import type { CdpConnectOptions, CdpTransport } from '../core/cdp.ts'
import { ChromeProcess } from '../core/chrome.ts'
import { TabManager, type ScreencastFrame } from '../core/tabs.ts'
import { buildSnapshot, diffSnapshots, fitSnapshotToBudget, SNAPSHOT_OUTPUT_CHAR_BUDGET, type SnapshotResult } from '../core/snapshot.ts'
import { evaluatePage, type EvaluateResult } from '../core/evaluate.ts'
import { coalesceLatest, type LatestCoalescer } from '../core/coalesce.ts'
import { OverflowStore } from './overflow-store.ts'
import { waitForCondition, type WaitCondition, type WaitResult } from '../core/waits.ts'
import { planScreenshot, type ScreenshotPlan, type ScreenshotRequest } from '../core/screenshot.ts'
import {
  DOCUMENT_TEXT_EXPRESSION,
  LOGIN_PAGE_EXPRESSION,
  isAdmissionRejectionText,
  isAuthChallengeText,
  isHostRootUrl,
  isLoopbackTarget,
  isSameLoopbackOrigin,
} from './auth.ts'
import { fetchCdpVersion, parseCdpEndpoint, realBrowserConnectionError } from './cdp-endpoint.ts'
import {
  clickElement,
  hoverElement,
  navigateTo,
  pressKey,
  scrollBy,
  typeText,
  type ActionOutcome,
  type ElementTarget,
} from '../core/actions.ts'
import {
  DEFAULT_JPEG_QUALITY,
  DEFAULT_VIEWPORT,
  SNAPSHOT_FIND_LIMIT,
  SNAPSHOT_NODE_LIMIT,
  type BrowserActionObservation,
  type BrowserActionTrace,
  type BrowserConsoleEntry,
  type BrowserNetworkDetail,
  type BrowserNetworkEntry,
  type BrowserPanelState,
  type BrowserSnapshot,
  type BrowserTabView,
  type BrowserViewCommand,
  type BrowserViewEvent,
} from '../core/protocol.ts'

export interface BrowserViewSink {
  send(event: BrowserViewEvent): void
  close(): void
  readonly bufferedAmount?: number
}

export interface BrowserViewBackend {
  state(): BrowserPanelState
  attach(sink: BrowserViewSink): () => void
  handleCommand(sink: BrowserViewSink, command: BrowserViewCommand): Promise<void>
}

export type BrowserMode = 'isolated' | 'cdp'

export interface BrowserConnectionConfig {
  mode: BrowserMode
  cdpEndpoint?: string
}

export interface OpenSessionOptions extends BrowserConnectionConfig {
  jpegQuality: number
  viewport: { width: number; height: number }
  onFrame: (frame: ScreencastFrame) => void
  onTabsChanged: () => void
}

export interface BrowserSession {
  /** Explicit lifecycle mode; never infer ownership from process fields. */
  mode: BrowserMode
  transport: CdpTransport
  tabs: TabManager
  chrome?: ChromeProcess
  dispose(): Promise<void>
}

export interface BrowserViewServiceOptions {
  jpegQuality?: number
  viewport?: { width: number; height: number }
  now?: () => number
  authenticatedUrl?: (url: string) => string | undefined
  hostOrigin?: () => string | undefined
  resolveConfig?: () => BrowserConnectionConfig
  idleCloseDays?: () => number
  sweepIntervalMs?: number
  openSession?: (options: OpenSessionOptions) => Promise<BrowserSession>
  overflowStore?: OverflowStore
  snapshotCharBudget?: number
  frameBackpressureBytes?: number
  waitForFrameCapacity?: (sink: BrowserViewSink) => Promise<void>
}

export const FRAME_BACKPRESSURE_HIGH_WATER = 512 * 1024

async function openIsolatedSession(options: OpenSessionOptions): Promise<BrowserSession> {
  const chrome = await ChromeProcess.launch({ viewport: options.viewport })
  let cdp: CdpClient
  let unbindExit: (() => void) | undefined
  try {
    cdp = await CdpClient.connect(chrome.info.webSocketDebuggerUrl)
    unbindExit = chrome.onExit(() => { cdp.close() })
  } catch (error) {
    unbindExit?.()
    await chrome.dispose()
    throw error
  }
  const tabs = new TabManager({
    transport: cdp,
    jpegQuality: options.jpegQuality,
    viewport: options.viewport,
    onFrame: options.onFrame,
    onTabsChanged: options.onTabsChanged,
    isolateSessions: true,
  })
  return {
    mode: 'isolated',
    transport: cdp,
    tabs,
    chrome,
    async dispose() {
      unbindExit?.()
      await tabs.dispose()
      cdp.close()
      await chrome.dispose()
    },
  }
}

/**
 * External DevTools is already listening, so bound only the upgrade; command
 * deadlines stay at the isolated-mode default.
 */
export const REAL_BROWSER_HANDSHAKE_TIMEOUT_MS = 5_000

const DAY_MS = 24 * 60 * 60 * 1000

export const IDLE_SWEEP_INTERVAL_MS = 10 * 60 * 1000

export interface ExternalSessionSeams {
  connect?: (url: string, timeouts: CdpConnectOptions) => Promise<CdpTransport>
}

/** Connect without owning the external browser process or tabs. */
export async function openExternalSession(
  options: OpenSessionOptions,
  seams: ExternalSessionSeams = {},
): Promise<BrowserSession> {
  const endpoint = parseCdpEndpoint(options.cdpEndpoint ?? '')
  const connect = seams.connect ?? CdpClient.connect
  let cdp: CdpTransport | undefined
  let tabs: TabManager | undefined
  try {
    const version = await fetchCdpVersion(endpoint)
    cdp = await connect(version.webSocketDebuggerUrl, { handshakeTimeoutMs: REAL_BROWSER_HANDSHAKE_TIMEOUT_MS })
    tabs = new TabManager({
      transport: cdp,
      jpegQuality: options.jpegQuality,
      viewport: options.viewport,
      pinViewport: false,
      discoverTargets: true,
      onFrame: options.onFrame,
      onTabsChanged: options.onTabsChanged,
    })
    await tabs.discoverExistingTabs()
    const attachedTabs = tabs
    return {
      mode: 'cdp',
      transport: cdp,
      tabs: attachedTabs,
      async dispose() {
        await attachedTabs.dispose()
        cdp?.close()
      },
    }
  } catch (error) {
    if (tabs !== undefined) await tabs.dispose().catch(() => undefined)
    cdp?.close()
    throw realBrowserConnectionError(endpoint, error)
  }
}

/** Resolve the selected mode without falling back to the other one. */
function openConfiguredSession(options: OpenSessionOptions): Promise<BrowserSession> {
  return options.mode === 'cdp' ? openExternalSession(options) : openIsolatedSession(options)
}

export class BrowserViewService implements BrowserViewBackend {
  private readonly jpegQuality: number
  private readonly viewport: { width: number; height: number }
  private readonly now: () => number
  private readonly openSession: NonNullable<BrowserViewServiceOptions['openSession']>
  private readonly resolveConfig: () => BrowserConnectionConfig
  private readonly authenticatedUrl: BrowserViewServiceOptions['authenticatedUrl']
  private readonly hostOrigin: BrowserViewServiceOptions['hostOrigin']
  private readonly idleCloseDays: () => number
  private readonly sweepIntervalMs: number
  private readonly frameBackpressureBytes: number
  private readonly snapshotCharBudget: number
  private readonly waitFrameCapacity: (sink: BrowserViewSink) => Promise<void>
  private readonly externalOverflowStore: OverflowStore | undefined
  private ownedOverflowStore: OverflowStore | undefined
  private readonly frameCoalescers = new Map<BrowserViewSink, LatestCoalescer<BrowserViewEvent>>()
  private idleTimer: ReturnType<typeof setInterval> | undefined
  private readonly sinks = new Set<BrowserViewSink>()
  private readonly sinkSessions = new WeakMap<BrowserViewSink, string | undefined>()
  private readonly bindings = new Map<string, string>()
  private readonly authTopUpSpent = new Set<string>()
  private session: BrowserSession | undefined
  /**
   * Panel selection is separate from the newest tab so an explicit pin is not
   * overwritten by agent activity.
   */
  private displayedTabId: string | null = null
  private selectionPinned = false
  private opening: Promise<BrowserSession> | undefined
  private readonly openingTabs = new Map<string | undefined, Promise<BrowserTabView>>()
  private lastError: string | undefined
  private generation = 0
  private disposed = false
  private operationTail: Promise<void> = Promise.resolve()

  constructor(options: BrowserViewServiceOptions = {}) {
    this.jpegQuality = options.jpegQuality ?? DEFAULT_JPEG_QUALITY
    this.viewport = options.viewport ?? { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height }
    this.now = options.now ?? Date.now
    this.openSession = options.openSession ?? openConfiguredSession
    this.resolveConfig = options.resolveConfig ?? (() => ({ mode: 'isolated' }))
    this.authenticatedUrl = options.authenticatedUrl
    this.hostOrigin = options.hostOrigin
    this.idleCloseDays = options.idleCloseDays ?? (() => 0)
    this.sweepIntervalMs = options.sweepIntervalMs ?? IDLE_SWEEP_INTERVAL_MS
    this.frameBackpressureBytes = options.frameBackpressureBytes ?? FRAME_BACKPRESSURE_HIGH_WATER
    this.snapshotCharBudget = options.snapshotCharBudget ?? SNAPSHOT_OUTPUT_CHAR_BUDGET
    this.externalOverflowStore = options.overflowStore
    this.waitFrameCapacity = options.waitForFrameCapacity ?? (sink => this.defaultWaitForFrameCapacity(sink))
    if (this.sweepIntervalMs > 0) {
      const timer: ReturnType<typeof setInterval> = setInterval(() => {
        void this.sweepIdle().catch(() => undefined)
      }, this.sweepIntervalMs)
      // Unref the sweep timer so housekeeping never keeps the Host process alive.
      const unref = (timer as unknown as { unref?: () => void }).unref
      if (typeof unref === 'function') unref.call(timer)
      this.idleTimer = timer
    }
  }

  get running(): boolean {
    return this.session !== undefined && !this.session.transport.closed
  }

  state(sessionId?: string): BrowserPanelState {
    const config = this.resolveConfig()
    const live = this.session !== undefined && !this.session.transport.closed ? this.session : undefined
    const all = live?.tabs.list() ?? []
    const tabs = live?.tabs.isolatesSessions === true
      ? (sessionId === undefined ? [] : all.filter(tab => tab.sessionId === sessionId))
      : all
    const shown = this.displayedOrDefault()
    const state: BrowserPanelState = {
      tabs,
      activeTabId: live === undefined ? null : tabs.some(tab => tab.id === shown) ? shown : tabs.at(-1)?.id ?? null,
      running: live !== undefined,
      mode: config.mode,
    }
    if (config.mode === 'cdp' && config.cdpEndpoint !== undefined) {
      try {
        state.cdpEndpoint = parseCdpEndpoint(config.cdpEndpoint).baseUrl
      } catch {
        state.cdpEndpoint = config.cdpEndpoint
      }
    }
    if (this.lastError !== undefined) state.message = this.lastError
    return state
  }

  attach(sink: BrowserViewSink): () => void {
    this.sinks.add(sink)
    // Hello carries current tabs so a reconnecting panel need not request them.
    sink.send({ v: 1, kind: 'hello', state: this.state() })
    void this.startStreaming().catch(() => undefined)
    return () => {
      this.removeSink(sink)
      if (this.sinks.size === 0) void this.stopStreaming()
    }
  }

  async handleCommand(sink: BrowserViewSink, command: BrowserViewCommand): Promise<void> {
    if (this.disposed) return
    try {
      switch (command.kind) {
        case 'attach': {
          // Attaching observes only; creating a tab would replace the agent's page with a blank one.
          this.sinkSessions.set(sink, command.sessionId)
          this.followPanelSession(command.sessionId)
          sink.send({ v: 1, kind: 'hello', state: this.state(command.sessionId) })
          await this.startStreaming()
          return
        }
        case 'select-tab': {
          const tabs = await this.requireTabs()
          tabs.selectTab(command.tabId)
          this.selectionPinned = true
          this.showTab(command.tabId)
          await this.startStreaming()
          return
        }
        case 'request-frame': {
          const tabs = await this.requireTabs()
          const tabId = this.displayedOrDefault()
          if (tabId === null) return
          this.displayedTabId = tabId
          await tabs.refreshFrame(tabId)
          return
        }
        case 'close-tab': {
          const tabs = await this.requireTabs()
          if (tabs.tab(command.tabId).origin === 'adopted') {
            throw new Error('an adopted real-browser tab can only be closed in the browser or by browser_close with an explicit tab_id')
          }
          await this.closeTab(command.tabId)
          return
        }
        default: {
          const unreachable: never = command
          void unreachable
        }
      }
    } catch (error) {
      this.fail('command-failed', error)
    }
  }

  /**
   * Forget bindings before closing so a later tool call cannot resurrect a tab
   * the caller deliberately removed.
   */
  async closeTab(tabId: string): Promise<void> {
    const tabs = await this.requireTabs()
    const wasDisplayed = tabId === this.displayedTabId
    for (const [sessionId, boundTab] of [...this.bindings]) {
      if (boundTab === tabId) this.bindings.delete(sessionId)
    }
    await tabs.closeTab(tabId)
    if (wasDisplayed) {
      this.selectionPinned = false
      this.displayedTabId = null
      this.showTab(tabs.list().at(-1)?.id ?? null)
    }
    this.broadcast({ v: 1, kind: 'state', state: this.state() })
  }

  /**
   * Ownership comes from the tab record, not the binding map: driving another
   * session's tab by id must not make it destroyable. Cleanup with nothing owned
   * succeeds without starting a browser.
   */
  async closeOwnTabs(sessionId: string | undefined, tabId?: string): Promise<string[]> {
    if (sessionId === undefined) {
      throw new Error('browser_close needs the calling session: with no session there is no tab this call may close')
    }
    if (this.session === undefined || this.session.transport.closed) {
      // An explicit real-browser tab is an operation and must connect before closing.
      if (tabId === undefined || tabId === '' || this.resolveConfig().mode !== 'cdp') return []
      await this.requireSession()
    }
    const session = this.session
    if (session === undefined) return []
    const tabs = session.tabs
    if (tabId !== undefined && tabId !== '') {
      const found = tabs.list().find(tab => tab.id === tabId)
      if (found === undefined) throw new Error(`unknown tab "${tabId}"; call browser_tabs to see the open tabs`)
      if (session.mode !== 'cdp' && found.sessionId !== sessionId) {
        throw new Error(`tab "${tabId}" was not opened by this session, so it is not this session's to close`)
      }
      await this.closeTab(found.id)
      return [found.id]
    }
    const owned = tabs.list().filter(tab => tab.sessionId === sessionId)
    const closed: string[] = []
    for (const tab of owned) {
      await this.closeTab(tab.id)
      closed.push(tab.id)
    }
    return closed
  }

  /**
   * Only DSH-created tabs are idle candidates; adopted pages close solely via an
   * explicit tab id. Read the window per sweep and never start a browser for cleanup.
   */
  async sweepIdle(): Promise<string[]> {
    if (this.disposed) return []
    const days = this.idleCloseDays()
    if (!(days > 0)) return []
    const session = this.session
    if (session === undefined || session.transport.closed) return []
    const closed: string[] = []
    for (const tabId of session.tabs.idleCandidates(days * DAY_MS)) {
      if (!session.tabs.has(tabId)) continue
      await this.closeTab(tabId).catch(() => undefined)
      if (!session.tabs.has(tabId)) closed.push(tabId)
    }
    return closed
  }

  /**
   * Resolution order is a safety boundary: explicit id, this session's tab, an
   * unowned watched tab, then a new tab. A tool call must never take over another
   * session's watched page.
   */
  async tabFor(sessionId: string | undefined, tabId?: string): Promise<BrowserTabView> {
    return await this.runWithSession(async () => await this.doTabFor(sessionId, tabId))
  }

  private async doTabFor(sessionId: string | undefined, tabId?: string): Promise<BrowserTabView> {
    const tabs = await this.requireTabs()
    const tab = await this.resolveTabFor(tabs, sessionId, tabId)
    tabs.touch(tab.id)
    return tab
  }

  private async resolveTabFor(
    tabs: TabManager,
    sessionId: string | undefined,
    tabId?: string,
  ): Promise<BrowserTabView> {
    if (tabId !== undefined && tabId !== '') {
      const found = tabs.list().find(tab => tab.id === tabId)
      if (found === undefined) throw new Error(`unknown tab "${tabId}"; call browser_tabs to see the open tabs`)
      if (tabs.isolatesSessions && sessionId !== undefined && found.sessionId !== undefined && found.sessionId !== sessionId) {
        throw new Error(`tab "${tabId}" belongs to another session and is not visible in this session`)
      }
      if (sessionId !== undefined) this.bindings.set(sessionId, found.id)
      this.focusFollowed(found.id)
      return found
    }
    if (sessionId !== undefined) {
      const bound = this.bindings.get(sessionId)
      if (bound !== undefined) {
        const found = tabs.list().find(tab => tab.id === bound)
        if (found !== undefined) {
          this.focusFollowed(found.id)
          return found
        }
        this.bindings.delete(sessionId)
      }
    }
    const watching = this.displayedOrDefault()
    if (watching !== null) {
      const found = tabs.list().find(tab => tab.id === watching)
      if (found !== undefined && !this.ownedByOtherSession(found.id, sessionId)) {
        if (sessionId !== undefined) this.bindings.set(sessionId, found.id)
        this.focusFollowed(found.id)
        return found
      }
    }
    return await this.doEnsureTab(sessionId)
  }

  private ownedByOtherSession(tabId: string, sessionId: string | undefined): boolean {
    for (const [owner, bound] of this.bindings) {
      if (bound === tabId && owner !== sessionId) return true
    }
    return false
  }

  async ensureTab(sessionId?: string): Promise<BrowserTabView> {
    return await this.runWithSession(async () => await this.doEnsureTab(sessionId))
  }

  private async doEnsureTab(sessionId?: string): Promise<BrowserTabView> {
    const tabs = await this.requireTabs()
    if (sessionId !== undefined) {
      const bound = this.bindings.get(sessionId)
      if (bound !== undefined) {
        const found = tabs.list().find(tab => tab.id === bound)
        if (found !== undefined) return found
        this.bindings.delete(sessionId)
      }
    }
    // Concurrent first calls for the same session share one tab instead of racing Target.createTarget.
    let pending = this.openingTabs.get(sessionId)
    if (pending === undefined) {
      pending = this.createBoundTab(sessionId).finally(() => { this.openingTabs.delete(sessionId) })
      this.openingTabs.set(sessionId, pending)
    }
    return await pending
  }

  private async createBoundTab(sessionId: string | undefined): Promise<BrowserTabView> {
    const tabs = await this.requireTabs()
    const created = await this.openTab(sessionId)
    await tabs.refreshFrame(created.id).catch(() => undefined)
    return created
  }

  private async openTab(sessionId: string | undefined): Promise<BrowserTabView> {
    const tabs = await this.requireTabs()
    const created = await tabs.createTab({ url: 'about:blank', sessionId })
    if (sessionId !== undefined) {
      this.bindings.set(sessionId, created.id)
      tabs.bindSession(created.id, sessionId)
    }
    this.focusFollowed(created.id)
    this.broadcast({ v: 1, kind: 'state', state: this.state() })
    return created
  }

  async navigate(
    sessionId: string | undefined,
    url: string,
    tabId?: string,
    options: { newTab?: boolean } = {},
  ): Promise<{ outcome: ActionOutcome; tab: BrowserTabView }> {
    return await this.runWithSession(async () => {
      const tab = options.newTab === true
        ? await this.openTab(sessionId)
        : await this.doTabFor(sessionId, tabId)
      try {
        const outcome = await navigateTo(this.scope(), tab.id, url)
        await this.topUpAuthTicket(tab.id, url)
        return { outcome: this.trace('navigate', outcome), tab: this.refreshTab(tab.id) }
      } finally {
        this.authTopUpSpent.delete(tab.id)
      }
    })
  }

  private async topUpAuthTicket(tabId: string, url: string): Promise<void> {
    let ticket = await this.authTicketUrl(tabId, url)
    while (ticket !== undefined) {
      this.authTopUpSpent.add(tabId)
      await navigateTo(this.scope(), tabId, ticket)
      ticket = await this.authTicketUrl(tabId, url)
    }
  }

  private async authTicketUrl(tabId: string, url: string): Promise<string | undefined> {
    if (this.authTopUpSpent.has(tabId)) return undefined
    const mint = this.authenticatedUrl
    if (mint === undefined) return undefined
    if (!isLoopbackTarget(url)) return undefined
    if (!(await this.documentShowsAuthChallenge(tabId, url))) return undefined
    try {
      const ticket = mint(url)
      return typeof ticket === 'string' && ticket !== '' ? ticket : undefined
    } catch {
      return undefined
    }
  }

  private async documentShowsAuthChallenge(tabId: string, url: string): Promise<boolean> {
    try {
      const scope = this.scope()
      const result = await scope.transport.send<{ result?: { value?: unknown } }>(
        'Runtime.evaluate',
        { expression: DOCUMENT_TEXT_EXPRESSION, returnByValue: true },
        scope.tabs.sessionOf(tabId),
      )
      const text = result.result?.value
      if (typeof text !== 'string') return false
      const origin = this.hostOrigin?.()
      if (origin === undefined || !isSameLoopbackOrigin(url, origin)) return false
      if (isAuthChallengeText(text)) return true
      if (!isHostRootUrl(url)) return false
      if (isAdmissionRejectionText(text)) return true
      const login = await scope.transport.send<{ result?: { value?: unknown } }>(
        'Runtime.evaluate',
        { expression: LOGIN_PAGE_EXPRESSION, returnByValue: true },
        scope.tabs.sessionOf(tabId),
      )
      return login.result?.value === true
    } catch {
      return false
    }
  }

  async click(sessionId: string | undefined, target: ElementTarget, tabId?: string, timeoutMs?: number): Promise<ActionOutcome> {
    return await this.runWithSession(async () => {
      const tab = await this.doTabFor(sessionId, tabId)
      const outcome = await clickElement(this.scope(), tab.id, target, timeoutMs)
      return this.trace('click', await this.observeAfterAction(tab.id, outcome))
    })
  }

  async hover(sessionId: string | undefined, target: ElementTarget, tabId?: string, timeoutMs?: number): Promise<ActionOutcome> {
    return await this.runWithSession(async () => {
      const tab = await this.doTabFor(sessionId, tabId)
      const outcome = await hoverElement(this.scope(), tab.id, target, timeoutMs)
      return this.trace('hover', await this.observeAfterAction(tab.id, outcome))
    })
  }

  async type(sessionId: string | undefined, text: string, target: ElementTarget = {}, tabId?: string, timeoutMs?: number): Promise<ActionOutcome> {
    return await this.runWithSession(async () => {
      const tab = await this.doTabFor(sessionId, tabId)
      const outcome = await typeText(this.scope(), tab.id, text, target, timeoutMs)
      return this.trace('type', await this.observeAfterAction(tab.id, outcome))
    })
  }

  async press(sessionId: string | undefined, key: string, tabId?: string): Promise<ActionOutcome> {
    return await this.runWithSession(async () => {
      const tab = await this.doTabFor(sessionId, tabId)
      const outcome = await pressKey(this.scope(), tab.id, key)
      return this.trace('press', await this.observeAfterAction(tab.id, outcome))
    })
  }

  async scroll(sessionId: string | undefined, delta: { deltaX?: number; deltaY?: number; x?: number; y?: number }, tabId?: string): Promise<ActionOutcome> {
    return await this.runWithSession(async () => {
      const tab = await this.doTabFor(sessionId, tabId)
      const outcome = await scrollBy(this.scope(), tab.id, delta)
      return this.trace('scroll', await this.observeAfterAction(tab.id, outcome))
    })
  }

  async snapshot(
    sessionId: string | undefined,
    tabId?: string,
    options: { maxNodes?: number; query?: string; sinceRevision?: number; maxOutputChars?: number; toolCallId?: string } = {},
  ): Promise<BrowserSnapshot & { overflowPath?: string }> {
    return await this.runWithSession(async () => {
      const tab = await this.doTabFor(sessionId, tabId)
      const tabs = this.scope().tabs
      const previous = tabs.lastSnapshot(tab.id)
      const limit = Math.min(SNAPSHOT_NODE_LIMIT, Math.max(1, Math.floor(options.maxNodes ?? SNAPSHOT_NODE_LIMIT)))
      const result: SnapshotResult = await buildSnapshot(this.transport(), tab.id, tabs.sessionOf(tab.id), {
        url: tab.url,
        title: tab.title,
        limit,
      })
      // Record refs before returning because the next call usually clicks one.
      const revision = tabs.recordSnapshot(tab.id, result.snapshot, result.refs)
      const snapshot: BrowserSnapshot = { ...result.snapshot, revision }
      if (options.sinceRevision !== undefined && previous?.revision === options.sinceRevision) {
        snapshot.delta = diffSnapshots(previous, result.snapshot)
      }
      const query = options.query?.trim().toLowerCase()
      if (query !== undefined && query !== '') {
        snapshot.nodes = result.snapshot.nodes.filter(node =>
          [node.role, node.name, node.text, node.value, node.description].some(value => value?.toLowerCase().includes(query)))
      }
      const fitted = fitSnapshotToBudget(snapshot, options.maxOutputChars ?? this.snapshotCharBudget)
      if (fitted.omittedNodes === 0 && !fitted.droppedDelta) return fitted.snapshot
      const overflowPath = this.overflowStore().save(options.toolCallId, 'browser-snapshot', JSON.stringify(snapshot, null, 2))
      return { ...fitted.snapshot, ...(overflowPath !== undefined ? { overflowPath } : {}) }
    })
  }

  async find(sessionId: string | undefined, query: string, tabId?: string, limit = SNAPSHOT_FIND_LIMIT): Promise<BrowserSnapshot> {
    const needle = query.trim().toLowerCase()
    if (needle === '') throw new Error('browser_find needs a non-empty query')
    return await this.runWithSession(async () => {
      const tab = await this.doTabFor(sessionId, tabId)
      const tabs = this.scope().tabs
      const result = await buildSnapshot(this.transport(), tab.id, tabs.sessionOf(tab.id), { url: tab.url, title: tab.title })
      const revision = tabs.recordSnapshot(tab.id, result.snapshot, result.refs)
      const matches = result.snapshot.nodes.filter(node =>
        [node.role, node.name, node.text, node.value, node.description].some(value => value?.toLowerCase().includes(needle)))
      const capped = Math.max(1, Math.floor(limit))
      return { ...result.snapshot, revision, nodes: matches.slice(0, capped), truncated: result.snapshot.truncated || matches.length > capped }
    })
  }

  async wait(sessionId: string | undefined, condition: WaitCondition, tabId?: string, options: { timeoutMs?: number; pollMs?: number } = {}): Promise<WaitResult> {
    const tab = await this.tabFor(sessionId, tabId)
    return await waitForCondition(this.scope(), tab.id, condition, options)
  }

  async evaluate(sessionId: string | undefined, expression: string, tabId?: string, maxChars?: number, toolCallId?: string): Promise<EvaluateResult> {
    return await this.runWithSession(async () => {
      const tab = await this.doTabFor(sessionId, tabId)
      return await evaluatePage(this.scope(), tab.id, expression, maxChars, {
        onOverflow: fullText => this.overflowStore().save(toolCallId, 'browser-evaluate', fullText),
      })
    })
  }

  private async observeAfterAction(tabId: string, outcome: ActionOutcome): Promise<ActionOutcome> {
    try {
      const tabs = this.scope().tabs
      const previous = tabs.lastSnapshot(tabId)
      const result = await buildSnapshot(this.transport(), tabId, tabs.sessionOf(tabId), {})
      const revision = tabs.recordSnapshot(tabId, result.snapshot, result.refs)
      const observation: BrowserActionObservation = {
        revision,
        url: result.snapshot.url,
        title: result.snapshot.title,
        ...previous === undefined ? {} : { delta: diffSnapshots(previous, result.snapshot) },
      }
      return { ...outcome, observation }
    } catch {
      return outcome
    }
  }

  async screenshot(
    sessionId: string | undefined,
    tabId?: string,
    request: ScreenshotRequest = {},
  ): Promise<{
    tabId: string
    url: string
    title: string
    data: string
    mediaType: ScreenshotPlan['mediaType']
    width: number
    height: number
  }> {
    return await this.runWithSession(async () => {
      const tab = await this.doTabFor(sessionId, tabId)
      const tabs = this.scope().tabs
      const viewport = await tabs.viewportOf(tab.id)
      const plan = planScreenshot(viewport, request, this.jpegQuality)
      const data = await tabs.captureScreenshot(tab.id, plan.params)
      const current = tabs.list().find(candidate => candidate.id === tab.id) ?? tab
      return {
        tabId: current.id,
        url: current.url,
        title: current.title,
        data,
        mediaType: plan.mediaType,
        width: plan.width,
        height: plan.height,
      }
    })
  }

  async console(sessionId: string | undefined, limit = 100, tabId?: string): Promise<{ tabId: string; entries: BrowserConsoleEntry[] }> {
    const tab = await this.tabFor(sessionId, tabId)
    const tabs = await this.requireTabs()
    const entries = tabs.consoleEntries(tab.id)
    const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 100
    return { tabId: tab.id, entries: entries.slice(Math.max(0, entries.length - safeLimit)) }
  }

  async network(sessionId: string | undefined, limit = 100, tabId?: string): Promise<{ tabId: string; entries: Array<BrowserNetworkEntry & { index: number }> }> {
    const tab = await this.tabFor(sessionId, tabId)
    const tabs = await this.requireTabs()
    const entries = tabs.networkEntries(tab.id)
    const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 100
    const start = Math.max(0, entries.length - safeLimit)
    return { tabId: tab.id, entries: entries.slice(start).map((entry, offset) => ({ ...entry, index: start + offset + 1 })) }
  }

  async networkDetail(sessionId: string | undefined, index: number, tabId?: string): Promise<BrowserNetworkDetail> {
    const tab = await this.tabFor(sessionId, tabId)
    const tabs = await this.requireTabs()
    return await tabs.networkDetail(tab.id, index)
  }

  async listTabs(sessionId?: string): Promise<{ tabs: BrowserTabView[]; activeTabId: string | null }> {
    if (this.session === undefined || this.session.transport.closed) {
      // Listing must not launch a browser; drop a dead session before reporting state.
      if (this.resolveConfig().mode !== 'cdp') {
        if (this.session !== undefined && this.session.transport.closed) {
          const stale = this.forgetSession()
          if (stale !== undefined) void stale.dispose().catch(() => undefined)
          this.broadcast({ v: 1, kind: 'state', state: this.state() })
        }
        return { tabs: [], activeTabId: null }
      }
      await this.requireSession()
    }
    const session = this.session
    if (session === undefined) return { tabs: [], activeTabId: null }
    const tabs = session.tabs.isolatesSessions && sessionId !== undefined
      ? session.tabs.list().filter(tab => tab.sessionId === sessionId)
      : session.tabs.list()
    return { tabs, activeTabId: this.displayedOrDefault() }
  }

  broadcast(event: BrowserViewEvent): void {
    if (event.kind === 'frame') {
      for (const sink of [...this.sinks]) this.frameCoalescerFor(sink).push(event)
      return
    }
    for (const sink of [...this.sinks]) {
      try {
        const payload = event.kind === 'state' && this.session?.tabs.isolatesSessions === true
          ? { ...event, state: this.state(this.sinkSessions.get(sink)) }
          : event
        sink.send(payload)
      } catch {
        this.removeSink(sink)
      }
    }
  }

  /** Detach the old source and restart an attached panel stream after a settings edit. */
  async reconfigure(): Promise<void> {
    if (this.disposed) return
    this.generation += 1
    this.opening = undefined
    const session = this.forgetSession()
    this.lastError = undefined
    if (session !== undefined) await session.dispose()
    this.broadcast({ v: 1, kind: 'state', state: this.state() })
    if (this.sinks.size > 0) await this.startStreaming().catch(() => undefined)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.idleTimer !== undefined) {
      clearInterval(this.idleTimer)
      this.idleTimer = undefined
    }
    this.generation += 1
    this.opening = undefined
    // Stop broadcasting before teardown so no panel receives a frame from a dying browser.
    const sinks = [...this.sinks]
    this.sinks.clear()
    for (const coalescer of this.frameCoalescers.values()) coalescer.dispose()
    this.frameCoalescers.clear()
    this.ownedOverflowStore?.dispose()
    this.ownedOverflowStore = undefined
    for (const sink of sinks) {
      try {
        sink.close()
      } catch {
        // A socket that is already gone needs no second close.
      }
    }
    const session = this.forgetSession()
    if (session !== undefined) await session.dispose()
  }

  private overflowStore(): OverflowStore {
    return this.externalOverflowStore ?? (this.ownedOverflowStore ??= new OverflowStore({ labelPrefix: 'dsh-browser-view' }))
  }

  private removeSink(sink: BrowserViewSink): void {
    this.sinks.delete(sink)
    const coalescer = this.frameCoalescers.get(sink)
    if (coalescer !== undefined) {
      coalescer.dispose()
      this.frameCoalescers.delete(sink)
    }
  }

  private frameCoalescerFor(sink: BrowserViewSink): LatestCoalescer<BrowserViewEvent> {
    let coalescer = this.frameCoalescers.get(sink)
    if (coalescer === undefined) {
      coalescer = coalesceLatest<BrowserViewEvent>(event => this.deliverFrame(sink, event))
      this.frameCoalescers.set(sink, coalescer)
    }
    return coalescer
  }

  private deliverFrame(sink: BrowserViewSink, event: BrowserViewEvent): void | Promise<void> {
    if (!this.sinks.has(sink) || this.disposed) return
    const buffered = sink.bufferedAmount
    if (buffered === undefined || buffered <= this.frameBackpressureBytes) {
      try {
        sink.send(event)
      } catch {
        this.removeSink(sink)
      }
      return
    }
    return this.deliverAfterDrain(sink, event)
  }

  private async deliverAfterDrain(sink: BrowserViewSink, event: BrowserViewEvent): Promise<void> {
    await this.waitFrameCapacity(sink)
    if (!this.sinks.has(sink) || this.disposed) return
    const after = sink.bufferedAmount
    if (after !== undefined && after > this.frameBackpressureBytes) return
    if (this.frameCoalescers.get(sink)?.hasQueued === true) return
    try {
      sink.send(event)
    } catch {
      this.removeSink(sink)
    }
  }

  private async defaultWaitForFrameCapacity(sink: BrowserViewSink): Promise<void> {
    const lowWater = Math.max(0, Math.floor(this.frameBackpressureBytes / 2))
    for (let i = 0; i < 200; i += 1) {
      if (!this.sinks.has(sink) || this.disposed) return
      const buffered = sink.bufferedAmount
      if (buffered === undefined || buffered <= lowWater) return
      await new Promise<void>((resolve) => { setImmediate(resolve) })
    }
  }

  private scope(): { transport: CdpTransport; tabs: TabManager } {
    const session = this.session
    if (session === undefined) throw new Error('the browser is not running')
    return { transport: session.transport, tabs: session.tabs }
  }

  private transport(): CdpTransport {
    return this.scope().transport
  }

  private async requireTabs(): Promise<TabManager> {
    return (await this.requireSession()).tabs
  }

  /**
   * Session bindings, watched tab, pin, and auth tickets all describe the browser
   * being detached and must be forgotten together.
   */
  private forgetSession(): BrowserSession | undefined {
    const session = this.session
    this.session = undefined
    this.bindings.clear()
    this.authTopUpSpent.clear()
    this.displayedTabId = null
    this.selectionPinned = false
    return session
  }

  /**
   * A closed transport makes the recorded session unusable; replace it through
   * the shared opening promise so concurrent callers do not start two browsers.
   */
  private async requireSession(): Promise<BrowserSession> {
    if (this.disposed) throw new Error('the browser view service is disposed')
    const current = this.session
    if (current !== undefined && !current.transport.closed) return current
    if (this.opening === undefined) this.opening = this.replaceSession(current)
    const opening = this.opening
    try {
      return await opening
    } finally {
      if (this.opening === opening) this.opening = undefined
    }
  }

  /**
   * Detach an external browser without closing it or its tabs. A dead session's
   * teardown failure must not prevent its replacement from starting.
   */
  private async replaceSession(stale: BrowserSession | undefined): Promise<BrowserSession> {
    if (stale === undefined) return await this.startSession()
    if (this.session === stale) this.forgetSession()
    await stale.dispose().catch(() => undefined)
    this.broadcast({ v: 1, kind: 'state', state: this.state() })
    const session = await this.startSession()
    // Restart the screencast so panels can see the recovered browser.
    if (this.sinks.size > 0) void this.startStreaming().catch(() => undefined)
    return session
  }

  /**
   * Recycle a session whose reused transport closes mid-command and replay once.
   */
  private async runWithSession<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.operationTail.then(() => this.runWithSessionOnce(operation))
    this.operationTail = run.then(() => undefined, () => undefined)
    return await run
  }

  private async runWithSessionOnce<T>(operation: () => Promise<T>): Promise<T> {
    const session = await this.requireSession()
    try {
      return await operation()
    } catch (error) {
      if (!session.transport.closed || this.disposed) throw error
      await this.requireSession()
      return await operation()
    }
  }

  /**
   * Retry one transient isolated-launch failure, then retain the failure for the panel.
   */
  private async startSession(): Promise<BrowserSession> {
    const generation = this.generation
    const config = this.resolveConfig()
    const attemptOpen = async (): Promise<BrowserSession> => {
      const session = await this.openSession({
        ...config,
        jpegQuality: this.jpegQuality,
        viewport: this.viewport,
        onFrame: frame => { this.broadcast({ v: 1, kind: 'frame', ...frame }) },
        onTabsChanged: () => { this.broadcast({ v: 1, kind: 'state', state: this.state() }) },
      })
      if (generation !== this.generation || this.disposed) {
        await session.dispose()
        throw new Error('the browser configuration changed while the session was opening')
      }
      return session
    }
    try {
      let session: BrowserSession
      try {
        session = await attemptOpen()
      } catch (firstError) {
        const message = firstError instanceof Error ? firstError.message : String(firstError)
        const canRetryIsolated =
          config.mode === 'isolated' &&
          generation === this.generation &&
          !this.disposed &&
          !/No Chrome binary found/i.test(message)
        if (!canRetryIsolated) throw firstError
        session = await attemptOpen()
      }
      this.session = session
      this.lastError = undefined
      this.broadcast({ v: 1, kind: 'state', state: this.state() })
      return session
    } catch (error) {
      if (generation === this.generation && !this.disposed) {
        this.lastError = error instanceof Error ? error.message : String(error)
        this.broadcast({
          v: 1,
          kind: 'error',
          code: config.mode === 'cdp' ? 'browser-connect-failed' : 'browser-launch-failed',
          message: this.lastError,
        })
      }
      throw error
    }
  }

  private async startStreaming(): Promise<void> {
    const live = this.session !== undefined && !this.session.transport.closed ? this.session : undefined
    const session = live
      ?? (this.resolveConfig().mode === 'cdp' && this.sinks.size > 0 ? await this.requireSession() : undefined)
    if (session === undefined || this.sinks.size === 0) return
    const tabId = this.displayedOrDefault()
    if (tabId === null) return
    this.displayedTabId = tabId
    await session.tabs.startScreencast(tabId).catch(error => { this.fail('screencast-failed', error) })
  }

  private async stopStreaming(): Promise<void> {
    const session = this.session
    if (session === undefined) return
    const tabId = this.displayedOrDefault()
    if (tabId === null) return
    await session.tabs.stopScreencast(tabId).catch(() => undefined)
  }

  private displayedOrDefault(): string | null {
    const tabs = this.session?.tabs.list() ?? []
    if (this.displayedTabId !== null && tabs.some(tab => tab.id === this.displayedTabId)) return this.displayedTabId
    return tabs.at(-1)?.id ?? null
  }

  private showTab(tabId: string | null): void {
    if (this.displayedTabId === tabId) {
      this.broadcast({ v: 1, kind: 'state', state: this.state() })
      return
    }
    const session = this.session
    const previous = this.displayedTabId
    this.displayedTabId = tabId
    if (session !== undefined && this.sinks.size > 0) {
      // Keep one screencast active so an unwatched page does not consume frames.
      if (previous !== null) void session.tabs.stopScreencast(previous).catch(() => undefined)
      if (tabId !== null) void session.tabs.startScreencast(tabId).catch(() => undefined)
    }
    this.broadcast({ v: 1, kind: 'state', state: this.state() })
  }

  private focusFollowed(tabId: string): void {
    if (this.selectionPinned) return
    this.showTab(tabId)
  }

  private followPanelSession(sessionId: string | undefined): void {
    const session = this.session
    if (session === undefined || sessionId === undefined) return
    const bound = this.bindings.get(sessionId)
    if (bound === undefined) return
    const found = session.tabs.list().find(tab => tab.id === bound)
    if (found !== undefined) this.showTab(found.id)
  }

  private trace(tool: string, outcome: ActionOutcome): ActionOutcome {
    const trace: BrowserActionTrace = { tool, summary: outcome.summary, at: this.now(), ...(outcome.feedback === undefined ? {} : { feedback: outcome.feedback }) }
    this.broadcast({ v: 1, kind: 'action', trace })
    this.broadcast({ v: 1, kind: 'state', state: this.state() })
    return outcome
  }

  private refreshTab(tabId: string): BrowserTabView {
    const session = this.session
    if (session === undefined) return { id: tabId, url: '', title: '', loading: false }
    return session.tabs.list().find(tab => tab.id === tabId) ?? { id: tabId, url: '', title: '', loading: false }
  }

  private fail(code: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    this.lastError = message
    this.broadcast({ v: 1, kind: 'error', code, message })
  }
}
