/**
 * Enable Runtime, Log, Network, and Page when a tab attaches; enabling later
 * silently misses earlier events. Bound the page-scoped observation rings.
 */

import type { CdpTransport } from './cdp.ts'
import {
  DEFAULT_JPEG_QUALITY,
  DEFAULT_VIEWPORT,
  EVENT_RING_SIZE,
  type BrowserConsoleEntry,
  type BrowserNetworkDetail,
  type BrowserNetworkEntry,
  type BrowserSnapshot,
  type BrowserTabView,
} from './protocol.ts'
import type { CdpScreenshotParams } from './screenshot.ts'

export interface ScreencastFrame {
  tabId: string
  seq: number
  width: number
  height: number
  data: string
}

export interface TabManagerOptions {
  transport: CdpTransport
  jpegQuality?: number
  viewport?: { width: number; height: number }
  ringSize?: number
  now?: () => number
  onFrame?: (frame: ScreencastFrame) => void
  onTabsChanged?: () => void
  discoverTargets?: boolean
  pinViewport?: boolean
  /** Give each owning DSH session its own CDP browser context when supported. */
  isolateSessions?: boolean
}

export interface SnapshotRefRecord {
  selector: string
  ref: number
  revision: number
  tag?: string
  name?: string
}

interface TabRecord {
  id: string
  sessionId: string
  url: string
  title: string
  loading: boolean
  loaderId: string | undefined
  ownerSessionId: string | undefined
  origin: 'created' | 'adopted'
  /**
   * Seeded at attach so a newly opened page counts as active; only tool calls
   * update it.
   */
  lastActiveAt: number
  console: BrowserConsoleEntry[]
  network: BrowserNetworkEntry[]
  pendingRequests: Map<string, BrowserNetworkEntry>
  networkDetails: Map<string, BrowserNetworkDetail>
  screencastRunning: boolean
  frameSeq: number
  refs: Map<number, SnapshotRefRecord>
  snapshotRevision: number
  lastSnapshot?: BrowserSnapshot
}

interface TargetInfoParams {
  targetId?: unknown
  type?: unknown
  url?: unknown
  title?: unknown
}

interface ScreencastFrameParams {
  data?: unknown
  sessionId?: unknown
  metadata?: { deviceWidth?: unknown; deviceHeight?: unknown }
}

interface ConsoleCalledParams {
  type?: unknown
  args?: Array<{ value?: unknown; description?: unknown; unserializableValue?: unknown; type?: unknown }>
  stackTrace?: { callFrames?: Array<{ url?: unknown; lineNumber?: unknown; columnNumber?: unknown; functionName?: unknown }> }
}

interface LogEntryParams {
  entry?: { level?: unknown; text?: unknown; url?: unknown; lineNumber?: unknown; stackTrace?: { callFrames?: Array<{ url?: unknown; lineNumber?: unknown; columnNumber?: unknown; functionName?: unknown }> } }
}

function stackFields(frames: Array<{ url?: unknown; lineNumber?: unknown; columnNumber?: unknown; functionName?: unknown }> | undefined): Partial<BrowserConsoleEntry> {
  if (!Array.isArray(frames) || frames.length === 0) return {}
  const text = frames.slice(0, 12).map(frame => {
    const url = typeof frame.url === 'string' ? frame.url : '<anonymous>'
    const line = typeof frame.lineNumber === 'number' ? frame.lineNumber + 1 : 0
    const column = typeof frame.columnNumber === 'number' ? frame.columnNumber + 1 : 0
    const name = typeof frame.functionName === 'string' && frame.functionName !== '' ? `${frame.functionName} ` : ''
    return `${name}${url}:${line}:${column}`
  }).join('\n')
  const first = frames[0]!
  return {
    source: typeof first.url === 'string' ? first.url : undefined,
    line: typeof first.lineNumber === 'number' ? first.lineNumber + 1 : undefined,
    column: typeof first.columnNumber === 'number' ? first.columnNumber + 1 : undefined,
    stack: text,
  }
}

interface RequestWillBeSentParams {
  requestId?: unknown
  type?: unknown
  request?: { url?: unknown; method?: unknown; headers?: unknown; postData?: unknown }
}

interface ResponseReceivedParams {
  requestId?: unknown
  response?: { status?: unknown; mimeType?: unknown; headers?: unknown; protocol?: unknown }
}

interface LoadingFailedParams {
  requestId?: unknown
  errorText?: unknown
}

interface LoadingFinishedParams {
  requestId?: unknown
  encodedDataLength?: unknown
}

function headerRecord(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length === 0) return undefined
  return Object.fromEntries(entries.filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

function textLimit(value: unknown, limit = 20_000): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  return value.length > limit ? value.slice(0, limit) + '...(truncated)' : value
}

interface FrameNavigatedParams {
  frame?: { url?: unknown; parentId?: unknown; loaderId?: unknown }
}

export function pushBounded<T>(ring: T[], entry: T, limit: number): void {
  if (!Number.isFinite(limit) || limit <= 0) {
    ring.length = 0
    return
  }
  ring.push(entry)
  const overflow = ring.length - Math.floor(limit)
  if (overflow > 0) ring.splice(0, overflow)
}

function describeConsoleArg(arg: { value?: unknown; description?: unknown; unserializableValue?: unknown; type?: unknown }): string {
  if (typeof arg.unserializableValue === 'string') return arg.unserializableValue
  if (arg.value !== undefined) {
    if (typeof arg.value === 'string') return arg.value
    try {
      return JSON.stringify(arg.value)
    } catch {
      return String(arg.value)
    }
  }
  if (typeof arg.description === 'string') return arg.description
  return typeof arg.type === 'string' ? `[${arg.type}]` : '[unserializable]'
}

export class TabManager {
  private readonly transport: CdpTransport
  private readonly jpegQuality: number
  private readonly viewport: { width: number; height: number }
  private readonly ringSize: number
  private readonly now: () => number
  private readonly discoversTargets: boolean
  private readonly pinViewports: boolean
  private readonly isolateSessions: boolean
  private readonly sessionContexts = new Map<string, Promise<string | undefined>>()
  private onFrame: ((frame: ScreencastFrame) => void) | undefined
  private onTabsChanged: (() => void) | undefined
  private readonly tabs = new Map<string, TabRecord>()
  private readonly bySession = new Map<string, TabRecord>()
  private readonly unsubscribers: Array<() => void> = []
  private readonly attaching = new Map<string, Promise<TabRecord>>()
  private active: string | null = null
  private disposed = false

  constructor(options: TabManagerOptions) {
    this.transport = options.transport
    this.jpegQuality = options.jpegQuality ?? DEFAULT_JPEG_QUALITY
    this.viewport = options.viewport ?? { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height }
    this.ringSize = options.ringSize ?? EVENT_RING_SIZE
    this.now = options.now ?? Date.now
    this.discoversTargets = options.discoverTargets ?? false
    this.pinViewports = options.pinViewport ?? true
    this.isolateSessions = options.isolateSessions ?? false
    this.onFrame = options.onFrame
    this.onTabsChanged = options.onTabsChanged
    this.subscribe()
  }

  get isolatesSessions(): boolean {
    return this.isolateSessions
  }

  setFrameSink(sink: ((frame: ScreencastFrame) => void) | undefined): void {
    this.onFrame = sink
  }

  setTabsChangedSink(sink: (() => void) | undefined): void {
    this.onTabsChanged = sink
  }

  list(): BrowserTabView[] {
    return [...this.tabs.values()].map(tab => this.view(tab))
  }

  get activeTabId(): string | null {
    return this.active
  }

  has(tabId: string): boolean {
    return this.tabs.has(tabId)
  }

  tab(tabId: string): BrowserTabView {
    const record = this.tabs.get(tabId)
    if (record === undefined) throw new Error(`unknown tab "${tabId}"; call browser_tabs to see the open tabs`)
    return this.view(record)
  }

  /**
   * Only Host tool paths count as activity; a panel watching a page must not
   * prevent idle cleanup.
   */
  touch(tabId: string): void {
    const record = this.tabs.get(tabId)
    if (record === undefined) return
    record.lastActiveAt = this.now()
  }

  /**
   * Adopted real-browser pages are never idle candidates; only explicit tab ids
   * may close them.
   */
  idleCandidates(maxAgeMs: number): string[] {
    if (!(maxAgeMs > 0)) return []
    const nowMs = this.now()
    return [...this.tabs.values()]
      .filter(record => record.origin === 'created' && nowMs - record.lastActiveAt >= maxAgeMs)
      .map(record => record.id)
  }

  sessionOf(tabId: string): string {
    const record = this.tabs.get(tabId)
    if (record === undefined) throw new Error(`unknown tab "${tabId}"; call browser_tabs to see the open tabs`)
    return record.sessionId
  }

  async createTab(options: { url?: string; sessionId?: string } = {}): Promise<BrowserTabView> {
    const contextId = await this.sessionContextFor(options.sessionId)
    const targetParams: Record<string, unknown> = { url: 'about:blank' }
    if (contextId !== undefined) targetParams.browserContextId = contextId
    const created = await this.transport.send<{ targetId?: string }>('Target.createTarget', targetParams)
    const targetId = created.targetId
    if (typeof targetId !== 'string' || targetId === '') throw new Error('the browser did not return a target id for the new tab')
    const record = await this.attachTarget({ targetId, type: 'page', url: 'about:blank', title: '' }, 'created')
    record.ownerSessionId = options.sessionId
    this.active = targetId
    if (this.pinViewports) await this.pinViewport(record)
    if (options.url !== undefined && options.url !== '') await this.navigate(targetId, options.url)
    this.onTabsChanged?.()
    return this.view(record)
  }

  private async sessionContextFor(sessionId: string | undefined): Promise<string | undefined> {
    if (!this.isolateSessions || sessionId === undefined) return undefined
    let pending = this.sessionContexts.get(sessionId)
    if (pending === undefined) {
      pending = this.transport.send<{ browserContextId?: string }>('Target.createBrowserContext', {})
        .then(result => {
          if (typeof result.browserContextId !== 'string' || result.browserContextId === '') {
            this.sessionContexts.delete(sessionId)
            throw new Error('the browser did not return a browserContextId for this session')
          }
          return result.browserContextId
        })
        .catch(error => {
          this.sessionContexts.delete(sessionId)
          throw error
        })
      this.sessionContexts.set(sessionId, pending)
    }
    return await pending
  }

  async discoverExistingTabs(): Promise<void> {
    if (!this.discoversTargets || this.disposed) return
    await this.transport.send('Target.setDiscoverTargets', { discover: true })
    const result = await this.transport.send<{ targetInfos?: TargetInfoParams[] }>('Target.getTargets')
    for (const info of result.targetInfos ?? []) {
      if (info.type !== 'page') continue
      await this.attachTarget(info, 'adopted').catch(() => undefined)
    }
    this.onTabsChanged?.()
  }

  private async adoptTarget(info: TargetInfoParams): Promise<void> {
    if (this.disposed || info.type !== 'page') return
    await this.attachTarget(info, 'adopted')
    this.onTabsChanged?.()
  }

  private async attachTarget(info: TargetInfoParams, origin: 'created' | 'adopted'): Promise<TabRecord> {
    const targetId = info.targetId
    if (typeof targetId !== 'string' || targetId === '') throw new Error('the browser did not return a target id')
    const existing = this.tabs.get(targetId)
    if (existing !== undefined) {
      if (origin === 'created') existing.origin = 'created'
      return existing
    }
    const inFlight = this.attaching.get(targetId)
    if (inFlight !== undefined) {
      const record = await inFlight
      if (origin === 'created') record.origin = 'created'
      return record
    }
    const task = this.attachNewTarget(targetId, info, origin)
    this.attaching.set(targetId, task)
    try {
      return await task
    } finally {
      this.attaching.delete(targetId)
    }
  }

  private async attachNewTarget(targetId: string, info: TargetInfoParams, origin: 'created' | 'adopted'): Promise<TabRecord> {
    if (this.disposed) throw new Error('the tab manager is disposed')
    const attached = await this.transport.send<{ sessionId?: string }>('Target.attachToTarget', { targetId, flatten: true })
    const sessionId = attached.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error(`the browser did not return a session for tab ${targetId}`)
    if (this.disposed) throw new Error('the tab manager is disposed')
    const record: TabRecord = {
      id: targetId,
      sessionId,
      url: typeof info.url === 'string' ? info.url : 'about:blank',
      title: typeof info.title === 'string' ? info.title : '',
      loading: false,
      loaderId: undefined,
      ownerSessionId: undefined,
      origin,
      lastActiveAt: this.now(),
      console: [],
      network: [],
      pendingRequests: new Map(),
      networkDetails: new Map(),
      screencastRunning: false,
      frameSeq: 0,
      refs: new Map(),
      snapshotRevision: 0,
    }
    this.tabs.set(targetId, record)
    this.bySession.set(sessionId, record)
    if (this.active === null) this.active = targetId
    try {
      await this.enableDomains(record)
      await this.refreshDocumentInfo(record)
      return record
    } catch (error) {
      this.tabs.delete(targetId)
      this.bySession.delete(sessionId)
      if (this.active === targetId) this.active = [...this.tabs.keys()].at(-1) ?? null
      await this.transport.send('Target.detachFromTarget', { sessionId }).catch(() => undefined)
      throw error
    }
  }

  private removeTarget(targetId: string): void {
    const record = this.tabs.get(targetId)
    if (record === undefined) return
    this.tabs.delete(targetId)
    this.bySession.delete(record.sessionId)
    if (this.active === targetId) this.active = [...this.tabs.keys()].at(-1) ?? null
    this.onTabsChanged?.()
  }

  /**
   * Pin one CSS-pixel coordinate space so frames, boxes, and clicks agree
   * regardless of the browser window size.
   */
  async pinViewport(record: TabRecord): Promise<void> {
    await this.transport.send('Emulation.setDeviceMetricsOverride', {
      width: this.viewport.width,
      height: this.viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    }, record.sessionId)
  }

  async navigate(tabId: string, url: string): Promise<BrowserTabView> {
    const record = this.requireRecord(tabId)
    record.loading = true
    this.onTabsChanged?.()
    const load = waitForLoad(this.transport, record.sessionId)
    try {
      await this.transport.send('Page.navigate', { url }, record.sessionId)
      await load.promise
      await this.refreshDocumentInfo(record)
      return this.view(record)
    } catch (error) {
      load.cancel()
      record.loading = false
      throw error
    } finally {
      this.onTabsChanged?.()
    }
  }

  bindSession(tabId: string, sessionId: string | undefined): void {
    const record = this.tabs.get(tabId)
    if (record === undefined) return
    record.ownerSessionId = sessionId
    this.onTabsChanged?.()
  }

  selectTab(tabId: string): BrowserTabView {
    const record = this.requireRecord(tabId)
    this.active = tabId
    this.onTabsChanged?.()
    return this.view(record)
  }

  async closeTab(tabId: string): Promise<void> {
    const record = this.requireRecord(tabId)
    await this.stopScreencast(tabId).catch(() => undefined)
    const result = await this.transport.send<{ success?: boolean }>('Target.closeTarget', { targetId: record.id })
    if (result.success === false) throw new Error(`the browser refused to close tab "${record.id}"`)
    this.tabs.delete(record.id)
    this.bySession.delete(record.sessionId)
    if (this.active === record.id) this.active = [...this.tabs.keys()].at(-1) ?? null
    if (this.isolateSessions && record.ownerSessionId !== undefined && ![...this.tabs.values()].some(tab => tab.ownerSessionId === record.ownerSessionId)) {
      await this.releaseSessionContext(record.ownerSessionId)
    }
    this.onTabsChanged?.()
  }

  private async releaseSessionContext(sessionId: string): Promise<void> {
    const pending = this.sessionContexts.get(sessionId)
    if (pending === undefined) return
    this.sessionContexts.delete(sessionId)
    try {
      const contextId = await pending
      if (contextId !== undefined) await this.transport.send('Target.disposeBrowserContext', { browserContextId: contextId })
    } catch {
      // A failed context creation already surfaced at createTab time; nothing left to dispose here.
    }
  }

  async startScreencast(tabId: string): Promise<void> {
    const record = this.requireRecord(tabId)
    if (record.screencastRunning) return
    record.screencastRunning = true
    try {
      await this.transport.send('Page.startScreencast', {
        format: 'jpeg',
        quality: this.jpegQuality,
        maxWidth: this.viewport.width,
        maxHeight: this.viewport.height,
        everyNthFrame: 1,
      }, record.sessionId)
    } catch (error) {
      record.screencastRunning = false
      throw error
    }
  }

  async stopScreencast(tabId: string): Promise<void> {
    const record = this.tabs.get(tabId)
    if (record === undefined || !record.screencastRunning) return
    record.screencastRunning = false
    await this.transport.send('Page.stopScreencast', {}, record.sessionId)
  }

  async captureScreenshot(tabId: string, params?: CdpScreenshotParams): Promise<string> {
    const record = this.requireRecord(tabId)
    const request: CdpScreenshotParams = params ?? {
      format: 'jpeg',
      quality: this.jpegQuality,
      captureBeyondViewport: false,
    }
    const result = await this.transport.send<{ data?: unknown }>(
      'Page.captureScreenshot',
      { ...request },
      record.sessionId,
    )
    if (typeof result.data !== 'string' || result.data === '') {
      throw new Error('the browser returned an empty screenshot')
    }
    return result.data
  }

  async refreshFrame(tabId: string): Promise<ScreencastFrame> {
    const data = await this.captureScreenshot(tabId)
    const record = this.requireRecord(tabId)
    record.frameSeq += 1
    const viewport = await this.frameViewport(record)
    const frame: ScreencastFrame = {
      tabId: record.id,
      seq: record.frameSeq,
      width: viewport.width,
      height: viewport.height,
      data,
    }
    this.onFrame?.(frame)
    return frame
  }

  /**
   * A pinned tab answers from configuration; an adopted tab reports its real CSS
   * viewport because screenshot clip bounds and output budgets use that size.
   */
  async viewportOf(tabId: string): Promise<{ width: number; height: number }> {
    const record = this.requireRecord(tabId)
    return await this.frameViewport(record)
  }

  private async frameViewport(record: TabRecord): Promise<{ width: number; height: number }> {
    if (this.pinViewports) return this.viewport
    try {
      const metrics = await this.transport.send<{
        cssLayoutViewport?: { clientWidth?: unknown; clientHeight?: unknown }
        layoutViewport?: { clientWidth?: unknown; clientHeight?: unknown }
      }>('Page.getLayoutMetrics', {}, record.sessionId)
      const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport
      if (typeof viewport?.clientWidth === 'number' && typeof viewport.clientHeight === 'number'
        && viewport.clientWidth > 0 && viewport.clientHeight > 0) {
        return { width: Math.round(viewport.clientWidth), height: Math.round(viewport.clientHeight) }
      }
    } catch {
    }
    return this.viewport
  }

  consoleEntries(tabId: string): BrowserConsoleEntry[] {
    return [...this.requireRecord(tabId).console]
  }

  networkEntries(tabId: string): BrowserNetworkEntry[] {
    return this.requireRecord(tabId).network.map(entry => ({ ...entry }))
  }

  async networkDetail(tabId: string, index: number): Promise<BrowserNetworkDetail> {
    const record = this.requireRecord(tabId)
    const entry = record.network[index - 1]
    if (entry === undefined) throw new Error(`network request ${index} is not in the current list; call browser_network first`)
    const detail = entry.requestId === undefined ? undefined : record.networkDetails.get(entry.requestId)
    if (detail === undefined || entry.requestId === undefined) throw new Error(`network request ${index} is no longer available; call browser_network again`)
    try {
      const body = await this.transport.send<{ body?: unknown; base64Encoded?: unknown }>('Network.getResponseBody', { requestId: entry.requestId }, record.sessionId)
      if (typeof body.body === 'string') {
        detail.responseBody = textLimit(body.body, 40_000)
        detail.responseBodyBase64 = body.base64Encoded === true
      }
    } catch {
      // Responses with no readable body (preflight, cache hit) still return their headers and timing.
    }
    return { ...detail }
  }

  /**
   * Replace the prior ref map: refs are meaningful only for the observation that
   * produced them, and retaining generations would let a click target a stale node.
   */
  setSnapshotRefs(tabId: string, refs: ReadonlyMap<number, string | SnapshotRefRecord>): number {
    const record = this.requireRecord(tabId)
    const revision = record.snapshotRevision + 1
    record.snapshotRevision = revision
    record.refs = new Map()
    for (const [ref, value] of refs) {
      record.refs.set(ref, typeof value === 'string'
        ? { selector: value, ref, revision }
        : { ...value, ref, revision })
    }
    return revision
  }

  recordSnapshot(tabId: string, snapshot: BrowserSnapshot, refs: ReadonlyMap<number, string | SnapshotRefRecord>): number {
    const revision = this.setSnapshotRefs(tabId, refs)
    this.requireRecord(tabId).lastSnapshot = { ...snapshot, revision }
    return revision
  }

  lastSnapshot(tabId: string): BrowserSnapshot | undefined {
    return this.requireRecord(tabId).lastSnapshot
  }

  refFor(tabId: string, ref: number): SnapshotRefRecord {
    const record = this.requireRecord(tabId)
    const found = record.refs.get(ref)
    if (found === undefined) {
      throw new Error(`ref ${ref} is unknown; call browser_snapshot first and use a ref from that observation`)
    }
    return found
  }

  selectorForRef(tabId: string, ref: number): string {
    return this.refFor(tabId, ref).selector
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const record of this.tabs.values()) {
      if (!record.screencastRunning) continue
      record.screencastRunning = false
      await this.transport.send('Page.stopScreencast', {}, record.sessionId).catch(() => undefined)
    }
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe()
    this.tabs.clear()
    this.bySession.clear()
    this.active = null
  }

  private view(record: TabRecord): BrowserTabView {
    const view: BrowserTabView = {
      id: record.id,
      url: record.url,
      title: record.title,
      loading: record.loading,
      origin: record.origin,
    }
    if (record.ownerSessionId !== undefined) view.sessionId = record.ownerSessionId
    return view
  }

  private requireRecord(tabId: string): TabRecord {
    const record = this.tabs.get(tabId)
    if (record === undefined) throw new Error(`unknown tab "${tabId}"; call browser_tabs to see the open tabs`)
    return record
  }

  private async enableDomains(record: TabRecord): Promise<void> {
    for (const method of ['Page.enable', 'Runtime.enable', 'Network.enable', 'Log.enable']) {
      await this.transport.send(method, {}, record.sessionId)
    }
  }

  private resetObservation(record: TabRecord): void {
    record.console.length = 0
    record.network.length = 0
    record.pendingRequests.clear()
    record.networkDetails.clear()
    record.refs.clear()
    record.lastSnapshot = undefined
  }

  private async refreshDocumentInfo(record: TabRecord): Promise<void> {
    try {
      const result = await this.transport.send<{ result?: { value?: unknown } }>('Runtime.evaluate', {
        expression: 'JSON.stringify({ url: location.href, title: document.title })',
        returnByValue: true,
      }, record.sessionId)
      const raw = result.result?.value
      if (typeof raw !== 'string') return
      const parsed = JSON.parse(raw) as { url?: unknown; title?: unknown }
      if (typeof parsed.url === 'string') record.url = parsed.url
      if (typeof parsed.title === 'string') record.title = parsed.title
    } catch {
    }
  }

  private subscribe(): void {
    const bySession = (sessionId: string | undefined): TabRecord | undefined => {
      return sessionId === undefined ? undefined : this.bySession.get(sessionId)
    }

    if (this.discoversTargets) {
      this.unsubscribers.push(this.transport.on('Target.targetCreated', params => {
        const info = (params as { targetInfo?: TargetInfoParams }).targetInfo
        if (info !== undefined) void this.adoptTarget(info).catch(() => undefined)
      }))
      this.unsubscribers.push(this.transport.on('Target.targetInfoChanged', params => {
        const info = (params as { targetInfo?: TargetInfoParams }).targetInfo
        if (info === undefined || typeof info.targetId !== 'string') return
        const record = this.tabs.get(info.targetId)
        if (record === undefined) {
          void this.adoptTarget(info).catch(() => undefined)
          return
        }
        if (typeof info.url === 'string') record.url = info.url
        if (typeof info.title === 'string') record.title = info.title
        this.onTabsChanged?.()
      }))
      this.unsubscribers.push(this.transport.on('Target.targetDestroyed', params => {
        const targetId = (params as { targetId?: unknown }).targetId
        if (typeof targetId === 'string') this.removeTarget(targetId)
      }))
    }

    this.unsubscribers.push(this.transport.on('Page.frameNavigated', (params, sessionId) => {
      const frame = (params as FrameNavigatedParams).frame
      if (frame === undefined) return
      if (frame.parentId !== undefined) return
      const record = bySession(sessionId)
      if (record === undefined) return
      const url = typeof frame.url === 'string' ? frame.url : undefined
      const loaderId = typeof frame.loaderId === 'string' ? frame.loaderId : undefined
      // A replaced top-level document invalidates page-scoped observations; same-document navigation keeps them.
      const documentReplaced = (url !== undefined && url !== record.url)
        || (loaderId !== undefined && record.loaderId !== undefined && loaderId !== record.loaderId)
      if (documentReplaced) this.resetObservation(record)
      if (url !== undefined) record.url = url
      if (loaderId !== undefined) record.loaderId = loaderId
      this.onTabsChanged?.()
    }))

    this.unsubscribers.push(this.transport.on('Page.frameStartedLoading', (_params, sessionId) => {
      const record = bySession(sessionId)
      if (record === undefined) return
      record.loading = true
      this.onTabsChanged?.()
    }))

    this.unsubscribers.push(this.transport.on('Page.loadEventFired', (_params, sessionId) => {
      const record = bySession(sessionId)
      if (record === undefined) return
      record.loading = false
      this.onTabsChanged?.()
      void this.refreshDocumentInfo(record).then(() => { this.onTabsChanged?.() })
    }))

    this.unsubscribers.push(this.transport.on('Runtime.consoleAPICalled', (params, sessionId) => {
      const record = bySession(sessionId)
      if (record === undefined) return
      const shaped = params as ConsoleCalledParams
      const level = typeof shaped.type === 'string' ? shaped.type : 'log'
      const text = (shaped.args ?? []).map(describeConsoleArg).join(' ')
      pushBounded(record.console, { level, text, at: this.now(), ...stackFields(shaped.stackTrace?.callFrames) }, this.ringSize)
    }))

    this.unsubscribers.push(this.transport.on('Log.entryAdded', (params, sessionId) => {
      const record = bySession(sessionId)
      if (record === undefined) return
      const entry = (params as LogEntryParams).entry
      if (entry === undefined || typeof entry.text !== 'string') return
      const level = typeof entry.level === 'string' ? entry.level : 'info'
      const stack = stackFields(entry.stackTrace?.callFrames)
      if (stack.source === undefined && typeof entry.url === 'string') {
        stack.source = entry.url
        if (typeof entry.lineNumber === 'number') stack.line = entry.lineNumber + 1
      }
      pushBounded(record.console, { level, text: entry.text, at: this.now(), ...stack }, this.ringSize)
    }))

    this.unsubscribers.push(this.transport.on('Network.requestWillBeSent', (params, sessionId) => {
      const record = bySession(sessionId)
      if (record === undefined) return
      const shaped = params as RequestWillBeSentParams
      const request = shaped.request
      if (request === undefined || typeof request.url !== 'string') return
      const requestId = typeof shaped.requestId === 'string' ? shaped.requestId : undefined
      const entry: BrowserNetworkEntry = {
        url: request.url,
        method: typeof request.method === 'string' ? request.method : 'GET',
        status: 0,
        at: this.now(),
        ...requestId === undefined ? {} : { requestId },
        ...typeof shaped.type === 'string' ? { resourceType: shaped.type } : {},
      }
      const oldest = record.network.length >= this.ringSize ? record.network[0] : undefined
      pushBounded(record.network, entry, this.ringSize)
      if (record.network.length === 0) record.networkDetails.clear()
      else if (oldest?.requestId !== undefined && !record.network.includes(oldest)) record.networkDetails.delete(oldest.requestId)
      // Track only requests still in the ring so a late response cannot resurrect an evicted entry.
      if (record.network.includes(entry) && requestId !== undefined) {
        record.pendingRequests.set(requestId, entry)
        const detail: BrowserNetworkDetail = { ...entry }
        const headers = headerRecord(request.headers)
        if (headers !== undefined) detail.requestHeaders = headers
        const postData = textLimit(request.postData)
        if (postData !== undefined) detail.postData = postData
        record.networkDetails.set(requestId, detail)
      }
    }))

    this.unsubscribers.push(this.transport.on('Network.responseReceived', (params, sessionId) => {
      const record = bySession(sessionId)
      if (record === undefined) return
      const shaped = params as ResponseReceivedParams
      if (typeof shaped.requestId !== 'string') return
      const entry = record.pendingRequests.get(shaped.requestId)
      if (entry === undefined) return
      record.pendingRequests.delete(shaped.requestId)
      const response = shaped.response
      if (response === undefined) return
      if (typeof response.status === 'number') entry.status = response.status
      if (typeof response.mimeType === 'string') entry.mimeType = response.mimeType
      const detail = record.networkDetails.get(shaped.requestId)
      if (detail !== undefined) {
        Object.assign(detail, entry)
        const headers = headerRecord(response.headers)
        if (headers !== undefined) detail.responseHeaders = headers
        detail.durationMs = Math.max(0, this.now() - entry.at)
      }
    }))

    this.unsubscribers.push(this.transport.on('Network.loadingFinished', (params, sessionId) => {
      const record = bySession(sessionId)
      if (record === undefined) return
      const shaped = params as LoadingFinishedParams
      if (typeof shaped.requestId !== 'string') return
      const detail = record.networkDetails.get(shaped.requestId)
      if (detail === undefined) return
      if (typeof shaped.encodedDataLength === 'number') detail.encodedDataLength = shaped.encodedDataLength
    }))

    this.unsubscribers.push(this.transport.on('Network.loadingFailed', (params, sessionId) => {
      const record = bySession(sessionId)
      if (record === undefined) return
      const shaped = params as LoadingFailedParams
      if (typeof shaped.requestId !== 'string') return
      const entry = record.pendingRequests.get(shaped.requestId)
      if (entry === undefined) return
      record.pendingRequests.delete(shaped.requestId)
      if (typeof shaped.errorText === 'string') {
        entry.failure = shaped.errorText
        const detail = record.networkDetails.get(shaped.requestId)
        if (detail !== undefined) detail.failure = shaped.errorText
      }
    }))

    this.unsubscribers.push(this.transport.on('Page.screencastFrame', (params, sessionId) => {
      const record = bySession(sessionId)
      if (record === undefined) return
      const shaped = params as ScreencastFrameParams
      // Acknowledge first: Chrome sends no further frame until this one is acknowledged.
      if (typeof shaped.sessionId === 'number') {
        void this.transport.send('Page.screencastFrameAck', { sessionId: shaped.sessionId }, record.sessionId)
          .catch(() => undefined)
      }
      if (typeof shaped.data !== 'string' || shaped.data === '') return
      record.frameSeq += 1
      const metadata = shaped.metadata
      const width = typeof metadata?.deviceWidth === 'number' ? Math.round(metadata.deviceWidth) : this.viewport.width
      const height = typeof metadata?.deviceHeight === 'number' ? Math.round(metadata.deviceHeight) : this.viewport.height
      this.onFrame?.({ tabId: record.id, seq: record.frameSeq, width, height, data: shaped.data })
    }))
  }
}

function waitForLoad(transport: CdpTransport, sessionId: string): { promise: Promise<void>; cancel: () => void } {
  let cancel = (): void => {}
  const promise = new Promise<void>((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribe()
      resolve()
    }
    cancel = done
    const unsubscribe = transport.on('Page.loadEventFired', (_params, eventSession) => {
      if (eventSession === sessionId) done()
    })
    const timer = setTimeout(done, 10_000)
  })
  return { promise, cancel }
}
