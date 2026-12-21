/**
 * Own panel state outside the page because the layout unmounts inactive
 * panels. Terminal tabs are records over Host sessions; a still-connecting
 * socket is adopted until its id arrives so no Host PTY loses its owner.
 */

import type { TerminalConnection } from '../api.ts'
import type { TunnelInfo } from '../../protocol.ts'


export type SshTab = 'hosts' | 'projects' | 'keys' | 'terminal' | 'transfer' | 'tunnels' | 'cluster'


export const SSH_PANEL_ID = 'ssh'


export type TerminalTabStatus =

  | 'connecting'
  /** The host reported a session id; the shell is live. */
  | 'connected'
  /** The remote shell ended. The tab keeps its screen; the session id is cleared. */
  | 'exited'
  /** The connection failed. The tab keeps the reason; the session id is cleared. */
  | 'error'


export interface TerminalAuthPrompt {
  name: string
  instructions: string
  prompts: Array<{ prompt: string; echo: boolean }>
}

/** A terminal tab record is independent of the socket currently serving it. */
export interface TerminalTabRecord {
  /** Stable local id; never the Host session id. */
  id: string
  /** Several tabs may intentionally share one alias. */
  alias: string
  status: TerminalTabStatus
  /** Present only while the Host shell is live. */
  sessionId?: string

  detail?: string
  /** A close that never reached the Host; the tab is retained. */
  closeError?: string
  /** Challenge captured for this tab regardless of which tab was visible. */
  authPrompt?: TerminalAuthPrompt
  /** Per-tab draft so one challenge can never submit another tab's input. */
  authAnswers?: string[]
}


export type TerminalTabPatch = Omit<TerminalTabRecord, 'id' | 'alias'>

/** Action to apply once an adopted connection reports its session id. */
export type TerminalLinkIntent = 'detach' | 'close'


export interface PanelControllerSnapshot {

  panelOpen: boolean

  activeTab: SshTab

  terminalTabs: readonly TerminalTabRecord[]

  activeTerminalTabId: string | undefined
  /** Host used by the next terminal tab. */
  draftAlias: string
}

/** Layout-owned panel selection; absence keeps the controller state-only. */
export interface PanelNavigationFace {
  /** Select this panel, or null to return the column to the conversation. */
  select(panelId: string | null): void
}


export interface PanelControllerDeps {
  /** Absent in shell-less compositions, which keep pure state transitions. */
  panel?: PanelNavigationFace
}

/** Match the Host scrollback cap for one retained tab screen. */
const MAX_RETAINED_BYTES = 256 * 1024

/** Count UTF-8 bytes in the browser without Buffer; surrogate pairs count as four bytes. */
function utf8Bytes(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4
        i += 1
        continue
      }
    }
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3
  }
  return bytes
}

/** Trim the leading UTF-16 code units needed to fit maxBytes without splitting a surrogate pair. */
function trimTrailingUtf8(text: string, maxBytes: number): { text: string; bytes: number } {
  let bytes = 0
  let start = text.length
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const code = text.charCodeAt(i)
    let charBytes: number
    let stepStart = i
    if (code >= 0xdc00 && code <= 0xdfff && i > 0) {
      const high = text.charCodeAt(i - 1)
      if (high >= 0xd800 && high <= 0xdbff) {
        charBytes = 4
        stepStart = i - 1
      } else {
        charBytes = 3
      }
    } else {
      charBytes = code < 0x80 ? 1 : code < 0x800 ? 2 : 3
    }
    if (bytes + charBytes > maxBytes) break
    bytes += charBytes
    start = stepStart
    i = stepStart
  }
  return { text: start === 0 ? text : text.slice(start), bytes }
}

interface RetainedScreen {
  chunks: string[]
  chunkBytes: number[]
  head: number
  bytes: number
}


export class PanelController {
  private panelOpen = false
  private activeTab: SshTab = 'hosts'
  private terminalTabs: readonly TerminalTabRecord[] = []
  private activeTerminalTabId: string | undefined
  private draftAlias = ''
  private activeTunnels: readonly TunnelInfo[] = []
  private nextTerminalTabSeq = 0
  private listeners = new Set<() => void>()
  /** Keep output outside the snapshot so chunks do not re-render the panel. */
  private readonly retainedScreens = new Map<string, RetainedScreen>()
  /** Sockets awaiting a session id; retaining them prevents ownerless Host PTYs. */
  private readonly adoptedLinks = new Map<string, { connection: TerminalConnection; intent: TerminalLinkIntent }>()
  private readonly terminalCloseAttempts = new Map<string, { token: number; sessionId: string; promise: Promise<void> }>()
  private terminalCloseAttemptSeq = 0
  /** Cached so getSnapshot stays referentially stable between changes. */
  private snapshot: PanelControllerSnapshot = {
    panelOpen: false,
    activeTab: 'hosts',
    terminalTabs: [],
    activeTerminalTabId: undefined,
    draftAlias: '',
  }

  constructor(private readonly deps: PanelControllerDeps = {}) {}

  getSnapshot(): PanelControllerSnapshot {
    return this.snapshot
  }

  /** Latest tunnel list mirrored outside the render snapshot. */
  getActiveTunnels(): readonly TunnelInfo[] {
    return this.activeTunnels
  }


  setActiveTunnels(tunnels: readonly TunnelInfo[]): void {
    if (
      this.activeTunnels.length === tunnels.length
      && this.activeTunnels.every((item, index) =>
        item.id === tunnels[index]?.id && item.state === tunnels[index]?.state,
      )
    ) {
      return
    }
    this.activeTunnels = [...tunnels]
    for (const fn of [...this.listeners]) fn()
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  /** Flip state before requesting selection so subscribers never observe an open panel still showing the conversation. */
  open(): void {
    if (this.panelOpen) return
    this.panelOpen = true
    this.commit()
    this.selectPanel(SSH_PANEL_ID)
  }


  close(): void {
    if (!this.panelOpen) return
    this.panelOpen = false
    this.commit()
    this.selectPanel(null)
  }

  toggle(): void {
    if (this.panelOpen) this.close()
    else this.open()
  }

  /** Reflect a panel selection made outside this controller. */
  syncPanelSelection(panelId: string | null): void {
    const open = panelId === SSH_PANEL_ID
    if (open === this.panelOpen) return
    this.panelOpen = open
    this.commit()
  }


  setActiveTab(tab: SshTab): void {
    if (this.activeTab === tab) return
    this.activeTab = tab
    this.commit()
  }

  /** Create the terminal tab before its view so a panel switch can adopt the connecting socket. */
  requestConnect(alias: string): void {
    this.activeTab = 'terminal'
    this.openTerminalTab(alias)
  }

  /** Each tab owns a separate Host PTY even when aliases match. */
  openTerminalTab(alias: string): string {
    this.nextTerminalTabSeq += 1
    const id = 'tab-' + String(this.nextTerminalTabSeq)
    this.terminalTabs = [...this.terminalTabs, { id, alias, status: 'connecting' }]
    this.activeTerminalTabId = id
    this.draftAlias = alias
    this.retainedScreens.delete(id)
    this.commit()
    return id
  }

  /** Show the tab and align the toolbar with its host. */
  setActiveTerminalTab(id: string): void {
    if (this.activeTerminalTabId === id) return
    const tab = this.terminalTab(id)
    if (tab === undefined) return
    this.activeTerminalTabId = id
    this.draftAlias = tab.alias
    this.commit()
  }

  /** Remove the tab and its screen, then select the next neighbor or none. */
  closeTerminalTab(id: string): void {
    const index = this.terminalTabs.findIndex(tab => tab.id === id)
    this.retainedScreens.delete(id)
    // Retarget the live adoption entry to close; forgetting it would leave the old detach handler in charge.
    const adopted = this.adoptedLinks.get(id)
    if (adopted !== undefined) adopted.intent = 'close'
    if (index < 0) return
    const wasActive = this.activeTerminalTabId === id
    this.terminalTabs = this.terminalTabs.filter(tab => tab.id !== id)
    if (wasActive) {
      const neighbour = this.terminalTabs[index] ?? this.terminalTabs[index - 1]
      this.activeTerminalTabId = neighbour?.id
      if (neighbour !== undefined) this.draftAlias = neighbour.alias
    }
    this.commit()
  }


  isClosingTerminalTab(id: string): boolean {
    return this.terminalCloseAttempts.has(id)
  }

  /**
   * End a connected Host session through a proven close probe. Concurrent callers for the same
   * tab join the in-flight attempt; only the current attempt for the unchanged sessionId may settle.
   */
  requestTerminalClose(id: string, closeHostSession: (sessionId: string) => Promise<boolean>): Promise<void> {
    const existing = this.terminalCloseAttempts.get(id)
    if (existing !== undefined) return existing.promise
    const tab = this.terminalTab(id)
    if (tab === undefined) return Promise.resolve()
    if (tab.status !== 'connected' || tab.sessionId === undefined) {
      this.closeTerminalTab(id)
      return Promise.resolve()
    }
    const sessionId = tab.sessionId
    const token = this.terminalCloseAttemptSeq + 1
    this.terminalCloseAttemptSeq = token
    let hostClose: Promise<boolean>
    try { hostClose = Promise.resolve(closeHostSession(sessionId)) } catch { hostClose = Promise.resolve(false) }
    const promise = hostClose.then(
      (gone) => { this.settleTerminalClose(id, token, sessionId, gone === true) },
      () => { this.settleTerminalClose(id, token, sessionId, false) },
    ).finally(() => {
      if (this.terminalCloseAttempts.get(id)?.token === token) this.terminalCloseAttempts.delete(id)
    })
    this.terminalCloseAttempts.set(id, { token, sessionId, promise })
    return promise
  }

  private settleTerminalClose(id: string, token: number, sessionId: string, gone: boolean): void {
    if (this.terminalCloseAttempts.get(id)?.token !== token) return
    if (gone) {
      this.closeTerminalTab(id)
      return
    }
    const tab = this.terminalTab(id)
    if (tab === undefined || tab.status !== 'connected' || tab.sessionId !== sessionId) return
    this.markTerminalCloseFailed(id, 'undelivered')
  }

  terminalTab(id: string): TerminalTabRecord | undefined {
    return this.terminalTabs.find(tab => tab.id === id)
  }

  /** Apply a partial update unless the tab was already closed. */
  patchTerminalTab(id: string, patch: Partial<TerminalTabPatch>): void {
    let found = false
    const next = this.terminalTabs.map(tab => {
      if (tab.id !== id) return tab
      found = true
      return { ...tab, ...patch }
    })
    if (!found) return
    this.terminalTabs = next
    this.commit()
  }

  /** Record the Host session and clear the challenge it carried. */
  readyTerminalTab(id: string, sessionId: string): void {
    this.patchTerminalTab(id, {
      status: 'connected',
      sessionId,
      detail: undefined,
      closeError: undefined,
      authPrompt: undefined,
      authAnswers: undefined,
    })
  }

  /** Keep the exited tab and screen, but drop the dead session id. */
  exitTerminalTab(id: string, detail?: string): void {
    // Clear a close failure once its session no longer exists.
    this.patchTerminalTab(id, {
      status: 'exited',
      sessionId: undefined,
      detail,
      authPrompt: undefined,
      authAnswers: undefined,
      closeError: undefined,
    })
  }

  /** Keep a failed tab with its reason so the user can close it explicitly. */
  failTerminalTab(id: string, detail: string): void {
    this.patchTerminalTab(id, {
      status: 'error',
      sessionId: undefined,
      detail,
      authPrompt: undefined,
      authAnswers: undefined,
      closeError: undefined,
    })
  }

  /** Keep the live session id and tab when a background close was not delivered. */
  markTerminalCloseFailed(id: string, reason: string): void {
    this.patchTerminalTab(id, { closeError: reason })
  }

  /** Store this tab's challenge with blank answers of the matching length. */
  setTerminalAuthPrompt(id: string, prompt: TerminalAuthPrompt): void {
    this.patchTerminalTab(id, { authPrompt: prompt, authAnswers: prompt.prompts.map(() => '') })
  }







  setTerminalAuthAnswer(id: string, index: number, value: string): void {
    const tab = this.terminalTab(id)
    if (tab === undefined || tab.authPrompt === undefined) return
    const answers = [...(tab.authAnswers ?? tab.authPrompt.prompts.map(() => ''))]
    answers[index] = value
    this.patchTerminalTab(id, { authAnswers: answers })
  }


  clearTerminalAuthPrompt(id: string): void {
    if (this.terminalTab(id)?.authPrompt === undefined) return
    this.patchTerminalTab(id, { authPrompt: undefined, authAnswers: undefined })
  }


  setDraftAlias(alias: string): void {
    if (this.draftAlias === alias) return
    this.draftAlias = alias
    this.commit()
  }


  appendTerminalOutput(id: string, chunk: string): void {
    if (chunk === '') return
    const size = utf8Bytes(chunk)
    if (size > MAX_RETAINED_BYTES) {
      const trimmed = trimTrailingUtf8(chunk, MAX_RETAINED_BYTES)
      this.retainedScreens.set(id, {
        chunks: trimmed.text === '' ? [] : [trimmed.text],
        chunkBytes: trimmed.text === '' ? [] : [trimmed.bytes],
        head: 0,
        bytes: trimmed.bytes,
      })
      return
    }
    let screen = this.retainedScreens.get(id)
    if (screen === undefined) {
      this.retainedScreens.set(id, { chunks: [chunk], chunkBytes: [size], head: 0, bytes: size })
      return
    }
    screen.chunks.push(chunk)
    screen.chunkBytes.push(size)
    screen.bytes += size
    while (screen.bytes > MAX_RETAINED_BYTES && screen.chunks.length - screen.head > 1) {
      screen.bytes -= screen.chunkBytes[screen.head]!
      screen.head += 1
    }
    if (screen.head >= 256 && screen.head * 2 >= screen.chunks.length) {
      screen.chunks = screen.chunks.slice(screen.head)
      screen.chunkBytes = screen.chunkBytes.slice(screen.head)
      screen.head = 0
    }
  }


  readTerminalOutput(id: string): string {
    const screen = this.retainedScreens.get(id)
    if (screen === undefined) return ''
    return screen.head === 0 ? screen.chunks.join('') : screen.chunks.slice(screen.head).join('')
  }

  /** Forget retained output because a fresh Host replay replaces it. */
  clearTerminalOutput(id: string): void {
    this.retainedScreens.delete(id)
  }

  /**
   * Keep a still-connecting socket after its view leaves. Apply the intent once
   * the session id arrives: detach preserves the shell, close ends a tab the
   * user removed.
   */
  adoptTerminalLink(tabId: string, connection: TerminalConnection, intent: TerminalLinkIntent): void {
    const entry = { connection, intent }
    this.adoptedLinks.set(tabId, entry)
    // Retain output received without a view, but never recreate a tab that was closed during adoption.
    connection.onOutput = (data) => {
      if (this.terminalTab(tabId) === undefined) return
      this.appendTerminalOutput(tabId, data)
    }
    connection.onAuthPrompt = (name, instructions, prompts) => {
      if (this.terminalTab(tabId) === undefined) return
      this.setTerminalAuthPrompt(tabId, { name, instructions, prompts })
    }
    connection.onReady = (sessionId) => {
      // Read the current intent because closing the tab may have retargeted the entry from detach to close.
      const decided = this.adoptedLinks.get(tabId)?.intent ?? entry.intent
      this.adoptedLinks.delete(tabId)
      this.readyTerminalTab(tabId, sessionId)
      if (decided === 'close') connection.close()
      else connection.detach()
    }
    connection.onExit = (_code, error) => {
      this.adoptedLinks.delete(tabId)
      this.failTerminalTab(tabId, error ?? 'connection closed')
    }
  }

  /** Reclaim an adopted socket so showing its tab cannot open a second PTY. */
  reclaimTerminalLink(tabId: string): TerminalConnection | undefined {
    const adopted = this.adoptedLinks.get(tabId)
    if (adopted === undefined) return undefined
    // Let an in-flight close finish instead of reclaiming its socket.
    if (adopted.intent === 'close') return undefined
    this.adoptedLinks.delete(tabId)
    adopted.connection.onReady = undefined
    adopted.connection.onExit = undefined
    adopted.connection.onAuthPrompt = undefined
    // Keep onOutput until the view rebinds so no chunk is lost between reclaim and bind.
    return adopted.connection
  }

  private commit(): void {
    this.snapshot = {
      panelOpen: this.panelOpen,
      activeTab: this.activeTab,
      terminalTabs: this.terminalTabs,
      activeTerminalTabId: this.activeTerminalTabId,
      draftAlias: this.draftAlias,
    }
    for (const fn of [...this.listeners]) fn()
  }


  private selectPanel(panelId: string | null): void {
    try {
      this.deps.panel?.select(panelId)
    } catch {
      // The layout service throws by contract before its root entry mounts;
      // the state flip above already stands and the next selection retries.
    }
  }
}
