/**
 * The fixed-height scroller mounts only visible rows, follows the live tail until the
 * reader scrolls away, and never reads layout to choose the window.
 */
import { type UIEvent, useCallback, useEffect, useRef, useState } from 'react'
import { visibleLogWindow, type SshLogBuffer } from './log-buffer.ts'
import css from '../ssh.module.css'

export const LOG_ROW_HEIGHT = 18

export const LOG_VISIBLE_ROWS = 12

export const LOG_VIEWPORT_HEIGHT = LOG_ROW_HEIGHT * LOG_VISIBLE_ROWS

const LOG_OVERSCAN = 8

export interface SshLogLabels {
  empty: string
  truncated: string
  latest: string
  name: string
}

export interface SshLogViewProps {
  buffer: SshLogBuffer
  version: number
  live: boolean
  resetKey?: string
  labels: SshLogLabels
}

export function SshLogView({ buffer, live, labels, resetKey, version }: SshLogViewProps) {
  const scroller = useRef<HTMLDivElement | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [following, setFollowing] = useState(true)

  useEffect(() => {
    setScrollTop(0)
    setFollowing(true)
    if (scroller.current !== null) scroller.current.scrollTop = 0
  }, [resetKey])
  const snapshot = buffer.snapshot()
  const count = snapshot.count
  const maxScroll = Math.max(0, count * LOG_ROW_HEIGHT - LOG_VIEWPORT_HEIGHT)
  const window = visibleLogWindow(count, {
    scrollTop: following ? maxScroll : scrollTop,
    height: LOG_VIEWPORT_HEIGHT,
    rowHeight: LOG_ROW_HEIGHT,
    overscan: LOG_OVERSCAN,
  })

  useEffect(() => {
    if (!following) return
    const element = scroller.current
    if (element === null) return
    element.scrollTop = maxScroll
    setScrollTop(maxScroll)
  }, [version, following, maxScroll])

  const onScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const top = event.currentTarget.scrollTop
    setScrollTop(top)
    setFollowing(maxScroll - top <= LOG_ROW_HEIGHT)
  }, [maxScroll])

  const jumpToLatest = useCallback(() => { setFollowing(true) }, [])

  // An empty log stays one line instead of occupying a bordered panel.
  if (count === 0) {
    return (
      <div className={css.log} data-dsh-part="log">
        <p className={css.logEmpty}>{labels.empty}</p>
      </div>
    )
  }

  return (
    <div className={css.log} data-dsh-part="log">
      <div
        ref={scroller}
        className={css.logScroller}
        style={{ height: `${LOG_VIEWPORT_HEIGHT}px` }}
        tabIndex={0}
        role="group"
        aria-label={labels.name}
        aria-live="off"
        onScroll={onScroll}
      >
        <div className={css.logSurface} style={{ height: `${window.totalHeight}px` }}>
          <div className={css.logBlock} style={{ transform: `translateY(${window.offsetY}px)` }}>
            {Array.from({ length: window.end - window.start }, (_unused, offset) => {
              const index = window.start + offset
              return (
                <div key={index} className={css.logRow} style={{ height: `${LOG_ROW_HEIGHT}px` }}>
                  {buffer.lineAt(index)}
                </div>
              )
            })}
          </div>
        </div>
      </div>
      {(snapshot.truncated || (!following && live)) && (
        <div className={css.logNotices}>
          {snapshot.truncated && <p className={css.logNotice}>{labels.truncated}</p>}
          {!following && live && (
            <button type="button" className={css.linkButton} onClick={jumpToLatest}>
              {labels.latest}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
