import { useCallback, useSyncExternalStore } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { BrowserViewLiveTitleStore } from './live-title.ts'
import { BROWSER_VIEW_PARTS, BROWSER_VIEW_PLUGIN } from './semantic.ts'
import css from './panel.module.css'

export interface BrowserViewTabTitleFace {
  readonly sessionId?: string
  readonly liveTitle?: BrowserViewLiveTitleStore
}

export type BrowserViewTabTitleProps = PropsLocale<'browser-view'> & Partial<BrowserViewTabTitleFace>

function BrowserViewMark() {
  return (
    <svg className={css.tabTitleMark} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <rect x="1.75" y="2.25" width="12.5" height="11.5" rx="1.75" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M1.75 5.75h12.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M7.4 8.15l3.85 1.7-1.6.65-.7 1.65z" fill="currentColor" />
    </svg>
  )
}

export function BrowserViewTabTitle({ t, sessionId, liveTitle }: BrowserViewTabTitleProps) {
  const subscribe = useCallback(
    (listener: () => void) => liveTitle?.subscribe(listener) ?? (() => {}),
    [liveTitle],
  )
  const read = useCallback(() => liveTitle?.get(sessionId), [liveTitle, sessionId])
  const pageTitle = useSyncExternalStore(subscribe, read, () => undefined)
  const label = pageTitle !== undefined && pageTitle.length > 0 ? pageTitle : t('tab.title')
  return (
    <span
      className={css.tabTitle}
      data-dsh-plugin={BROWSER_VIEW_PLUGIN}
      data-dsh-part={BROWSER_VIEW_PARTS.tabTitle}
    >
      <BrowserViewMark />
      <span className={css.tabTitleText}>{label}</span>
    </span>
  )
}
