/**
 * Keep one xterm over Host-owned PTY sessions. A hidden tab detaches, a shown
 * tab reattaches by session id, and a still-connecting socket is adopted so
 * no Host PTY is left without an owner.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Terminal, type IDisposable } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import type { SshApi, TerminalConnection } from '../api.ts'
import type { SshHostSummary } from '../../protocol.ts'
import type { PanelController, TerminalTabRecord } from './controller.ts'
import { XTERM_CSS } from './xterm.css.ts'
import { errorMessage, resolveTerminalFontFamily, tt, type TerminalFontSource } from './helpers.ts'
import css from './panel.module.css'


export interface TerminalTabProps {
  api: SshApi

  controller: PanelController

  presetAlias?: string
  /** Absent in tests and legacy mounts, leaving the CSS font chain in effect. */
  terminalFont?: TerminalFontSource
}


interface BoundLink {
  tabId: string
  connection: TerminalConnection
}


let xtermCssInjected = false

function ensureXtermCss(): void {
  if (xtermCssInjected || typeof document === 'undefined') return
  xtermCssInjected = true
  if (document.querySelector('style[data-dsh-ssh-xterm]') !== null) return
  const style = document.createElement('style')
  style.dataset.dshSshXterm = ''
  style.textContent = XTERM_CSS
  document.head.appendChild(style)
}

/** Keep hook order stable when no font source is provided. */
const NO_FONT_SOURCE: TerminalFontSource = {
  get: () => undefined,
  subscribe: () => () => undefined,
}

/** A pending challenge takes precedence over the lifecycle label. */
function tabStateLabel(tab: TerminalTabRecord): string | undefined {
  if (tab.authPrompt !== undefined) return tt('terminal.authPending')
  if (tab.status === 'connecting') return tt('terminal.connecting')
  if (tab.status === 'exited') return tt('terminal.tabExited')
  // An undelivered close leaves a live session, so show it without treating the tab as failed.
  if (tab.closeError !== undefined) return tt('terminal.tabError')
  if (tab.status === 'error') return tt('terminal.tabError')
  return undefined
}

/** The challenge form may answer only the socket bound to the same tab. */
export function challengeBelongsToLink(linkTabId: string | undefined, formTabId: string | undefined): boolean {
  return linkTabId !== undefined && linkTabId === formTabId
}


export function TerminalTab({ api, controller, presetAlias, terminalFont }: TerminalTabProps) {
  const { terminalTabs, activeTerminalTabId, draftAlias } = useSyncExternalStore(
    useCallback(listener => controller.subscribe(listener), [controller]),
    useCallback(() => controller.getSnapshot(), [controller]),
  )
  const [hosts, setHosts] = useState<SshHostSummary[]>([])
  const [listError, setListError] = useState<string | undefined>(undefined)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const linkRef = useRef<BoundLink | null>(null)
  const dataSubRef = useRef<IDisposable | null>(null)
  /** Tab whose screen the single terminal currently holds. */
  const renderedRef = useRef<string | undefined>(undefined)
  /** Last geometry sent on the active socket, used to skip duplicate resizes. */
  const lastSentSizeRef = useRef<{ connection: TerminalConnection; cols: number; rows: number } | null>(null)
  /** Tabs with a background close in flight; prevents duplicate close sockets. */
  const closingRef = useRef<Set<string>>(new Set())
  const fontSource = terminalFont ?? NO_FONT_SOURCE
  const fontOverride = useSyncExternalStore(fontSource.subscribe, fontSource.get)
  const activeTab = terminalTabs.find(tab => tab.id === activeTerminalTabId)

  useEffect(() => { ensureXtermCss() }, [])

  // Refit after a font change so xterm metrics, the viewport, and the remote PTY size stay aligned.
  useEffect(() => {
    const term = termRef.current
    if (term === null) return
    const next = resolveTerminalFontFamily(fontOverride)
    if (term.options.fontFamily === next) return
    term.options.fontFamily = next
    fitRef.current?.fit()
    const link = linkRef.current
    if (link !== null) {
      link.connection.resize(term.cols, term.rows)
      lastSentSizeRef.current = { connection: link.connection, cols: term.cols, rows: term.rows }
    }
  }, [fontOverride])


  useEffect(() => {
    let disposed = false
    void (async () => {
      try {
        const list = await api.listHosts()
        if (!disposed) setHosts(list)
      } catch (cause) {
        if (!disposed) setListError(errorMessage(cause))
      }
    })()
    return () => { disposed = true }
  }, [api])


  useEffect(() => {
    if (presetAlias === undefined || presetAlias === '') return
    controller.setDraftAlias(presetAlias)
  }, [presetAlias, controller])

  // Observe the container because banners, panel resizes, and sidebar toggles change it without a window resize; keep the window listener for environments without ResizeObserver.
  useEffect(() => {
    const sync = (): void => {
      const term = termRef.current
      const fit = fitRef.current
      if (term === null || fit === null) return
      fit.fit()
      const link = linkRef.current
      if (link === null) return
      const last = lastSentSizeRef.current
      if (last === null || last.connection !== link.connection || term.cols !== last.cols || term.rows !== last.rows) {
        lastSentSizeRef.current = { connection: link.connection, cols: term.cols, rows: term.rows }
        link.connection.resize(term.cols, term.rows)
      }
    }
    window.addEventListener('resize', sync)
    const container = containerRef.current
    if (container === null || typeof ResizeObserver === 'undefined') {
      return () => { window.removeEventListener('resize', sync) }
    }
    const observer = new ResizeObserver(() => { sync() })
    observer.observe(container)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [])


  const ensureTerm = (): { term: Terminal; fit: FitAddon } | undefined => {
    const openTerm = termRef.current
    const openFit = fitRef.current
    if (openTerm !== null && openFit !== null) return { term: openTerm, fit: openFit }
    const container = containerRef.current
    if (container === null) return undefined
    const term = new Terminal({
      convertEol: false,
      cursorBlink: true,
      fontSize: 13,
      fontFamily: resolveTerminalFontFamily(fontOverride),
      theme: { background: '#0b0e14', foreground: '#d8dee9', cursor: '#a3b8d0' },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(container)
    fit.fit()
    termRef.current = term
    fitRef.current = fit
    // Keep one input subscription and route through the current link so rebinding cannot stack xterm listeners.
    dataSubRef.current = term.onData(data => { linkRef.current?.connection.send(data) })
    return { term, fit }
  }


  const disposeTerm = (): void => {
    dataSubRef.current?.dispose()
    dataSubRef.current = null
    termRef.current?.dispose()
    termRef.current = null
    fitRef.current = null
    renderedRef.current = undefined
  }

  /** Detach the bound socket, or adopt it until the Host reports a session id. */
  const releaseLink = (): void => {
    const link = linkRef.current
    linkRef.current = null
    if (link === null) return
    const connection = link.connection
    connection.onReady = undefined
    connection.onOutput = undefined
    connection.onExit = undefined
    connection.onAuthPrompt = undefined
    const tab = controller.terminalTab(link.tabId)
    if (tab === undefined) {
      // A closed tab cannot reattach, so end its still-connecting session instead of leaving an ownerless PTY.
      controller.adoptTerminalLink(link.tabId, connection, 'close')
      return
    }
    if (tab.status === 'connecting') {
      // Without a session id the socket cannot detach; the controller applies the intent once ready.
      controller.adoptTerminalLink(link.tabId, connection, 'detach')
      return
    }
    connection.detach()
  }

  /** Clear on every rebind except the terminal's first or post-dispose bind. */
  const needsScreenClear = (tabId: string): boolean => {
    const rendered = renderedRef.current
    return rendered !== undefined && rendered !== tabId
  }

  /** Draw output the Host cannot replay and mark the terminal as this tab's screen. */
  const drawRetained = (term: Terminal, tabId: string, retained: string): void => {
    if (needsScreenClear(tabId)) term.reset()
    if (retained !== '') term.write(retained)
    renderedRef.current = tabId
  }


  const bindConnection = (tab: TerminalTabRecord, connection: TerminalConnection): void => {
    const view = ensureTerm()
    if (view === undefined) return
    linkRef.current = { tabId: tab.id, connection }
    renderedRef.current = tab.id
    view.term.options.disableStdin = false
    connection.onReady = (sessionId) => {
      controller.clearTerminalAuthPrompt(tab.id)
      controller.readyTerminalTab(tab.id, sessionId)
    }
    connection.onOutput = (data) => {
      view.term.write(data)
      controller.appendTerminalOutput(tab.id, data)
    }
    connection.onAuthPrompt = (name, instructions, prompts) => {
      // Keep each challenge and draft on its tab so background prompts never touch the visible form.
      controller.setTerminalAuthPrompt(tab.id, { name, instructions, prompts })
    }
    connection.onExit = (_code, error) => {
      const bound = linkRef.current
      const wasBound = bound !== null && bound.connection === connection
      if (wasBound) linkRef.current = null
      connection.onReady = undefined
      connection.onOutput = undefined
      connection.onAuthPrompt = undefined
      connection.onExit = undefined
      view.term.options.disableStdin = true
      if (!wasBound) return
      // Preserve the tab and its screen; drop only the dead session id.
      controller.exitTerminalTab(tab.id, error)
    }
  }

  /** Bind the current tab without opening a second PTY. */
  const bindTab = (tab: TerminalTabRecord): void => {
    const view = ensureTerm()
    if (view === undefined) return
    if (tab.status === 'connecting' || (tab.status === 'connected' && tab.sessionId !== undefined)) {
      const adopted = controller.reclaimTerminalLink(tab.id)
      if (adopted !== undefined) {
        // Draw output captured while the tab was hidden before live frames resume.
        drawRetained(view.term, tab.id, controller.readTerminalOutput(tab.id))
        bindConnection(tab, adopted)
        return
      }
    }
    if (tab.status === 'connecting') {
      // Start a newly connecting tab blank so the previous tab's output cannot linger.
      drawRetained(view.term, tab.id, '')
      controller.clearTerminalOutput(tab.id)
      bindConnection(tab, api.openTerminal(tab.alias, view.term.cols, view.term.rows))
      return
    }
    if (tab.status === 'connected' && tab.sessionId !== undefined) {
      const sessionId = tab.sessionId
      // Clear retained output before attach because the Host replays its full scrollback.
      controller.clearTerminalOutput(tab.id)
      if (needsScreenClear(tab.id)) {
        view.term.reset()
        renderedRef.current = tab.id
      }
      bindConnection(tab, api.attachTerminal(sessionId, view.term.cols, view.term.rows))
      return
    }
    // An exited or failed tab keeps its last screen instead of an empty placeholder.
    view.term.options.disableStdin = true
    if (renderedRef.current === tab.id) return
    drawRetained(view.term, tab.id, controller.readTerminalOutput(tab.id))
  }


  useEffect(() => {
    const bound = linkRef.current
    if (bound !== null && bound.tabId === activeTerminalTabId) return
    releaseLink()
    if (activeTerminalTabId === undefined) {
      disposeTerm()
      return
    }
    const tab = controller.terminalTab(activeTerminalTabId)
    if (tab === undefined) return
    bindTab(tab)
    // Only the tab identity and its lifecycle decide a rebind: output and auth
    // frames update the controller without touching the terminal geometry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTerminalTabId, activeTab?.status, activeTab?.sessionId])

  // On unmount, reattachable sessions detach while still-connecting sockets are adopted until ready.
  useEffect(() => () => {
    releaseLink()
    disposeTerm()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])


  const connect = (): void => {
    const target = draftAlias
    if (target === '') return
    controller.openTerminalTab(target)
  }

  /**
   * End the shown tab over its socket and a background tab through one temporary
   * attach. Keep the tab when close delivery cannot be proven.
   */
  const closeTab = (tabId: string): void => {
    const tab = controller.terminalTab(tabId)
    if (tab === undefined) return
    const bound = linkRef.current
    if (bound !== null && bound.tabId === tabId) {
      linkRef.current = null
      const connection = bound.connection
      connection.onReady = undefined
      connection.onOutput = undefined
      connection.onExit = undefined
      connection.onAuthPrompt = undefined
      if (tab.status === 'connecting') controller.adoptTerminalLink(tabId, connection, 'close')
      else connection.close()
      controller.closeTerminalTab(tabId)
      return
    }
    if (tab.status === 'connected' && tab.sessionId !== undefined) {
      // Allow one close attempt so a second click cannot open a competing socket for the same session.
      if (closingRef.current.has(tabId)) return
      closingRef.current.add(tabId)
      const sessionId = tab.sessionId
      void (async () => {
        try {
          const gone = await api.closeTerminalSession(sessionId)
          if (gone) {
            controller.closeTerminalTab(tabId)
            return
          }
          // An undelivered close may leave the session alive, so keep the tab and session id for retry.
          controller.markTerminalCloseFailed(tabId, 'undelivered')
        } finally {
          closingRef.current.delete(tabId)
        }
      })()
      return
    }
    controller.closeTerminalTab(tabId)
  }

  const submitAuth = (e?: React.FormEvent): void => {
    e?.preventDefault()
    const link = linkRef.current
    const tab = activeTab
    if (link === null || tab === undefined || tab.authPrompt === undefined) return
    // Reject a submit during the switch-to-rebind window so answers cannot reach the previous tab's socket.
    if (!challengeBelongsToLink(link.tabId, tab.id)) return


    link.connection.sendAuthResponse(tab.authAnswers ?? [])
    controller.clearTerminalAuthPrompt(tab.id)
  }

  const stateLabel = activeTab === undefined ? undefined : tabStateLabel(activeTab)

  return (
    <div className={css.termBody}>
      {terminalTabs.length > 0 && (
        <div className={css.termTabs} role="tablist" aria-label={tt('terminal.tabs')} data-dsh-part="tab-bar">
          {terminalTabs.map(tab => {
            const label = tabStateLabel(tab)
            return (
              <div key={tab.id} className={css.termTab} data-active={tab.id === activeTab?.id ? '' : undefined}>
                <button
                  type="button"
                  role="tab"
                  className={css.termTabLabel}
                  aria-selected={tab.id === activeTab?.id}
                  data-dsh-part="tab"
                  title={tab.alias}
                  onClick={() => { controller.setActiveTerminalTab(tab.id) }}
                >
                  <span className={css.termTabAlias}>{tab.alias}</span>
                  {label !== undefined && <span className={css.termTabState} data-state={tab.status}>{label}</span>}
                </button>
                <button
                  type="button"
                  className={css.termTabClose}
                  aria-label={tt('terminal.closeTab')}
                  title={tt('terminal.closeTab')}
                  onClick={() => { closeTab(tab.id) }}
                >
                  <span aria-hidden="true">{'\u00d7'}</span>
                </button>
              </div>
            )
          })}
          <button
            type="button"
            className={css.termTabNew}
            aria-label={tt('terminal.newTab')}
            title={tt('terminal.newTab')}
            disabled={draftAlias === ''}
            onClick={connect}
          >
            <span aria-hidden="true">+</span>
          </button>
        </div>
      )}
      <div className={css.controls}>
        <select className={css.input} value={draftAlias} onChange={event => { controller.setDraftAlias(event.target.value) }}>
          <option value="">{tt('terminal.selectHost')}</option>
          {hosts.map(host => <option key={host.alias} value={host.alias}>{host.alias} ({host.host})</option>)}
        </select>
        <button type="button" className={css.primaryButton} disabled={draftAlias === ''} onClick={connect}>{tt('terminal.connect')}</button>
        <button type="button" className={css.ghostButton} disabled={activeTab === undefined} onClick={() => { if (activeTab !== undefined) closeTab(activeTab.id) }}>{tt('terminal.disconnect')}</button>
      </div>
      {activeTab?.status === 'connecting' && <div className={css.banner} data-kind="info">{tt('terminal.connecting')}</div>}
      {activeTab?.status === 'connected' && stateLabel === undefined && <div className={css.banner} data-kind="ok">{tt('terminal.ready', { alias: activeTab.alias })}</div>}
      {activeTab?.status === 'exited' && (
        <div className={css.banner} data-kind="info">{tt('terminal.exited', { alias: activeTab.alias })}{activeTab.detail !== undefined ? ' (' + activeTab.detail + ')' : ''}</div>
      )}
      {activeTab?.status === 'error' && <div className={css.banner} data-kind="error">{tt('terminal.error', { error: activeTab.detail ?? '' })}</div>}
      {activeTab?.closeError !== undefined && <div className={css.banner} data-kind="error">{tt('terminal.closeFailed')}</div>}
      {listError !== undefined && <div className={css.banner} data-kind="error">{tt('terminal.error', { error: listError })}</div>}
      <div className={css.termWrap}>
        <div ref={containerRef} className={css.termContainer} data-dsh-part="terminal" />
        {terminalTabs.length === 0 && (
          <div className={css.termPlaceholder}>{hosts.length === 0 ? tt('hosts.empty') : tt('terminal.placeholder')}</div>
        )}
        {activeTab?.authPrompt !== undefined && (
          <div className={css.modalBackdrop} style={{ position: 'absolute', zIndex: 10 }}>
            <form className={css.modalCard} style={{ maxWidth: 420 }} onSubmit={submitAuth}>
              <div className={css.modalHeader}>
                <h3 className={css.modalTitle}>{activeTab.authPrompt.name || tt('terminal.auth.title')}</h3>
              </div>
              <p className={css.hint}>{activeTab.authPrompt.instructions || tt('terminal.auth.hint')}</p>
              {activeTab.authPrompt.prompts.map((p, idx) => (
                <label key={idx} className={css.field}>
                  <span className={css.fieldLabel}>{p.prompt.trim() || tt('terminal.auth.title')}</span>
                  <input
                    autoFocus={idx === 0}
                    className={css.input}
                    type={p.echo ? 'text' : 'password'}
                    placeholder={tt('terminal.auth.placeholder')}
                    value={activeTab.authAnswers?.[idx] ?? ''}
                    onChange={event => { controller.setTerminalAuthAnswer(activeTab.id, idx, event.target.value) }}
                  />
                </label>
              ))}
              <div className={css.modalFooter}>
                <button type="button" className={css.ghostButton} onClick={() => { if (activeTab !== undefined) closeTab(activeTab.id) }}>{tt('terminal.auth.cancel')}</button>
                <button type="submit" className={css.primaryButton}>{tt('terminal.auth.submit')}</button>
              </div>
            </form>
          </div>
        )}
      </div>
    </div>
  )
}
