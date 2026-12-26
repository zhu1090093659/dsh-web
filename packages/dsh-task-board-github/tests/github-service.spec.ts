import { describe, expect, it } from 'vitest'
import type { TaskBoardExtension, TaskBoardExtensionHost } from '../src/core/contract.ts'
import type { HostTimerFace } from '../src/core/timers.ts'
import type { TaskRecord } from '../src/core/task-record.ts'
import { readTaskGitHubMetadata, type GitHubRepoConfig } from '../src/core/types.ts'
import { GitHubApiClient } from '../src/host/client.ts'
import { GitHubSyncService } from '../src/host/service.ts'
import { FakeBoard, recordingTimers, withExecution } from './support/fake-board.ts'
import { FakeGitHubBackend, issueFixture, json } from './support/fake-github.ts'

const REPO: GitHubRepoConfig = { owner: 'deepseek-ai', repository: 'dsh', inclusionLabel: 'dsh' }

function faceOf(board: FakeBoard): TaskBoardExtensionHost {
  let face: TaskBoardExtensionHost | undefined
  const stub: TaskBoardExtension = { id: 'github', apiVersion: 1, start: host => { face = host } }
  board.admit(stub)
  if (face === undefined) throw new Error('the fake board did not start the provider')
  return face
}

function makeService(
  board: FakeBoard,
  backend: FakeGitHubBackend,
  options: {
    repositories?: GitHubRepoConfig[]
    now?: () => number
    timers?: HostTimerFace
    token?: string
    workspaces?: Array<{ id: string, path?: string, name?: string, title?: string, defaultEnvironmentId?: string }>
    environments?: { mainDirectory?(id: string): string }
  } = {},
): GitHubSyncService {
  return new GitHubSyncService({
    host: faceOf(board),
    client: new GitHubApiClient({ token: options.token ?? 'test-token', fetch: backend.fetch }),
    repositories: options.repositories ?? [REPO],
    now: options.now ?? (() => 100),
    ...(options.timers === undefined ? {} : { timers: options.timers }),
    ...(options.workspaces === undefined
      ? {}
      : {
          workspaceRegistry: () => ({
            list: () => options.workspaces ?? [],
            ...(options.environments === undefined ? {} : { environments: options.environments }),
          }),
        }),
  })
}

function cards(board: FakeBoard): TaskRecord[] {
  return [...board.records.values()]
}

describe('GitHub sync service', () => {
  it('operator sees an issue carrying the inclusion label imported once and reconciled on every later sync', async () => {
    // Given a repository with one includable issue and one that lacks the label
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(10, ['dsh', 'bug'], 'Issue 10 description'), issueFixture(11, ['feature'])]
    const service = makeService(board, backend)

    // When the repository is synchronized
    const first = await service.syncRepository('deepseek-ai', 'dsh')

    // Then only the labeled issue is materialized, carrying its remote metadata
    expect(first.synced).toBe(1)
    expect(cards(board)).toHaveLength(1)
    const task = cards(board)[0]!
    expect(readTaskGitHubMetadata(task)?.issueNumber).toBe(10)
    expect(readTaskGitHubMetadata(task)?.remoteLabels).toEqual(['dsh', 'bug'])
    expect(task.tags).toBeUndefined()

    const second = await service.syncRepository('deepseek-ai', 'dsh')

    expect(second.synced).toBe(1)
    expect(cards(board)).toHaveLength(1)
    expect(cards(board)[0]?.id).toBe(task.id)
  })

  it('operator syncing an unchanged repository does not rewrite linked cards or their sync time', async () => {
    // Given two linked cards from a completed sync
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(10, ['dsh']), issueFixture(11, ['dsh'])]
    let now = 100
    const service = makeService(board, backend, { now: () => now })
    await service.syncRepository('deepseek-ai', 'dsh')
    for (const [id, task] of [...board.records]) {
      const copy = JSON.parse(JSON.stringify(task)) as TaskRecord
      const integrations = copy.integrations as Record<string, unknown>
      const github = integrations.github as Record<string, unknown>
      board.records.set(id, { ...copy, integrations: { ...integrations, github: Object.fromEntries(Object.entries(github).reverse()) } })
    }
    const before = cards(board).map(task => task.updatedAt)
    expect(board.integrationWrites).toBe(0)

    // When the same remote state is polled again
    now = 200
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then no unchanged card is written and its last sync time does not move
    expect(board.integrationWrites).toBe(0)
    expect(cards(board).map(task => task.updatedAt)).toEqual(before)
    expect(cards(board).map(task => readTaskGitHubMetadata(task)?.lastSyncedAt)).toEqual([100, 100])

    // When one issue actually changes
    backend.issues[0]!.title = 'Changed title'
    now = 300
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then only that card is written
    expect(board.integrationWrites).toBe(1)
    const changed = cards(board).find(task => readTaskGitHubMetadata(task)?.issueNumber === 10)
    expect(readTaskGitHubMetadata(changed)?.remoteTitle).toBe('Changed title')
    expect(readTaskGitHubMetadata(changed)?.lastSyncedAt).toBe(300)

    // And the following poll is quiet again
    await service.syncRepository('deepseek-ai', 'dsh')
    expect(board.integrationWrites).toBe(1)
  })

  it('operator sees a completed card stay untouched when its remote issue changes', async () => {
    // Given a done card from an earlier sync
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(12, ['dsh'], 'Done issue')]
    let now = 100
    const service = makeService(board, backend, { now: () => now })
    await service.syncRepository('deepseek-ai', 'dsh')
    const completed = cards(board)[0]!
    board.records.set(completed.id, { ...completed, status: 'done' })
    const before = JSON.stringify(board.records.get(completed.id))

    // When the issue later changes on GitHub
    backend.issues[0]!.title = 'Changed after completion'
    backend.issues[0]!.state = 'closed'
    now = 200
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then the completed card is neither written nor stamped with a newer sync time
    expect(board.integrationWrites).toBe(0)
    expect(JSON.stringify(board.records.get(completed.id))).toBe(before)

    // And a failing pass and a manual refresh leave it alone too
    backend.networkFailure = true
    now = 300
    const failed = await service.syncRepository('deepseek-ai', 'dsh')
    expect(failed.errors.length).toBeGreaterThan(0)
    expect(board.integrationWrites).toBe(0)
    expect(JSON.stringify(board.records.get(completed.id))).toBe(before)
    expect((await service.syncTask(completed.id)).ok).toBe(true)
    expect(JSON.stringify(board.records.get(completed.id))).toBe(before)
  })

  it('operator assigning an issue to the authenticated account imports it with no inclusion label', async () => {
    // Given a repository that also includes the account's assigned issues, a
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.login = 'zhu1090093659'
    backend.issues = [
      issueFixture(20, ['bug'], 'assigned to me', ['zhu1090093659']),
      issueFixture(21, ['bug'], 'assigned to someone else', ['Aa728848']),
    ]
    const service = makeService(board, backend, { repositories: [{ ...REPO, assignee: '@me' }] })

    // When the repository is synchronized
    const result = await service.syncRepository('deepseek-ai', 'dsh')

    // Then only the assigned issue became a card, so no label was needed
    expect(result.errors).toEqual([])
    expect(cards(board).map(card => readTaskGitHubMetadata(card)?.issueNumber)).toEqual([20])
  })

  it('operator unassigning the last channel deactivates the card without deleting it', async () => {
    // Given a card imported through the assignee channel
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.login = 'zhu1090093659'
    backend.issues = [issueFixture(30, ['bug'], '', ['zhu1090093659'])]
    const service = makeService(board, backend, { repositories: [{ ...REPO, assignee: '@me' }] })
    await service.syncRepository('deepseek-ai', 'dsh')
    expect(readTaskGitHubMetadata(cards(board)[0]!)?.deactivated).toBeUndefined()

    // When the issue is reassigned away and no label carries it either
    backend.issues = [issueFixture(30, ['bug'], '', ['Aa728848'])]
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then the card is deactivated but still on the board
    expect(cards(board)).toHaveLength(1)
    expect(readTaskGitHubMetadata(cards(board)[0]!)?.deactivated).toBe(true)
  })

  it('operator restarting the extension re-adopts the cards the board already holds', async () => {
    // Given a board already carrying a synchronized card (an earlier session,
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(10, ['dsh', 'bug'])]
    board.seed({
      id: 'task-existing',
      title: 'Issue 10',
      integrations: {
        github: {
          provider: 'github',
          owner: 'deepseek-ai',
          repository: 'dsh',
          issueNumber: 10,
          issueUrl: 'https://github.com/deepseek-ai/dsh/issues/10',
          remoteLabels: ['dsh', 'bug'],
        },
      },
    })
    const service = makeService(board, backend)

    // When the provider starts and synchronizes
    service.start()
    await service.syncRepository('deepseek-ai', 'dsh')
    service.stop()

    // Then the stored card is adopted rather than duplicated
    expect(cards(board)).toHaveLength(1)
    expect(cards(board)[0]?.id).toBe('task-existing')
    expect(readTaskGitHubMetadata(cards(board)[0])?.issueNumber).toBe(10)
  })

  it('operator removing the inclusion label keeps the card and its execution history until it returns', async () => {
    // Given an imported card that has already run to success
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(25, ['dsh'])]
    const service = makeService(board, backend)
    await service.syncRepository('deepseek-ai', 'dsh')
    const task = cards(board)[0]!
    board.seed(withExecution(task, { id: 'exec-1', startedAt: 150, settledAt: 160, result: 'succeeded' }))

    // When the inclusion label is removed on GitHub and the repository is synchronized
    backend.issues[0]!.labels = ['some-other-label']
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then the card is deactivated, not deleted, and its history survives
    const deactivated = board.records.get(task.id)
    expect(readTaskGitHubMetadata(deactivated)?.deactivated).toBe(true)
    expect(deactivated?.executions).toHaveLength(1)
    expect(deactivated?.executions[0]?.result).toBe('succeeded')

    backend.issues[0]!.labels = ['dsh', 'some-other-label']
    await service.syncRepository('deepseek-ai', 'dsh')

    const restored = board.records.get(task.id)
    expect(readTaskGitHubMetadata(restored)?.deactivated).toBeUndefined()
    expect(restored?.executions).toHaveLength(1)
  })

  it('operator sees a card keep its execution prompt when the remote issue changes after the first run', async () => {
    // Given an imported card whose prompt was generated from the issue
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(50, ['dsh'], 'Initial Prompt Content')]
    const service = makeService(board, backend)
    await service.syncRepository('deepseek-ai', 'dsh')
    const task = cards(board)[0]!
    const recorded = task.prompt
    expect(recorded).toContain('- 标题：Issue 50')

    board.seed(withExecution(task, { id: 'exec-50', startedAt: 150 }))

    // When the remote title and body are edited on GitHub
    backend.issues[0]!.title = 'Changed Title'
    backend.issues[0]!.body = 'Changed Remote Body'
    backend.issues[0]!.updated_at = '2026-09-02T11:00:00Z'
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then the board refused the content patch: the recorded prompt and title
    const stored = board.records.get(task.id)!
    expect(stored.prompt).toBe(recorded)
    expect(stored.prompt).not.toContain('Changed Title')
    expect(stored.title).toBe('Issue 50')
    expect(readTaskGitHubMetadata(stored)?.remoteTitle).toBe('Changed Title')
    expect(readTaskGitHubMetadata(stored)?.remoteBody).toBe('Changed Remote Body')
  })

  it('operator moving a card writes back only DSH-owned labels and leaves repository labels alone', async () => {
    // Given an imported issue carrying repository labels
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(77, ['dsh', 'bug', 'priority:p0', 'team:core'])]
    const service = makeService(board, backend)
    await service.syncRepository('deepseek-ai', 'dsh')
    const task = cards(board)[0]!

    // When the card is moved to running
    await service.writeBackTaskStatus(task.id, 'running')

    // Then the DSH state label is added and every repository label survives
    const running = backend.labelsOf(77)
    expect(running).toContain('dsh:state:running')
    expect(running).toContain('bug')
    expect(running).toContain('priority:p0')
    expect(running).toContain('team:core')

    await service.writeBackTaskStatus(task.id, 'done')

    const done = backend.labelsOf(77)
    expect(done).toContain('dsh:state:done')
    expect(done).not.toContain('dsh:state:running')
    expect(done).toContain('bug')
    expect(done).toContain('priority:p0')
    expect(done).toContain('team:core')
  })

  it('operator keeps working locally while GitHub is unreachable, and the failure is reported', async () => {
    // Given a GitHub backend that times out
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.networkFailure = true
    const service = makeService(board, backend)

    // When a sync runs
    const result = await service.syncRepository('deepseek-ai', 'dsh')

    // Then the failure is reported back rather than thrown at the local runtime
    expect(result.synced).toBe(0)
    expect(result.errors.length).toBeGreaterThan(0)
    expect(result.errors[0]).toContain('ETIMEDOUT')
  })

  it('operator creates a pull request only for a branch that already exists remotely', async () => {
    // Given an imported issue and a repository whose only remote branch is feature-88
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(88, ['dsh'], 'Implement PR')]
    backend.branches = ['feature-88']
    const service = makeService(board, backend)
    await service.syncRepository('deepseek-ai', 'dsh')
    const task = cards(board)[0]!

    // When a PR is requested for a branch that is not on the remote
    // Then the request is refused with the reason, and no PR is recorded
    await expect(service.createPullRequest(task.id, { headBranch: 'non-existent-branch' }))
      .rejects.toThrow('branch "non-existent-branch" does not exist on remote')
    expect(backend.pulls).toHaveLength(0)

    const pull = await service.createPullRequest(task.id, { headBranch: 'feature-88', draft: true })

    expect(pull.number).toBe(1)
    expect(pull.draft).toBe(true)
    expect(backend.labelsOf(88)).toContain('dsh:phase:pr')
    const updated = board.records.get(task.id)!
    expect(readTaskGitHubMetadata(updated)?.pullRequest?.number).toBe(1)
    expect(readTaskGitHubMetadata(updated)?.pullRequest?.state).toBe('open')
  })

  it('operator sees a merged pull request settle the card and close the issue when that policy is on', async () => {
    // Given a configured repository that closes the issue on merge, with a PR open
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(90, ['dsh'])]
    backend.branches = ['branch-90']
    const service = makeService(board, backend, { repositories: [{ ...REPO, closeIssueOnMerge: true }] })
    await service.syncRepository('deepseek-ai', 'dsh')
    const task = cards(board)[0]!
    await service.createPullRequest(task.id, { headBranch: 'branch-90' })

    // When the PR is merged on GitHub and the repository is synchronized
    backend.pulls[0]!.merged = true
    backend.pulls[0]!.state = 'closed'
    backend.pulls[0]!.merged_at = '2026-09-02T12:00:00Z'
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then the card records the merged PR, drops the PR phase label, gains the
    const settled = board.records.get(task.id)!
    expect(readTaskGitHubMetadata(settled)?.pullRequest?.state).toBe('merged')
    const labels = backend.labelsOf(90)
    expect(labels).not.toContain('dsh:phase:pr')
    expect(labels).toContain('dsh:state:done')
    expect(backend.stateOf(90)).toBe('closed')
    expect(readTaskGitHubMetadata(settled)?.remoteState).toBe('closed')
  })

  it('operator sees an abandoned pull request leave the issue open and the card reconciled', async () => {
    // Given a repository that closes the issue on merge, with a PR open
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(95, ['dsh'])]
    backend.branches = ['branch-95']
    const service = makeService(board, backend, { repositories: [{ ...REPO, closeIssueOnMerge: true }] })
    await service.syncRepository('deepseek-ai', 'dsh')
    const task = cards(board)[0]!
    await service.createPullRequest(task.id, { headBranch: 'branch-95' })

    // When the PR is closed without being merged
    backend.pulls[0]!.merged = false
    backend.pulls[0]!.state = 'closed'
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then the card reports the closed PR while the issue stays open
    const settled = board.records.get(task.id)!
    expect(readTaskGitHubMetadata(settled)?.pullRequest?.state).toBe('closed')
    expect(backend.stateOf(95)).toBe('open')
    expect(readTaskGitHubMetadata(settled)?.remoteState).toBe('open')
  })

  it('operator deleting a synchronized card sees the issue skipped on later syncs until unskipped', async () => {
    // Given a synchronized card the operator then deletes
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(120, ['dsh'])]
    const service = makeService(board, backend)
    await service.syncRepository('deepseek-ai', 'dsh')
    const deleted = cards(board)[0]!
    board.emitTaskDeleted({ taskId: deleted.id })
    service.handleTaskDeleted(deleted.id)
    board.records.delete(deleted.id)

    // When the repository is synchronized again while the tombstone stands
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then the deleted issue does not come back
    expect(cards(board)).toHaveLength(0)
    expect(service.skippedIssues()).toHaveLength(1)

    // When the operator clears the skip tombstone and syncs again
    const cleared = service.clearIssueSkip('deepseek-ai', 'dsh', 120)
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then the issue can be imported once more as a fresh card
    expect(cleared).toBe(true)
    expect(cards(board)).toHaveLength(1)
    expect(cards(board)[0]?.id).not.toBe(deleted.id)
    expect(readTaskGitHubMetadata(cards(board)[0])?.issueNumber).toBe(120)
  })

  it('operator gets background polling on the configured interval, independent of the session heartbeat', () => {
    // Given a repository configured to poll every 60 seconds
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    const recorder = recordingTimers()
    const service = makeService(board, backend, {
      repositories: [{ ...REPO, pollingIntervalMs: 60_000 }],
      timers: recorder.timers,
    })

    // When polling starts and then stops
    // When polling starts and then stops
    service.start()
    expect(recorder.armed).toEqual([{ kind: 'interval', delay: 60_000 }])
    service.stop()
    expect(recorder.cancelledCount()).toBe(1)
  })

  it('operator sees the GitHub summary report credential presence without ever carrying the token', () => {
    // Given a service holding a credential
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.fetch = async () => json([])
    const service = makeService(board, backend, { token: 'super-secret-token' })

    // When the summary the browser and the agent may read is produced
    const summary = service.snapshotSummary()

    // Then it reports that a credential exists and which repositories are
    expect(summary.hasCredential).toBe(true)
    expect(summary.repositories).toHaveLength(1)
    expect(summary.repositories[0]?.owner).toBe('deepseek-ai')
    expect(JSON.stringify(summary)).not.toContain('super-secret-token')
  })

  it('operator sees a synchronized issue pinned to the checkout of the same name', async () => {
    // Given a deployment holding two checkouts, one of which is this repository
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(80, ['dsh'])]
    const service = makeService(board, backend, {
      workspaces: [{ id: 'ws-dsh', path: '/home/dev/code/dsh' }, { id: 'ws-web', path: '/home/dev/code/dsh-web' }],
    })

    // When the sync materializes the card
    await service.syncAll()

    // Then it is pinned to the matching checkout, not to the most recent one
    const card = cards(board).find(candidate => readTaskGitHubMetadata(candidate)?.issueNumber === 80)
    expect(card?.workspaceId).toBe('ws-dsh')
  })

  it('operator whose checkout is named differently sees no pin rather than a wrong one', async () => {
    // Given a deployment whose checkouts do not match the repository name
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(81, ['dsh'])]
    const service = makeService(board, backend, {
      workspaces: [{ id: 'ws-a', path: '/home/dev/work/harness' }, { id: 'ws-b', path: '/home/dev/work/site' }],
    })

    // When the sync materializes the card
    await service.syncAll()

    // Then nothing is pinned: an unmatched repository keeps the board's own
    const card = cards(board).find(candidate => readTaskGitHubMetadata(candidate)?.issueNumber === 81)
    expect(card?.workspaceId).toBeUndefined()
  })

  it('operator with two checkouts of the same project sees no pin, because the choice is theirs', async () => {
    // Given an ambiguous deployment
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(82, ['dsh'])]
    const service = makeService(board, backend, {
      workspaces: [{ id: 'ws-one', path: '/home/dev/personal/dsh' }, { id: 'ws-two', path: '/home/dev/work/dsh' }],
    })

    // When the sync materializes the card
    await service.syncAll()

    // Then neither is chosen
    const card = cards(board).find(candidate => readTaskGitHubMetadata(candidate)?.issueNumber === 82)
    expect(card?.workspaceId).toBeUndefined()
  })

  it('operator on a deployment with no workspace registry is unaffected', async () => {
    // Given a service wired with no registry at all
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(83, ['dsh'])]
    const service = makeService(board, backend)

    // When the sync materializes the card
    await service.syncAll()

    // Then the card was still materialized, and it simply carries no pin
    const card = cards(board).find(candidate => readTaskGitHubMetadata(candidate)?.issueNumber === 83)
    expect([card?.title, card?.workspaceId]).toEqual(['Issue 83', undefined])
  })

  it('operator on an environment-backed workspace registry sees a synchronized issue pinned via mainDirectory and title', async () => {
    // Given a registry exposing defaultEnvironmentId and environments.mainDirectory without a legacy path field
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(84, ['dsh'])]
    const service = makeService(board, backend, {
      workspaces: [
        { id: 'ws-dsh', title: 'DSH Main', defaultEnvironmentId: 'env-dsh' },
        { id: 'ws-other', title: 'Other', defaultEnvironmentId: 'env-other' },
      ],
      environments: {
        mainDirectory: id => id === 'env-dsh' ? '/home/dev/code/dsh' : '/home/dev/code/other',
      },
    })

    // When the sync materializes the card
    await service.syncAll()

    // Then it pins to the matching environment directory rather than failing on the missing path property
    const card = cards(board).find(candidate => readTaskGitHubMetadata(candidate)?.issueNumber === 84)
    expect(card?.workspaceId).toBe('ws-dsh')
  })

  it('operator sees sync continue without a pin when environments.mainDirectory throws and no title matches', async () => {
    // Given a registry whose environment lookup throws for an entry with an unrelated title
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(85, ['dsh'])]
    const service = makeService(board, backend, {
      workspaces: [{ id: 'ws-broken', title: 'Unrelated', defaultEnvironmentId: 'env-broken' }],
      environments: {
        mainDirectory: () => { throw new Error('environment offline') },
      },
    })

    // When the sync materializes the card
    const summary = await service.syncAll()

    // Then sync succeeds without errors and leaves the card unpinned
    expect(summary.errors).toEqual([])
    const card = cards(board).find(candidate => readTaskGitHubMetadata(candidate)?.issueNumber === 85)
    expect([card?.title, card?.workspaceId]).toEqual(['Issue 85', undefined])
  })

  it('operator sees background sync skip when fiberSignal aborts and run through runTask while active', async () => {
    // Given a service wired with a live fiber signal and task tracker
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(86, ['dsh'])]
    const controller = new AbortController()
    let taskCalls = 0
    let stoppedByTimer = false
    const activeService = new GitHubSyncService({
      host: faceOf(board),
      client: new GitHubApiClient({ token: 'test-token', fetch: backend.fetch }),
      repositories: [{ ...REPO, pollingIntervalMs: 60_000 }],
      fiberSignal: controller.signal,
      runTask: callback => {
        taskCalls += 1
        return callback()
      },
      timers: {
        timeout: () => () => {},
        interval: () => () => { stoppedByTimer = true },
      },
    })

    // When the service starts and its fiber signal later aborts
    activeService.start()
    await Promise.resolve()
    controller.abort()
    activeService.dispose()

    // Then the initial background sync ran through runTask and abort cancelled the timer
    expect(taskCalls).toBe(1)
    expect(stoppedByTimer).toBe(true)
  })
})
