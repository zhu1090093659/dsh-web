/** Remote issue text becomes card content only; it never selects a permission, workspace, or preset. */
import type { HubIssue } from './hub-protocol.ts'

/** Matches the hub issue-title cap. */
export const MIRROR_TITLE_LIMIT = 256

export const MIRROR_DESCRIPTION_LIMIT = 32_000

export interface MirrorAgent {
  agentId: string
  memberId: string
  name: string
  preset?: string
  model?: string
  reasoningEffort?: string
  workspaceId?: string
}

export interface MirrorDraft {
  title: string
  description: string
  prompt: string
  workspaceId?: string
  mode?: string
  model?: string
  reasoningEffort?: string
}

function clip(text: string, limit: number): string {
  const trimmed = text.trim()
  return trimmed.length <= limit ? trimmed : trimmed.slice(0, limit)
}

export function buildMirrorDraft(issue: HubIssue, agent: MirrorAgent): MirrorDraft {
  const title = clip(`#${String(issue.issue_number)} ${issue.title}`, MIRROR_TITLE_LIMIT)
  const body = clip(issue.description, MIRROR_DESCRIPTION_LIMIT)
  const lines = [
    `Team issue ${issue.id} (issue #${String(issue.issue_number)}) claimed for agent ${agent.name}.`,
    '',
    issue.title.trim(),
  ]
  if (body !== '') lines.push('', body)
  lines.push(
    '',
    'Work on this task in this workspace. Report progress and ask for decisions with the team_comment tool;',
    'a question asked through ask_user_question is routed to the team and answered by its reviewer.',
    'Answering a rework request in the same session keeps the review thread on the hub intact.',
  )
  return {
    title,
    description: body === '' ? `Team issue #${String(issue.issue_number)} mirror card.` : body,
    prompt: lines.join('\n'),
    // Carry the member's execution targets and resolved workspace instead of deployment defaults.
    ...(agent.workspaceId === undefined ? {} : { workspaceId: agent.workspaceId }),
    ...(agent.preset === undefined ? {} : { mode: agent.preset }),
    ...(agent.model === undefined ? {} : { model: agent.model }),
    ...(agent.reasoningEffort === undefined ? {} : { reasoningEffort: agent.reasoningEffort }),
  }
}