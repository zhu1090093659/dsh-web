import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import css from './help-hint.module.css'

export type HelpHintSide = 'top' | 'bottom'

export interface HelpHintProps {
  content: ReactNode
  label: string
  side?: HelpHintSide
  maxWidth?: number
  className?: string
}

const GAP = 8
const VIEWPORT_MARGIN = 8
const DEFAULT_MAX_WIDTH = 300

interface Position {
  left: number
  top: number
  side: HelpHintSide
}

function computePosition(anchor: DOMRect, bubble: HTMLElement, preferredSide: HelpHintSide, maxWidth: number): Position {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.min(bubble.offsetWidth || 240, maxWidth, vw - VIEWPORT_MARGIN * 2)
  const height = bubble.offsetHeight || 48
  let side = preferredSide
  const below = anchor.bottom + GAP
  const above = anchor.top - GAP - height
  if (side === 'bottom' && below + height > vh - VIEWPORT_MARGIN && above >= VIEWPORT_MARGIN) side = 'top'
  else if (side === 'top' && above < VIEWPORT_MARGIN && below + height <= vh - VIEWPORT_MARGIN) side = 'bottom'
  const top = side === 'bottom' ? below : Math.max(VIEWPORT_MARGIN, above)
  const left = Math.min(
    Math.max(VIEWPORT_MARGIN, anchor.left),
    Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN),
  )
  return { left: Math.round(left), top: Math.round(Math.max(VIEWPORT_MARGIN, top)), side }
}

/**
 * Quiet inline question-mark trigger whose explanation opens on hover, keyboard focus or click and pins on click.
 * The bubble portals to document.body so modal and disclosure overflow never clip it; keep it
 * outside <label> and <button> elements so activating it never triggers a neighbouring control.
 */
export function HelpHint(props: HelpHintProps) {
  const side = props.side ?? 'bottom'
  const maxWidth = props.maxWidth ?? DEFAULT_MAX_WIDTH
  const [tip, setTip] = useState({ open: false, pinned: false })
  const [pos, setPos] = useState<Position | null>(null)
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const bubbleRef = useRef<HTMLDivElement | null>(null)
  const tipId = useId()

  const openTip = useCallback(() => {
    setTip(current => (current.open ? current : { ...current, open: true }))
  }, [])
  const closeTip = useCallback(() => {
    setTip(current => (current.open || current.pinned ? { open: false, pinned: false } : current))
  }, [])
  const updatePosition = useCallback(() => {
    const anchor = buttonRef.current
    const bubble = bubbleRef.current
    if (anchor === null || bubble === null) return
    setPos(computePosition(anchor.getBoundingClientRect(), bubble, side, maxWidth))
  }, [side, maxWidth])

  useLayoutEffect(() => {
    if (!tip.open) {
      setPos(null)
      return
    }
    updatePosition()
  }, [tip.open, updatePosition])

  useEffect(() => {
    if (!tip.open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (wrapRef.current?.contains(target) === true || bubbleRef.current?.contains(target) === true) return
      closeTip()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeTip()
        buttonRef.current?.blur()
      } else if (event.key === 'Tab') {
        closeTip()
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('scroll', updatePosition, true)
    window.addEventListener('resize', updatePosition)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('scroll', updatePosition, true)
      window.removeEventListener('resize', updatePosition)
    }
  }, [tip.open, closeTip, updatePosition])

  const empty = props.content === null || props.content === undefined || props.content === false || (typeof props.content === 'string' && props.content.trim() === '')
  if (empty) return null

  // Official focusWithoutRing marks modal/menu entry and return focus with data-dsh-automatic-focus until blur or navigation.
  const holdsKeyboardFocus = (): boolean => {
    const button = buttonRef.current
    return button !== null
      && button.ownerDocument.activeElement === button
      && !button.hasAttribute('data-dsh-automatic-focus')
  }

  const onWrapLeave = (event: ReactMouseEvent<HTMLSpanElement>) => {
    if (bubbleRef.current !== null && event.relatedTarget instanceof Node && bubbleRef.current.contains(event.relatedTarget)) return
    setTip(current => (current.pinned || holdsKeyboardFocus() ? current : { open: false, pinned: false }))
  }
  const onBubbleLeave = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (wrapRef.current !== null && event.relatedTarget instanceof Node && wrapRef.current.contains(event.relatedTarget)) return
    setTip(current => (current.pinned || holdsKeyboardFocus() ? current : { open: false, pinned: false }))
  }

  const bubbleStyle: CSSProperties = pos === null
    ? { left: 0, top: 0, visibility: 'hidden', maxWidth: `min(${maxWidth}px, calc(100vw - 16px))` }
    : { left: pos.left, top: pos.top, visibility: 'visible', maxWidth: `min(${maxWidth}px, calc(100vw - 16px))` }

  return (
    <span
      ref={wrapRef}
      className={props.className === undefined ? css.helpWrap : `${css.helpWrap} ${props.className}`}
      onMouseEnter={openTip}
      onMouseLeave={onWrapLeave}
    >
      <button
        ref={buttonRef}
        type="button"
        className={css.helpButton}
        data-help-hint=""
        aria-label={props.label}
        aria-describedby={tip.open ? tipId : undefined}
        data-open={tip.open ? 'true' : undefined}
        onPointerDown={(event) => { event.stopPropagation() }}
        onDoubleClick={(event) => { event.stopPropagation() }}
        onClick={(event) => {
          event.stopPropagation()
          setTip(current => (current.pinned ? { open: false, pinned: false } : { open: true, pinned: true }))
        }}
        onFocus={(event) => { if (!event.currentTarget.hasAttribute('data-dsh-automatic-focus')) openTip() }}
        onBlur={(event) => {
          if (bubbleRef.current !== null && event.relatedTarget instanceof Node && bubbleRef.current.contains(event.relatedTarget)) return
          setTip(current => (current.pinned ? current : { open: false, pinned: false }))
        }}
      >
        ?
      </button>
      {tip.open && typeof document !== 'undefined'
        ? createPortal(
          <div
            ref={bubbleRef}
            id={tipId}
            role="tooltip"
            className={css.helpBubble}
            data-side={pos?.side ?? side}
            style={bubbleStyle}
            onMouseEnter={openTip}
            onMouseLeave={onBubbleLeave}
          >
            {props.content}
          </div>,
          document.body,
        )
        : null}
    </span>
  )
}
