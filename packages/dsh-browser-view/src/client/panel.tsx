import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import {
  IconRefreshOutlineRegular,
  StateDot,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { BrowserActionFeedback, BrowserActionTrace, BrowserPanelState } from '../core/protocol.ts'
import { BROWSER_VIEW_API_VERSION } from '../core/protocol.ts'
import type { BrowserViewLiveTitleStore } from './live-title.ts'
import {
  safeTabOccurrence,
  supportsOccurrenceLifecycle,
  type BrowserViewCloseGuard,
  type SidebarRightLifecycleFace,
} from './close-guard.ts'
import {
  ACTION_FEEDBACK_TTL_MS,
  pointerTravelStart,
  projectActionFeedback,
  type ActionOverlayProjection,
  type NormalizedPoint,
} from './action-overlay.ts'
import { BROWSER_VIEW_PARTS, BROWSER_VIEW_PLUGIN } from './semantic.ts'
import {
  connectBrowserViewSocket,
  type BrowserViewFrame,
  type BrowserViewSocket,
  type BrowserViewSocketHandlers,
  type BrowserViewSocketStatus,
} from './socket.ts'
import css from './panel.module.css'

export type BrowserViewSocketFactory = (handlers: BrowserViewSocketHandlers) => BrowserViewSocket

export interface BrowserViewTabInfoLike {
  readonly tab: { readonly id: string }
}

export interface BrowserViewPanelFace {
  readonly sessionId?: string
  readonly liveTitle?: BrowserViewLiveTitleStore
  readonly closeGuard?: BrowserViewCloseGuard
  readonly sidebarRight?: SidebarRightLifecycleFace
}

export type BrowserViewPanelProps = PropsLocale<'browser-view'> & Partial<BrowserViewPanelFace> & {
  readonly useTabInfo?: () => BrowserViewTabInfoLike
  readonly socketFactory?: BrowserViewSocketFactory
  readonly location?: { readonly protocol: string; readonly host: string }
}

function BrowserViewLifecycleBridge({
  useTabInfo,
  sidebarRight,
  closeGuard,
  sessionId,
  active,
  dirty,
  onTabId,
}: {
  readonly useTabInfo: () => BrowserViewTabInfoLike
  readonly sidebarRight?: SidebarRightLifecycleFace
  readonly closeGuard?: BrowserViewCloseGuard
  readonly sessionId?: string
  readonly active: boolean
  readonly dirty: boolean
  readonly onTabId: (tabId: string) => void
}) {
  const tabId = useTabInfo().tab.id
  useEffect(() => { onTabId(tabId) }, [tabId, onTabId])
  useEffect(() => {
    if (!sessionId || !closeGuard) return
    if (!supportsOccurrenceLifecycle(sidebarRight, sessionId, tabId)) return
    closeGuard.setActive(sessionId, tabId, active)
    return () => { closeGuard.clear(sessionId, tabId) }
  }, [sidebarRight, closeGuard, sessionId, tabId, active])
  useEffect(() => {
    if (!active || !sessionId || !supportsOccurrenceLifecycle(sidebarRight, sessionId, tabId)) return
    return safeTabOccurrence(sidebarRight, sessionId, tabId)?.retain?.()
  }, [sidebarRight, sessionId, tabId, active])
  useEffect(() => {
    if (!dirty || !sessionId || !supportsOccurrenceLifecycle(sidebarRight, sessionId, tabId)) return
    return safeTabOccurrence(sidebarRight, sessionId, tabId)?.markDirty?.()
  }, [sidebarRight, sessionId, tabId, dirty])
  return null
}

const TRACE_LIMIT = 5

const EMPTY_STATE: BrowserPanelState = { tabs: [], activeTabId: null, running: false }

interface ActiveActionFeedback {
  readonly id: number
  readonly tabId: string
  readonly gesture: BrowserActionFeedback['gesture']
  readonly projection: ActionOverlayProjection
  readonly from?: NormalizedPoint
}

interface PointerStyle extends CSSProperties {
  '--bv-pointer-from-x': string
  '--bv-pointer-from-y': string
  '--bv-pointer-to-x': string
  '--bv-pointer-to-y': string
}

function percent(value: number): string {
  return `${Number((value * 100).toFixed(4))}%`
}

function pointerStyle(from: NormalizedPoint, target: NormalizedPoint): PointerStyle {
  return {
    '--bv-pointer-from-x': percent(from.x),
    '--bv-pointer-from-y': percent(from.y),
    '--bv-pointer-to-x': percent(target.x),
    '--bv-pointer-to-y': percent(target.y),
  }
}

function cx(...names: ReadonlyArray<string | false | null | undefined>): string {
  return names.filter((name): name is string => typeof name === 'string' && name.length > 0).join(' ')
}

export function BrowserViewPanel({ t, sessionId, liveTitle, closeGuard, sidebarRight, useTabInfo, socketFactory, location }: BrowserViewPanelProps) {
  const [tabId, setTabId] = useState<string>('')
  const [state, setState] = useState<BrowserPanelState>(EMPTY_STATE)
  const [frame, setFrame] = useState<BrowserViewFrame | null>(null)
  const [traces, setTraces] = useState<ReadonlyArray<BrowserActionTrace>>([])
  const [feedback, setFeedback] = useState<ActiveActionFeedback | null>(null)
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null)
  const [status, setStatus] = useState<BrowserViewSocketStatus>('connecting')
  const socketRef = useRef<BrowserViewSocket | null>(null)
  const lastActiveTabRef = useRef<string | null>(null)
  const lastSourceRef = useRef<{ mode?: 'isolated' | 'cdp'; cdpEndpoint?: string }>({})
  const lastUrlRef = useRef<string | null>(null)
  const frameRef = useRef<BrowserViewFrame | null>(null)
  const visibleTabRef = useRef<string | null>(null)
  const pointerRef = useRef<NormalizedPoint | undefined>(undefined)
  const feedbackSeqRef = useRef(0)

  const factory = useMemo<BrowserViewSocketFactory>(
    () => socketFactory ?? ((handlers) => connectBrowserViewSocket(handlers, { location, sessionId })),
    [socketFactory, location, sessionId],
  )

  useEffect(() => {
    const instance = factory({
      onStatus: (next) => {
        setStatus(next)
        if (next !== 'open') {
          pointerRef.current = undefined
          setFeedback(null)
        }
      },
      onState: (next) => {
        const sourceChanged = lastSourceRef.current.mode !== next.mode
          || lastSourceRef.current.cdpEndpoint !== next.cdpEndpoint
        const activeTabChanged = lastActiveTabRef.current !== next.activeTabId
        const nextUrl = next.tabs.find(tab => tab.id === next.activeTabId)?.url ?? null
        if (sourceChanged || activeTabChanged) {
          if (sourceChanged) lastSourceRef.current = { mode: next.mode, cdpEndpoint: next.cdpEndpoint }
          lastActiveTabRef.current = next.activeTabId
          lastUrlRef.current = nextUrl
          frameRef.current = null
          visibleTabRef.current = null
          pointerRef.current = undefined
          setFrame(null)
          setFeedback(null)
          setError(null)
        } else if (lastUrlRef.current !== nextUrl) {
          lastUrlRef.current = nextUrl
          pointerRef.current = undefined
          setFeedback(null)
        }
        setState(next)
      },
      onFrame: (next) => {
        setError(null)
        frameRef.current = next
        visibleTabRef.current = next.tabId
        setFrame(next)
      },
      onAction: (trace) => {
        setTraces((current) => [trace, ...current].slice(0, TRACE_LIMIT))
        const raw = trace.feedback
        const currentFrame = frameRef.current
        if (raw === undefined || currentFrame === null || raw.tabId !== currentFrame.tabId) return
        if (visibleTabRef.current !== null && visibleTabRef.current !== raw.tabId) return
        if (raw.url !== undefined && lastUrlRef.current !== null && raw.url !== lastUrlRef.current) return
        const projection = projectActionFeedback(raw, currentFrame.width, currentFrame.height)
        if (projection === null) return
        let from: NormalizedPoint | undefined
        if (projection.pointer !== undefined) {
          from = pointerTravelStart(pointerRef.current, projection.pointer)
          pointerRef.current = projection.pointer
        }
        feedbackSeqRef.current += 1
        setFeedback({
          id: feedbackSeqRef.current,
          tabId: raw.tabId,
          gesture: raw.gesture,
          projection,
          ...(from === undefined ? {} : { from }),
        })
      },
      onError: (code, message) => { setError({ code, message }) },
    })
    socketRef.current = instance
    return () => {
      socketRef.current = null
      instance.close()
    }
  }, [factory])

  const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId) ?? null
  const monitoringActive = status === 'open' && state.running && state.tabs.length > 0
  const monitoringDirty = monitoringActive && (activeTab?.loading === true || state.tabs.some(tab => tab.origin === 'created'))
  const askingClose = useSyncExternalStore(
    (listener) => closeGuard?.subscribe(listener) ?? (() => {}),
    () => (closeGuard !== undefined && sessionId !== undefined && tabId !== '' ? closeGuard.isAsking(sessionId, tabId) : false),
  )
  const loading = activeTab?.loading === true || status !== 'open'
  const hostError = state.message !== undefined && state.message.length > 0
    ? { code: '', message: state.message }
    : null
  const effectiveError = error ?? hostError
  const visibleFrame = effectiveError === null ? frame : null
  const dataUrl = visibleFrame === null ? null : `data:image/jpeg;base64,${visibleFrame.data}`
  const statusLabel = status !== 'open'
    ? t('panel.status.connecting')
    : loading ? t('panel.status.loading') : t('panel.status.live')
  const dotState: StateDotState = status !== 'open' ? 'idle' : loading ? 'ongoing' : 'done'
  const modeLabel = state.mode === 'cdp' ? t('panel.mode.real') : t('panel.mode.isolated')
  const pageTitle = activeTab === null || activeTab.title.length === 0 ? undefined : activeTab.title
  const url = activeTab?.url ?? ''

  useEffect(() => {
    liveTitle?.set(sessionId, pageTitle)
    return () => { liveTitle?.set(sessionId, undefined) }
  }, [liveTitle, sessionId, pageTitle])

  useEffect(() => {
    if (feedback === null) return
    const timer = setTimeout(() => {
      setFeedback((current) => current?.id === feedback.id ? null : current)
    }, ACTION_FEEDBACK_TTL_MS)
    return () => { clearTimeout(timer) }
  }, [feedback])

  const visibleFeedback = effectiveError === null
    && visibleFrame !== null
    && feedback !== null
    && feedback.tabId === visibleFrame.tabId
    ? feedback
    : null

  return (
    <div className={css.root} data-dsh-plugin={BROWSER_VIEW_PLUGIN} data-dsh-part={BROWSER_VIEW_PARTS.panel}>
      {useTabInfo !== undefined && (
        <BrowserViewLifecycleBridge
          useTabInfo={useTabInfo}
          sidebarRight={sidebarRight}
          closeGuard={closeGuard}
          sessionId={sessionId}
          active={monitoringActive}
          dirty={monitoringDirty}
          onTabId={setTabId}
        />
      )}
      {askingClose && sessionId !== undefined && tabId !== '' && (
        <div className={css.closeConfirm} role="alertdialog" aria-label={t('panel.closeConfirm.title')}>
          <div className={css.closeConfirmText}>
            <strong>{t('panel.closeConfirm.title')}</strong>
            <span>{t('panel.closeConfirm.body')}</span>
          </div>
          <div className={css.closeConfirmActions}>
            <button
              type="button"
              className={css.closeConfirmButton}
              onClick={() => { closeGuard?.dismiss(sessionId, tabId) }}
            >
              {t('panel.closeConfirm.cancel')}
            </button>
            <button
              type="button"
              className={css.closeConfirmDanger}
              onClick={() => {
                closeGuard?.confirmClose(sessionId, tabId)
                try {
                  sidebarRight?.closeIn?.(sessionId, tabId)
                } finally {
                  closeGuard?.clearBypass(sessionId, tabId)
                }
              }}
            >
              {t('panel.closeConfirm.confirm')}
            </button>
          </div>
        </div>
      )}
      <div className={css.toolbar} data-dsh-part={BROWSER_VIEW_PARTS.toolbar}>
        <div className={css.addressBox} data-dsh-part={BROWSER_VIEW_PARTS.address}>
          <input
            className={css.address}
            type="text"
            readOnly
            value={url}
            title={url.length > 0 ? url : undefined}
            placeholder={t('panel.url.empty')}
            aria-label={t('panel.address.label')}
            spellCheck={false}
            onFocus={(event) => { event.currentTarget.select() }}
            onClick={(event) => { event.currentTarget.select() }}
          />
        </div>
        <span
          className={css.status}
          data-dsh-part={BROWSER_VIEW_PARTS.status}
          aria-live="polite"
          title={state.cdpEndpoint ?? modeLabel}
        >
          <StateDot state={dotState} size={10} />
          <span className={css.statusText}>{statusLabel}</span>
          <span className={css.mode}>{modeLabel}</span>
          {state.mode === 'cdp' && state.cdpEndpoint !== undefined && (
            <span className={css.endpoint}>{state.cdpEndpoint}</span>
          )}
        </span>
        <button
          type="button"
          className={css.tool}
          title={t('panel.toolbar.refresh')}
          aria-label={t('panel.toolbar.refresh')}
          disabled={activeTab === null}
          onClick={() => {
            socketRef.current?.send({ v: BROWSER_VIEW_API_VERSION, kind: 'request-frame' })
          }}
        >
          <IconRefreshOutlineRegular />
        </button>
      </div>
      {state.tabs.length > 1 && (
        <div className={css.tabs} role="tablist" data-dsh-part={BROWSER_VIEW_PARTS.tabs}>
          {state.tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={tab.id === state.activeTabId}
              className={cx(css.tab, tab.id === state.activeTabId && css.tabActive)}
              title={tab.url}
              onClick={() => {
                socketRef.current?.send({ v: BROWSER_VIEW_API_VERSION, kind: 'select-tab', tabId: tab.id })
              }}
            >
              {tab.title.length > 0 ? tab.title : t('panel.tab.untitled')}
            </button>
          ))}
        </div>
      )}
      <div className={css.content}>
        {effectiveError !== null ? (
          <div className={css.error} data-dsh-part={BROWSER_VIEW_PARTS.error} role="alert">
            <span className={css.errorTitle}>{t('panel.error.title')}</span>
            <span className={css.errorBody}>{effectiveError.message}</span>
            {effectiveError.code.length > 0 && <span className={css.errorCode}>{effectiveError.code}</span>}
          </div>
        ) : dataUrl === null || visibleFrame === null ? (
          <div className={css.empty} data-dsh-part={BROWSER_VIEW_PARTS.empty}>
            <span className={css.emptyTitle}>{t('panel.empty.title')}</span>
            <span className={css.emptyHint}>{t('panel.empty.hint')}</span>
          </div>
        ) : (
          <div className={cx(css.stage, visibleFeedback !== null && css.stageActive)}>
            <img
              className={css.frame}
              data-dsh-part={BROWSER_VIEW_PARTS.frame}
              src={dataUrl}
              alt={t('panel.frame.alt')}
              width={visibleFrame.width}
              height={visibleFrame.height}
              draggable={false}
            />
            {visibleFeedback !== null && (
              <div
                key={visibleFeedback.id}
                className={css.actionOverlay}
                data-browser-view-feedback={visibleFeedback.gesture}
                aria-hidden="true"
              >
                {visibleFeedback.projection.target !== undefined && (
                  <span
                    className={css.targetHighlight}
                    data-browser-view-target=""
                    style={{
                      left: percent(visibleFeedback.projection.target.x),
                      top: percent(visibleFeedback.projection.target.y),
                      width: percent(visibleFeedback.projection.target.width),
                      height: percent(visibleFeedback.projection.target.height),
                    }}
                  />
                )}
                {visibleFeedback.projection.pointer !== undefined && visibleFeedback.from !== undefined && (
                  <>
                    {visibleFeedback.gesture === 'click' && (
                      <span
                        className={css.clickRipple}
                        style={{
                          left: percent(visibleFeedback.projection.pointer.x),
                          top: percent(visibleFeedback.projection.pointer.y),
                        }}
                      />
                    )}
                    <span
                      className={css.pointerPulse}
                      style={{
                        left: percent(visibleFeedback.projection.pointer.x),
                        top: percent(visibleFeedback.projection.pointer.y),
                      }}
                    />
                    <span
                      className={css.virtualPointer}
                      data-browser-view-pointer=""
                      style={pointerStyle(visibleFeedback.from, visibleFeedback.projection.pointer)}
                    >
                      <svg className={css.pointerArrow} viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M4 2.5 L4 19.2 L8.7 15 L11.8 21.4 L14.7 20 L11.7 13.8 L18 13.8 Z" />
                      </svg>
                    </span>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      <footer className={css.trace} data-dsh-part={BROWSER_VIEW_PARTS.trace}>
        <div className={css.traceList}>
          {traces.length === 0
            ? <span className={css.traceIdle}>{t('panel.trace.idle')}</span>
            : traces.map((trace, index) => (
              <div key={`${trace.at}-${index}`} className={css.traceRow}>
                <span className={css.traceTool}>{trace.tool}</span>
                <span className={css.traceSummary}>{trace.summary}</span>
              </div>
            ))}
        </div>
      </footer>
    </div>
  )
}
