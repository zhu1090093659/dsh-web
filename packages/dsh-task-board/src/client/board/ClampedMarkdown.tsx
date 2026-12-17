import { useEffect, useRef, useState } from 'react'
import css from '../board.module.css'
import { t } from '../locales.ts'
import { TaskMarkdown } from './task-markdown.tsx'

const CLAMP_FALLBACK_PX = 160

export function ClampedMarkdown({ source }: { source: string }) {
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  const bodyRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => { setExpanded(false) }, [source])

  useEffect(() => {
    const node = bodyRef.current
    if (node === null) return
    const measure = (): void => {
      // Expanded text scrolls inside its own cap, so overflow is always judged against the collapsed clamp.
      const declared = expanded ? Number.NaN : Number.parseFloat(getComputedStyle(node).maxHeight)
      const clamp = Number.isFinite(declared) ? declared : CLAMP_FALLBACK_PX
      setOverflowing(node.scrollHeight > clamp + 1)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => { observer.disconnect() }
  }, [source, expanded])

  const clamped = overflowing && !expanded
  return (
    <>
      <div ref={bodyRef} className={css.clampBody} data-clamped={clamped} data-expanded={overflowing && expanded}>
        <TaskMarkdown source={source} />
      </div>
      {overflowing && (
        <button
          type="button"
          className={`${css.linkButton} ${css.clampToggle}`}
          aria-expanded={expanded}
          onClick={() => { setExpanded(!expanded) }}
        >
          {expanded ? t('detail.collapse') : t('detail.expand')}
        </button>
      )}
    </>
  )
}
