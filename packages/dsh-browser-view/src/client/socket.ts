import {
  BROWSER_VIEW_API_VERSION,
  BROWSER_VIEW_SOCKET_PATH,
} from '../core/protocol.ts'
import type {
  BrowserActionBox,
  BrowserActionFeedback,
  BrowserActionPoint,
  BrowserActionTrace,
  BrowserPanelState,
  BrowserTabView,
  BrowserViewCommand,
  BrowserViewEvent,
} from '../core/protocol.ts'

export type BrowserViewSocketStatus = 'connecting' | 'open' | 'reconnecting' | 'closed'

export const RECONNECT_BASE_MS = 500

/** Reconnect ceiling; a permanently unavailable Host must not spin the panel. */
export const RECONNECT_MAX_MS = 15_000

export interface BrowserViewFrame {
  readonly tabId: string
  readonly seq: number
  readonly width: number
  readonly height: number
  readonly data: string
}

export interface BrowserViewSocketHandlers {
  onStatus?(status: BrowserViewSocketStatus): void
  onState(state: BrowserPanelState): void
  onFrame(frame: BrowserViewFrame): void
  onAction(trace: BrowserActionTrace): void
  onError(code: string, message: string): void
}

export interface BrowserViewWebSocketLike {
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: unknown) => void) | null
  onerror: ((event: unknown) => void) | null
}

export type BrowserViewWebSocketCtor = new (url: string) => BrowserViewWebSocketLike

export interface BrowserViewSocketOptions {
  readonly WebSocketImpl?: BrowserViewWebSocketCtor
  readonly location?: { readonly protocol: string; readonly host: string }
  readonly sessionId?: string
  /** Timer seam keeps backoff deterministic in tests. */
  readonly setTimer?: (handler: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

export interface BrowserViewSocket {
  send(command: BrowserViewCommand): void
  close(): void
  status(): BrowserViewSocketStatus
}

const PENDING_COMMAND_LIMIT = 16

/** Host authority stripped of credentials and path. */
function hostAuthorityOf(base: string | undefined): { protocol: string; authority: string } | undefined {
  if (base === undefined || base === '') return undefined
  let url: URL
  try {
    url = new URL(base)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.username !== '' || url.password !== '' || url.host === '') return undefined
  return { protocol: url.protocol, authority: url.host }
}

/**
 * A dsh-app page cannot upgrade its own scheme, so use the Host authority
 * published by the application shell while preserving the Host fence.
 */
export function browserViewSocketUrl(
  location: { readonly protocol: string; readonly host: string },
  streamBaseUrl?: string,
): string | null {
  const pageProtocol = location.protocol === 'https:'
    ? 'wss:'
    : location.protocol === 'http:'
      ? 'ws:'
      : null
  if (pageProtocol !== null) return `${pageProtocol}//${location.host}${BROWSER_VIEW_SOCKET_PATH}`
  const base = hostAuthorityOf(streamBaseUrl)
  if (base === undefined) return null
  const protocol = base.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${base.authority}${BROWSER_VIEW_SOCKET_PATH}`
}

export function reconnectDelay(attempt: number): number {
  const exponential = RECONNECT_BASE_MS * 2 ** Math.max(0, Math.floor(attempt))
  return Math.min(exponential, RECONNECT_MAX_MS)
}

function readTab(value: unknown): BrowserTabView | null {
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as Record<string, unknown>
  if (typeof candidate.id !== 'string') return null
  if (typeof candidate.url !== 'string') return null
  if (typeof candidate.title !== 'string') return null
  if (typeof candidate.loading !== 'boolean') return null
  return {
    id: candidate.id,
    url: candidate.url,
    title: candidate.title,
    loading: candidate.loading,
    ...(typeof candidate.sessionId === 'string' ? { sessionId: candidate.sessionId } : {}),
    ...(candidate.origin === 'created' || candidate.origin === 'adopted' ? { origin: candidate.origin } : {}),
  }
}

function readPanelState(value: unknown): BrowserPanelState | null {
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as Record<string, unknown>
  if (!Array.isArray(candidate.tabs)) return null
  if (typeof candidate.running !== 'boolean') return null
  if (candidate.activeTabId !== null && typeof candidate.activeTabId !== 'string') return null
  const tabs: BrowserTabView[] = []
  for (const entry of candidate.tabs) {
    const tab = readTab(entry)
    if (tab === null) return null
    tabs.push(tab)
  }
  return {
    tabs,
    activeTabId: candidate.activeTabId as string | null,
    running: candidate.running,
    ...(candidate.mode === 'isolated' || candidate.mode === 'cdp' ? { mode: candidate.mode } : {}),
    ...(typeof candidate.cdpEndpoint === 'string' ? { cdpEndpoint: candidate.cdpEndpoint } : {}),
    ...(typeof candidate.message === 'string' ? { message: candidate.message } : {}),
  }
}

const ACTION_GESTURES: ReadonlySet<BrowserActionFeedback['gesture']> = new Set(['click', 'hover', 'type', 'scroll', 'press'])

function readActionPoint(value: unknown): BrowserActionPoint | null {
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as Record<string, unknown>
  if (typeof candidate.x !== 'number' || !Number.isFinite(candidate.x)) return null
  if (typeof candidate.y !== 'number' || !Number.isFinite(candidate.y)) return null
  return { x: candidate.x, y: candidate.y }
}

function readActionBox(value: unknown): BrowserActionBox | null {
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as Record<string, unknown>
  if (typeof candidate.width !== 'number' || !Number.isFinite(candidate.width) || candidate.width < 0) return null
  if (typeof candidate.height !== 'number' || !Number.isFinite(candidate.height) || candidate.height < 0) return null
  const point = readActionPoint(candidate)
  if (point === null) return null
  return { ...point, width: candidate.width, height: candidate.height }
}

function readActionFeedback(value: unknown): BrowserActionFeedback | null {
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as Record<string, unknown>
  if (typeof candidate.tabId !== 'string') return null
  if (typeof candidate.gesture !== 'string' || !ACTION_GESTURES.has(candidate.gesture as BrowserActionFeedback['gesture'])) return null
  if (candidate.url !== undefined && typeof candidate.url !== 'string') return null
  let pointer: BrowserActionPoint | undefined
  if (candidate.pointer !== undefined) {
    const parsed = readActionPoint(candidate.pointer)
    if (parsed === null) return null
    pointer = parsed
  }
  let target: BrowserActionBox | undefined
  if (candidate.target !== undefined) {
    const parsed = readActionBox(candidate.target)
    if (parsed === null) return null
    target = parsed
  }
  return {
    tabId: candidate.tabId,
    gesture: candidate.gesture as BrowserActionFeedback['gesture'],
    ...(typeof candidate.url === 'string' ? { url: candidate.url } : {}),
    ...(pointer === undefined ? {} : { pointer }),
    ...(target === undefined ? {} : { target }),
  }
}

/**
 * Drop unknown kinds and wrong field types instead of partially applying a
 * payload the panel cannot render.
 */
export function parseBrowserViewEvent(value: unknown): BrowserViewEvent | null {
  let payload = value
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      return null
    }
  }
  if (typeof payload !== 'object' || payload === null) return null
  const candidate = payload as Record<string, unknown>
  if (candidate.v !== BROWSER_VIEW_API_VERSION) return null
  switch (candidate.kind) {
    case 'hello':
    case 'state': {
      const state = readPanelState(candidate.state)
      if (state === null) return null
      return { v: BROWSER_VIEW_API_VERSION, kind: candidate.kind, state }
    }
    case 'frame': {
      if (typeof candidate.tabId !== 'string') return null
      if (typeof candidate.seq !== 'number') return null
      if (typeof candidate.width !== 'number') return null
      if (typeof candidate.height !== 'number') return null
      if (typeof candidate.data !== 'string') return null
      return {
        v: BROWSER_VIEW_API_VERSION,
        kind: 'frame',
        tabId: candidate.tabId,
        seq: candidate.seq,
        width: candidate.width,
        height: candidate.height,
        data: candidate.data,
      }
    }
    case 'action': {
      const trace = candidate.trace
      if (typeof trace !== 'object' || trace === null) return null
      const row = trace as Record<string, unknown>
      if (typeof row.tool !== 'string' || typeof row.summary !== 'string' || typeof row.at !== 'number') return null
      let feedback: BrowserActionFeedback | undefined
      if (row.feedback !== undefined) {
        // Presentation geometry is optional and must never hide a valid text trace.
        feedback = readActionFeedback(row.feedback) ?? undefined
      }
      return {
        v: BROWSER_VIEW_API_VERSION,
        kind: 'action',
        trace: { tool: row.tool, summary: row.summary, at: row.at, ...(feedback === undefined ? {} : { feedback }) },
      }
    }
    case 'error': {
      if (typeof candidate.code !== 'string' || typeof candidate.message !== 'string') return null
      return { v: BROWSER_VIEW_API_VERSION, kind: 'error', code: candidate.code, message: candidate.message }
    }
    default:
      return null
  }
}

/**
 * Reset per-tab frame counters on open because the Host restarts seq for each
 * connection; retaining the old high-water mark would drop the new stream.
 */
export function connectBrowserViewSocket(
  handlers: BrowserViewSocketHandlers,
  options: BrowserViewSocketOptions = {},
): BrowserViewSocket {
  const globals = globalThis as {
    WebSocket?: BrowserViewWebSocketCtor
    location?: { protocol: string; host: string }
    __DSH_TRANSPORT__?: { streamBaseUrl?: unknown }
  }
  const WebSocketImpl = options.WebSocketImpl ?? globals.WebSocket
  const location = options.location ?? globals.location
  const setTimer = options.setTimer ?? ((handler, ms) => setTimeout(handler, ms))
  const clearTimer = options.clearTimer ?? ((handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>) })
  const publishedBase = globals.__DSH_TRANSPORT__?.streamBaseUrl
  const streamBaseUrl = typeof publishedBase === 'string' ? publishedBase : undefined
  const url = location === undefined ? null : browserViewSocketUrl(location, streamBaseUrl)

  let status: BrowserViewSocketStatus = 'connecting'
  let socket: BrowserViewWebSocketLike | null = null
  let attempt = 0
  let disposed = false
  let timer: unknown = null
  const pending: BrowserViewCommand[] = []
  const lastSeqByTab = new Map<string, number>()

  const setStatus = (next: BrowserViewSocketStatus): void => {
    if (status === next) return
    status = next
    handlers.onStatus?.(next)
  }

  const sendNow = (command: BrowserViewCommand): boolean => {
    if (socket === null) return false
    try {
      socket.send(JSON.stringify(command))
      return true
    } catch {
      return false
    }
  }

  const dispatch = (event: BrowserViewEvent): void => {
    switch (event.kind) {
      case 'hello':
      case 'state':
        handlers.onState(event.state)
        return
      case 'frame': {
        const previous = lastSeqByTab.get(event.tabId)
        if (previous !== undefined && event.seq <= previous) return
        lastSeqByTab.set(event.tabId, event.seq)
        handlers.onFrame({
          tabId: event.tabId,
          seq: event.seq,
          width: event.width,
          height: event.height,
          data: event.data,
        })
        return
      }
      case 'action':
        handlers.onAction(event.trace)
        return
      case 'error':
        handlers.onError(event.code, event.message)
        return
      default:
        return
    }
  }

  const scheduleReconnect = (): void => {
    if (disposed) return
    if (url === null || WebSocketImpl === undefined) {
      setStatus('closed')
      return
    }
    setStatus('reconnecting')
    if (timer !== null) clearTimer(timer)
    const delay = reconnectDelay(attempt)
    attempt += 1
    timer = setTimer(() => {
      timer = null
      connect()
    }, delay)
  }

  const connect = (): void => {
    if (disposed) return
    if (url === null || WebSocketImpl === undefined) {
      setStatus('closed')
      return
    }
    setStatus(attempt === 0 ? 'connecting' : 'reconnecting')
    let transport: BrowserViewWebSocketLike
    try {
      transport = new WebSocketImpl(url)
    } catch {
      socket = null
      scheduleReconnect()
      return
    }
    socket = transport
    transport.onopen = () => {
      if (disposed) return
      attempt = 0
      lastSeqByTab.clear()
      setStatus('open')
      while (pending.length > 0) {
        const command = pending.shift()
        if (command !== undefined) sendNow(command)
      }
      sendNow({ v: BROWSER_VIEW_API_VERSION, kind: 'attach', ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }) })
    }
    transport.onmessage = (event) => {
      if (disposed) return
      const parsed = parseBrowserViewEvent(event.data)
      if (parsed !== null) dispatch(parsed)
    }
    transport.onerror = () => {
      // A close event always follows a failed handshake; reconnection is armed there.
    }
    transport.onclose = () => {
      if (socket === transport) socket = null
      if (disposed) return
      scheduleReconnect()
    }
  }

  connect()

  return {
    send(command: BrowserViewCommand): void {
      if (sendNow(command)) return
      pending.push(command)
      if (pending.length > PENDING_COMMAND_LIMIT) pending.shift()
    },
    close(): void {
      if (disposed) return
      disposed = true
      if (timer !== null) {
        clearTimer(timer)
        timer = null
      }
      const transport = socket
      socket = null
      setStatus('closed')
      if (transport !== null) {
        try {
          transport.close()
        } catch {
          // A transport that already failed may throw on close; nothing left to do.
        }
      }
    },
    status(): BrowserViewSocketStatus {
      return status
    },
  }
}
