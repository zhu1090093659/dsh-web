/**
 * Keep one configuration write path and never expose credential values in responses.
 */
import {
  GITHUB_PROXY_MODES,
  GITHUB_SETUP_API_PREFIX,
  type GitHubConnectionReport,
  type GitHubProxyMode,
  type GitHubProxySettings,
  type GitHubProxyStatus,
  type GitHubSetupSummary,
} from '../core/setup.ts'
import type { GitHubRepoConfig } from '../core/types.ts'

const SETUP_FETCH_TIMEOUT_MS = 15_000

/** Resolve routes relative to the document so a GUI served under a sub-path reaches the same Host entry. */
const SETUP_PATH_PREFIX = GITHUB_SETUP_API_PREFIX.slice(1)

export interface GitHubSetupApi {
  status(): Promise<GitHubSetupSummary>
  test(target?: { owner?: string; repository?: string }): Promise<GitHubConnectionReport>
  setCredential(token: string): Promise<GitHubSetupSummary>
  clearCredential(): Promise<GitHubSetupSummary>
  listRepositories(): Promise<GitHubRepoConfig[]>
  writeRepositories(repositories: readonly GitHubRepoConfig[]): Promise<GitHubRepoConfig[]>
  setProxy(settings: GitHubProxySettings): Promise<GitHubSetupSummary>
}

export function createGitHubSetupApi(fetchImpl: typeof fetch = fetch): GitHubSetupApi {
  const call = async (path: string, init: RequestInit = {}): Promise<Record<string, unknown>> => {
    const response = await fetchImpl(SETUP_PATH_PREFIX + path, {
      ...init,
      ...(init.body === undefined ? {} : { headers: { 'content-type': 'application/json' } }),
      signal: AbortSignal.timeout(SETUP_FETCH_TIMEOUT_MS),
    })
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      payload = undefined
    }
    const body = typeof payload === 'object' && payload !== null ? payload as Record<string, unknown> : {}
    if (!response.ok || body.ok === false) {
      throw new Error(typeof body.error === 'string' && body.error !== '' ? body.error : 'the Host refused the request (' + String(response.status) + ')')
    }
    return body
  }

  const asHealth = (value: unknown): GitHubSetupSummary['health'] => {
    if (typeof value !== 'object' || value === null) return undefined
    const row = value as Record<string, unknown>
    if (typeof row.running !== 'boolean' || typeof row.inFlight !== 'boolean') return undefined
    return {
      running: row.running,
      inFlight: row.inFlight,
      ...(typeof row.lastSyncAt === 'number' ? { lastSyncAt: row.lastSyncAt } : {}),
      lastErrors: Array.isArray(row.lastErrors) ? row.lastErrors.filter((item): item is string => typeof item === 'string') : [],
      consecutiveEmptySyncs: typeof row.consecutiveEmptySyncs === 'number' ? row.consecutiveEmptySyncs : 0,
      ...(typeof row.staleSince === 'number' ? { staleSince: row.staleSince } : {}),
      ...(typeof row.staleAfterMs === 'number' ? { staleAfterMs: row.staleAfterMs } : {}),
    }
  }

    /** Fall back to `auto`, which matches hosts that predate the proxy field. */
  const asProxy = (value: unknown): GitHubProxyStatus => {
    const row = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
    const mode = GITHUB_PROXY_MODES.includes(row.mode as GitHubProxyMode) ? row.mode as GitHubProxyMode : 'auto'
    const source = row.source === 'env' || row.source === 'system' || row.source === 'custom' ? row.source : undefined
    return {
      mode,
      url: typeof row.url === 'string' ? row.url : '',
      ...(typeof row.effective === 'string' && row.effective !== '' ? { effective: row.effective } : {}),
      ...(source === undefined ? {} : { source }),
    }
  }

  const asSummary = (body: Record<string, unknown>): GitHubSetupSummary => {
    const credential = typeof body.credential === 'object' && body.credential !== null ? body.credential as GitHubSetupSummary['credential'] : undefined
    const health = asHealth(body.health)
    return {
      credential: credential ?? { configured: false, writable: false, envName: 'GITHUB_TOKEN' },
      repositories: Array.isArray(body.repositories) ? body.repositories as GitHubRepoConfig[] : [],
      running: body.running === true,
      settingsWritable: body.settingsWritable === true,
      proxy: asProxy(body.proxy),
      ...(health === undefined ? {} : { health }),
    }
  }

  return {
    async status() {
      return asSummary(await call('/status'))
    },
    async test(target = {}) {
      const body = await call('/test', { method: 'POST', body: JSON.stringify(target) })
      const report = body.report
      if (typeof report !== 'object' || report === null) throw new Error('the Host returned no test report')
      return report as GitHubConnectionReport
    },
    async setCredential(token) {
      return asSummary(await call('/credential', { method: 'POST', body: JSON.stringify({ token }) }))
    },
    async clearCredential() {
      return asSummary(await call('/credential', { method: 'DELETE' }))
    },
    async listRepositories() {
      const body = await call('/repositories')
      return Array.isArray(body.repositories) ? body.repositories as GitHubRepoConfig[] : []
    },
    async writeRepositories(repositories) {
      const body = await call('/repositories', { method: 'PUT', body: JSON.stringify({ repositories }) })
      return Array.isArray(body.repositories) ? body.repositories as GitHubRepoConfig[] : []
    },
    async setProxy(settings) {
      return asSummary(await call('/proxy', { method: 'PUT', body: JSON.stringify(settings) }))
    },
  }
}
