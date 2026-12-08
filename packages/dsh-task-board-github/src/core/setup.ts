/** Share one parser and sanitizer across every configuration writer. */
import type { GitHubRepoConfig, GitHubStateLabels } from './types.ts'

/** The leading slash is required because Host route keys start at the origin root. */
export const GITHUB_SETUP_API_PREFIX = '/api/task-board-github'

export const GITHUB_SETTINGS_NAMESPACE = 'task-board-github'

/** Resolve settings entry ids most-specific first because the Host addresses forms by id. */
export const GITHUB_ENTRY_IDS: readonly string[] = ['web-ui-task-board-github', 'ui-task-board-github', GITHUB_SETTINGS_NAMESPACE]

/** Credential facts never include the value. */
export interface GitHubCredentialStatus {
  configured: boolean
  source?: string
  writable: boolean
  envName: string
  reason?: string
}

/** This list is both the schema union and the settings-card option set. */
export const GITHUB_PROXY_MODES = ['auto', 'custom', 'direct'] as const

export type GitHubProxyMode = (typeof GITHUB_PROXY_MODES)[number]

export type GitHubProxySource = 'env' | 'system' | 'custom'

/** Proxy status never exposes credentials embedded in a URL. */
export interface GitHubProxyStatus {
  mode: GitHubProxyMode
  url: string
  effective?: string
  source?: GitHubProxySource
}

export interface GitHubProxySettings {
  mode: GitHubProxyMode
  url: string
}

export const GITHUB_PROXY_URL_MAX_CHARS = 512

/** Reject malformed writes and normalize custom URLs exactly as the resolver does. */
export function sanitizeProxySettings(value: unknown): GitHubProxySettings | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const row = value as Record<string, unknown>
  const mode = row.mode
  if (mode !== undefined && !GITHUB_PROXY_MODES.includes(mode as GitHubProxyMode)) return undefined
  if (row.url !== undefined && typeof row.url !== 'string') return undefined
  const url = typeof row.url === 'string' ? row.url.trim() : ''
  if (url.length > GITHUB_PROXY_URL_MAX_CHARS) return undefined
  return { mode: (mode as GitHubProxyMode | undefined) ?? 'auto', url }
}

export interface GitHubSyncHealth {
  running: boolean
  inFlight: boolean
  lastSyncAt?: number
  lastErrors: string[]
  consecutiveEmptySyncs: number
  staleSince?: number
  staleAfterMs?: number
}

export interface GitHubSetupSummary {
  credential: GitHubCredentialStatus
  repositories: GitHubRepoConfig[]
  running: boolean
  settingsWritable: boolean
    /** Show the resolved proxy because configured mode alone cannot prove auto detection worked. */
  proxy: GitHubProxyStatus
    /** Expose sync health because configuration alone cannot distinguish quiet from stalled. */
  health?: {
    running: boolean
    inFlight: boolean
    lastSyncAt?: number
    lastErrors: string[]
    consecutiveEmptySyncs: number
    staleSince?: number
    staleAfterMs?: number
  }
}

export interface GitHubRepositoryCheck {
  owner: string
  repository: string
  ok: boolean
  message: string
  defaultBranch?: string
  private?: boolean
    /** Count issues through the same label, assignment, and unassigned rules used by sync. */
  openIssues?: number
  assignee?: string
  includeUnassigned?: boolean
}

export interface GitHubConnectionReport {
  ok: boolean
  login?: string
  credential: GitHubCredentialStatus
  checks: GitHubRepositoryCheck[]
}

export interface ParsedRepository {
  owner: string
  repository: string
}

const SEGMENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/

/** Accept HTTPS deep links, scp-style SSH remotes, and bare owner/repository text. */
export function parseRepositoryInput(input: string): ParsedRepository | undefined {
  let text = input.trim()
  if (text === '') return undefined
  text = text.replace(/^git\+/, '')

  let path: string
  const url = /^(?:https?:\/\/)?(?:[^/@\s]+@)?(?:[^/:\s]+)(?::\d+)?\/(.+)$/.exec(text)
  const scp = /^(?:[^/@\s]+@)?[^/:\s]+:(.+)$/.exec(text)
  if (text.includes('://') || text.startsWith('//')) {
    const rest = text.replace(/^(?:[a-z+]+:)?\/\//i, '')
    const slash = rest.indexOf('/')
    if (slash < 0) return undefined
    path = rest.slice(slash + 1).replace(/[?#].*$/, '')
    const parts = path.split('/').filter(part => part !== '')
    if (parts.length < 2) return undefined
    return check(parts[0]!, parts[1]!)
  }
  if (scp !== null) {
    path = scp[1]!.replace(/[?#].*$/, '')
    const parts = path.split('/').filter(part => part !== '')
    if (parts.length < 2) return undefined
    return check(parts[0]!, parts[1]!)
  }
  if (url !== null && /^[^/\s]+\.[^/\s]+\//.test(text)) {
    const parts = url[1]!.replace(/[?#].*$/, '').split('/').filter(part => part !== '')
    if (parts.length >= 2) return check(parts[0]!, parts[1]!)
  }
  const parts = text.split('/').filter(part => part !== '')
  if (parts.length !== 2) return undefined
  return check(parts[0]!, parts[1]!)
}

function check(owner: string, repository: string): ParsedRepository | undefined {
  const name = repository.replace(/\.git$/i, '')
  if (!SEGMENT.test(owner) || !SEGMENT.test(name)) return undefined
  if (name === '.' || name === '..') return undefined
  return { owner, repository: name }
}

export function repositorySlug(repository: { owner: string; repository: string }): string {
  return `${repository.owner}/${repository.repository}`
}

/** Copy known typed fields and drop unknown keys. */
export function sanitizeRepositoryConfig(value: unknown): GitHubRepoConfig | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const owner = typeof raw.owner === 'string' ? raw.owner.trim() : ''
  const repository = typeof raw.repository === 'string' ? raw.repository.trim() : ''
  if (!SEGMENT.test(owner) || !SEGMENT.test(repository)) return undefined
  const config: GitHubRepoConfig = { owner, repository }
  const inclusionLabel = text(raw.inclusionLabel)
  if (inclusionLabel !== undefined) config.inclusionLabel = inclusionLabel
    // An empty assignee is meaningful: it disables the channel without removing the repository.
  const assignee = text(raw.assignee)
  if (raw.assignee !== undefined) config.assignee = assignee ?? ''
  const managedLabelPrefix = text(raw.managedLabelPrefix)
  if (managedLabelPrefix !== undefined) config.managedLabelPrefix = managedLabelPrefix
  const prPhaseLabel = text(raw.prPhaseLabel)
  if (prPhaseLabel !== undefined) config.prPhaseLabel = prPhaseLabel
  const baseBranch = text(raw.baseBranch)
  if (baseBranch !== undefined) config.baseBranch = baseBranch
  const analysisModel = text(raw.analysisModel)
  if (analysisModel !== undefined) config.analysisModel = analysisModel
  if (typeof raw.pollingIntervalMs === 'number' && Number.isFinite(raw.pollingIntervalMs) && raw.pollingIntervalMs >= 0) {
    config.pollingIntervalMs = Math.floor(raw.pollingIntervalMs)
  }
  if (typeof raw.includeUnassigned === 'boolean') config.includeUnassigned = raw.includeUnassigned
  if (typeof raw.prCreationEnabled === 'boolean') config.prCreationEnabled = raw.prCreationEnabled
  if (typeof raw.closeIssueOnMerge === 'boolean') config.closeIssueOnMerge = raw.closeIssueOnMerge
  if (raw.draftPrPolicy === 'draft' || raw.draftPrPolicy === 'ready') config.draftPrPolicy = raw.draftPrPolicy
  const stateLabels = sanitizeStateLabels(raw.stateLabels)
  if (stateLabels !== undefined) config.stateLabels = stateLabels
  return config
}

/** Reject the whole list when any entry is malformed. */
export function sanitizeRepositoryList(value: unknown): GitHubRepoConfig[] | undefined {
  if (!Array.isArray(value)) return undefined
  const list: GitHubRepoConfig[] = []
  for (const entry of value) {
    const config = sanitizeRepositoryConfig(entry)
    if (config === undefined) return undefined
    list.push(config)
  }
  return list
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function sanitizeStateLabels(value: unknown): GitHubStateLabels | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const labels: GitHubStateLabels = {}
  for (const key of ['backlog', 'todo', 'running', 'done', 'failed'] as const) {
    const label = text(raw[key])
    if (label !== undefined) labels[key] = label
  }
  return Object.keys(labels).length > 0 ? labels : undefined
}

export interface RepositoryOptions {
  inclusionLabel?: string
    /** An empty string clears the assignee channel. */
  assignee?: string
  includeUnassigned?: boolean
  baseBranch?: string
  prCreationEnabled?: boolean
  pollingIntervalMs?: number
    /** An empty route falls back to the card model, then the Host default. */
  analysisModel?: string
}

export type RepositoryEditResult =
  | { ok: true; repositories: GitHubRepoConfig[] }
  | { ok: false; code: string; message: string }

function identityOf(repository: { owner: string; repository: string }): string {
  return repository.owner.toLowerCase() + '/' + repository.repository.toLowerCase()
}

function withOptions(base: GitHubRepoConfig, options: RepositoryOptions): GitHubRepoConfig {
  const next: GitHubRepoConfig = { ...base }
  if (options.inclusionLabel !== undefined && options.inclusionLabel.trim() !== '') next.inclusionLabel = options.inclusionLabel.trim()
  if (options.assignee !== undefined) {
        // Explicit empty text disables the channel without dropping the repository.
    const assignee = options.assignee.trim()
    if (assignee === '') delete next.assignee
    else next.assignee = assignee
  }
  if (options.includeUnassigned !== undefined) next.includeUnassigned = options.includeUnassigned
  if (options.baseBranch !== undefined && options.baseBranch.trim() !== '') next.baseBranch = options.baseBranch.trim()
  if (options.prCreationEnabled !== undefined) next.prCreationEnabled = options.prCreationEnabled
  if (options.pollingIntervalMs !== undefined && Number.isFinite(options.pollingIntervalMs) && options.pollingIntervalMs >= 0) {
    next.pollingIntervalMs = Math.floor(options.pollingIntervalMs)
  }
  if (options.analysisModel !== undefined) {
    const analysisModel = options.analysisModel.trim()
    if (analysisModel === '') delete next.analysisModel
    else next.analysisModel = analysisModel
  }
  return next
}

export function addRepository(list: readonly GitHubRepoConfig[], input: string, options: RepositoryOptions = {}): RepositoryEditResult {
  const parsed = parseRepositoryInput(input)
  if (parsed === undefined) {
    return { ok: false, code: 'repository-invalid', message: '"' + input.trim() + '" is not a GitHub repository; use owner/repo or paste its URL' }
  }
  const key = identityOf(parsed)
  if (list.some(entry => identityOf(entry) === key)) {
    return { ok: false, code: 'repository-duplicate', message: repositorySlug(parsed) + ' is already configured' }
  }
  return { ok: true, repositories: [...list.map(entry => ({ ...entry })), withOptions({ ...parsed }, options)] }
}

export function removeRepository(list: readonly GitHubRepoConfig[], input: string): RepositoryEditResult {
  const parsed = parseRepositoryInput(input)
  if (parsed === undefined) {
    return { ok: false, code: 'repository-invalid', message: '"' + input.trim() + '" is not a GitHub repository' }
  }
  const key = identityOf(parsed)
  if (!list.some(entry => identityOf(entry) === key)) {
    return { ok: false, code: 'repository-absent', message: repositorySlug(parsed) + ' is not configured' }
  }
  return { ok: true, repositories: list.filter(entry => identityOf(entry) !== key).map(entry => ({ ...entry })) }
}

export function updateRepository(list: readonly GitHubRepoConfig[], input: string, options: RepositoryOptions): RepositoryEditResult {
  const parsed = parseRepositoryInput(input)
  if (parsed === undefined) {
    return { ok: false, code: 'repository-invalid', message: '"' + input.trim() + '" is not a GitHub repository' }
  }
  if (Object.keys(options).length === 0) {
    return { ok: false, code: 'nothing-to-update', message: 'name at least one field to change' }
  }
  const key = identityOf(parsed)
  if (!list.some(entry => identityOf(entry) === key)) {
    return { ok: false, code: 'repository-absent', message: repositorySlug(parsed) + ' is not configured' }
  }
  return {
    ok: true,
    repositories: list.map(entry => identityOf(entry) === key ? withOptions(entry, options) : { ...entry }),
  }
}
