import { describe, expect, it, vi } from 'vitest'
import { hiddenUsagePartner, resolveUsagePartnerVisibility } from '../src/core/partner.ts'
import { fetchUsagePartnerVisibility, USAGE_PARTNER_CONFIG_URL } from '../src/host/partner.ts'

const CONFIG = {
  version: 1,
  enabled: true,
  startsAt: '2026-12-21T00:00:00+08:00',
  endsAt: '2027-01-22T00:00:00+08:00',
}
const START = Date.parse(CONFIG.startsAt)
const END = Date.parse(CONFIG.endsAt)

describe('usage partner campaign window', () => {
  it('user keeps the banner throughout the active window until the real expiry', () => {
    // Given a server-enabled campaign and a clock inside its window
    const now = START + 60_000
    // When the host resolves the banner visibility
    const result = resolveUsagePartnerVisibility(CONFIG, now)
    // Then the banner remains visible until the contractual end, without a short lease
    expect(result).toEqual({ show: true, remainingMs: END - now })
  })

  it('operator includes the start instant and excludes the end instant', () => {
    // Given clocks immediately before, at, and after both campaign boundaries
    // When the host resolves each boundary
    // Then only the active half-open interval permits display
    expect(resolveUsagePartnerVisibility(CONFIG, START - 1)).toEqual(hiddenUsagePartner())
    expect(resolveUsagePartnerVisibility(CONFIG, START).show).toBe(true)
    expect(resolveUsagePartnerVisibility(CONFIG, END - 1)).toEqual({ show: true, remainingMs: 1 })
    expect(resolveUsagePartnerVisibility(CONFIG, END)).toEqual(hiddenUsagePartner())
  })

  it('operator accepts real leap days in either UTC or an explicit offset', () => {
    // Given campaign windows that begin on a real leap day
    const starts = ['2028-02-29T00:00:00Z', '2028-02-29T12:34:56+08:00']
    for (const startsAt of starts) {
      const config = { ...CONFIG, startsAt, endsAt: '2028-03-01T00:00:00Z' }
      const now = Date.parse(startsAt) + 1000
      // When the host resolves the campaign inside that window
      const result = resolveUsagePartnerVisibility(config, now)
      // Then the real calendar date remains valid with an exact remaining time
      expect(result).toEqual({ show: true, remainingMs: Date.parse(config.endsAt) - now })
    }
  })

  it('operator fails closed for a disabled, malformed, or ambiguous configuration', () => {
    // Given disabled and structurally invalid remote configurations
    const invalid = [
      { ...CONFIG, enabled: false },
      { ...CONFIG, version: 2 },
      { ...CONFIG, startsAt: '2026-12-21' },
      { ...CONFIG, startsAt: '2026-12-21T24:00:00Z' },
      { ...CONFIG, startsAt: '2027-02-01T00:00:00+08:00', endsAt: '2027-02-29T00:00:00+08:00' },
      { ...CONFIG, startsAt: '2027-02-01T00:00:00+08:00', endsAt: '2027-02-30T00:00:00+08:00' },
      { ...CONFIG, startsAt: '2100-02-01T00:00:00Z', endsAt: '2100-02-29T00:00:00Z' },
      { ...CONFIG, endsAt: 'not-a-date' },
      { ...CONFIG, startsAt: CONFIG.endsAt },
      null,
      [],
    ]
    // When each configuration is resolved during the nominal campaign
    // Then none can authorize the banner
    for (const value of invalid) expect(resolveUsagePartnerVisibility(value, START + 1)).toEqual(hiddenUsagePartner())
  })
})

describe('usage partner remote config fetch', () => {
  it('operator reads only the fixed market URL without using a cache', async () => {
    // Given a valid market response and an injected fetch
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(CONFIG), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    }))
    // When the host loads the campaign
    const result = await fetchUsagePartnerVisibility(fetchImpl, () => START + 1)
    // Then it authorizes display using only the fixed uncached endpoint
    expect(result.show).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe(USAGE_PARTNER_CONFIG_URL)
    expect(init).toMatchObject({ cache: 'no-store' })
    const headers = new Headers(init?.headers)
    expect(headers.get('accept')).toBe('application/json')
    expect(headers.get('accept-encoding')).toBe('identity')
  })

  it('user sees no banner for upstream status, media type, size, JSON, and transport failures', async () => {
    // Given upstream responses that violate each remote-config requirement
    const responses = [
      new Response(JSON.stringify(CONFIG), { status: 503, headers: { 'content-type': 'application/json' } }),
      new Response(JSON.stringify(CONFIG), { status: 200, headers: { 'content-type': 'text/plain' } }),
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json', 'content-length': '5000' } }),
      new Response('x'.repeat(5000), { status: 200, headers: { 'content-type': 'application/json' } }),
      new Response('{', { status: 200, headers: { 'content-type': 'application/json' } }),
    ]
    // When the host loads each invalid response
    // Then every failure produces the hidden decision
    for (const response of responses) {
      const result = await fetchUsagePartnerVisibility(vi.fn<typeof fetch>().mockResolvedValue(response), () => START + 1)
      expect(result).toEqual(hiddenUsagePartner())
    }
    const rejected = await fetchUsagePartnerVisibility(vi.fn<typeof fetch>().mockRejectedValue(new Error('offline')), () => START + 1)
    expect(rejected).toEqual(hiddenUsagePartner())
  })

  it('operator cancels response bodies rejected before streaming', async () => {
    // Given responses rejected by status, media type, or declared size
    const cases: ResponseInit[] = [
      { status: 503, headers: { 'content-type': 'application/json' } },
      { status: 200, headers: { 'content-type': 'text/plain' } },
      { status: 200, headers: { 'content-type': 'application/json', 'content-length': '5000' } },
    ]
    for (const init of cases) {
      let cancellations = 0
      const response = new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{}')) },
        cancel() { cancellations += 1 },
      }), init)
      // When the host rejects the response before reading its body
      const result = await fetchUsagePartnerVisibility(vi.fn<typeof fetch>().mockResolvedValue(response), () => START + 1)
      // Then it hides and releases the upstream body immediately
      expect(result).toEqual(hiddenUsagePartner())
      expect(cancellations).toBe(1)
    }
  })
})
