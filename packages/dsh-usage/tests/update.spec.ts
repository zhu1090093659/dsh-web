import { describe, expect, it, vi } from 'vitest'
import { isNewerRelease } from '../src/core/update.ts'
import { createUsageUpdateChecker, USAGE_UPDATE_CACHE_MS, USAGE_UPDATE_REGISTRY_URL } from '../src/host/update.ts'

function registryResponse(version: string): Response {
  return new Response(JSON.stringify({ version }), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('dsh-web release update check', () => {
  it('operator gets strict semver ordering and no reminder for malformed input', () => {
    // Given installed releases and registry candidates across semver boundaries
    // When the checker compares them
    // Then only a strictly newer valid release qualifies
    expect(isNewerRelease('0.4.34', '0.4.35')).toBe(true)
    expect(isNewerRelease('0.4.34', '0.5.0+build.1')).toBe(true)
    expect(isNewerRelease('0.4.34+build', '0.5.0')).toBe(true)
    expect(isNewerRelease('0.4.34', '0.4.34+build.1')).toBe(false)
    expect(isNewerRelease('0.4.34-rc.1', '0.4.34')).toBe(true)
    expect(isNewerRelease('0.4.34', '0.4.34-rc.1')).toBe(false)
    expect(isNewerRelease('0.4.34-9007199254740992', '0.4.34-9007199254740993')).toBe(true)
    expect(isNewerRelease('0.4.34', '0.04.35')).toBe(false)
    expect(isNewerRelease('0.4.34', '00.5.0')).toBe(false)
    expect(isNewerRelease('0.4.34', '0.5.0-01')).toBe(false)
    expect(isNewerRelease('0.4.34', ' v0.5.0 ')).toBe(false)
    expect(isNewerRelease('0.4.34', 'v0.5.0')).toBe(false)
    expect(isNewerRelease('0.4.34', 'not-a-version')).toBe(false)
  })

  it('operator gets a newer registry release with a one-hour cache', async () => {
    // Given a registry with a newer family release and a controllable clock
    let now = 1000
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => registryResponse('0.5.0'))
    const check = createUsageUpdateChecker({ current: '0.4.34', fetchImpl: fetchImpl as unknown as typeof fetch, now: () => now })
    // When the card checks twice inside the cache window and once at its exact expiry
    const first = await check()
    const second = await check()
    now += USAGE_UPDATE_CACHE_MS
    const third = await check()
    // Then the reminder survives until the TTL and only two registry requests leave the host
    expect(first).toEqual({ current: '0.4.34', latest: '0.5.0' })
    expect(second).toEqual(first)
    expect(third).toEqual(first)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(USAGE_UPDATE_REGISTRY_URL)
    expect(USAGE_UPDATE_CACHE_MS).toBe(60 * 60 * 1000)
  })

  it('operator gets no reminder during an outage and a retry after recovery', async () => {
    // Given a registry outage followed by recovery
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(registryResponse('0.4.35'))
    const check = createUsageUpdateChecker({ current: '0.4.34', fetchImpl: fetchImpl as unknown as typeof fetch })
    // When the card checks during and after the outage
    // Then no bogus reminder appears and a later check can discover the release
    expect(await check()).toEqual({ current: '0.4.34', latest: null })
    expect(await check()).toEqual({ current: '0.4.34', latest: '0.4.35' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('operator gets a fresh retry after a synchronous fetch failure', async () => {
    // Given a fetch adapter that throws before returning a promise and then recovers
    const fetchImpl = vi.fn()
      .mockImplementationOnce(() => { throw new Error('sync boom') })
      .mockResolvedValueOnce(registryResponse('0.5.0'))
    const check = createUsageUpdateChecker({ current: '0.4.34', fetchImpl: fetchImpl as unknown as typeof fetch })
    // When the checker fails synchronously and the user checks again
    // Then the settled single-flight does not block the recovery request
    expect(await check()).toEqual({ current: '0.4.34', latest: null })
    expect(await check()).toEqual({ current: '0.4.34', latest: '0.5.0' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('operator gets no one-hour cache for malformed successful responses', async () => {
    // Given a 200 response with an invalid version followed by a valid release
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(registryResponse('not-semver'))
      .mockResolvedValueOnce(registryResponse('0.5.0'))
    const check = createUsageUpdateChecker({ current: '0.4.34', fetchImpl: fetchImpl as unknown as typeof fetch })
    // When the malformed answer fails closed and the next check recovers
    // Then the invalid payload is not cached and the valid release is returned
    expect(await check()).toEqual({ current: '0.4.34', latest: null })
    expect(await check()).toEqual({ current: '0.4.34', latest: '0.5.0' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('operator gets one registry request for concurrent card checks', async () => {
    // Given three overlapping checks waiting on one registry response
    let resolveResponse: ((response: Response) => void) | undefined
    const fetchImpl = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>((resolve) => { resolveResponse = resolve }))
    const check = createUsageUpdateChecker({ current: '0.4.34', fetchImpl: fetchImpl as unknown as typeof fetch })
    const checks = [check(), check(), check()]
    await Promise.resolve()
    // When the shared request completes
    expect(fetchImpl).toHaveBeenCalledOnce()
    resolveResponse!(registryResponse('0.5.0'))
    // Then every caller receives the same release without duplicate traffic
    expect(await Promise.all(checks)).toEqual(Array.from({ length: 3 }, () => ({ current: '0.4.34', latest: '0.5.0' })))
  })

  it('operator gets cancelled non-OK bodies and fail-closed media or size rejection', async () => {
    // Given a streaming 503 body, a non-JSON answer, and an oversized manifest
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('unavailable')) },
      cancel() { cancelled = true },
    })
    const responses = [
      new Response(body, { status: 503, headers: { 'content-type': 'application/json' } }),
      new Response('{}', { status: 200, headers: { 'content-type': 'text/plain' } }),
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json', 'content-length': '65537' } }),
    ]
    // When each response is rejected
    // Then no reminder is produced and the streaming error body is released
    for (const response of responses) {
      const check = createUsageUpdateChecker({ current: '0.4.34', fetchImpl: (async () => response) as unknown as typeof fetch })
      expect(await check()).toEqual({ current: '0.4.34', latest: null })
    }
    expect(cancelled).toBe(true)
  })
})
