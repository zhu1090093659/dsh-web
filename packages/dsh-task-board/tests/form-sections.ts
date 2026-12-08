import { act } from 'react'

export function openFormSection(container: HTMLElement, title: string): HTMLButtonElement {
  const header = [...container.querySelectorAll<HTMLButtonElement>('[data-dsh-part="form-section"] > button')]
    .find(button => (button.textContent ?? '').startsWith(title))
  if (header === undefined) throw new Error(`no form region titled ${title}`)
  if (header.getAttribute('aria-expanded') !== 'true') {
    act(() => { header.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  }
  return header
}
