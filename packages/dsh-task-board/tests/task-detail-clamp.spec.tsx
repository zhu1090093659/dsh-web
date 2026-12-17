// @vitest-environment jsdom
// jsdom has no layout engine, so the tests stub the scrollHeight signal the component reads.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClampedMarkdown } from '../src/client/board/ClampedMarkdown.tsx'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => { root.unmount() })
  }
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

async function renderClamp(source: string): Promise<{ container: HTMLElement; rerender: (next: string) => Promise<void> }> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () => { root.render(<ClampedMarkdown source={source} />) })
  return {
    container,
    rerender: async (next: string) => { await act(async () => { root.render(<ClampedMarkdown source={next} />) }) },
  }
}

function stubContentHeight(px: number): { set: (next: number) => void } {
  const spy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(px) // test-standards-allow: jsdom has no layout engine, so the one geometry signal the component consumes (scrollHeight) is stubbed at the prototype
  return { set: (next: number) => { spy.mockReturnValue(next) } }
}

function clampState(container: HTMLElement): string | null {
  return container.querySelector('[data-clamped]')?.getAttribute('data-clamped') ?? null
}

function toggleOf(container: HTMLElement): HTMLButtonElement | null {
  return container.querySelector('button')
}

describe('clamped detail markdown', () => {
  it('user reading a short text sees the full body and no toggle', async () => {
    // Given content that fits the clamp (no layout height in jsdom means no overflow)
    // When the body renders
    const { container } = await renderClamp('short note')

    // Then the text is rendered, unclamped, and no expand toggle is offered
    expect(container.textContent).toContain('short note')
    expect(clampState(container)).toBe('false')
    expect(toggleOf(container)).toBeNull()
  })

  it('user reading an overflowing text gets a collapsed body and can expand and re-collapse it', async () => {
    // Given content taller than the clamp
    stubContentHeight(500)

    // When the body renders
    const { container } = await renderClamp('a very long text')

    // Then it starts clamped, with the toggle offered in the collapsed state
    expect(clampState(container)).toBe('true')
    const toggle = toggleOf(container) as HTMLButtonElement
    expect(toggle.textContent).toBe('展开全文')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    await act(async () => { toggle.click() })

    expect(clampState(container)).toBe('false')
    expect(toggle.textContent).toBe('收起')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')

    await act(async () => { toggle.click() })

    expect(clampState(container)).toBe('true')
    expect(toggle.textContent).toBe('展开全文')
  })

  it('user expanding a long text gets it scrolling inside a cap instead of growing the panel', async () => {
    // Given content taller than the clamp
    stubContentHeight(5000)
    const { container } = await renderClamp('a very long text')
    const body = (): HTMLElement => container.querySelector('[data-clamped]') as HTMLElement

    // When the reader expands it
    expect(body().getAttribute('data-expanded')).toBe('false')
    await act(async () => { toggleOf(container)!.click() })

    // Then the body is marked expanded for the scrolling cap, and the collapse toggle stays offered
    expect(body().getAttribute('data-expanded')).toBe('true')
    expect(toggleOf(container)?.textContent).toBe('收起')
  })

  it('user opening a different task starts clamped again even after expanding', async () => {
    // Given an expanded long text
    stubContentHeight(500)
    const { container, rerender } = await renderClamp('first long text')
    await act(async () => { toggleOf(container)!.click() })
    expect(clampState(container)).toBe('false')

    // When the detail view switches to another long text
    await rerender('second long text')

    // Then the new text starts clamped again with the toggle collapsed
    expect(clampState(container)).toBe('true')
    expect(container.textContent).toContain('second long text')
    expect(toggleOf(container)?.textContent).toBe('展开全文')
  })

  it('user opening a short text after a long one loses the toggle entirely', async () => {
    // Given a rendered long text with its toggle
    const height = stubContentHeight(500)
    const { container, rerender } = await renderClamp('a very long text')
    expect(toggleOf(container)?.textContent).toBe('展开全文')

    // When the content shrinks below the clamp
    height.set(40)
    await rerender('short')

    // Then the body renders unclamped and the toggle disappears
    expect(clampState(container)).toBe('false')
    expect(toggleOf(container)).toBeNull()
  })
})
