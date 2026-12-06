/**
 * Shares one measured highlight across the option buttons.
 * Placement and data-pill land in the same task so the initial highlight does not slide.
 * ResizeObserver keeps it aligned across locale, font, and layout changes.
 */

import { Children, useLayoutEffect, useRef, type HTMLAttributes, type ReactNode } from 'react'
import css from './settings-card.module.css'

const PILL_ATTR = 'data-pill'
const ACTIVE_SELECTOR = ':scope > [data-active]'
const PILL_PROPERTIES = ['--segment-pill-x', '--segment-pill-y', '--segment-pill-w', '--segment-pill-h'] as const

export interface SegmentGroupProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode
}

/** Converts viewport boxes to group pixels so scaled dialogs still align the highlight. */
function placePill(group: HTMLElement): void {
  const item = group.querySelector<HTMLElement>(ACTIVE_SELECTOR)
  const box = group.getBoundingClientRect()
  if (item === null || group.offsetWidth === 0 || box.width === 0) {
    group.removeAttribute(PILL_ATTR)
    for (const property of PILL_PROPERTIES) group.style.removeProperty(property)
    return
  }
  const scale = box.width / group.offsetWidth
  const itemBox = item.getBoundingClientRect()
  const values = [
    (itemBox.left - box.left) / scale - group.clientLeft,
    (itemBox.top - box.top) / scale - group.clientTop,
    itemBox.width / scale,
    itemBox.height / scale,
  ]
  values.forEach((value, index) => {
    group.style.setProperty(PILL_PROPERTIES[index], `${Math.round(value * 100) / 100}px`)
  })
  if (!group.hasAttribute(PILL_ATTR)) group.setAttribute(PILL_ATTR, '')
}

export function SegmentGroup(props: SegmentGroupProps): ReactNode {
  const { children, className, ...rest } = props
  const group = useRef<HTMLDivElement | null>(null)
  const count = Children.count(children)

  useLayoutEffect(() => {
    if (group.current !== null) placePill(group.current)
  })

  useLayoutEffect(() => {
    const element = group.current
    if (element === null || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(() => { placePill(element) })
    observer.observe(element)
    for (const item of Array.from(element.children)) observer.observe(item)
    return () => { observer.disconnect() }
  }, [count])

  return (
    <div {...rest} ref={group} className={className === undefined ? css.segmentGroup : `${css.segmentGroup} ${className}`}>
      {children}
    </div>
  )
}