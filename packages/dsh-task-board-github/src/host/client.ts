/**
 * Run only in the Host process; credentials never reach the browser or an agent.
 */

import type { GitHubCheckRunPayload, GitHubCommentPayload, GitHubIssuePayload, GitHubPullRequestPayload } from '../core/types.ts'
import { createProxyFetch, resolveProxyUrl, type ProxyConfiguration } from './proxy.ts'

/** Proxy resolution must use the same destination the client dials. */
export const GITHUB_API_BASE_URL = 'https://api.github.com'

/** Bound every request because one sync pass makes many sequential calls. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly endpoint?: string,
  ) {
    super(message)
    this.name = 'GitHubApiError'
  }
}

export class GitHubTimeoutError extends Error {
  constructor(
    readonly timeoutMs: number,
    readonly endpoint: string,
  ) {
    super(`GitHub request timed out after ${String(timeoutMs)}ms: ${endpoint}`)
    this.name = 'GitHubTimeoutError'
  }
}

export class GitHubTransportError extends Error {
  constructor(
    readonly endpoint: string,
    readonly reason: string,
  ) {
    super('GitHub request failed (network): ' + reason + ': ' + endpoint)
    this.name = 'GitHubTransportError'
  }
}

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'])

/** Retry only idempotent methods because a transport failure does not prove the request was not applied. */
function isIdempotentMethod(method: string): boolean {
  return IDEMPOTENT_METHODS.has(method.toUpperCase())
}

export const TRANSPORT_ATTEMPTS = 2

export const TRANSPORT_RETRY_DELAY_MS = 250

/** Retry transport failures only; timeouts and GitHub refusals are final. */
function isRetryableTransportError(error: unknown): boolean {
  if (error instanceof GitHubTimeoutError) return false
  if (error instanceof GitHubApiError) return false
  if (error instanceof Error && error.name === 'AbortError') return false
  return error instanceof Error
}

function transportReason(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = (error as { cause?: unknown }).cause
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code
    if (typeof code === 'string' && code !== '') return error.message + ' (' + code + ')'
    if (cause.message !== '') return error.message + ': ' + cause.message
  }
  return error.message
}

export interface GitHubClientOptions {
  token?: string
  tokenEnv?: string
  baseUrl?: string
  fetch?: typeof fetch
  env?: Record<string, string | undefined>
  proxyUrl?: string
  useEnvironmentProxy?: boolean
    /** Zero or less disables the request bound and can wedge background polling. */
  requestTimeoutMs?: number
}

/** An already-resolved proxy must not be re-read from the environment. */
export function proxyClientOptions(configuration: ProxyConfiguration | undefined): { proxyUrl?: string; useEnvironmentProxy?: boolean } {
  if (configuration === undefined) return {}
  return { proxyUrl: configuration.url, useEnvironmentProxy: false }
}

export class GitHubApiClient {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly tokenEnv: string
  private readonly explicitToken?: string
  private readonly env: Record<string, string | undefined>
  private readonly requestTimeoutMs: number
  readonly proxyUrl: string | undefined
  private liveToken: string | undefined

  constructor(options: GitHubClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? GITHUB_API_BASE_URL).replace(/\/+$/, '')
    this.env = options.env ?? process.env
    this.proxyUrl = options.proxyUrl
      ?? (options.useEnvironmentProxy === false ? undefined : resolveProxyUrl(this.baseUrl, this.env))
        // An injected fetch owns transport, so tests remain offline and bypass proxy wrapping.
    this.fetchImpl = options.fetch
      ?? (this.proxyUrl === undefined ? globalThis.fetch : createProxyFetch(this.proxyUrl))
    this.tokenEnv = options.tokenEnv ?? 'GITHUB_TOKEN'
    this.explicitToken = options.token
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  }

    /** The credential store is async, so the owner supplies the live token before each pass. */
  setToken(token: string | undefined): void {
    this.liveToken = token !== undefined && token.trim() !== '' ? token.trim() : undefined
  }

  getToken(): string | undefined {
    if (this.liveToken !== undefined) return this.liveToken
    if (this.explicitToken !== undefined && this.explicitToken.trim() !== '') {
      return this.explicitToken.trim()
    }
    const token = this.env[this.tokenEnv] ?? this.env.GH_TOKEN
    return token !== undefined && token.trim() !== '' ? token.trim() : undefined
  }

  hasCredential(): boolean {
    return this.getToken() !== undefined
  }

    /** Abort releases the socket; the race still bounds a fetch that ignores the signal. */
  private async boundedFetch(input: string, init: RequestInit): Promise<Response> {
    const bound = this.requestTimeoutMs
    if (!(bound > 0)) return await this.fetchImpl(input, init)
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.fetchImpl(input, { ...init, signal: controller.signal }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort()
            reject(new GitHubTimeoutError(bound, input))
          }, bound)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

/** One retry replaces a pooled socket that died while the Host was idle. */
  private async fetchWithRetry(input: string, init: RequestInit, endpoint: string, allowRetry: boolean): Promise<Response> {
    let attempt = 1
    for (;;) {
      try {
        return await this.boundedFetch(input, init)
      } catch (error) {
        const retryable = isRetryableTransportError(error)
        if (!retryable) throw error
        if (!allowRetry || attempt >= TRANSPORT_ATTEMPTS) throw new GitHubTransportError(endpoint, transportReason(error))
        attempt += 1
        await new Promise<void>(resolve => setTimeout(resolve, TRANSPORT_RETRY_DELAY_MS))
      }
    }
  }

  private async request<T>(
    endpoint: string,
    options: {
      method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
      body?: unknown
      headers?: Record<string, string>
    } = {},
  ): Promise<T> {
    const url = `${this.baseUrl}${endpoint.startsWith('/') ? '' : '/'}${endpoint}`
    const token = this.getToken()
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': 'dsh-task-board',
      'x-github-api-version': '2022-11-28',
      ...options.headers,
    }
    if (token !== undefined) {
      headers.authorization = `Bearer ${token}`
    }
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json'
    }

    const method = options.method ?? 'GET'
    const response = await this.fetchWithRetry(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    }, endpoint, isIdempotentMethod(method))

    if (!response.ok) {
      let errorDetail = response.statusText
      try {
        const data = await response.json() as { message?: string }
        if (typeof data?.message === 'string' && data.message !== '') {
          errorDetail = data.message
        }
      } catch {
        // use statusText
      }
      throw new GitHubApiError(response.status, `GitHub API error (${response.status}): ${errorDetail}`, endpoint)
    }

    if (response.status === 204) {
      return undefined as T
    }
    return (await response.json()) as T
  }

    /** GitHub's issues endpoint also returns pull requests. */
  async listIssues(owner: string, repo: string, labels?: string[]): Promise<GitHubIssuePayload[]> {
    const params = new URLSearchParams({ state: 'all', per_page: '100' })
    if (labels !== undefined && labels.length > 0) {
      params.set('labels', labels.join(','))
    }
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${params.toString()}`
    const raw = await this.request<GitHubIssuePayload[]>(endpoint)
    return raw.filter(item => item.pull_request === undefined)
  }

  async getIssue(owner: string, repo: string, issueNumber: number): Promise<GitHubIssuePayload> {
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`
    return await this.request<GitHubIssuePayload>(endpoint)
  }

  async updateIssue(
    owner: string,
    repo: string,
    issueNumber: number,
    patch: { state?: 'open' | 'closed'; title?: string; body?: string },
  ): Promise<GitHubIssuePayload> {
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`
    return await this.request<GitHubIssuePayload>(endpoint, { method: 'PATCH', body: patch })
  }

    /** Send the comment body verbatim; callers own its content. */
  async createComment(
    owner: string,
    repo: string,
    issueNumber: number,
    body: string,
  ): Promise<GitHubCommentPayload> {
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments`
    return await this.request<GitHubCommentPayload>(endpoint, { method: 'POST', body: { body } })
  }

  async setIssueLabels(owner: string, repo: string, issueNumber: number, labels: string[]): Promise<void> {
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/labels`
    await this.request(endpoint, { method: 'PUT', body: { labels } })
  }

  async addIssueLabels(owner: string, repo: string, issueNumber: number, labels: string[]): Promise<void> {
    if (labels.length === 0) return
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/labels`
    await this.request(endpoint, { method: 'POST', body: { labels } })
  }

    /** A missing label is already the requested state, so 404 is tolerated. */
  async removeIssueLabel(owner: string, repo: string, issueNumber: number, labelName: string): Promise<void> {
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/labels/${encodeURIComponent(labelName)}`
    try {
      await this.request(endpoint, { method: 'DELETE' })
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return
      throw error
    }
  }

  async getBranch(owner: string, repo: string, branch: string): Promise<{ name: string; commit: { sha: string } } | null> {
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${encodeURIComponent(branch)}`
    try {
      return await this.request<{ name: string; commit: { sha: string } }>(endpoint)
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return null
      throw error
    }
  }

  async createPullRequest(
    owner: string,
    repo: string,
    input: { title: string; head: string; base: string; body?: string; draft?: boolean },
  ): Promise<GitHubPullRequestPayload> {
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`
    return await this.request<GitHubPullRequestPayload>(endpoint, { method: 'POST', body: input })
  }

  async getPullRequest(owner: string, repo: string, pullNumber: number): Promise<GitHubPullRequestPayload> {
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}`
    return await this.request<GitHubPullRequestPayload>(endpoint)
  }

  async listCheckRuns(owner: string, repo: string, ref: string): Promise<GitHubCheckRunPayload[]> {
    const params = new URLSearchParams({ per_page: '100' })
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}/check-runs?${params.toString()}`
    const raw = await this.request<{ check_runs?: GitHubCheckRunPayload[] }>(endpoint)
    const runs = Array.isArray(raw?.check_runs) ? raw.check_runs : []
    return runs.filter(run => run !== null && typeof run === 'object' && typeof run.name === 'string' && typeof run.status === 'string')
  }

  async getCombinedStatus(owner: string, repo: string, ref: string): Promise<{ state: string | null }> {
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}/status`
    const raw = await this.request<{ state?: string; total_count?: number }>(endpoint)
    if (raw?.total_count === 0) return { state: null }
    return { state: typeof raw?.state === 'string' ? raw.state : null }
  }

  async getAuthenticatedUser(): Promise<{ login: string; name?: string | null }> {
    return await this.request<{ login: string; name?: string | null }>('/user')
  }

  async getRepository(owner: string, repo: string): Promise<{ full_name?: string; default_branch?: string; private?: boolean }> {
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
    return await this.request<{ full_name?: string; default_branch?: string; private?: boolean }>(endpoint)
  }

  async listOpenIssues(owner: string, repo: string, cap = 100): Promise<GitHubIssuePayload[]> {
    const params = new URLSearchParams({ state: 'open', per_page: String(cap) })
    const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${params.toString()}`
    const raw = await this.request<GitHubIssuePayload[]>(endpoint)
    return raw.filter(item => item.pull_request === undefined)
  }
}
