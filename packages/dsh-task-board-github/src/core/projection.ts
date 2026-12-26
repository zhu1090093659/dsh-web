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
  const targetStateLabel = targetStatus === 'review' ? undefined : config.stateLabels[targetStatus]

  const labelsToRemove: string[] = []
  const labelsToAdd: string[] = []

  if (targetStateLabel !== undefined) {
    for (const label of currentLabels) {
      if (allStateLabels.has(label) && label !== targetStateLabel) {
        labelsToRemove.push(label)
      }
    }
    if (!currentSet.has(targetStateLabel)) {
      labelsToAdd.push(targetStateLabel)
    }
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
    if (previous.settledStatus === 'review' && existing.status === 'running') return { status: existing.status, remoteClose: previous }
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

  const parsedRemoteUpdatedAt = Date.parse(issue.updated_at)
  const remoteUpdatedAt = Number.isFinite(parsedRemoteUpdatedAt) ? parsedRemoteUpdatedAt : undefined
  const previous = readTaskGitHubMetadata(existing)
  const staleRemote = remoteUpdatedAt !== undefined
    && previous?.lastRemoteUpdatedAt !== undefined
    && remoteUpdatedAt < previous.lastRemoteUpdatedAt
  const edited = isPromptEdited(existing.prompt, previous?.promptHash, {
    ...(previous?.remoteTitle === undefined ? {} : { title: previous.remoteTitle }),
    ...(previous?.remoteBody === undefined ? {} : { body: previous.remoteBody }),
  })
  const titleEdited = previous !== undefined && existing.title.trim() !== (previous.remoteTitle ?? '').trim()
  const descriptionEdited = previous !== undefined && existing.description.trim() !== (previous.remoteBody ?? '').trim()
  const takeTitle = !staleRemote && (!titleEdited || existing.title.trim() === remoteTitle)
  const takeBody = !staleRemote && (!descriptionEdited || existing.description.trim() === remoteBody)
  const takePrompt = !staleRemote && !edited
  const lastRemoteUpdatedAt = remoteUpdatedAt === undefined
    ? previous?.lastRemoteUpdatedAt
    : previous?.lastRemoteUpdatedAt === undefined ? remoteUpdatedAt : Math.max(previous.lastRemoteUpdatedAt, remoteUpdatedAt)
  const generated = composeIssuePrompt(
    { number: issue.number, html_url: issue.html_url, title: remoteTitle, body: remoteBody, labels: remoteLabels },
    config,
    previous?.analysis,
  )
  const nextPromptHash = takePrompt ? generated.promptHash : undefined

  return {
    ...existing,
    title: takeTitle ? remoteTitle : existing.title,
    description: takeBody ? remoteBody : existing.description,
    prompt: takePrompt ? generated.prompt : existing.prompt,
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
        remoteTitle: takeTitle ? remoteTitle : (previous?.remoteTitle ?? remoteTitle),
        remoteBody: takeBody ? remoteBody : (previous?.remoteBody ?? remoteBody),
        remoteState: issue.state === 'closed' ? 'closed' : 'open',
        remoteClose: previous?.remoteClose,
        remoteLabels,
        lastSyncedAt: now,
        lastRemoteUpdatedAt,
        lastSyncError: undefined,
        pullRequest: previous?.pullRequest,
        needsYou: previous?.needsYou,
        ciFollowUp: previous?.ciFollowUp,
        deactivated: hasInclusion ? undefined : true,
        analysis: previous?.analysis,
        analysisPendingSince: previous?.analysisPendingSince,
        analysisError: previous?.analysisError,
                // An edited prompt has no fingerprint, so later syncs continue to preserve it.
        promptHash: nextPromptHash,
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
        lastRemoteUpdatedAt: remoteUpdatedAt,
        promptHash,
      },
    },
  }
}
