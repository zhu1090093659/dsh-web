import { createRequire } from 'node:module'
import { isNewerRelease, isReleaseVersion, type UsageUpdateView } from '../core/update.ts'
import { withIdentityEncoding } from './http.ts'

export const USAGE_UPDATE_REGISTRY_URL = 'https://registry.npmjs.org/@linxin666%2Fdsh-web-all/latest'
export const USAGE_UPDATE_CACHE_MS = 6 * 60 * 60 * 1000
const REGISTRY_TIMEOUT_MS = 5000
const REGISTRY_MAX_BYTES = 64 * 1024

interface CheckerOptions {
  current?: string
  fetchImpl?: typeof fetch
  now?: () => number
  cacheMs?: number
}

function installedFamilyVersion(): string {
  const manifest = createRequire(import.meta.url)('@linxin666/dsh-usage/package.json') as { version?: unknown }
  if (typeof manifest.version !== 'string') throw new Error('missing dsh-usage package version')
  return manifest.version
}

async function discardRegistryResponse(response: Response): Promise<void> {
  if (response.body !== null) await response.body.cancel().catch(() => {})
}

async function readRegistryJson(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type') ?? ''
  const contentLength = Number(response.headers.get('content-length') ?? '0')
  if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(contentType) || (Number.isFinite(contentLength) && contentLength > REGISTRY_MAX_BYTES)) {
    await discardRegistryResponse(response)
    return undefined
  }
  if (response.body === null) return undefined
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > REGISTRY_MAX_BYTES) {
      await reader.cancel()
      throw new Error('registry manifest too large')
    }
    text += decoder.decode(value, { stream: true })
  }
  text += decoder.decode()
  return JSON.parse(text)
}

export function createUsageUpdateChecker(options: CheckerOptions = {}): () => Promise<UsageUpdateView> {
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? Date.now
  const cacheMs = options.cacheMs ?? USAGE_UPDATE_CACHE_MS
  let cached: { at: number; value: UsageUpdateView } | undefined
  let pending: Promise<UsageUpdateView> | undefined

  const load = async (): Promise<UsageUpdateView> => {
    let current = ''
    try {
      current = options.current ?? installedFamilyVersion()
      if (!isReleaseVersion(current)) return { current, latest: null }
      const response = await fetchImpl(USAGE_UPDATE_REGISTRY_URL, withIdentityEncoding({
        headers: { accept: 'application/json' },
        cache: 'no-store',
        signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
      }))
      const body = await readRegistryJson(response)
      if (body === null || typeof body !== 'object') return { current, latest: null }
      const candidate = (body as { version?: unknown }).version
      if (typeof candidate !== 'string' || !isReleaseVersion(candidate)) return { current, latest: null }
      const value = { current, latest: isNewerRelease(current, candidate) ? candidate : null }
      cached = { at: now(), value }
      return value
    } catch {
      return { current, latest: null }
    }
  }

  return async (): Promise<UsageUpdateView> => {
    if (cached !== undefined && now() - cached.at < cacheMs) return cached.value
    if (pending !== undefined) return pending
    pending = Promise.resolve().then(load).finally(() => { pending = undefined })
    return pending
  }
}

export const checkUsageUpdate = createUsageUpdateChecker()
