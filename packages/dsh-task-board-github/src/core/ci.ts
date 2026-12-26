import type { GitHubCheckRunPayload, GitHubChecksState, GitHubCiFollowUpState, GitHubPullRequestPhase } from './types.ts'

export const CI_MAX_FOLLOW_UPS = 3

const FAILURE_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required', 'cancelled'])

export interface CiSummary {
  readonly checks: GitHubChecksState
  readonly allCompleted: boolean
  readonly failed: Array<{ name: string; conclusion: string; url?: string }>
}

export function summarizeChecks(input: { runs: readonly GitHubCheckRunPayload[]; statusState?: string | null }): CiSummary {
  const failed: Array<{ name: string; conclusion: string; url?: string }> = []
  let pending = false
  for (const run of input.runs) {
    if (run.status !== 'completed') {
      pending = true
      continue
    }
    if (run.conclusion != null && FAILURE_CONCLUSIONS.has(run.conclusion)) {
      failed.push({
        name: run.name,
        conclusion: run.conclusion,
        ...(typeof run.html_url === 'string' && run.html_url !== '' ? { url: run.html_url } : {}),
      })
    }
  }
  const statusFailed = input.statusState === 'failure' || input.statusState === 'error'
  if (statusFailed) failed.push({ name: 'commit status', conclusion: String(input.statusState) })
  if (input.statusState === 'pending') pending = true
  const allCompleted = !pending
  const checks: GitHubChecksState = failed.length > 0
    ? 'failure'
    : input.runs.length === 0 && (input.statusState === undefined || input.statusState === null)
      ? null
      : allCompleted
        ? 'success'
        : 'pending'
  return { checks, allCompleted, failed }
}

export interface CiProjectionInput {
  readonly state: 'open' | 'closed' | 'merged'
  readonly draft?: boolean
  readonly autoMerge?: boolean
  readonly checks: GitHubChecksState
  readonly headSha?: string
  readonly previousPhase?: GitHubPullRequestPhase
  readonly previousNeedsYou?: boolean
  readonly previousFollowUp?: GitHubCiFollowUpState
}

export interface CiProjection {
  readonly phase?: GitHubPullRequestPhase
  readonly needsYou?: boolean
  readonly ciFollowUp?: GitHubCiFollowUpState
}

function restingPhase(draft: boolean | undefined, autoMerge: boolean | undefined): GitHubPullRequestPhase | undefined {
  if (draft === true) return undefined
  return autoMerge === true ? 'merging' : 'review'
}

export function resolvePullRequestCiProjection(input: CiProjectionInput): CiProjection {
  if (input.state !== 'open') return { phase: 'settled' }
  const dismissedForHead = input.headSha !== undefined
    && input.previousFollowUp?.dismissedHeadSha === input.headSha
  if (input.checks === 'success') {
    return { ...(restingPhase(input.draft, input.autoMerge) === undefined ? {} : { phase: restingPhase(input.draft, input.autoMerge)! }) }
  }
  if (input.checks === 'failure') {
    return {
      phase: 'ci_failed',
      ...(dismissedForHead ? {} : { needsYou: true }),
      ...(input.previousFollowUp === undefined ? {} : { ciFollowUp: input.previousFollowUp }),
    }
  }
  if (input.previousPhase === 'ci_failed') {
    return {
      phase: 'ci_failed',
      ...(dismissedForHead ? {} : { needsYou: true }),
      ...(input.previousFollowUp === undefined ? {} : { ciFollowUp: input.previousFollowUp }),
    }
  }
  const phase = restingPhase(input.draft, input.autoMerge)
  return { ...(phase === undefined ? {} : { phase }), ...(input.previousFollowUp === undefined ? {} : { ciFollowUp: input.previousFollowUp }) }
}

export type CiFollowUpPlan =
  | { kind: 'none' }
  | { kind: 'update'; followUp: GitHubCiFollowUpState }
  | { kind: 'send'; attempt: number; followUp: GitHubCiFollowUpState }

export function planCiFollowUp(input: {
  phase?: GitHubPullRequestPhase
  checks: GitHubChecksState
  allCompleted: boolean
  headSha?: string
  followUp?: GitHubCiFollowUpState
  deliveryAvailable: boolean
}): CiFollowUpPlan {
  if (input.phase !== 'ci_failed' || input.checks !== 'failure' || !input.allCompleted) return { kind: 'none' }
  const headSha = input.headSha
  if (headSha === undefined || headSha === '') return { kind: 'none' }
  const current = input.followUp ?? { attempts: 0 }
  if (current.dismissedHeadSha === headSha) return { kind: 'none' }
  if (current.lastHeadSha === headSha || current.sentHeadShas?.includes(headSha) === true) {
    return current.stoppedWithoutNewRun === true ? { kind: 'none' } : { kind: 'update', followUp: { ...current, stoppedWithoutNewRun: true } }
  }
  if (current.attempts >= CI_MAX_FOLLOW_UPS) {
    return current.exhausted === true ? { kind: 'none' } : { kind: 'update', followUp: { ...current, exhausted: true } }
  }
  if (!input.deliveryAvailable) return { kind: 'none' }
  const attempt = current.attempts + 1
  return {
    kind: 'send',
    attempt,
    followUp: {
      ...current,
      attempts: attempt,
      sentHeadShas: [...(current.sentHeadShas ?? []).filter(sha => sha !== headSha), headSha].slice(-CI_MAX_FOLLOW_UPS),
      lastHeadSha: headSha,
      stoppedWithoutNewRun: false,
      exhausted: false,
    },
  }
}

export function buildCiFailureFollowUpMessage(input: {
  prNumber: number
  prUrl: string
  headBranch?: string
  headSha: string
  failedChecks: readonly string[]
  attempt: number
  maxAttempts?: number
}): string {
  const max = input.maxAttempts ?? CI_MAX_FOLLOW_UPS
  const branch = input.headBranch ?? '(the pull request head branch)'
  const failed = input.failedChecks.length === 0 ? 'see the pull request check runs' : input.failedChecks.join(', ')
  return [
    `CI failed on pull request #${String(input.prNumber)} (${input.prUrl}); automatic fix attempt ${String(input.attempt)}/${String(max)}.`,
    `Head commit: ${input.headSha}; branch: ${branch}.`,
    `Failing checks: ${failed}.`,
    `Inspect the failing check runs or logs, reproduce the failure locally, and fix the cause on branch ${branch}. Run the relevant local checks, then commit and push to the same branch and pull request so CI runs again.`,
    'Reply with what you ran, what it showed, and what you did not verify.',
  ].join('\n')
}
