/**
 * React has no testing-library dependency here; wrap every state change in
 * act() so assertions observe the settled tree without React warnings.
 */
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'

export interface RenderedTree {
  readonly container: HTMLElement
  rerender(element: ReactElement): void
  unmount(): void
}

export function render(element: ReactElement): RenderedTree {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(element)
  })
  return {
    container,
    rerender(next: ReactElement): void {
      act(() => {
        root.render(next)
      })
    },
    unmount(): void {
      act(() => {
        root.unmount()
      })
      container.remove()
    },
  }
}

export function actOn(run: () => void): void {
  act(run)
}
