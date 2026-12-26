/** @vitest-environment jsdom */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { USAGE_UPDATE_POLL_MS, UsageUpdateNotice } from '../src/client/UsageUpdateNotice.tsx'

function updateResponse(latest: string | null): Response {
  return new Response(JSON.stringify({ current: '0.4.34', latest }), { status: 200, headers: { 'content-type': 'application/json' } })
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, 'visibilityState')
})

describe('UsageUpdateNotice', () => {
  it('user sees an actionable release-notes link after the host reports a newer version', async () => {
    // Given a host that found dsh-web 0.5.0
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => updateResponse('0.5.0'))
    vi.stubGlobal('fetch', fetchImpl)
    // When the expanded usage card mounts the notice
    render(<UsageUpdateNotice />)
    // Then the user sees the version and can open its release notes in a new tab
    const link = await screen.findByRole('link', { name: '查看 dsh-web v0.5.0 发布说明' })
    expect(link.textContent).toBe('dsh-web v0.5.0 可更新')
    expect(link.getAttribute('href')).toBe('https://github.com/zhu1090093659/dsh-web/releases/latest')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('api/dsh-usage/update')
  })

  it('user sees no reminder when the installed release is current', async () => {
    // Given a host response with no newer release
    vi.stubGlobal('fetch', vi.fn(async () => updateResponse(null)))
    // When the check settles
    render(<UsageUpdateNotice />)
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledOnce())
    await act(async () => { await Promise.resolve() })
    // Then the usage card keeps its original quiet layout
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('user sees no reminder for invalid or non-newer version strings', async () => {
    // Given same-origin responses carrying empty, malformed, same, older, and loosely formatted versions
    // When each response settles in a newly mounted notice
    // Then none is trusted enough to render a release link
    for (const latest of ['', 'broken', '0.4.34', '0.4.33', ' v0.5.0 ']) {
      const fetchImpl = vi.fn(async () => updateResponse(latest))
      vi.stubGlobal('fetch', fetchImpl)
      const view = render(<UsageUpdateNotice />)
      await waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
      await act(async () => { await Promise.resolve() })
      expect(screen.queryByRole('link')).toBeNull()
      view.unmount()
    }
  })

  it('user gets a one-hour recheck after a delayed visibility recovery', async () => {
    // Given a mounted card whose one-hour tick passes while the document is hidden
    vi.useFakeTimers()
    vi.setSystemTime(0)
    let visibility: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
    const fetchImpl = vi.fn(async () => updateResponse(null))
    vi.stubGlobal('fetch', fetchImpl)
    const view = render(<UsageUpdateNotice />)
    await act(async () => { await Promise.resolve() })
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(USAGE_UPDATE_POLL_MS).toBe(60 * 60 * 1000)
    visibility = 'hidden'
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_POLL_MS + 300_000) })
    expect(fetchImpl).toHaveBeenCalledOnce()
    // When visibility returns five minutes late and the next full interval elapses
    visibility = 'visible'
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => { await Promise.resolve() })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_POLL_MS - 1) })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    // Then the next check stays on the recovered phase and unmount cancels it
    view.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_POLL_MS) })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('user sees no reminder for transport and malformed-response failures', async () => {
    // Given a failed request and a response with an invalid wire shape
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ current: 42 }), { status: 200 }))
    vi.stubGlobal('fetch', fetchImpl)
    // When both checks settle
    const first = render(<UsageUpdateNotice />)
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
    first.unmount()
    render(<UsageUpdateNotice />)
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2))
    await act(async () => { await Promise.resolve() })
    // Then neither produces an update link or user-facing error
    expect(screen.queryByRole('link')).toBeNull()
  })
})
