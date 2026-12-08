import { act } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RangeBubble } from '../client/settings/RangeBubble.tsx'

// React requires this flag for synchronous act() flushing in this test environment.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OPEN_DELAY_MS = 220
const CLOSE_DELAY_MS = 200

interface BubbleHandles {
  container: HTMLElement
  anchor: HTMLElement
  precise: HTMLInputElement
  inputs: number[]
  commits: number[]
}

function requiredElement(container: HTMLElement, selector: string): HTMLElement {
  const node = container.querySelector(selector)
  if (!(node instanceof HTMLElement)) throw new Error(`the bubble rendered no ${selector}`)
  return node
}

function requiredInput(container: HTMLElement, selector: string): HTMLInputElement {
  const node = container.querySelector(selector)
  if (!(node instanceof HTMLInputElement)) throw new Error(`the bubble rendered no ${selector}`)
  return node
}

function renderBubble(options: { value?: number, label?: string, disabled?: boolean } = {}): BubbleHandles {
  const inputs: number[] = []
  const commits: number[] = []
  const view = render(
    <RangeBubble
      min={0}
      max={100}
      step={1}
      value={options.value ?? 10}
      label={options.label ?? 'Size'}
      disabled={options.disabled}
      onInput={(value: number) => { inputs.push(value) }}
      onCommit={(value: number) => { commits.push(value) }}
    >
      <input type="text" aria-label="Precise size" defaultValue="10" />
    </RangeBubble>,
  )
  const anchor = view.container.firstElementChild
  if (!(anchor instanceof HTMLElement)) throw new Error('the bubble rendered no anchor')
  return {
    container: view.container,
    anchor,
    precise: requiredInput(view.container, 'input[type="text"]'),
    inputs,
    commits,
  }
}

function sliderOf(container: HTMLElement): HTMLInputElement {
  return requiredInput(container, 'input[type="range"]')
}

function isOpen(container: HTMLElement): boolean {
  return requiredElement(container, '[data-side]').hasAttribute('data-open')
}

function advance(ms: number): void {
  act(() => { vi.advanceTimersByTime(ms) })
}

function restPointerOn(anchor: HTMLElement): void {
  fireEvent.pointerOver(anchor)
}

function movePointerOff(anchor: HTMLElement): void {
  fireEvent.pointerOut(anchor)
}

function focusControl(precise: HTMLInputElement): void {
  act(() => { precise.focus() })
}

function blurControl(precise: HTMLInputElement): void {
  act(() => { precise.blur() })
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('coarse range bubble', () => {
  it('user resting the pointer on the control sees the bubble only after the rest delay', () => {
    const view = renderBubble()
    expect(isOpen(view.container)).toBe(false)

    restPointerOn(view.anchor)

    advance(OPEN_DELAY_MS - 1)
    expect(isOpen(view.container)).toBe(false)

    advance(1)
    expect(isOpen(view.container)).toBe(true)
    expect(sliderOf(view.container).tabIndex).toBe(0)
    expect([sliderOf(view.container).min, sliderOf(view.container).max, sliderOf(view.container).step])
      .toEqual(['0', '100', '1'])
    expect(sliderOf(view.container).getAttribute('aria-label')).toBe('Size')
    expect(requiredElement(view.container, '[data-side]').getAttribute('data-side')).toBe('below')
  })

  it('user focusing the control raises the bubble without waiting for a rest', () => {
    const view = renderBubble()
    expect(isOpen(view.container)).toBe(false)

    focusControl(view.precise)

    advance(1)
    expect(isOpen(view.container)).toBe(true)
  })

  it('user leaving a control that holds no focus sees the bubble close after the grace period', () => {
    const view = renderBubble()
    restPointerOn(view.anchor)
    advance(OPEN_DELAY_MS)
    expect(isOpen(view.container)).toBe(true)

    movePointerOff(view.anchor)

    advance(CLOSE_DELAY_MS - 1)
    expect(isOpen(view.container)).toBe(true)
    advance(1)
    expect(isOpen(view.container)).toBe(false)
  })

  it('user who leaves the control while it holds focus keeps the bubble until focus moves on', () => {
    const view = renderBubble()
    focusControl(view.precise)
    advance(1)
    expect(isOpen(view.container)).toBe(true)

    movePointerOff(view.anchor)
    advance(CLOSE_DELAY_MS * 2)

    expect(isOpen(view.container)).toBe(true)

    blurControl(view.precise)
    advance(CLOSE_DELAY_MS)

    expect(isOpen(view.container)).toBe(false)
  })

  it('user dragging the thumb keeps the bubble up after the pointer strays, reporting the live value', () => {
    const view = renderBubble()
    restPointerOn(view.anchor)
    advance(OPEN_DELAY_MS)
    fireEvent.pointerDown(sliderOf(view.container))

    movePointerOff(view.anchor)
    advance(CLOSE_DELAY_MS * 2)
    fireEvent.change(sliderOf(view.container), { target: { value: '40' } })

    expect(isOpen(view.container)).toBe(true)
    expect(view.inputs).toEqual([40])
    expect(view.commits).toEqual([])
    expect(sliderOf(view.container).value).toBe('40')
  })

  it('user releasing the thumb has the value committed once and the bubble then drains', () => {
    const view = renderBubble()
    restPointerOn(view.anchor)
    advance(OPEN_DELAY_MS)
    fireEvent.pointerDown(sliderOf(view.container))
    movePointerOff(view.anchor)
    fireEvent.change(sliderOf(view.container), { target: { value: '40' } })

    fireEvent.pointerUp(sliderOf(view.container))

    expect(view.inputs).toEqual([40])
    expect(view.commits).toEqual([40])

    advance(CLOSE_DELAY_MS)
    expect(isOpen(view.container)).toBe(false)
  })

  it('user pressing an arrow key on the slider has the value committed once', () => {
    const view = renderBubble()
    restPointerOn(view.anchor)
    advance(OPEN_DELAY_MS)

    fireEvent.keyDown(sliderOf(view.container), { key: 'ArrowRight' })
    fireEvent.change(sliderOf(view.container), { target: { value: '15' } })
    fireEvent.keyUp(sliderOf(view.container), { key: 'ArrowRight' })

    expect(view.inputs).toEqual([15])
    expect(view.commits).toEqual([15])
  })

  it('user on a disabled control never gets a bubble', () => {
    const view = renderBubble({ disabled: true })

    restPointerOn(view.anchor)
    focusControl(view.precise)
    advance(OPEN_DELAY_MS * 2)

    expect(isOpen(view.container)).toBe(false)
    expect(sliderOf(view.container).disabled).toBe(true)
  })

  it('user with a stored value beyond the range sees the thumb parked at the nearer end', () => {
    const view = renderBubble({ value: 500 })

    restPointerOn(view.anchor)
    advance(OPEN_DELAY_MS)

    expect(isOpen(view.container)).toBe(true)
    expect(sliderOf(view.container).value).toBe('100')
  })
})