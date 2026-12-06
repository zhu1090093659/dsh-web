/** Private mirror-card payload; optional reads preserve reconnect idempotency across extension revisions. */
import type { HubIssueStatus } from './hub-protocol.ts'
import type { TaskBoardExtensionPayload } from './contract.ts'
import type { SettleRequestBody } from './settlement.ts'
import type { TaskRecord } from './task-record.ts'

/** Extension id and key of its integration payload. */
export const TEAM_EXTENSION_ID = 'task-board-team'

export interface TeamIssueLink {
  issueId: string
  issueNumber?: number
  attemptId?: string
  leaseToken?: string
  leaseExpiresAt?: number
  agentId?: string
  agentMemberId?: string
  preset?: string
  hubStatus?: HubIssueStatus
  assignee?: string
  reviewer?: string
  lastError?: string
  /** Record before write-back so a refused settlement can be retried without losing the result. */
  pendingSettle?: SettleRequestBody
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function readTeamIssueLink(payload: TaskBoardExtensionPayload | undefined): TeamIssueLink | undefined {
  if (payload === undefined) return undefined
  const issueId = text(payload.issueId)
  if (issueId === undefined) return undefined
  const link: TeamIssueLink = { issueId }
  const issueNumber = count(payload.issueNumber)
  if (issueNumber !== undefined) link.issueNumber = issueNumber
  const attemptId = text(payload.attemptId)
  if (attemptId !== undefined) link.attemptId = attemptId
  const leaseToken = text(payload.leaseToken)
  if (leaseToken !== undefined) link.leaseToken = leaseToken
  const leaseExpiresAt = count(payload.leaseExpiresAt)
  if (leaseExpiresAt !== undefined) link.leaseExpiresAt = leaseExpiresAt
  const agentId = text(payload.agentId)
  if (agentId !== undefined) link.agentId = agentId
  const agentMemberId = text(payload.agentMemberId)
  if (agentMemberId !== undefined) link.agentMemberId = agentMemberId
  const preset = text(payload.preset)
  if (preset !== undefined) link.preset = preset
  const hubStatus = text(payload.hubStatus) as HubIssueStatus | undefined
  if (hubStatus !== undefined) link.hubStatus = hubStatus
  const assignee = text(payload.assignee)
  if (assignee !== undefined) link.assignee = assignee
  const reviewer = text(payload.reviewer)
  if (reviewer !== undefined) link.reviewer = reviewer
  const lastError = text(payload.lastError)
  if (lastError !== undefined) link.lastError = lastError
  const pendingSettle = readPendingSettle(payload.pendingSettle)
  if (pendingSettle !== undefined) link.pendingSettle = pendingSettle
  return link
}

function readPendingSettle(value: unknown): SettleRequestBody | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const row = value as Record<string, unknown>
  const outcome = row.outcome === 'succeeded' || row.outcome === 'failed' ? row.outcome : undefined
  const summary = text(row.summary)
  if (outcome === undefined || summary === undefined) return undefined
  const pending: SettleRequestBody = { outcome, summary }
  const error = text(row.error)
  if (error !== undefined) pending.error = error
  const attemptId = text(row.execution_attempt_id)
  if (attemptId !== undefined) pending.execution_attempt_id = attemptId
  const evidence = row.verification_evidence
  if (typeof evidence === 'object' && evidence !== null && !Array.isArray(evidence)) {
    pending.verification_evidence = evidence as Record<string, unknown>
  }
  return pending
}

export function readTaskIssueLink(task: TaskRecord): TeamIssueLink | undefined {
  return readTeamIssueLink(task.integrations?.[TEAM_EXTENSION_ID] as TaskBoardExtensionPayload | undefined)
}

/** Omit undefined members so a merge cannot persist absent keys. */
export function toPayload(link: TeamIssueLink): TaskBoardExtensionPayload {
  const payload: TaskBoardExtensionPayload = { issueId: link.issueId }
  if (link.issueNumber !== undefined) payload.issueNumber = link.issueNumber
  if (link.attemptId !== undefined) payload.attemptId = link.attemptId
  if (link.leaseToken !== undefined) payload.leaseToken = link.leaseToken
  if (link.leaseExpiresAt !== undefined) payload.leaseExpiresAt = link.leaseExpiresAt
  if (link.agentId !== undefined) payload.agentId = link.agentId
  if (link.agentMemberId !== undefined) payload.agentMemberId = link.agentMemberId
  if (link.preset !== undefined) payload.preset = link.preset
  if (link.hubStatus !== undefined) payload.hubStatus = link.hubStatus
  if (link.assignee !== undefined) payload.assignee = link.assignee
  if (link.reviewer !== undefined) payload.reviewer = link.reviewer
  if (link.lastError !== undefined) payload.lastError = link.lastError
  if (link.pendingSettle !== undefined) payload.pendingSettle = { ...link.pendingSettle }
  return payload
}

export function findLinkedTask(
  linked: readonly { task: TaskRecord; payload: TaskBoardExtensionPayload }[],
  issueId: string,
): TaskRecord | undefined {
  for (const entry of linked) {
    const link = readTeamIssueLink(entry.payload)
    if (link?.issueId === issueId) return entry.task
  }
  return undefined
}

/** Only sessions opened by a mirror card may receive team questions or mentions. */
export function findTaskBySession(
  linked: readonly { task: TaskRecord; payload: TaskBoardExtensionPayload }[],
  sessionId: string,
): TaskRecord | undefined {
  for (const entry of linked) {
    if (readTeamIssueLink(entry.payload) === undefined) continue
    if (entry.task.executions.some(execution => execution.sessionId === sessionId)) return entry.task
  }
  return undefined
}
