import { hiddenUsagePartner, resolveUsagePartnerVisibility, type UsagePartnerVisibility } from '../core/partner.ts'
import { withIdentityEncoding } from './http.ts'

export const USAGE_PARTNER_CONFIG_URL = 'https://dsh-market.com/usage-partner.json'
const PARTNER_CONFIG_MAX_BYTES = 4096
const PARTNER_FETCH_TIMEOUT_MS = 5000

async function readPartnerJson(response: Response): Promise<unknown> {
  if (response.body === null) throw new Error('missing partner config body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > PARTNER_CONFIG_MAX_BYTES) {
      await reader.cancel()
      throw new Error('partner config too large')
    }
    text += decoder.decode(value, { stream: true })
  }
  text += decoder.decode()
  return JSON.parse(text)
}

async function discardPartnerResponse(response: Response): Promise<void> {
  if (response.body !== null) await response.body.cancel().catch(() => {})
}

export async function fetchUsagePartnerVisibility(
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<UsagePartnerVisibility> {
  try {
    const response = await fetchImpl(USAGE_PARTNER_CONFIG_URL, withIdentityEncoding({
      headers: { accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(PARTNER_FETCH_TIMEOUT_MS),
    }))
    const contentType = response.headers.get('content-type') ?? ''
    const contentLength = Number(response.headers.get('content-length') ?? '0')
    if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(contentType)) {
      await discardPartnerResponse(response)
      return hiddenUsagePartner()
    }
    if (Number.isFinite(contentLength) && contentLength > PARTNER_CONFIG_MAX_BYTES) {
      await discardPartnerResponse(response)
      return hiddenUsagePartner()
    }
    return resolveUsagePartnerVisibility(await readPartnerJson(response), now())
  } catch {
    return hiddenUsagePartner()
  }
}
