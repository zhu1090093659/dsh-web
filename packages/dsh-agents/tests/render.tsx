import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import type { ReactElement } from 'react'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

export interface Mounted {
  container: HTMLElement
  root: Root
}

const roots: Root[] = []

export function mount(element: ReactElement): Mounted {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => { root.render(element) })
  return { container, root }
}

export async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

export function unmount(mounted: Mounted): void {
  const index = roots.indexOf(mounted.root)
  if (index >= 0) roots.splice(index, 1)
  act(() => { mounted.root.unmount() })
  mounted.container.remove()
}

export function click(element: Element): void {
  act(() => { (element as HTMLElement).click() })
}

export function buttonByText(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(button => button.textContent === label)
  if (found === undefined) throw new Error('no button labelled ' + label)
  return found
}

export function typeInto(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
  act(() => {
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

export function selectOption(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
  act(() => {
    setter?.call(select, value)
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

export function unmountAll(): void {
  for (const root of roots.splice(0)) act(() => { root.unmount() })
  document.body.replaceChildren()
}

export function helpButtonFor(container: ParentNode, ariaLabel: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button[data-help-hint]')).find(button => button.getAttribute('aria-label') === ariaLabel)
  if (found === undefined) throw new Error('no help trigger labelled ' + ariaLabel)
  const ancestor = found.parentElement?.closest('label, button')
  if (ancestor != null) throw new Error('help trigger nested inside label or button: ' + ancestor.tagName)
  return found as HTMLButtonElement
}

export function activeTooltip(): HTMLElement {
  const tips = document.body.querySelectorAll('[role="tooltip"]')
  if (tips.length !== 1) throw new Error('expected one tooltip in document.body, found ' + tips.length)
  return tips[0] as HTMLElement
}
