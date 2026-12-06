/**
 * This file is the single host/browser wire contract; both halves compile it,
 * so protocol changes must be made here rather than duplicated per side.
 */

/** Wire version; a mismatch closes the socket instead of guessing. */
export const BROWSER_VIEW_API_VERSION = 1

export const BROWSER_VIEW_SOCKET_PATH = '/api/dsh-browser-view/socket'

export const DEFAULT_JPEG_QUALITY = 70

export const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const

export const IDLE_TAB_TTL_MS = 10 * 60_000

export const SNAPSHOT_NODE_LIMIT = 4000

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

export interface BrowserActionTrace {
  tool: string
  summary: string
  at: number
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
}

export interface BrowserNetworkEntry {
  url: string
  method: string
  /** Response status, or 0 while pending or after a transport failure. */
  status: number
  mimeType?: string
  failure?: string
  at: number
}

export interface BrowserSnapshotNode {
  /** Depth-first snapshot ref accepted by browser_click. */
  ref: number
  tag: string
  id?: string
  classes?: string[]
  role?: string
  name?: string
  text?: string
  box?: { x: number; y: number; width: number; height: number }
  depth: number
}

export interface BrowserSnapshot {
  tabId: string
  url: string
  title: string
  nodes: BrowserSnapshotNode[]
  truncated: boolean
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
