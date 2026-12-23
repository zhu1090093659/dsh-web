/** @vitest-environment jsdom */

import { StrictMode } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { singleFlight, useVisiblePolling } from '../src/client/visible-polling.ts'


class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = []
  readonly root: Element | Document | null = null
  readonly rootMargin = '0px'
  readonly thresholds = [0]
  readonly targets = new Set<Element>()
  private readonly callback: IntersectionObserverCallback

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback
    FakeIntersectionObserver.instances.push(this)
  }

  observe(target: Element): void {
    this.targets.add(target)
  }

  unobserve(target: Element): void {
    this.targets.delete(target)
  }
  disconnect(): void {
    this.targets.clear()
  }

  takeRecords(): IntersectionObserverEntry[] {
    return []
  }

  emit(target: Element, isIntersecting: boolean): void {
    const entry = { target, isIntersecting, intersectionRatio: isIntersecting ? 1 : 0 } as IntersectionObserverEntry
    this.callback([entry], this as unknown as IntersectionObserver)
  }
}


let visibility: DocumentVisibilityState = 'visible'


function setVisibility(next: DocumentVisibilityState): void {
  visibility = next
  document.dispatchEvent(new Event('visibilitychange'))
}


function Probe(props: { enabled: boolean; intervalMs: number; poll: () => void }) {
  const ref = useVisiblePolling<HTMLDivElement>(props.enabled, props.intervalMs, props.poll)
  return <div data-testid="poll-probe" ref={ref} />
}


beforeEach(() => {
  FakeIntersectionObserver.instances = []
  visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
})


afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, 'visibilityState')
})


describe('singleFlight', () => {
  it("operator's simultaneous overview reads share one in-flight request, and a later read starts fresh", async () => {
    // Given an overview transport that answers only when the test releases it
    const resolvers: Array<(value: number) => void> = []
    let loads = 0
    const read = singleFlight(() => {
      loads += 1
      return new Promise<number>((resolve) => { resolvers.push(resolve) })
    })

    // When two cards read at once, then a card reads again after the first answer
    const first = read()
    const second = read()
    await Promise.resolve()
    expect(second).toBe(first)
    expect(loads).toBe(1)
    expect(resolvers).toHaveLength(1)
    resolvers.shift()?.(11)
    await expect(first).resolves.toBe(11)
    const third = read()
    const fourth = read()
    await Promise.resolve()

    // Then only the concurrent pair was coalesced and the settled answer was not cached
    expect(fourth).toBe(third)
    expect(third).not.toBe(first)
    expect(loads).toBe(2)
    resolvers.shift()?.(22)
    await expect(third).resolves.toBe(22)
  })

  it("operator's overview recovers after a shared transport failure without sticky rejection", async () => {
    // Given an overview transport whose first attempt fails
    let attempts = 0
    let rejectFirst: ((reason: Error) => void) | undefined
    const read = singleFlight(() => {
      attempts += 1
      if (attempts === 1) return new Promise<number>((_resolve, reject) => { rejectFirst = reject })
      return Promise.resolve(7)
    })
    const first = read()
    const duplicate = read()
    await Promise.resolve()

    // When the shared request rejects and a later poll runs
    rejectFirst?.(new Error('offline'))
    await expect(first).rejects.toThrow('offline')
    await expect(duplicate).rejects.toThrow('offline')
    const retry = read()

    // Then the failed in-flight state is released and the retry reaches the transport
    await expect(retry).resolves.toBe(7)
    expect(attempts).toBe(2)
  })
})


describe('useVisiblePolling', () => {
  it("operator's visible card refreshes immediately and then once per interval without an observer", () => {
    // Given a visible document in a runtime without IntersectionObserver
    vi.useFakeTimers()
    const start = new Date('2026-01-01T00:00:00Z').getTime()
    vi.setSystemTime(start)
    const fired: number[] = []

    // When the card has been visible for two intervals
    render(<Probe enabled intervalMs={60_000} poll={() => { fired.push(Date.now()) }} />)
    expect(fired).toEqual([start])
    act(() => { vi.advanceTimersByTime(59_999) })
    expect(fired).toEqual([start])
    act(() => { vi.advanceTimersByTime(1) })
    act(() => { vi.advanceTimersByTime(60_000) })

    // Then the first poll is immediate and later polls keep the requested cadence
    expect(fired).toEqual([start, start + 60_000, start + 120_000])
  })

  it("operator's offscreen card stays quiet until it enters view, then pauses again on exit", () => {
    // Given IntersectionObserver and an element that has not reported as visible
    vi.useFakeTimers()
    const start = new Date('2026-01-01T00:00:00Z').getTime()
    vi.setSystemTime(start)
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
    const fired: number[] = []
    const view = render(<Probe enabled intervalMs={60_000} poll={() => { fired.push(Date.now()) }} />)
    const target = view.getByTestId('poll-probe')
    const observer = FakeIntersectionObserver.instances[0]
    expect(observer?.targets.has(target)).toBe(true)

    // When the card remains offscreen for two intervals, enters view, then leaves
    act(() => { vi.advanceTimersByTime(120_000) })
    expect(fired).toEqual([])
    act(() => { observer?.emit(target, true) })
    expect(fired).toEqual([start + 120_000])
    act(() => { vi.advanceTimersByTime(59_999) })
    expect(fired).toEqual([start + 120_000])
    act(() => { vi.advanceTimersByTime(1) })
    expect(fired).toEqual([start + 120_000, start + 180_000])
    act(() => { observer?.emit(target, false) })
    act(() => { vi.advanceTimersByTime(120_000) })
    expect(fired).toEqual([start + 120_000, start + 180_000])

    // Then re-entering after a full interval refreshes once more
    act(() => { observer?.emit(target, true) })
    expect(fired).toEqual([start + 120_000, start + 180_000, start + 300_000])
  })

  it("operator's card briefly scrolled out and back resumes its remaining interval without an extra read", () => {
    // Given a visible observed card with one poll already made
    vi.useFakeTimers()
    const start = new Date('2026-01-01T00:00:00Z').getTime()
    vi.setSystemTime(start)
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
    const fired: number[] = []
    const view = render(<Probe enabled intervalMs={60_000} poll={() => { fired.push(Date.now()) }} />)
    const target = view.getByTestId('poll-probe')
    const observer = FakeIntersectionObserver.instances[0]
    act(() => { observer?.emit(target, true) })
    expect(fired).toEqual([start])

    // When it leaves for five seconds after ten seconds and comes back
    act(() => { vi.advanceTimersByTime(10_000) })
    act(() => { observer?.emit(target, false) })
    act(() => { vi.advanceTimersByTime(5_000) })
    act(() => { observer?.emit(target, true) })
    expect(fired).toEqual([start])
    act(() => { vi.advanceTimersByTime(44_999) })
    expect(fired).toEqual([start])
    act(() => { vi.advanceTimersByTime(1) })

    // Then the next poll lands on the original cadence rather than on each intersection change
    expect(fired).toEqual([start, start + 60_000])
  })

  it("operator's card pauses while the document is hidden and catches up when the stale tab returns", () => {
    // Given a visible card that already loaded at the starting instant
    vi.useFakeTimers()
    const start = new Date('2026-01-01T00:00:00Z').getTime()
    vi.setSystemTime(start)
    const fired: number[] = []
    render(<Probe enabled intervalMs={60_000} poll={() => { fired.push(Date.now()) }} />)
    expect(fired).toEqual([start])

    // When the document hides for longer than one interval and later returns
    act(() => { setVisibility('hidden') })
    act(() => { vi.advanceTimersByTime(120_000) })
    expect(fired).toEqual([start])
    act(() => { setVisibility('visible') })
    expect(fired).toEqual([start, start + 120_000])

    // Then a brief second hide neither polls nor drops the remaining interval
    act(() => { vi.advanceTimersByTime(5_000) })
    act(() => { setVisibility('hidden') })
    act(() => { vi.advanceTimersByTime(10_000) })
    act(() => { setVisibility('visible') })
    expect(fired).toEqual([start, start + 120_000])
    act(() => { vi.advanceTimersByTime(44_999) })
    expect(fired).toEqual([start, start + 120_000])
    act(() => { vi.advanceTimersByTime(1) })
    expect(fired).toEqual([start, start + 120_000, start + 180_000])
  })

  it("operator opening a hidden tab gets no initial read until the document becomes visible", () => {
    // Given a document that is hidden before the card mounts
    vi.useFakeTimers()
    const start = new Date('2026-01-01T00:00:00Z').getTime()
    vi.setSystemTime(start)
    visibility = 'hidden'
    const fired: number[] = []

    // When the hidden document waits and then becomes visible
    render(<Probe enabled intervalMs={60_000} poll={() => { fired.push(Date.now()) }} />)
    act(() => { vi.advanceTimersByTime(120_000) })
    expect(fired).toEqual([])
    act(() => { setVisibility('visible') })

    // Then the first read happens on visibility and the next one follows the interval
    expect(fired).toEqual([start + 120_000])
    act(() => { vi.advanceTimersByTime(60_000) })
    expect(fired).toEqual([start + 120_000, start + 180_000])
  })

  it("operator disabling or unmounting the card stops its scheduled reads", () => {
    // Given a running card polling every minute
    vi.useFakeTimers()
    const start = new Date('2026-01-01T00:00:00Z').getTime()
    vi.setSystemTime(start)
    const fired: number[] = []
    const poll = (): void => { fired.push(Date.now()) }
    const view = render(<Probe enabled intervalMs={60_000} poll={poll} />)
    expect(fired).toEqual([start])

    // When the plugin switches off, two intervals pass, and it switches back on
    view.rerender(<Probe enabled={false} intervalMs={60_000} poll={poll} />)
    act(() => { vi.advanceTimersByTime(120_000) })
    expect(fired).toEqual([start])
    view.rerender(<Probe enabled intervalMs={60_000} poll={poll} />)
    expect(fired).toEqual([start, start + 120_000])

    // Then a brief disable and re-enable starts a fresh active period immediately, and unmounting releases the timer
    view.rerender(<Probe enabled={false} intervalMs={60_000} poll={poll} />)
    act(() => { vi.advanceTimersByTime(5_000) })
    view.rerender(<Probe enabled intervalMs={60_000} poll={poll} />)
    expect(fired).toEqual([start, start + 120_000, start + 125_000])
    view.unmount()
    act(() => { vi.advanceTimersByTime(120_000) })
    expect(fired).toEqual([start, start + 120_000, start + 125_000])
  })

  it("operator's StrictMode remount reuses the fresh read instead of sending it twice", () => {
    // Given a card mounted under React StrictMode
    vi.useFakeTimers()
    const start = new Date('2026-01-01T00:00:00Z').getTime()
    vi.setSystemTime(start)
    const fired: number[] = []

    // When StrictMode runs its extra effect setup and cleanup
    render(<StrictMode><Probe enabled intervalMs={60_000} poll={() => { fired.push(Date.now()) }} /></StrictMode>)

    // Then only one immediate read and one live timer remain
    expect(fired).toEqual([start])
    act(() => { vi.advanceTimersByTime(60_000) })
    expect(fired).toEqual([start, start + 60_000])
  })
})
