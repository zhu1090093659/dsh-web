/**
 * Adds coarse range adjustment while the anchor remains the precise input.
 * The bubble stays inside the anchor subtree, survives an active drag, and positions within the nearest vertical scroller.
 * onInput reports live values; onCommit reports only release or a key press.
 */

import { useEffect, useRef, useState, type ChangeEvent, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import css from './settings-card.module.css'

const OPEN_DELAY_MS = 220
const CLOSE_DELAY_MS = 200
const BUBBLE_ROOM_PX = 64

export interface RangeBubbleProps {
  min: number
  max: number
  step: number
  /** Values outside the range park the thumb at the nearer end. */
  value: number
  label: string
  disabled?: boolean
  onInput: (value: number) => void
  onCommit: (value: number) => void
  children: ReactNode
}

function scroller(node: HTMLElement): HTMLElement {
  for (let parent = node.parentElement; parent !== null; parent = parent.parentElement) {
    const overflow = getComputedStyle(parent).overflowY
    if (overflow === 'auto' || overflow === 'scroll') return parent
  }
  return node.ownerDocument.documentElement
}

export function RangeBubble(props: RangeBubbleProps): ReactNode {
  const { min, max, step, disabled = false } = props
  const [open, setOpen] = useState(false)
  const [side, setSide] = useState<'above' | 'below'>('above')
  const [live, setLive] = useState<number | null>(null)
  const anchorRef = useRef<HTMLDivElement | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const hovered = useRef(false)
  const focused = useRef(false)
  const dragging = useRef(false)

  useEffect(() => () => { clearTimeout(timer.current) }, [])
  useEffect(() => {
    if (disabled) {
      clearTimeout(timer.current)
      setOpen(false)
    }
  }, [disabled])

  const show = (): void => {
    const anchor = anchorRef.current
    if (anchor !== null) {
      const room = anchor.getBoundingClientRect().top - scroller(anchor).getBoundingClientRect().top
      setSide(room >= BUBBLE_ROOM_PX ? 'above' : 'below')
    }
    setOpen(true)
  }
  const schedule = (): void => {
    clearTimeout(timer.current)
    if (disabled) return
    if (hovered.current || focused.current || dragging.current) {
      if (!open) timer.current = setTimeout(show, focused.current ? 0 : OPEN_DELAY_MS)
      return
    }
    timer.current = setTimeout(() => { setOpen(false) }, CLOSE_DELAY_MS)
  }

  const commit = (value: number): void => {
    dragging.current = false
    setLive(null)
    props.onCommit(value)
    schedule()
  }
  const onChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const value = Number(event.target.value)
    setLive(value)
    props.onInput(value)
  }
  const onKeyUp = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (live !== null) commit(live)
    if (event.key === 'Escape') {
      clearTimeout(timer.current)
      setOpen(false)
    }
  }
  const shown = live ?? Math.min(max, Math.max(min, props.value))

  return (
    <div
      ref={anchorRef}
      className={css.rangeAnchor}
      onPointerEnter={() => { hovered.current = true; schedule() }}
      onPointerLeave={() => { hovered.current = false; schedule() }}
      onFocus={() => { focused.current = true; schedule() }}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        focused.current = false
        if (live !== null) commit(live)
        else schedule()
      }}
    >
      {props.children}
      <div className={css.rangeBubble} data-open={open ? '' : undefined} data-side={side}>
        <input
          type="range"
          className={css.rangeSlider}
          min={min}
          max={max}
          step={step}
          value={shown}
          aria-label={props.label}
          tabIndex={open ? 0 : -1}
          disabled={disabled}
          style={{ '--range-fill': `${((shown - min) / (max - min)) * 100}%` } as CSSProperties}
          onPointerDown={() => { dragging.current = true }}
          onPointerUp={(event) => { commit(Number(event.currentTarget.value)) }}
          onPointerCancel={(event) => { commit(Number(event.currentTarget.value)) }}
          onChange={onChange}
          onKeyUp={onKeyUp}
        />
        <span className={css.rangeEnds} aria-hidden="true">
          <span>{min}</span>
          <span>{max}</span>
        </span>
      </div>
    </div>
  )
}