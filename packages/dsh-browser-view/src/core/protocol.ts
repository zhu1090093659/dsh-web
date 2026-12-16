/**
 * This file is the single host/browser wire contract; both halves compile it,
 * so protocol changes must be made here rather than duplicated per side.
 */

/** Wire version; a mismatch closes the socket instead of guessing. */
export const BROWSER_VIEW_API_VERSION = 1

export const BROWSER_VIEW_SOCKET_PATH = '/api/dsh-browser-view/socket'

export const DEFAULT_JPEG_QUALITY = 70

export const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const

export const SNAPSHOT_NODE_LIMIT = 4000

export const SNAPSHOT_FIND_LIMIT = 50

export const ACTION_WAIT_TIMEOUT_MS = 2_000

export const WAIT_DEFAULT_TIMEOUT_MS = 5_000

export const WAIT_MAX_TIMEOUT_MS = 30_000

export const EVALUATE_MAX_CHARS = 20_000

export const SNAPSHOT_NODE_REGISTRY_KEY = 'dsh.browser-view.snapshot.nodes'

export const EVENT_RING_SIZE = 500

export interface BrowserTabView {
  id: string
  url: string
  title: string
  loading: boolean
  sessionId?: string
  /** Whether DSH created the target or adopted a real-browser tab. */
  origin?: 'created' | 'adopted'
}

export interface BrowserPanelState {
  tabs: BrowserTabView[]
  activeTabId: string | null
  running: boolean
  /** Browser source; absent in older Hosts. */
  mode?: 'isolated' | 'cdp'
  cdpEndpoint?: string
  message?: string
}

export type BrowserActionGesture = 'click' | 'hover' | 'type' | 'scroll' | 'press'

export interface BrowserActionPoint {
  x: number
  y: number
}

export interface BrowserActionBox extends BrowserActionPoint {
  width: number
  height: number
}

/** Ephemeral geometry for the panel overlay; never returned to the model. */
export interface BrowserActionFeedback {
  tabId: string
  gesture: BrowserActionGesture
  /** Page URL when the action was resolved, so a navigated frame hides stale geometry. */
  url?: string
  pointer?: BrowserActionPoint
  target?: BrowserActionBox
}

export interface BrowserActionTrace {
  tool: string
  summary: string
  at: number
  feedback?: BrowserActionFeedback
}

export type BrowserViewEvent =
  | { v: 1; kind: 'hello'; state: BrowserPanelState }
  | { v: 1; kind: 'state'; state: BrowserPanelState }
  | {
      v: 1
      kind: 'frame'
      tabId: string
      /** Monotonic frame counter used to drop stale frames. */
      seq: number
      width: number
      height: number
      data: string
    }
  | { v: 1; kind: 'action'; trace: BrowserActionTrace }
  | { v: 1; kind: 'error'; code: string; message: string }

export type BrowserViewCommand =
  | { v: 1; kind: 'attach'; sessionId?: string }
  | { v: 1; kind: 'select-tab'; tabId: string }
  | { v: 1; kind: 'request-frame' }
  | { v: 1; kind: 'close-tab'; tabId: string }

export interface BrowserConsoleEntry {
  level: string
  text: string
  at: number
  /** Source location of the first stack frame, when Chrome supplied one. */
  source?: string
  /** Zero-based source coordinates: Chrome reports columns zero-based as well. */
  line?: number
  column?: number
  stack?: string
}

export interface BrowserNetworkEntry {
  url: string
  method: string
  /** Response status, or 0 while pending or after a transport failure. */
  status: number
  mimeType?: string
  failure?: string
  at: number
  /** Stable id for the lifetime of this tab; accepted by browser_network_request. */
  requestId?: string
  resourceType?: string
}

export interface BrowserNetworkDetail extends BrowserNetworkEntry {
  requestHeaders?: Record<string, string>
  postData?: string
  responseHeaders?: Record<string, string>
  responseBody?: string
  responseBodyBase64?: boolean
  durationMs?: number
  encodedDataLength?: number
}

export interface BrowserSnapshotNode {
  /** Depth-first snapshot ref accepted by browser_click. */
  ref: number
  tag: string
  id?: string
  classes?: string[]
  role?: string
  name?: string
  description?: string
  text?: string
  value?: string
  /** Compact ARIA-style states such as disabled, checked, expanded, required. */
  states?: string[]
  /** Whether the node is generally operable by a pointer or keyboard. */
  interactive?: boolean
  box?: { x: number; y: number; width: number; height: number }
  depth: number
}

export interface BrowserSnapshotDelta {
  added: BrowserSnapshotNode[]
  changed: BrowserSnapshotNode[]
  removedRefs: number[]
  unchanged: number
}

export interface BrowserSnapshot {
  tabId: string
  url: string
  title: string
  nodes: BrowserSnapshotNode[]
  truncated: boolean
  /** Monotonic observation number for this tab; pass it back as since_revision. */
  revision?: number
  delta?: BrowserSnapshotDelta
}

export interface BrowserActionObservation {
  revision: number
  url: string
  title: string
  delta?: BrowserSnapshotDelta
}

export function isBrowserViewCommand(value: unknown): value is BrowserViewCommand {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  if (candidate.v !== BROWSER_VIEW_API_VERSION) return false
  switch (candidate.kind) {
    case 'attach':
      return candidate.sessionId === undefined || typeof candidate.sessionId === 'string'
    case 'select-tab':
      return typeof candidate.tabId === 'string'
    case 'close-tab':
      return typeof candidate.tabId === 'string'
    case 'request-frame':
      return true
    default:
      return false
  }
}
