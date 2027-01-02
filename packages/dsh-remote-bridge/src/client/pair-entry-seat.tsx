import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { subscribeBodyInvalidations } from './body-mutations.ts'
import { PairEntry } from './PairEntry.tsx'
import type { PairTokenOutcome } from './pair-token.ts'
import css from './panel.module.css'

export const PAIR_SEAT_SELECTOR = '[data-dsh-remote-bridge-seat]'

const FOOT_AREA_SELECTOR = '[class*="footArea"]'
const TRIGGER_ROW_SELECTOR = '[class*="settingsArea"] [class*="triggerRow"]'
const LAUNCHER_BUTTON_SELECTOR = 'button[data-collapsed]'
const NS = 'remote-bridge'

export interface PairSeatLocale {
  bind(ns: string): (key: string, params?: Record<string, unknown>) => string
  subscribe(listener: () => void): () => void
}

export interface PairEntrySeatOptions {
  read: () => Promise<PairTokenOutcome>
  copy: (text: string) => Promise<boolean>
  locale?: PairSeatLocale
  subscribeInvalidations?: (listener: () => void) => () => void
}

export function mountPairEntrySeat(options: PairEntrySeatOptions): () => void {
  if (typeof document === 'undefined' || document.querySelector(PAIR_SEAT_SELECTOR) !== null) return () => {}

  const container = document.createElement('div')
  container.className = css.seat
  container.setAttribute('data-dsh-remote-bridge-seat', '')
  const root: Root = createRoot(container)

  let wide = true
  let disposed = false
  const t: PropsLocale<'remote-bridge'>['t'] = (key, params) =>
    options.locale === undefined ? String(key) : options.locale.bind(NS)(key, params as Record<string, unknown>)

  const render = (): void => {
    if (disposed) return
    container.setAttribute('data-wide', wide ? 'wide' : 'rail')
    root.render(createElement(PairEntry, { wide, read: options.read, copy: options.copy, t }))
  }

  const place = (): void => {
    if (disposed) return
    const footArea = document.querySelector<HTMLElement>(FOOT_AREA_SELECTOR)
    if (footArea === null) return
    const triggerRow = footArea.querySelector<HTMLElement>(TRIGGER_ROW_SELECTOR)
    const collapseButton = triggerRow?.querySelector(LAUNCHER_BUTTON_SELECTOR)
    const railRow = triggerRow !== null && Array.from(triggerRow.classList).some(name => name.endsWith('_railRow') || name === 'railRow')
    const nextWide = triggerRow !== null && !railRow && collapseButton?.getAttribute('data-collapsed') !== 'true'
    if (nextWide && triggerRow !== null) {
      if (container.parentElement !== triggerRow || triggerRow.lastElementChild !== container) triggerRow.appendChild(container)
    } else if (container.parentElement !== footArea || footArea.firstElementChild !== container) {
      footArea.insertBefore(container, footArea.firstChild)
    }
    if (nextWide !== wide) {
      wide = nextWide
      render()
      return
    }
    const mark = wide ? 'wide' : 'rail'
    if (container.getAttribute('data-wide') !== mark) container.setAttribute('data-wide', mark)
  }

  place()
  render()
  const unsubscribeInvalidations = (options.subscribeInvalidations ?? subscribeBodyInvalidations)(place)
  const unsubscribeLocale = options.locale?.subscribe(() => {
    render()
    place()
  })

  return () => {
    if (disposed) return
    disposed = true
    unsubscribeInvalidations()
    unsubscribeLocale?.()
    root.unmount()
    container.remove()
  }
}
