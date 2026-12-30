/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { HelpHint } from '../client/settings/HelpHint.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => { cleanup() })

describe('HelpHint', () => {
  it('renders no trigger when there is nothing to explain', () => {
    const { container } = render(<HelpHint content="" label="Help" />)
    expect(container.innerHTML).toBe('')
  })

  it('opens a body-portaled bubble on hover and closes it when the pointer leaves', () => {
    const { container } = render(<HelpHint content="Two or three words of context" label="Size help" />)
    const button = screen.getByRole('button', { name: 'Size help' })
    expect(container.querySelector('button')).toBe(button)
    expect(document.body.contains(button)).toBe(true)
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.mouseEnter(button.parentElement as HTMLElement)
    const tip = screen.getByRole('tooltip')
    expect(tip.textContent).toBe('Two or three words of context')
    expect(tip.parentElement).toBe(document.body)
    expect(tip.style.visibility).toBe('visible')
    expect(button.getAttribute('aria-describedby')).toBe(tip.id)

    fireEvent.mouseLeave(button.parentElement as HTMLElement)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('pins on click so pointer leave keeps it open, and closes on outside pointerdown', () => {
    render(
      <div>
        <button type="button">Outside</button>
        <HelpHint content="Pinned detail" label="Pin help" />
      </div>,
    )
    const button = screen.getByRole('button', { name: 'Pin help' })
    fireEvent.click(button)
    expect(screen.getByRole('tooltip').textContent).toBe('Pinned detail')

    fireEvent.mouseLeave(button.parentElement as HTMLElement)
    expect(screen.getByRole('tooltip').textContent).toBe('Pinned detail')

    fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside' }))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('unpins and closes on a second click, and dismisses on Escape without leaking to parent handlers', () => {
    let parentEscapes = 0
    render(
      <div onKeyDown={(event) => { if (event.key === 'Escape') parentEscapes += 1 }}>
        <HelpHint content="Escape closes only this bubble" label="Dismiss help" />
      </div>,
    )
    const button = screen.getByRole('button', { name: 'Dismiss help' })

    fireEvent.click(button)
    expect(screen.getByRole('tooltip').textContent).toBe('Escape closes only this bubble')
    fireEvent.click(button)
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.click(button)
    expect(screen.getByRole('tooltip').textContent).toBe('Escape closes only this bubble')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(parentEscapes).toBe(0)
  })

  it('aligns the bubble left edge under the trigger and clamps it inside the viewport', () => {
    const { unmount } = render(<HelpHint content="Aligned explanation bubble" label="Align help" />)
    const button = screen.getByRole('button', { name: 'Align help' })
    button.getBoundingClientRect = () => ({ x: 420, y: 300, left: 420, right: 436, top: 300, bottom: 316, width: 16, height: 16, toJSON: () => ({}) })

    fireEvent.click(button)
    expect(screen.getByRole('tooltip').style.left).toBe('420px')

    button.getBoundingClientRect = () => ({ x: 1255, y: 300, left: 1255, right: 1271, top: 300, bottom: 316, width: 16, height: 16, toJSON: () => ({}) })
    fireEvent.scroll(window)
    expect(Number.parseInt(screen.getByRole('tooltip').style.left, 10) <= window.innerWidth - 16).toBe(true)
    unmount()
  })

  it('does not trigger parent row click handlers when the help button is pressed', () => {
    let rowClicks = 0
    render(
      <div onClick={() => { rowClicks += 1 }}>
        <HelpHint content="Nested row explanation" label="Row help" />
      </div>,
    )
    const button = screen.getByRole('button', { name: 'Row help' })
    fireEvent.click(button)
    expect(screen.getByRole('tooltip').textContent).toBe('Nested row explanation')
    expect(rowClicks).toBe(0)
  })

  it('opens on keyboard focus, closes on blur, and stays open while reading inside the bubble', () => {
    render(<HelpHint content="Keyboard readable content" label="Keyboard help" />)
    const button = screen.getByRole('button', { name: 'Keyboard help' })

    fireEvent.focus(button)
    const tip = screen.getByRole('tooltip')
    fireEvent.mouseEnter(tip)
    fireEvent.mouseLeave(button.parentElement as HTMLElement, { relatedTarget: tip })
    expect(screen.getByRole('tooltip').textContent).toBe('Keyboard readable content')

    fireEvent.mouseLeave(tip)
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.focus(button)
    expect(screen.getByRole('tooltip').textContent).toBe('Keyboard readable content')
    fireEvent.blur(button)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('ignores automatic focus marked with data-dsh-automatic-focus and does not let it hold hover open', () => {
    render(<HelpHint content="Pairing help" label="Pairing help" />)
    const button = screen.getByRole('button', { name: 'Pairing help' })
    const wrap = button.parentElement as HTMLElement

    act(() => {
      button.setAttribute('data-dsh-automatic-focus', '')
      button.focus()
    })
    expect(document.activeElement).toBe(button)
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.mouseEnter(wrap)
    expect(screen.getByRole('tooltip').textContent).toBe('Pairing help')
    fireEvent.mouseLeave(wrap)
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(document.activeElement).toBe(button)

    act(() => { button.blur() })
    button.removeAttribute('data-dsh-automatic-focus')
    act(() => { button.focus() })
    expect(screen.getByRole('tooltip').textContent).toBe('Pairing help')
    act(() => { button.blur() })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})
