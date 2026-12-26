import { act } from 'react'

export function helpHintButton(scope: ParentNode, label: string): HTMLButtonElement {
  const matches = [...scope.querySelectorAll<HTMLButtonElement>('button[data-help-hint]')]
    .filter(node => node.getAttribute('aria-label') === label)
  if (matches.length !== 1) throw new Error(`expected one help hint "${label}", found ${matches.length}`)
  return matches[0]!
}

export function closeHelpHints(): void {
  if (document.querySelector('button[data-help-hint][data-open="true"]') === null) return
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  })
}

export function openHelpHint(scope: ParentNode, label: string): HTMLElement {
  const button = helpHintButton(scope, label)
  if (button.getAttribute('data-open') !== 'true') act(() => { button.click() })
  const id = button.getAttribute('aria-describedby')
  const tip = id === null ? null : document.getElementById(id)
  if (tip === null) throw new Error(`help tooltip "${label}" did not open`)
  return tip
}
