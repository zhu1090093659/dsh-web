/**
 * The board content gate owns immutability; this module always proposes remote content.
 */

import type { TaskRecord, TaskStatus } from './task-record.ts'
import {
  buildIssuePrompt,
  fingerprint,
  isPromptEdited,
  issueSourceHash,
} from './prompt.ts'
import {
  readTaskGitHubMetadata,
  type GitHubIssuePayload,
  type GitHubPromptAnalysis,
  type GitHubRemoteCloseSync,
  type ResolvedGitHubRepoConfig,
} from './types.ts'

export function isDshManagedLabel(labelName: string, config: ResolvedGitHubRepoConfig): boolean {
  if (labelName === config.prPhaseLabel) return true
  const stateLabels = Object.values(config.stateLabels)
  if (stateLabels.includes(labelName)) return true
  return config.managedLabelPrefix !== '' && labelName.startsWith(config.managedLabelPrefix)
}

/**
 * Only provider-managed labels may change; repository labels and the inclusion label stay untouched.
 */
export function computeLabelWriteBack(
  currentLabels: readonly string[],
  targetStatus: TaskStatus,
  prActive: boolean,
  config: ResolvedGitHubRepoConfig,
): { labelsToAdd: string[]; labelsToRemove: string[] } {
  const currentSet = new Set(currentLabels)
  const allStateLabels = new Set(Object.values(config.stateLabels))
  const targetStateLabel = config.stateLabels[targetStatus]

  const labelsToRemove: string[] = []
  const labelsToAdd: string[] = []

  for (const label of currentLabels) {
    if (allStateLabels.has(label) && label !== targetStateLabel) {
      labelsToRemove.push(label)
    }
  }

  if (!currentSet.has(targetStateLabel)) {
    labelsToAdd.push(targetStateLabel)
  }

  if (prActive) {
    if (!currentSet.has(config.prPhaseLabel)) {
      labelsToAdd.push(config.prPhaseLabel)
    }
  } else if (currentSet.has(config.prPhaseLabel)) {
    labelsToRemove.push(config.prPhaseLabel)
  }

  return { labelsToAdd, labelsToRemove }
}

/** Preserve untouched label order and append added labels. */
export function applyLabelWriteBack(
  currentLabels: readonly string[],
  targetStatus: TaskStatus,
  prActive: boolean,
  config: ResolvedGitHubRepoConfig,
): string[] {
  const { labelsToAdd, labelsToRemove } = computeLabelWriteBack(currentLabels, targetStatus, prActive, config)
  const removeSet = new Set(labelsToRemove)
  const result = currentLabels.filter(label => !removeSet.has(label))
  for (const label of labelsToAdd) {
    if (!result.includes(label)) {
      result.push(label)
    }
  }
  return result
}

/** Running remains host-local; a closed remote issue projects to done. */
export function resolveStatusFromLabels(
  labels: readonly string[],
  remoteState: 'open' | 'closed' | undefined,
  config: ResolvedGitHubRepoConfig,
): TaskStatus {
  if (remoteState === 'closed') return 'done'
  const set = new Set(labels)
  if (set.has(config.stateLabels.failed)) return 'failed'
  if (set.has(config.stateLabels.done)) return 'done'
  if (set.has(config.stateLabels.backlog)) return 'backlog'
  return 'todo'
}

export function extractLabelNames(issue: GitHubIssuePayload): string[] {
  return issue.labels.map(l => (typeof l === 'string' ? l : l.name)).filter(Boolean)
}

export function issueAssignees(issue: GitHubIssuePayload): string[] {
  const assignees = issue.assignees ?? []
  if (!Array.isArray(assignees)) return []
  return assignees
    .map(entry => (typeof entry === 'string' ? entry : entry?.login ?? ''))
    .filter(login => login !== '')
    .map(login => login.toLowerCase())
}

/**
 * Include an issue when any configured channel matches; unassigned means no assignee, never somebody else's assignment.
 */
export function isIssueIncluded(issue: GitHubIssuePayload, config: ResolvedGitHubRepoConfig): boolean {
  if (extractLabelNames(issue).includes(config.inclusionLabel)) return true
  const assignees = issueAssignees(issue)
  if (assignees.length === 0) return config.includeUnassigned
  const assignee = config.assignee
  return assignee !== undefined && assignee !== '' && assignees.includes(assignee)
}

/** Omit provider-managed labels and include analysis only while its source fingerprint is current. */
export function composeIssuePrompt(
  issue: { number: number; html_url: string; title: string; body: string; labels: readonly string[] },
  config: ResolvedGitHubRepoConfig,
  analysis?: GitHubPromptAnalysis,
): { prompt: string; promptHash: string } {
  const fresh = analysis !== undefined && analysis.sourceHash === issueSourceHash(issue.title, issue.body)
    ? analysis
    : undefined
  const prompt = buildIssuePrompt(
    {
      owner: config.owner,
      repository: config.repository,
      issueNumber: issue.number,
      issueUrl: issue.html_url,
      title: issue.title,
      body: issue.body,
      labels: issue.labels.filter(label => !isDshManagedLabel(label, config) && label !== config.inclusionLabel),
    },
    { baseBranch: config.baseBranch, prCreationEnabled: config.prCreationEnabled },
    fresh,
  )
  return { prompt, promptHash: fingerprint(prompt) }
}

export interface RemoteCloseTransition {
  status: TaskStatus
  remoteClose?: GitHubRemoteCloseSync
}

/** Stored provenance distinguishes local overrides from provider-written status and defers closes during a run. */
export function reconcileRemoteClose(
  existing: TaskRecord,
  remoteState: 'open' | 'closed',
): RemoteCloseTransition {
  const previous = readTaskGitHubMetadata(existing)?.remoteClose
  if (remoteState === 'open') {
    const reopen = previous?.state === 'auto-done' && existing.status === 'done' && existing.archivedAt === undefined
    return { status: reopen ? 'todo' : existing.status, remoteClose: undefined }
  }
  if (existing.archivedAt !== undefined) return { status: existing.status, ...(previous === undefined ? {} : { remoteClose: previous }) }
  if (previous?.state === 'overridden') return { status: existing.status, remoteClose: previous }
  if (previous?.state === 'auto-done') {
    if (existing.status === 'done') return { status: 'done', remoteClose: previous }
    return { status: existing.status, remoteClose: { state: 'overridden' } }
  }
  if (previous?.state === 'deferred') {
    if (existing.status === 'running') return { status: 'running', remoteClose: previous }
    return { status: existing.status, remoteClose: { state: 'overridden' } }
  }
  if (previous?.state === 'settled') {
    if (previous.settledStatus !== undefined && existing.status === previous.settledStatus) {
      return { status: 'done', remoteClose: { state: 'auto-done' } }
    }
    return { status: existing.status, remoteClose: { state: 'overridden' } }
  }
  if (existing.status === 'done') return { status: 'done', remoteClose: undefined }
  if (existing.status === 'running') {
    const execution = existing.executions.find(candidate => candidate.result === undefined)
    return {
      status: 'running',
      remoteClose: { state: 'deferred', ...(execution === undefined ? {} : { executionId: execution.id }) },
    }
  }
  return { status: 'done', remoteClose: { state: 'auto-done' } }
}

/**
 * Preserve identity across deactivation, propose remote content through the board gate, and keep manually edited prompts.
 */
export function reconcileIssueWithTask(
  existing: TaskRecord,
  issue: GitHubIssuePayload,
  now: number,
  config: ResolvedGitHubRepoConfig,
): TaskRecord {
  const remoteLabels = extractLabelNames(issue)
  const hasInclusion = isIssueIncluded(issue, config)

  const remoteTitle = issue.title.trim()
  const remoteBody = issue.body != null ? issue.body.trim() : ''

  const remoteUpdatedAt = Date.parse(issue.updated_at)
  const previous = readTaskGitHubMetadata(existing)
  const edited = isPromptEdited(existing.prompt, previous?.promptHash, {
    ...(previous?.remoteTitle === undefined ? {} : { title: previous.remoteTitle }),
    ...(previous?.remoteBody === undefined ? {} : { body: previous.remoteBody }),
  })
  const generated = composeIssuePrompt(
    { number: issue.number, html_url: issue.html_url, title: remoteTitle, body: remoteBody, labels: remoteLabels },
    config,
    previous?.analysis,
  )

  return {
    ...existing,
    title: remoteTitle,
    description: remoteBody,
    prompt: edited ? existing.prompt : generated.prompt,
    updatedAt: now,
    integrations: {
      ...existing.integrations,
      github: {
        provider: 'github',
        owner: config.owner,
        repository: config.repository,
        issueNumber: issue.number,
        issueNodeId: issue.node_id,
        issueUrl: issue.html_url,
        remoteTitle,
        remoteBody,
        remoteState: issue.state === 'closed' ? 'closed' : 'open',
        remoteClose: previous?.remoteClose,
        remoteLabels,
        lastSyncedAt: now,
        lastRemoteUpdatedAt: Number.isFinite(remoteUpdatedAt) ? remoteUpdatedAt : undefined,
        lastSyncError: undefined,
        pullRequest: previous?.pullRequest,
        deactivated: hasInclusion ? undefined : true,
                // An edited prompt has no fingerprint, so later syncs continue to preserve it.
        promptHash: edited ? undefined : generated.promptHash,
      },
    },
  }
}

export function materializeTaskFromIssue(
  issue: GitHubIssuePayload,
  id: string,
  now: number,
  config: ResolvedGitHubRepoConfig,
): TaskRecord {
  const remoteLabels = extractLabelNames(issue)
  const remoteTitle = issue.title.trim()
  const remoteBody = issue.body != null ? issue.body.trim() : ''
  const { prompt, promptHash } = composeIssuePrompt(
    { number: issue.number, html_url: issue.html_url, title: remoteTitle, body: remoteBody, labels: remoteLabels },
    config,
  )
  const status = resolveStatusFromLabels(remoteLabels, issue.state, config)
  const remoteUpdatedAt = Date.parse(issue.updated_at)

  return {
    id,
    title: remoteTitle,
    description: remoteBody,
    prompt,
    status,
    createdAt: now,
    updatedAt: now,
    executions: [],
    integrations: {
      github: {
        provider: 'github',
        owner: config.owner,
        repository: config.repository,
        issueNumber: issue.number,
        issueNodeId: issue.node_id,
        issueUrl: issue.html_url,
        remoteTitle,
        remoteBody,
        remoteState: issue.state === 'closed' ? 'closed' : 'open',
        ...(issue.state === 'closed' ? { remoteClose: { state: 'auto-done' as const } } : {}),
        remoteLabels,
        lastSyncedAt: now,
        lastRemoteUpdatedAt: Number.isFinite(remoteUpdatedAt) ? remoteUpdatedAt : undefined,
        promptHash,
      },
    },
  }
}
