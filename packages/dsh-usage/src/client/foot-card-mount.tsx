// sidebar.footer.action sits above Settings and cannot host a block, so this container is seated directly above Settings and re-seated when shell mutations displace it.

import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { subscribeBodyInvalidations } from './body-mutations.ts'
import { UsageFootCard, type UsageFootCardProps } from './UsageFootCard.tsx'


export const FOOT_CARD_SELECTOR = '[data-dsh-usage-foot-card]'


const SETTINGS_SEAT_SLOT = 'sidebar.settings'


const SIDEBAR_SELECTOR = '[data-pane="sidebar"], [class*="sidebarCol"]'


const SETTINGS_AREA_SELECTOR = '[class*="settingsArea"]'


const DIALOG_TRIGGER_SELECTOR = 'button[aria-haspopup="dialog"]'


const MENU_ITEM_SELECTOR = '[role="menu"] button[role="menuitem"]'


const REPLAY_STEP_MS = 50


const REPLAY_STEPS = 20


export interface SettingsShellStore {
  create(): { actions: { openSection(id: string): void } }
}


export interface SlotSeatReader {
  entries(key: string): readonly { store?: unknown }[]
}


export interface UsageSettingsTarget {

  id: string

  label: () => string

  store?: SettingsShellStore | undefined
}


function sidebarColumn(): HTMLElement | undefined {
  return document.querySelector<HTMLElement>(SIDEBAR_SELECTOR) ?? undefined
}


function footArea(): HTMLElement | undefined {
  return sidebarColumn()?.querySelector<HTMLElement>('[class*="footArea"]') ?? undefined
}


export function settingsShellStore(slots: SlotSeatReader | undefined): SettingsShellStore | undefined {
  let seat: unknown
  try {
    seat = slots?.entries(SETTINGS_SEAT_SLOT)[0]?.store
  } catch {
    return undefined
  }
  if (seat === undefined || seat === null) return undefined
  return typeof (seat as { create?: unknown }).create === 'function'
    ? seat as SettingsShellStore
    : undefined
}


function openThroughStore(store: SettingsShellStore, id: string): boolean {
  try {
    store.create().actions.openSection(id)
    return true
  } catch {

    return false
  }
}


function pickSectionRow(panel: Element, label: () => string): void {
  const wanted = label()
  for (const row of panel.querySelectorAll<HTMLButtonElement>('nav button')) {
    if (row.textContent !== null && row.textContent.includes(wanted)) {
      row.click()
      return
    }
  }

}


function until<T>(find: () => T | null | undefined, steps = REPLAY_STEPS): Promise<T | undefined> {
  const found = find()
  if (found !== undefined && found !== null) return Promise.resolve(found)
  if (steps <= 0) return Promise.resolve(undefined)
  return new Promise<void>((resolve) => { window.setTimeout(resolve, REPLAY_STEP_MS) })
    .then(() => until(find, steps - 1))
}


async function replay(launcher: HTMLButtonElement, label: () => string): Promise<void> {
  launcher.click()

  if (launcher.getAttribute('aria-haspopup') === 'menu') {
    const item = await until(() => document.querySelector<HTMLButtonElement>(MENU_ITEM_SELECTOR))
    if (item === undefined) return
    item.click()
  }
  const panel = await until(() => document.querySelector('[role="dialog"]'))
  if (panel !== undefined) pickSectionRow(panel, label)
}


export function openUsageSettings(target: UsageSettingsTarget): void {
  const { id, label, store } = target
  if (store !== undefined && openThroughStore(store, id)) return

  const open = document.querySelector('[role="dialog"]')
  if (open !== null) {
    pickSectionRow(open, label)
    return
  }
  const area = sidebarColumn()?.querySelector<HTMLElement>(SETTINGS_AREA_SELECTOR)
  const launcher = area?.querySelector<HTMLButtonElement>(DIALOG_TRIGGER_SELECTOR)
    ?? area?.querySelector<HTMLButtonElement>('button')
  if (launcher === undefined || launcher === null) return
  void replay(launcher, label)
}


export function mountUsageFootCard(props: UsageFootCardProps): () => void {

  if (typeof document !== 'undefined' && document.querySelector(FOOT_CARD_SELECTOR) !== null) {
    return () => {}
  }
  const container = document.createElement('div')
  container.setAttribute('data-dsh-usage-foot-card', '')
  const root: Root = createRoot(container)
  root.render(createElement(UsageFootCard, props))


  const place = (): void => {
    const foot = footArea()
    if (foot === undefined) return
    const settings = foot.querySelector<HTMLElement>(SETTINGS_AREA_SELECTOR)
    if (settings !== null) {
      if (container.nextElementSibling !== settings) foot.insertBefore(container, settings)
      return
    }

    if (foot.lastElementChild !== container) foot.append(container)
  }
  place()
  const unsubscribeBody = subscribeBodyInvalidations(place)

  return () => {
    unsubscribeBody()
    root.unmount()
    container.remove()
  }
}
