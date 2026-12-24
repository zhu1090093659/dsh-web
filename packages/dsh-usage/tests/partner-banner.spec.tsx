/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { PartnerBanner } from '../src/client/PartnerBanner.tsx'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => { resolve = accept })
  return { promise, resolve }
}

function response(value: unknown, ok = true) {
  return { ok, status: ok ? 200 : 503, json: async () => value }
}

function active(remainingMs = 120_000) {
  return response({ show: true, remainingMs })
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  Reflect.deleteProperty(document, 'visibilityState')
  document.documentElement.lang = ''
})

describe('PartnerBanner remote campaign lifecycle', () => {
  it('user stops seeing the banner when a later response reports show false', async () => {
    // Given a visible campaign whose next review is disabled by the server
    vi.useFakeTimers()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(active())
      .mockResolvedValue(response({ show: false, remainingMs: 0 }))
    vi.stubGlobal('fetch', fetchMock)
    document.documentElement.lang = 'zh'
    render(<PartnerBanner />)
    await flush()
    expect(screen.getByRole('complementary', { name: '赞助商' }).getAttribute('aria-label')).toBe('赞助商')
    // When the next review returns HTTP 200 with show false
    await act(async () => { vi.advanceTimersByTime(60_000) })
    await flush()
    // Then the boolean decision, not the HTTP status, removes the banner
    expect(screen.queryByRole('complementary', { name: '赞助商' })).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('user keeps the same banner node while a successful review is pending', async () => {
    // Given a visible campaign and a second review that has not answered
    vi.useFakeTimers()
    const pending = deferred<ReturnType<typeof active>>()
    const fetchMock = vi.fn().mockResolvedValueOnce(active()).mockImplementationOnce(() => pending.promise)
    vi.stubGlobal('fetch', fetchMock)
    document.documentElement.lang = 'zh'
    render(<PartnerBanner />)
    await flush()
    const banner = screen.getByRole('complementary', { name: '赞助商' })
    // When the review starts but remains pending
    await act(async () => { vi.advanceTimersByTime(60_000) })
    // Then the existing banner is never hidden or replaced while waiting
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('complementary', { name: '赞助商' })).toBe(banner)
    pending.resolve(active())
    await flush()
  })

  it('user sees the banner expire at the real deadline while the next review is pending', async () => {
    // Given thirty seconds remaining and no later review answer available
    vi.useFakeTimers()
    const pending = deferred<ReturnType<typeof active>>()
    const fetchMock = vi.fn().mockResolvedValueOnce(active(30_000)).mockImplementation(() => pending.promise)
    vi.stubGlobal('fetch', fetchMock)
    document.documentElement.lang = 'zh'
    render(<PartnerBanner />)
    await flush()
    // When the contractual deadline approaches and then passes before the next review
    await act(async () => { vi.advanceTimersByTime(29_999) })
    expect(screen.getByRole('complementary', { name: '赞助商' }).getAttribute('aria-label')).toBe('赞助商')
    await act(async () => { vi.advanceTimersByTime(1) })
    // Then only the actual deadline, not a fixed polling interval, hides the banner
    expect(screen.queryByRole('complementary', { name: '赞助商' })).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('user sees invalid response bodies remove an already visible banner', async () => {
    // Given a visible campaign followed by malformed or non-JSON responses
    vi.useFakeTimers()
    const invalid = [
      response(null),
      response({}),
      response({ show: 'true', remainingMs: 60_000 }),
      response({ show: true, remainingMs: 0 }),
      response({ show: false, remainingMs: 1 }),
      response({ show: true, remainingMs: -1 }),
      { ok: true, status: 200, json: async () => { throw new Error('not json') } },
    ]
    for (const next of invalid) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(active()).mockResolvedValueOnce(next))
      document.documentElement.lang = 'zh'
      const mounted = render(<PartnerBanner />)
      await flush()
      // When the next review returns the invalid response
      await act(async () => { vi.advanceTimersByTime(60_000) })
      await flush()
      // Then no malformed value can preserve the old authorization
      expect(screen.queryByRole('complementary', { name: '赞助商' })).toBeNull()
      mounted.unmount()
    }
  })

  it('operator requests the partner route without cache and with a twenty second timeout', () => {
    // Given a pending initial campaign request
    const controller = new AbortController()
    const timeout = vi.fn(() => controller.signal)
    vi.stubGlobal('AbortSignal', { timeout })
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<unknown>>(() => new Promise(() => {}))
    vi.stubGlobal('fetch', fetchMock)
    // When the banner loads its visibility
    render(<PartnerBanner />)
    // Then it uses the fixed same-origin route and bounded uncached request
    expect(fetchMock).toHaveBeenCalledWith('api/dsh-usage/partner', expect.objectContaining({ cache: 'no-store' }))
    expect(timeout).toHaveBeenCalledWith(20_000)
    const signal = fetchMock.mock.calls[0]?.[1]?.signal
    expect(signal).toBe(controller.signal)
  })

  it('user returning to a visible tab never gets a stale response over the latest campaign', async () => {
    // Given a second pending review and a third review triggered by visibility recovery
    vi.useFakeTimers()
    let visibility: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
    const second = deferred<ReturnType<typeof active>>()
    const third = deferred<ReturnType<typeof active>>()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(active())
      .mockImplementationOnce(() => second.promise)
      .mockImplementationOnce(() => third.promise)
    vi.stubGlobal('fetch', fetchMock)
    document.documentElement.lang = 'zh'
    render(<PartnerBanner />)
    await flush()
    await act(async () => { vi.advanceTimersByTime(60_000) })
    // When the page hides and then resumes with a newer campaign request
    visibility = 'hidden'
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(screen.queryByRole('complementary', { name: '赞助商' })).toBeNull()
    visibility = 'visible'
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    third.resolve(active())
    await flush()
    expect(screen.getByRole('complementary', { name: '赞助商' }).getAttribute('aria-label')).toBe('赞助商')
    // Then an older disabled response arriving late cannot override the latest active response
    second.resolve(response({ show: false, remainingMs: 0 }))
    await flush()
    expect(screen.getByRole('complementary', { name: '赞助商' }).getAttribute('aria-label')).toBe('赞助商')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('user closing the settings surface leaves no timer or visibility-triggered request', async () => {
    // Given a visible campaign with both refresh and expiry timers already scheduled
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockResolvedValue(active())
    vi.stubGlobal('fetch', fetchMock)
    document.documentElement.lang = 'zh'
    const mounted = render(<PartnerBanner />)
    await flush()
    expect(screen.getByRole('complementary', { name: '赞助商' }).getAttribute('aria-label')).toBe('赞助商')
    // When the settings surface unmounts with scheduled work still pending
    mounted.unmount()
    document.dispatchEvent(new Event('visibilitychange'))
    await act(async () => { vi.advanceTimersByTime(600_000) })
    // Then every existing timer and listener is disposed without an orphan request
    expect(vi.getTimerCount()).toBe(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
