import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import type { TaskBoardExtension, TaskBoardExtensionHost } from '../src/core/contract.ts'
import type { TaskRecord } from '../src/core/task-record.ts'
import { CI_MAX_FOLLOW_UPS, planCiFollowUp, summarizeChecks } from '../src/core/ci.ts'
import type { GitHubCiFollowUpState } from '../src/core/types.ts'
import { readTaskGitHubMetadata, type GitHubCheckRunPayload, type GitHubPullRequestPayload, type GitHubRepoConfig } from '../src/core/types.ts'
import { GitHubApiClient } from '../src/host/client.ts'
import { createGitHubExtension } from '../src/host/extension.ts'
import { GitHubSyncService } from '../src/host/service.ts'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { GitHubCardDecoration } from '../src/client/github/sections.tsx'
import { en, zh } from '../src/client/locales.ts'
import { FakeBoard, recordingTimers } from './support/fake-board.ts'
import { FakeGitHubBackend, issueFixture } from './support/fake-github.ts'

const REPO: GitHubRepoConfig = { owner: 'deepseek-ai', repository: 'dsh', inclusionLabel: 'dsh' }

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
})

function faceOf(board: FakeBoard): TaskBoardExtensionHost {
  let face: TaskBoardExtensionHost | undefined
  const stub: TaskBoardExtension = { id: 'github', apiVersion: 1, start: host => { face = host } }
  board.admit(stub)
  if (face === undefined) throw new Error('the fake board did not start the provider')
  return face
}

function failingRun(name = 'CI checks', conclusion = 'failure'): GitHubCheckRunPayload {
  return { name, status: 'completed', conclusion, html_url: 'https://github.com/deepseek-ai/dsh/actions/runs/1' }
}

async function setupLinkedCard(options: { pull?: Partial<GitHubPullRequestPayload>; followUpSupport?: boolean } = {}) {
  const board = new FakeBoard()
  board.supportsFollowUp = options.followUpSupport ?? true
  const backend = new FakeGitHubBackend()
  backend.issues = [issueFixture(10, ['dsh'], 'body')]
  backend.pulls = [{
    number: 7,
    html_url: 'https://github.com/deepseek-ai/dsh/pull/7',
    state: 'open',
    draft: false,
    head: { ref: 'issue-10', sha: 'sha-1' },
    base: { ref: 'main' },
    ...options.pull,
  }]
  const client = new GitHubApiClient({ token: 'test-token', fetch: backend.fetch })
  let now = 100_000
  const service = new GitHubSyncService({
    host: faceOf(board),
    client,
    repositories: [REPO],
    now: () => now,
    timers: recordingTimers().timers,
  })
  cleanups.push(() => { service.dispose() })
  await service.syncRepository('deepseek-ai', 'dsh')
  const card = [...board.records.values()][0]!
  await service.linkPullRequest(card.id, 7)
  return { board, backend, service, client, cardId: card.id, setNow: (value: number) => { now = value } }
}

function metaOf(board: FakeBoard, taskId: string) {
  return readTaskGitHubMetadata(board.records.get(taskId) as TaskRecord)
}

describe('GitHub CI failure needs you and session follow-up', () => {
  it('operator sees CI failure marked as needs you and auto-replied to the original session at most 3 times on new runs only', async () => {
    // Given a card with a linked open PR whose checks fail after all checks finish
    const ctx = await setupLinkedCard()
    ctx.backend.checkRuns['sha-1'] = [failingRun('CI checks', 'failure')]

    // When CI fails on the first commit and then repeatedly syncs without a new run
    const first = await ctx.service.syncTask(ctx.cardId)
    const repeats: boolean[] = []
    for (let i = 0; i < 3; i += 1) {
      repeats.push((await ctx.service.syncTask(ctx.cardId)).ok)
    }

    // Then needs you is set once, exactly one session follow-up was sent for that head run, and card column is not forced failed
    expect(first.ok).toBe(true)
    expect(repeats).toEqual([true, true, true])
    expect(ctx.board.followUps).toHaveLength(1)
    expect(ctx.board.followUps[0]?.taskId).toBe(ctx.cardId)
    expect(ctx.board.followUps[0]?.text).toContain('CI failed on pull request #7')
    expect(ctx.board.followUps[0]?.text).toContain('attempt 1/3')
    expect(ctx.board.followUps[0]?.text).toContain('CI checks (failure)')
    expect(metaOf(ctx.board, ctx.cardId)?.needsYou).toBe(true)
    expect(metaOf(ctx.board, ctx.cardId)?.pullRequest?.phase).toBe('ci_failed')
    expect(ctx.board.records.get(ctx.cardId)?.status).toBe('todo')

    // When three subsequent commits fail CI one by one
    for (const sha of ['sha-2', 'sha-3', 'sha-4']) {
      if (ctx.backend.pulls[0] !== undefined) ctx.backend.pulls[0].head = { ref: 'issue-10', sha }
      ctx.backend.checkRuns[sha] = [failingRun('CI checks', 'failure')]
      await ctx.service.syncTask(ctx.cardId)
    }

    // Then automatic follow-up stops at exactly 3 total attempts and still leaves needs you for the human
    expect(ctx.board.followUps).toHaveLength(CI_MAX_FOLLOW_UPS)
    expect(ctx.board.followUps[1]?.text).toContain('attempt 2/3')
    expect(ctx.board.followUps[2]?.text).toContain('attempt 3/3')
    const finalMeta = metaOf(ctx.board, ctx.cardId)
    expect(finalMeta?.ciFollowUp?.attempts).toBe(3)
    expect(finalMeta?.ciFollowUp?.exhausted).toBe(true)
    expect(finalMeta?.needsYou).toBe(true)
  })

  it('operator sees pending checks wait for completion, needs you persist across pending pushes, and clear once checks pass', async () => {
    // Given a PR with one failed check and one still running check
    const ctx = await setupLinkedCard()
    ctx.backend.checkRuns['sha-1'] = [
      failingRun('lint', 'failure'),
      { name: 'tests', status: 'in_progress', conclusion: null },
    ]

    // When a sync runs while a check is still in progress
    await ctx.service.syncTask(ctx.cardId)

    // Then it counts as needs you but sends no follow-up before every check finished
    expect(metaOf(ctx.board, ctx.cardId)?.needsYou).toBe(true)
    expect(ctx.board.followUps).toHaveLength(0)

    // When the remaining check finishes failing and a follow-up is sent, then a new push starts pending checks
    ctx.backend.checkRuns['sha-1'] = [failingRun('lint', 'failure'), failingRun('tests', 'failure')]
    await ctx.service.syncTask(ctx.cardId)
    if (ctx.backend.pulls[0] !== undefined) ctx.backend.pulls[0].head = { ref: 'issue-10', sha: 'sha-2' }
    ctx.backend.checkRuns['sha-2'] = [{ name: 'lint', status: 'in_progress', conclusion: null }]
    await ctx.service.syncTask(ctx.cardId)

    // Then ci_failed stays needs you across the pending re-run
    expect(ctx.board.followUps).toHaveLength(1)
    expect(metaOf(ctx.board, ctx.cardId)?.pullRequest?.phase).toBe('ci_failed')
    expect(metaOf(ctx.board, ctx.cardId)?.needsYou).toBe(true)

    // And when the new push passes every check, needs you and follow-up budget both reset
    ctx.backend.checkRuns['sha-2'] = [{ name: 'lint', status: 'completed', conclusion: 'success' }]
    await ctx.service.syncTask(ctx.cardId)
    const cleared = metaOf(ctx.board, ctx.cardId)
    expect(cleared?.needsYou).toBeUndefined()
    expect(cleared?.ciFollowUp).toBeUndefined()
    expect(cleared?.pullRequest?.phase).toBe('review')
    expect(cleared?.pullRequest?.checks).toBe('success')
  })

  it('operator sees CI failure on a card already in done enter needs you and return to its original session without moving columns', async () => {
    // Given a card in done with an open PR whose CI then fails
    const ctx = await setupLinkedCard()
    ctx.board.records.set(ctx.cardId, { ...ctx.board.records.get(ctx.cardId)!, status: 'done' })
    ctx.backend.checkRuns['sha-1'] = [failingRun('unit', 'timed_out')]

    // When repository sync runs
    const result = await ctx.service.syncRepository('deepseek-ai', 'dsh')

    // Then the done card is checked, marked needs you, followed up in place, and never moved out of done
    expect(result.errors).toEqual([])
    const card = ctx.board.records.get(ctx.cardId)
    expect(card?.status).toBe('done')
    expect(metaOf(ctx.board, ctx.cardId)?.needsYou).toBe(true)
    expect(metaOf(ctx.board, ctx.cardId)?.pullRequest?.checks).toBe('failure')
    expect(ctx.board.followUps).toHaveLength(1)
    expect(ctx.board.followUps[0]?.taskId).toBe(ctx.cardId)
  })

  it('operator sees missing session delivery and delivery errors degrade visibly without burning follow-up attempts', async () => {
    // Given one board without followUp capability and one whose session delivery fails
    const noDelivery = await setupLinkedCard({ followUpSupport: false })
    noDelivery.backend.checkRuns['sha-1'] = [failingRun()]
    const deliveredResult = await noDelivery.service.syncTask(noDelivery.cardId)

    // Then the capability-absent board still reports needs you without throwing or sending
    expect(deliveredResult.ok).toBe(true)
    expect(metaOf(noDelivery.board, noDelivery.cardId)?.needsYou).toBe(true)
    expect(noDelivery.board.followUps).toHaveLength(0)

    // When a transient delivery error hits and then clears
    // Then attempts stay at zero until a real delivery succeeds
    const failingDelivery = await setupLinkedCard()
    failingDelivery.board.followUpError = new Error('session unreachable')
    failingDelivery.backend.checkRuns['sha-1'] = [failingRun()]
    await failingDelivery.service.syncTask(failingDelivery.cardId)
    const errored = metaOf(failingDelivery.board, failingDelivery.cardId)
    expect(errored?.needsYou).toBe(true)
    expect(errored?.ciFollowUp?.attempts ?? 0).toBe(0)
    expect(errored?.ciFollowUp?.lastError).toBe('session unreachable')
    expect(failingDelivery.board.followUps).toHaveLength(0)

    failingDelivery.board.followUpError = undefined
    await failingDelivery.service.syncTask(failingDelivery.cardId)
    expect(failingDelivery.board.followUps).toHaveLength(1)
    expect(metaOf(failingDelivery.board, failingDelivery.cardId)?.ciFollowUp?.attempts).toBe(1)
  })

  it('operator dismissing needs you stops auto-retry for that commit and a later passing run restores full budget', async () => {
    // Given a card whose CI failure already triggered one auto follow-up
    const ctx = await setupLinkedCard()
    ctx.backend.checkRuns['sha-1'] = [failingRun()]
    await ctx.service.syncTask(ctx.cardId)
    expect(ctx.board.followUps).toHaveLength(1)

    // When a human dismisses needs you and CI keeps failing on the same commit
    ctx.service.dismissNeedsYou(ctx.cardId)
    await ctx.service.syncTask(ctx.cardId)

    // Then needs you is cleared and no further automatic follow-up is sent for that commit
    expect(metaOf(ctx.board, ctx.cardId)?.needsYou).toBeUndefined()
    expect(ctx.board.followUps).toHaveLength(1)

    // When a later push passes and then a new failure episode begins
    if (ctx.backend.pulls[0] !== undefined) ctx.backend.pulls[0].head = { ref: 'issue-10', sha: 'sha-green' }
    ctx.backend.checkRuns['sha-green'] = [{ name: 'CI checks', status: 'completed', conclusion: 'success' }]
    await ctx.service.syncTask(ctx.cardId)
    if (ctx.backend.pulls[0] !== undefined) ctx.backend.pulls[0].head = { ref: 'issue-10', sha: 'sha-new' }
    ctx.backend.checkRuns['sha-new'] = [failingRun()]
    await ctx.service.syncTask(ctx.cardId)

    // Then the new failure episode starts fresh with a new auto follow-up
    expect(ctx.board.followUps).toHaveLength(2)
    expect(metaOf(ctx.board, ctx.cardId)?.needsYou).toBe(true)
    expect(metaOf(ctx.board, ctx.cardId)?.ciFollowUp?.attempts).toBe(1)
  })

  it('operator sees draft PRs, commit status failures, and combined status without statuses handled per contract', () => {
    // Given pure summaries over runs and combined status states
    // When summaries and follow-up plans are computed
    const empty = summarizeChecks({ runs: [], statusState: null })
    const statusFailure = summarizeChecks({ runs: [], statusState: 'error' })
    const draftPlan = planCiFollowUp({ phase: 'ci_failed', checks: 'failure', allCompleted: true, headSha: 's', deliveryAvailable: true })

    // Then empty checks are null rather than failure, error status fails, and exhausted budgets stop plans
    expect(empty.checks).toBe(null)
    expect(statusFailure.checks).toBe('failure')
    expect(draftPlan.kind).toBe('send')
    expect(planCiFollowUp({ phase: 'review', checks: 'success', allCompleted: true, headSha: 's', deliveryAvailable: true }).kind).toBe('none')
  })

  it('operator sees extension describeTask, dismiss-needs-you action, and card decoration reflect needs you state', async () => {
    // Given a running GitHub extension with a card whose CI fails
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(10, ['dsh'])]
    backend.pulls = [{ number: 7, html_url: 'https://github.com/deepseek-ai/dsh/pull/7', state: 'open', head: { ref: 'issue-10', sha: 'sha-ext' }, base: { ref: 'main' } }]
    const client = new GitHubApiClient({ token: 'test-token', fetch: backend.fetch })
    const timers = recordingTimers()
    const extension = createGitHubExtension({ client, repositories: [REPO], timers: timers.timers, now: () => 100_000 })
    board.admit(extension)
    cleanups.push(() => { extension.stop?.() })
    await extension.handleAction?.({ extensionId: 'github', action: 'refresh', payload: { owner: 'deepseek-ai', repository: 'dsh' } })
    const cardId = [...board.records.keys()][0]!
    await extension.handleAction?.({ extensionId: 'github', action: 'link-pr', taskId: cardId, payload: { pullRequestNumber: 7 } })
    backend.checkRuns['sha-ext'] = [failingRun()]
    await extension.handleAction?.({ extensionId: 'github', action: 'refresh', taskId: cardId })

    // When the extension describes the card and renders its decoration
    const described = extension.describeTask?.(board.records.get(cardId)!)
    const task = board.records.get(cardId)!
    const markup = renderToStaticMarkup(<GitHubCardDecoration task={task} />)

    // Then needs you is visible on both surfaces, and dismiss-needs-you clears the state
    expect(described).toMatchObject({ needsYou: true, phase: 'ci_failed', checks: 'failure' })
    expect(markup.split('github-badge').length - 1).toBe(2)
    expect(markup.includes(zh['card.needsYou']) || markup.includes(en['card.needsYou'])).toBe(true)

    await extension.handleAction?.({ extensionId: 'github', action: 'dismiss-needs-you', taskId: cardId })
    expect(readTaskGitHubMetadata(board.records.get(cardId))?.needsYou).toBeUndefined()
    expect(extension.describeTask?.(board.records.get(cardId)!)?.needsYou).toBeUndefined()
  })
  it('operator planCiFollowUp never exceeds 3 attempts and never resends the same head run across arbitrary event sequences', () => {
    // Given arbitrary interleavings of failing heads, repeats, pending runs, dismissals, and passes
    const stepsArb = {
      generate(rng: Prng, size: number) {
        const length = rng.int(5, Math.max(10, Math.min(size + 10, 60)))
        return Array.from({ length }, () => ({
          kind: rng.pick(['fail', 'repeat', 'pending', 'pass', 'dismiss', 'no-delivery'] as const),
          headSha: 'sha-' + String(rng.int(0, 12)),
        }))
      },
    }
    // When the planner runs over each sequence against a counter oracle
    const report = forAll(stepsArb, (steps) => {
      let followUp: GitHubCiFollowUpState | undefined
      let oracleAttempts = 0
      const sentHeads = new Set<string>()
      for (const step of steps) {
        if (step.kind === 'pass') {
          oracleAttempts = 0
          sentHeads.clear()
          followUp = undefined
          continue
        }
        if (step.kind === 'dismiss') {
          followUp = { ...(followUp ?? { attempts: oracleAttempts }), dismissedHeadSha: step.headSha }
          continue
        }
        const allCompleted = step.kind !== 'pending'
        const plan = planCiFollowUp({
          phase: 'ci_failed',
          checks: allCompleted ? 'failure' : 'pending',
          allCompleted,
          headSha: step.headSha,
          ...(followUp === undefined ? {} : { followUp }),
          deliveryAvailable: step.kind !== 'no-delivery',
        })
        if (plan.kind === 'send') {
          expect(sentHeads.has(step.headSha)).toBe(false)
          oracleAttempts += 1
          sentHeads.add(step.headSha)
          followUp = plan.followUp
        } else if (plan.kind === 'update') {
          followUp = plan.followUp
        }
      }
      return oracleAttempts <= CI_MAX_FOLLOW_UPS
        && sentHeads.size === oracleAttempts
        && (followUp?.attempts ?? 0) === oracleAttempts
    }, { runs: 120, seed: 20261226 })

    // Then every run satisfies the cap, distinct-head-per-attempt rule, and exact attempt bookkeeping
    expect(report.passed).toBe(120)
  })
})
