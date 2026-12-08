/** One setup surface serves the card, routes, and tools; reads use live config and writes use the Host settings surface. */
import type { Context } from '@deepseek-ai/cordis'
import {
  sanitizeProxySettings,
  sanitizeRepositoryList,
  type GitHubConnectionReport,
  type GitHubCredentialStatus,
  type GitHubProxyMode,
  type GitHubProxyStatus,
  type GitHubRepositoryCheck,
  type GitHubSetupSummary,
  type GitHubSyncHealth,
} from '../core/setup.ts'
import type { GitHubRepoConfig } from '../core/types.ts'
import { ME_ASSIGNEE, resolveRepoConfig } from '../core/types.ts'
import { isIssueIncluded } from '../core/projection.ts'
import { GITHUB_API_BASE_URL, GitHubApiClient, GitHubApiError, proxyClientOptions } from './client.ts'
import { clearGitHubToken, describeGitHubCredential, resolveGitHubToken, setGitHubToken } from './credentials.ts'
import { findGitHubSettingsEntry, resolveSettingsFace, writeConfiguredRepositories, writeProxySettings } from './configuration.ts'
import { resolveProxyConfiguration } from './proxy.ts'

export interface GitHubSetupTarget {
  owner?: string
  repository?: string
}

export interface GitHubSetupOptions {
  ctx: Context
  repositories(): readonly GitHubRepoConfig[]
  tokenEnv(): string
  running(): boolean
    /** Read mounted sync health at call time so status reflects the current pass. */
  health?(): GitHubSyncHealth | undefined
    /** Reload after a credential write so the next request uses the new token. */
  reload(): void
  clientFor?(token: string | undefined): GitHubApiClient
  env?: Record<string, string | undefined>
  proxyMode?(): GitHubProxyMode
  proxyUrl?(): string
    /** The seam keeps tests deterministic and lets deployments disable child-process probes. */
  detectSystemProxy?(): string | undefined
}

export interface GitHubSetup {
  status(): Promise<GitHubSetupSummary>
  test(target?: GitHubSetupTarget): Promise<GitHubConnectionReport>
  setCredential(token: string): Promise<GitHubSetupSummary>
  clearCredential(): Promise<GitHubSetupSummary>
  listRepositories(): GitHubRepoConfig[]
  writeRepositories(value: unknown): Promise<GitHubRepoConfig[]>
  credential(): Promise<GitHubCredentialStatus>
  proxy(): GitHubProxyStatus
  setProxy(value: unknown): Promise<GitHubSetupSummary>
}

/** Expected setup failures map to HTTP status for routes and refusals for tools. */
export class GitHubSetupError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'GitHubSetupError'
  }
}

const TOKEN_MIN_LENGTH = 8
const TOKEN_MAX_LENGTH = 512

export function createGitHubSetup(options: GitHubSetupOptions): GitHubSetup {
  const env = options.env ?? process.env
  const credential = (): Promise<GitHubCredentialStatus> => describeGitHubCredential(options.ctx, options.tokenEnv(), env)

  const repositories = (): GitHubRepoConfig[] => options.repositories().map(config => ({ ...config }))

  const redactProxyUrl = (raw: string): string => {
    if (raw === '') return ''
    try {
      const parsed = new URL(raw)
      if (parsed.username === '' && parsed.password === '') return raw
      parsed.username = ''
      parsed.password = ''
      return parsed.href
    } catch {
      return raw
    }
  }

  const proxy = (): GitHubProxyStatus => {
    const mode = options.proxyMode?.() ?? 'auto'
    const url = options.proxyUrl?.() ?? ''
    const resolved = resolveProxyConfiguration(GITHUB_API_BASE_URL, {
      mode,
      customUrl: url,
      env,
      ...(options.detectSystemProxy === undefined ? {} : { detect: options.detectSystemProxy }),
    })
    return {
      mode,
      url: redactProxyUrl(url),
      ...(resolved.url === undefined ? {} : { effective: redactProxyUrl(resolved.url) }),
      ...(resolved.source === undefined ? {} : { source: resolved.source }),
    }
  }

  const status = async (): Promise<GitHubSetupSummary> => {
    const face = resolveSettingsFace(options.ctx)
    const health = options.health?.()
    return {
      credential: await credential(),
      repositories: repositories(),
      running: options.running(),
      settingsWritable: face !== undefined && face.writable !== false && findGitHubSettingsEntry(face) !== undefined,
      proxy: proxy(),
      ...(health === undefined ? {} : { health }),
    }
  }

  const clientFor = (token: string | undefined): GitHubApiClient => {
    if (options.clientFor !== undefined) return options.clientFor(token)
        // Resolve from plugin configuration so direct mode overrides inherited proxy variables.
    return new GitHubApiClient({
      token,
      tokenEnv: options.tokenEnv(),
      env,
      ...proxyClientOptions(resolveProxyConfiguration(GITHUB_API_BASE_URL, {
        mode: options.proxyMode?.() ?? 'auto',
        customUrl: options.proxyUrl?.() ?? '',
        env,
        ...(options.detectSystemProxy === undefined ? {} : { detect: options.detectSystemProxy }),
      })),
    })
  }

  const setProxy = async (value: unknown): Promise<GitHubSetupSummary> => {
    const settings = sanitizeProxySettings(value)
    if (settings === undefined) {
      throw new GitHubSetupError(400, 'invalid-proxy', 'the proxy settings are not the shape this extension stores')
    }
    await writeProxySettings(options.ctx, settings)
    options.reload()
    return await status()
  }

  const test = async (target?: GitHubSetupTarget): Promise<GitHubConnectionReport> => {
    const status = await credential()
    const targets = selectTargets(options.repositories(), target)
    if (targets.length === 0 && target?.owner !== undefined && repositoryMissing(options.repositories(), target)) {
            // Report an unconfigured one-off repository as a check instead of refusing the whole test.
      targets.push({ owner: target.owner, repository: target.repository ?? '' })
    }
    const token = await resolveGitHubToken(options.ctx, options.tokenEnv(), env)
    if (token === undefined) {
      return { ok: false, credential: status, checks: [] }
    }
    const client = clientFor(token)
    let login: string | undefined
    try {
      const user = await client.getAuthenticatedUser()
      login = user.login
    } catch (error) {
      return { ok: false, credential: status, checks: [{ owner: '', repository: '', ok: false, message: describeError(error) }] }
    }
    const checks: GitHubRepositoryCheck[] = []
    for (const repository of targets) {
      if (repository.owner === '' || repository.repository === '') continue
      checks.push(await checkRepository(client, repository))
    }
    return { ok: checks.every(check => check.ok), login, credential: status, checks }
  }

  const setCredential = async (token: string): Promise<GitHubSetupSummary> => {
    const value = normalizeTokenInput(token)
    await setGitHubToken(options.ctx, options.tokenEnv(), value)
    options.reload()
    return await status()
  }

  const clearCredential = async (): Promise<GitHubSetupSummary> => {
    await clearGitHubToken(options.ctx, options.tokenEnv())
    options.reload()
    return await status()
  }

  const writeRepositories = async (value: unknown): Promise<GitHubRepoConfig[]> => {
    const list = sanitizeRepositoryList(value)
    if (list === undefined) throw new GitHubSetupError(400, 'invalid-repositories', 'the repository list is not the shape this extension stores')
    const seen = new Set<string>()
    for (const repository of list) {
      const key = (repository.owner + '/' + repository.repository).toLowerCase()
      if (seen.has(key)) throw new GitHubSetupError(400, 'duplicate-repository', 'repository ' + repository.owner + '/' + repository.repository + ' is listed twice')
      seen.add(key)
    }
    await writeConfiguredRepositories(options.ctx, list)
    return list
  }

  return {
    status,
    test,
    setCredential,
    clearCredential,
    listRepositories: repositories,
    writeRepositories,
    credential,
    proxy,
    setProxy,
  }
}

export function normalizeTokenInput(token: string): string {
  const trimmed = token.trim()
  if (trimmed === '') throw new GitHubSetupError(400, 'empty-token', 'the token is empty')
  if (trimmed.length < TOKEN_MIN_LENGTH) throw new GitHubSetupError(400, 'short-token', 'the token is too short to be a GitHub token')
  if (trimmed.length > TOKEN_MAX_LENGTH) throw new GitHubSetupError(400, 'long-token', 'the token is too long to be a GitHub token')
  if (/\s/.test(trimmed)) throw new GitHubSetupError(400, 'whitespace-token', 'the token contains whitespace; paste the raw token only')
  return trimmed
}

function selectTargets(configured: readonly GitHubRepoConfig[], target?: GitHubSetupTarget): GitHubRepoConfig[] {
  if (target?.owner === undefined || target.repository === undefined || target.repository === '') {
    return configured.map(config => ({ ...config }))
  }
  const owner = target.owner.toLowerCase()
  const name = target.repository.toLowerCase()
  const hit = configured.find(config => config.owner.toLowerCase() === owner && config.repository.toLowerCase() === name)
  return hit === undefined ? [] : [{ ...hit }]
}

function repositoryMissing(configured: readonly GitHubRepoConfig[], target: GitHubSetupTarget): boolean {
  const owner = target.owner?.toLowerCase()
  const name = target.repository?.toLowerCase()
  return !configured.some(config => config.owner.toLowerCase() === owner && config.repository.toLowerCase() === name)
}

/** Count through the same inclusion rule synchronization uses. */
async function checkRepository(client: GitHubApiClient, repository: GitHubRepoConfig): Promise<GitHubRepositoryCheck> {
  const owner = repository.owner
  const name = repository.repository
  const config = resolveRepoConfig(repository)
  try {
    const found = await client.getRepository(owner, name)
    let assignee = config.assignee
    if (assignee === ME_ASSIGNEE) {
      const user = await client.getAuthenticatedUser()
      assignee = user.login.trim().toLowerCase()
    }
    const effective = assignee === undefined ? config : { ...config, assignee }
    const issues = await client.listOpenIssues(owner, name)
    const included = issues.filter(issue => isIssueIncluded(issue, effective)).length
    const channels = 'label "' + config.inclusionLabel + '"'
      + (assignee === undefined ? '' : ' or assignment to ' + assignee)
      + (config.includeUnassigned ? ' or no assignee' : '')
    return {
      owner,
      repository: name,
      ok: true,
      message: String(included) + ' open issues are on the board (' + channels + ')',
      ...(typeof found.default_branch === 'string' ? { defaultBranch: found.default_branch } : {}),
      ...(typeof found.private === 'boolean' ? { private: found.private } : {}),
      ...(assignee === undefined ? {} : { assignee }),
      ...(config.includeUnassigned ? { includeUnassigned: true } : {}),
      openIssues: included,
    }
  } catch (error) {
    return { owner, repository: name, ok: false, message: describeError(error) }
  }
}

function describeError(error: unknown): string {
  if (error instanceof GitHubApiError) {
    if (error.status === 401) return 'GitHub rejected the credential (401): the token is invalid or expired'
    if (error.status === 403) return 'GitHub refused the request (403): the token lacks a required scope, or the rate limit is exhausted'
    if (error.status === 404) return 'GitHub answered 404: the repository does not exist, or this token cannot see it'
    return error.message
  }
  return error instanceof Error ? error.message : String(error)
}
