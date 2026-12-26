/** Provider metadata is opaque to the board and stored under the `github` integration key. */
import { normalizeIssueAnalysis, type IssueAnalysis } from './prompt.ts'
import type { TaskStatus } from './task-record.ts'

/** The stable id keys board payloads and dispatches from both halves. */
export const GITHUB_EXTENSION_ID = 'github'

/** Stay below GitHub's comment limit so agents return verdicts instead of transcripts. */
export const GITHUB_COMMENT_MAX_CHARS = 16_000

export interface GitHubPromptAnalysis extends IssueAnalysis {
  sourceHash: string
  model: string
  generatedAt: number
}

export type GitHubChecksState = 'pending' | 'success' | 'failure' | null

export type GitHubPullRequestPhase = 'review' | 'merging' | 'settled' | 'ci_failed'

export interface GitHubCheckRunPayload {
  name: string
  status: string
  conclusion?: string | null
  html_url?: string
}

export interface GitHubCiFollowUpState {
  attempts: number
  sentHeadShas?: string[]
  lastHeadSha?: string
  lastAttemptAt?: number
  exhausted?: boolean
  stoppedWithoutNewRun?: boolean
  dismissedHeadSha?: string
  lastError?: string
}

export interface GitHubPullRequestMetadata {
  number: number
  url: string
  state: 'open' | 'closed' | 'merged'
  draft?: boolean
  headBranch?: string
  baseBranch?: string
  mergedAt?: number
  headSha?: string
  checks?: GitHubChecksState
  checksCompleted?: boolean
  failedChecks?: string[]
  phase?: GitHubPullRequestPhase
}

export interface GitHubRemoteCloseSync {
    /**
   * auto-done: provider moved the card for this close.
   * overridden: a local move wins until the next close cycle.
   * deferred: wait for a running execution.
   * settled: the deferred execution finished; the next sync may migrate.
   */
  state: 'auto-done' | 'overridden' | 'deferred' | 'settled'
  executionId?: string
  settledStatus?: TaskStatus
}

export interface GitHubTaskMetadata {
  provider: 'github'
  owner: string
  repository: string
  issueNumber: number
  issueNodeId?: string
  issueUrl: string
  remoteTitle?: string
  remoteBody?: string
  remoteState?: 'open' | 'closed'
  remoteClose?: GitHubRemoteCloseSync
    /** Provider labels are separate from native tags and never enter promptPrefix. */
  remoteLabels: string[]
  lastSyncedAt?: number
  lastRemoteUpdatedAt?: number
  lastSyncError?: string
  pullRequest?: GitHubPullRequestMetadata
  needsYou?: boolean
  ciFollowUp?: GitHubCiFollowUpState
    /** Missing inclusion hides the card without deleting its history. */
  deactivated?: boolean
    /** A mismatched prompt fingerprint means synchronization must preserve the edited prompt. */
  promptHash?: string
  analysis?: GitHubPromptAnalysis
  analysisPendingSince?: number
  analysisError?: string
}

export interface GitHubStateLabels {
  backlog?: string
  todo?: string
  running?: string
  done?: string
  failed?: string
}

export interface GitHubRepoConfig {
  owner: string
  repository: string
  inclusionLabel?: string
    /** `@me` selects the authenticated account; assignment is an alternative inclusion channel. */
  assignee?: string
    /** Unassigned inclusion matches only issues with no assignee. */
  includeUnassigned?: boolean
  managedLabelPrefix?: string
  stateLabels?: GitHubStateLabels
  prPhaseLabel?: string
  pollingIntervalMs?: number
  prCreationEnabled?: boolean
  draftPrPolicy?: 'draft' | 'ready'
  closeIssueOnMerge?: boolean
  baseBranch?: string
    /** Empty falls back to the card route, then the Host default. */
  analysisModel?: string
}

export interface ResolvedGitHubRepoConfig {
  readonly owner: string
  readonly repository: string
  readonly inclusionLabel: string
  readonly assignee?: string
  readonly includeUnassigned: boolean
  readonly managedLabelPrefix: string
  readonly stateLabels: Required<GitHubStateLabels>
  readonly prPhaseLabel: string
  readonly pollingIntervalMs: number
  readonly prCreationEnabled: boolean
  readonly draftPrPolicy: 'draft' | 'ready'
  readonly closeIssueOnMerge: boolean
  readonly baseBranch: string
  readonly analysisModel?: string
}

export const DEFAULT_INCLUSION_LABEL = 'dsh'

export const ME_ASSIGNEE = '@me'
export const DEFAULT_MANAGED_LABEL_PREFIX = 'dsh:'
export const DEFAULT_PR_PHASE_LABEL = 'dsh:phase:pr'
export const DEFAULT_POLLING_INTERVAL_MS = 300_000
export const DEFAULT_BASE_BRANCH = 'main'

export function resolveRepoConfig(raw: GitHubRepoConfig): ResolvedGitHubRepoConfig {
  const prefix = (raw.managedLabelPrefix ?? DEFAULT_MANAGED_LABEL_PREFIX).trim()
  return {
    owner: raw.owner.trim(),
    repository: raw.repository.trim(),
    inclusionLabel: (raw.inclusionLabel ?? DEFAULT_INCLUSION_LABEL).trim(),
    ...(assigneeOf(raw.assignee) === undefined ? {} : { assignee: assigneeOf(raw.assignee)! }),
    includeUnassigned: raw.includeUnassigned === true,
    managedLabelPrefix: prefix,
    stateLabels: {
      backlog: raw.stateLabels?.backlog ?? `${prefix}state:backlog`,
      todo: raw.stateLabels?.todo ?? `${prefix}state:todo`,
      running: raw.stateLabels?.running ?? `${prefix}state:running`,
      done: raw.stateLabels?.done ?? `${prefix}state:done`,
      failed: raw.stateLabels?.failed ?? `${prefix}state:failed`,
    },
    prPhaseLabel: raw.prPhaseLabel ?? DEFAULT_PR_PHASE_LABEL,
    pollingIntervalMs: typeof raw.pollingIntervalMs === 'number' && raw.pollingIntervalMs >= 0
      ? raw.pollingIntervalMs
      : DEFAULT_POLLING_INTERVAL_MS,
    prCreationEnabled: raw.prCreationEnabled === true,
    draftPrPolicy: raw.draftPrPolicy === 'ready' ? 'ready' : 'draft',
    closeIssueOnMerge: raw.closeIssueOnMerge !== false,
    baseBranch: (raw.baseBranch ?? DEFAULT_BASE_BRANCH).trim(),
    ...((raw.analysisModel ?? '').trim() === '' ? {} : { analysisModel: raw.analysisModel!.trim() }),
  }
}

export function assigneeOf(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').trim()
  return trimmed === '' ? undefined : trimmed.toLowerCase()
}

export function isGitHubTaskMetadata(value: unknown): value is GitHubTaskMetadata {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const gh = value as Record<string, unknown>
  if (gh.provider !== 'github') return false
  if (typeof gh.owner !== 'string' || gh.owner.trim() === '') return false
  if (typeof gh.repository !== 'string' || gh.repository.trim() === '') return false
  if (typeof gh.issueNumber !== 'number' || !Number.isInteger(gh.issueNumber) || gh.issueNumber <= 0) return false
  if (typeof gh.issueUrl !== 'string' || gh.issueUrl.trim() === '') return false
  if (!Array.isArray(gh.remoteLabels) || !gh.remoteLabels.every(l => typeof l === 'string')) return false
  if (gh.remoteState !== undefined && gh.remoteState !== 'open' && gh.remoteState !== 'closed') return false
  if (gh.pullRequest !== undefined) {
    if (typeof gh.pullRequest !== 'object' || gh.pullRequest === null || Array.isArray(gh.pullRequest)) return false
    const pr = gh.pullRequest as Record<string, unknown>
    if (typeof pr.number !== 'number' || !Number.isInteger(pr.number) || pr.number <= 0) return false
    if (typeof pr.url !== 'string' || pr.url.trim() === '') return false
    if (pr.state !== 'open' && pr.state !== 'closed' && pr.state !== 'merged') return false
  }
  return true
}

/** Repair old, hand-edited, or newer payloads field by field; unknown shapes read as absent. */
const CHECKS_STATES: readonly GitHubChecksState[] = ['pending', 'success', 'failure']
const PR_PHASES: readonly GitHubPullRequestPhase[] = ['review', 'merging', 'settled', 'ci_failed']

function normalizeCiFollowUp(value: unknown): GitHubCiFollowUpState | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const attempts = typeof raw.attempts === 'number' && Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0
  return {
    attempts,
    ...(Array.isArray(raw.sentHeadShas) ? { sentHeadShas: raw.sentHeadShas.filter((item): item is string => typeof item === 'string').slice(0, 3) } : {}),
    ...(typeof raw.lastHeadSha === 'string' && raw.lastHeadSha !== '' ? { lastHeadSha: raw.lastHeadSha } : {}),
    ...(typeof raw.lastAttemptAt === 'number' && Number.isFinite(raw.lastAttemptAt) ? { lastAttemptAt: raw.lastAttemptAt } : {}),
    ...(raw.exhausted === true ? { exhausted: true } : {}),
    ...(raw.stoppedWithoutNewRun === true ? { stoppedWithoutNewRun: true } : {}),
    ...(typeof raw.dismissedHeadSha === 'string' && raw.dismissedHeadSha !== '' ? { dismissedHeadSha: raw.dismissedHeadSha } : {}),
    ...(typeof raw.lastError === 'string' && raw.lastError !== '' ? { lastError: raw.lastError } : {}),
  }
}

function normalizeRemoteClose(value: unknown): GitHubTaskMetadata['remoteClose'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const candidate = value as Record<string, unknown>
  const state = candidate.state
  if (state !== 'auto-done' && state !== 'overridden' && state !== 'deferred' && state !== 'settled') return undefined
  const executionId = typeof candidate.executionId === 'string' && candidate.executionId !== '' ? candidate.executionId : undefined
  const status = candidate.settledStatus
  const mappedStatus = status === 'review' ? 'done' : status === 'backlog' ? 'todo' : status
  const settledStatus = mappedStatus === 'todo' || mappedStatus === 'running' || mappedStatus === 'done' || mappedStatus === 'failed' ? mappedStatus : undefined
  if (state === 'settled' && settledStatus === undefined) return undefined
  return {
    state,
    ...(executionId === undefined ? {} : { executionId }),
    ...(settledStatus === undefined ? {} : { settledStatus }),
  }
}

export function normalizeGitHubMetadata(value: unknown): GitHubTaskMetadata | undefined {
  if (!isGitHubTaskMetadata(value)) return undefined
  const gh = value as GitHubTaskMetadata & Record<string, unknown>

  let pullRequest: GitHubPullRequestMetadata | undefined
  if (gh.pullRequest !== undefined) {
    pullRequest = {
      number: gh.pullRequest.number,
      url: gh.pullRequest.url.trim(),
      state: gh.pullRequest.state,
      ...(gh.pullRequest.draft === true ? { draft: true } : {}),
      ...(typeof gh.pullRequest.headBranch === 'string' && gh.pullRequest.headBranch !== '' ? { headBranch: gh.pullRequest.headBranch } : {}),
      ...(typeof gh.pullRequest.baseBranch === 'string' && gh.pullRequest.baseBranch !== '' ? { baseBranch: gh.pullRequest.baseBranch } : {}),
      ...(typeof gh.pullRequest.mergedAt === 'number' && Number.isFinite(gh.pullRequest.mergedAt) ? { mergedAt: gh.pullRequest.mergedAt } : {}),
      ...(typeof gh.pullRequest.headSha === 'string' && gh.pullRequest.headSha !== '' ? { headSha: gh.pullRequest.headSha } : {}),
      ...(gh.pullRequest.checks === null || (typeof gh.pullRequest.checks === 'string' && (CHECKS_STATES as readonly string[]).includes(gh.pullRequest.checks))
        ? { checks: gh.pullRequest.checks as GitHubChecksState }
        : {}),
      ...(typeof gh.pullRequest.checksCompleted === 'boolean' ? { checksCompleted: gh.pullRequest.checksCompleted } : {}),
      ...(Array.isArray(gh.pullRequest.failedChecks) && gh.pullRequest.failedChecks.every(entry => typeof entry === 'string')
        ? { failedChecks: [...gh.pullRequest.failedChecks] }
        : {}),
      ...(typeof gh.pullRequest.phase === 'string' && (PR_PHASES as readonly string[]).includes(gh.pullRequest.phase)
        ? { phase: gh.pullRequest.phase as GitHubPullRequestPhase }
        : {}),
    }
  }

  const analysis = normalizeStoredAnalysis(gh.analysis)
  const remoteClose = normalizeRemoteClose(gh.remoteClose)

  return {
    provider: 'github',
    owner: gh.owner.trim(),
    repository: gh.repository.trim(),
    issueNumber: gh.issueNumber,
    issueUrl: gh.issueUrl.trim(),
    remoteLabels: [...gh.remoteLabels],
    ...(typeof gh.issueNodeId === 'string' && gh.issueNodeId !== '' ? { issueNodeId: gh.issueNodeId } : {}),
    ...(typeof gh.remoteTitle === 'string' ? { remoteTitle: gh.remoteTitle } : {}),
    ...(typeof gh.remoteBody === 'string' ? { remoteBody: gh.remoteBody } : {}),
    ...(gh.remoteState !== undefined ? { remoteState: gh.remoteState } : {}),
    ...(remoteClose === undefined ? {} : { remoteClose }),
    ...(typeof gh.lastSyncedAt === 'number' && Number.isFinite(gh.lastSyncedAt) ? { lastSyncedAt: gh.lastSyncedAt } : {}),
    ...(typeof gh.lastRemoteUpdatedAt === 'number' && Number.isFinite(gh.lastRemoteUpdatedAt) ? { lastRemoteUpdatedAt: gh.lastRemoteUpdatedAt } : {}),
    ...(typeof gh.lastSyncError === 'string' && gh.lastSyncError !== '' ? { lastSyncError: gh.lastSyncError } : {}),
    ...(pullRequest !== undefined ? { pullRequest } : {}),
    ...(gh.needsYou === true ? { needsYou: true } : {}),
    ...(normalizeCiFollowUp(gh.ciFollowUp) !== undefined ? { ciFollowUp: normalizeCiFollowUp(gh.ciFollowUp) } : {}),
    ...(gh.deactivated === true ? { deactivated: true } : {}),
    ...(typeof gh.promptHash === 'string' && gh.promptHash !== '' ? { promptHash: gh.promptHash } : {}),
    ...(analysis !== undefined ? { analysis } : {}),
    ...(typeof gh.analysisPendingSince === 'number' && Number.isFinite(gh.analysisPendingSince) ? { analysisPendingSince: gh.analysisPendingSince } : {}),
    ...(typeof gh.analysisError === 'string' && gh.analysisError !== '' ? { analysisError: gh.analysisError } : {}),
  }
}

/** Provenance fields must all be present or the stored analysis reads as absent. */
export function normalizeStoredAnalysis(value: unknown): GitHubPromptAnalysis | undefined {
  const analysis = normalizeIssueAnalysis(value)
  if (analysis === undefined) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.sourceHash !== 'string' || raw.sourceHash === '') return undefined
  if (typeof raw.model !== 'string' || raw.model === '') return undefined
  if (typeof raw.generatedAt !== 'number' || !Number.isFinite(raw.generatedAt)) return undefined
  return { ...analysis, sourceHash: raw.sourceHash, model: raw.model, generatedAt: raw.generatedAt }
}

export function readTaskGitHubMetadata(
  task: { integrations?: Record<string, unknown> } | undefined,
): GitHubTaskMetadata | undefined {
  return normalizeGitHubMetadata(task?.integrations?.github)
}

export interface GitHubIssuePayload {
  number: number
  node_id?: string
  title: string
  body?: string | null
  state: 'open' | 'closed'
  html_url: string
  labels: Array<{ name: string } | string>
  assignees?: Array<{ login?: string } | string> | null
  updated_at: string
  pull_request?: unknown
}

export interface GitHubCommentPayload {
  id: number
  html_url: string
  body?: string | null
}

export interface GitHubPullRequestPayload {
  number: number
  html_url: string
  state: 'open' | 'closed'
  draft?: boolean
  auto_merge?: unknown
  merged?: boolean
  merged_at?: string | null
  head: { ref: string; sha?: string }
  base: { ref: string }
}
