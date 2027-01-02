import { createElement, useSyncExternalStore, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { subscribeBodyInvalidations } from './body-mutations.ts'
import { PairEntry, type PairEntryProps } from './PairEntry.tsx'
import type { PairTokenOutcome } from './pair-token.ts'
import css from './panel.module.css'

export const PAIR_SEAT_SELECTOR = '[data-dsh-remote-bridge-seat]'
export const PAIR_FALLBACK_SLOT = 'sidebar.footer.action'
export const PAIR_FALLBACK_ID = 'remote-bridge'
export const PAIR_FALLBACK_ORDER = 20

const SETTINGS_SLOT_SELECTOR = '[data-slot="sidebar.settings"]'
const LAUNCHER_SLOT_SELECTOR = '[data-slot="settings.launcher"]'
const FOOTER_ACTION_SLOT_SELECTOR = '[data-slot="sidebar.footer.action"]'
const FRAME_SELECTOR = '[data-dsh-frame]'
const LAUNCHER_BUTTON_SELECTOR = 'button[data-collapsed]'
const NS = 'remote-bridge'

const seatPresenceListeners = new Set<() => void>()
let seatPresence = false

export function subscribePairSeatPresence(listener: () => void): () => void {
  seatPresenceListeners.add(listener)
  return () => { seatPresenceListeners.delete(listener) }
}

export function isPairSeatMounted(): boolean {
  return seatPresence
}

function setSeatPresence(next: boolean): void {
  if (seatPresence === next) return
  seatPresence = next
  for (const listener of [...seatPresenceListeners]) listener()
}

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

function triggerRowOf(settingsSlot: HTMLElement): HTMLElement | null {
  const launcher = settingsSlot.querySelector<HTMLElement>(LAUNCHER_SLOT_SELECTOR)
  const row = launcher?.parentElement ?? null
  if (row !== null && row !== settingsSlot && settingsSlot.contains(row)) return row
  for (const child of settingsSlot.children) {
    if (child instanceof HTMLElement && child.querySelector('button[aria-haspopup]') !== null) return child
  }
  return null
}

function isCollapsed(launcher: HTMLElement | null): boolean {
  if (document.querySelector(FRAME_SELECTOR)?.getAttribute('data-sidebar-collapsed') === 'true') return true
  return launcher?.querySelector<HTMLElement>(LAUNCHER_BUTTON_SELECTOR)?.getAttribute('data-collapsed') === 'true'
}

export function PairEntryFallback(props: PairEntryProps): ReactNode {
  const active = useSyncExternalStore(subscribePairSeatPresence, isPairSeatMounted, () => false)
  return active ? null : createElement(PairEntry, props)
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

  const setWide = (next: boolean): void => {
    if (next === wide && container.getAttribute('data-wide') !== null) return
    wide = next
    render()
  }

  const place = (): void => {
    if (disposed) return
    const settingsSlot = document.querySelector<HTMLElement>(SETTINGS_SLOT_SELECTOR)
    const footerSlot = document.querySelector<HTMLElement>(FOOTER_ACTION_SLOT_SELECTOR)
    const launcher = settingsSlot?.querySelector<HTMLElement>(LAUNCHER_SLOT_SELECTOR) ?? null
    const row = settingsSlot === null ? null : triggerRowOf(settingsSlot)
    const footArea = settingsSlot?.parentElement?.parentElement ?? footerSlot?.parentElement?.parentElement ?? null
    if (row !== null && !isCollapsed(launcher)) {
      if (container.parentElement !== row || row.lastElementChild !== container) row.appendChild(container)
      setSeatPresence(true)
      setWide(true)
      return
    }
    if (footArea !== null) {
      if (container.parentElement !== footArea || footArea.firstElementChild !== container) footArea.insertBefore(container, footArea.firstElementChild)
      setSeatPresence(true)
      setWide(false)
      return
    }
    if (container.parentElement !== null) container.remove()
    setSeatPresence(false)
  }

  place()
  const unsubscribeInvalidations = (options.subscribeInvalidations ?? subscribeBodyInvalidations)(place)
  const attributeObserver = typeof MutationObserver === 'function'
    ? new MutationObserver(() => { place() })
    : null
  attributeObserver?.observe(document.body ?? document.documentElement, {
    attributes: true,
    subtree: true,
    attributeFilter: ['data-sidebar-collapsed', 'data-collapsed', 'data-slot'],
  })
  const unsubscribeLocale = options.locale?.subscribe(() => {
    render()
    place()
  })

  return () => {
    if (disposed) return
    disposed = true
    unsubscribeInvalidations()
    unsubscribeLocale?.()
    attributeObserver?.disconnect()
    root.unmount()
    container.remove()
    setSeatPresence(false)
  }
}
