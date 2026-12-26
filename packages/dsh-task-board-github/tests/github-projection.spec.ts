import { describe, expect, it } from 'vitest'
import {
  computeLabelWriteBack,
  isDshManagedLabel,
  isIssueIncluded,
  issueAssignees,
  materializeTaskFromIssue,
  reconcileIssueWithTask,
  resolveStatusFromLabels,
} from '../src/core/projection.ts'
import { fingerprint, issueSourceHash } from '../src/core/prompt.ts'
import {
  normalizeGitHubMetadata,
  readTaskGitHubMetadata,
  resolveRepoConfig,
  type GitHubIssuePayload,
  type ResolvedGitHubRepoConfig,
} from '../src/core/types.ts'
import { plainTask } from './support/fake-board.ts'

const sampleConfig: ResolvedGitHubRepoConfig = resolveRepoConfig({
  owner: 'deepseek-ai',
  repository: 'dsh',
  inclusionLabel: 'dsh',
  managedLabelPrefix: 'dsh:',
  prPhaseLabel: 'dsh:phase:pr',
})

function remoteIssue(overrides: Partial<GitHubIssuePayload> = {}): GitHubIssuePayload {
  return {
    number: 101,
    title: 'Issue 101',
    body: 'Body',
    state: 'open',
    html_url: 'https://github.com/deepseek-ai/dsh/issues/101',
    labels: ['bug', 'dsh'],
    updated_at: '2026-09-02T12:00:00Z',
    ...overrides,
  }
}

describe('GitHub issue inclusion', () => {
  it('operator includes an issue by its label or by assignment, and only those two channels', () => {
    // Given a repository configured for both channels, with the assignee
    const config = resolveRepoConfig({ owner: 'deepseek-ai', repository: 'dsh', inclusionLabel: 'dsh', assignee: 'zhu1090093659' })

    // When each shape of issue is tested
    // Then label-only, assignee-only and both are in, and neither one is out
    expect(isIssueIncluded(remoteIssue({ labels: ['dsh'] }), config)).toBe(true)
    expect(isIssueIncluded(remoteIssue({ labels: ['bug'], assignees: [{ login: 'Zhu1090093659' }] }), config)).toBe(true)
    expect(isIssueIncluded(remoteIssue({ labels: ['dsh'], assignees: [{ login: 'zhu1090093659' }] }), config)).toBe(true)
    expect(isIssueIncluded(remoteIssue({ labels: ['bug'], assignees: [{ login: 'someone-else' }] }), config)).toBe(false)
    expect(isIssueIncluded(remoteIssue({ labels: [], assignees: [] }), config)).toBe(false)
  })

  it('operator taking unassigned issues collects the ones nobody owns, and still leaves other people\'s alone', () => {
    // Given a repository whose issues are never assigned to anyone
    const config = resolveRepoConfig({ owner: 'deepseek-ai', repository: 'dsh', inclusionLabel: 'dsh', assignee: 'zhu1090093659', includeUnassigned: true })

    // When an unassigned issue and an issue assigned to someone else are tested
    // Then the unassigned one is in, and the other person\'s assignment is
    expect(isIssueIncluded(remoteIssue({ labels: ['bug'], assignees: [] }), config)).toBe(true)
    expect(isIssueIncluded(remoteIssue({ labels: ['bug'], assignees: [{ login: 'someone-else' }] }), config)).toBe(false)
    expect(isIssueIncluded(remoteIssue({ labels: ['dsh'] }), config)).toBe(true)
    expect(isIssueIncluded(remoteIssue({ labels: [], assignees: [{ login: 'Zhu1090093659' }] }), config)).toBe(true)
  })

  it('operator leaving the unassigned channel off imports no unassigned issue', () => {
    // Given a repository configured with only the label and assignee channels
    const config = resolveRepoConfig({ owner: 'deepseek-ai', repository: 'dsh', inclusionLabel: 'dsh', assignee: 'zhu1090093659' })

    // When the resolved default and an unassigned issue are read
    // Then the channel defaults to off, so that issue stays out
    expect(config.includeUnassigned).toBe(false)
    expect(isIssueIncluded(remoteIssue({ labels: ['bug'], assignees: [] }), config)).toBe(false)
  })

  it('operator reading assignees from either payload shape gets lowercased logins', () => {
    // Given payloads carrying user objects and bare strings
    // When the assignees are read
    // Then both shapes resolve and empty entries are dropped
    expect(issueAssignees(remoteIssue({ assignees: [{ login: 'Zhu' }] }))).toEqual(['zhu'])
    expect(issueAssignees(remoteIssue({ assignees: ['Aa728848', ''] }))).toEqual(['aa728848'])
    expect(issueAssignees(remoteIssue({ assignees: null }))).toEqual([])
  })

  it('operator leaving @me unresolved imports nothing by assignment, because the host resolves it first', () => {
    // Given a configuration still carrying the placeholder
    const config = resolveRepoConfig({ owner: 'deepseek-ai', repository: 'dsh', assignee: '@me' })

    // When an issue assigned to the account is tested
    // Then the placeholder matches no login: only the host's substitution can
    expect(isIssueIncluded(remoteIssue({ labels: [], assignees: [{ login: 'zhu1090093659' }] }), config)).toBe(false)
  })

  it('operator keeping an issue assigned to the configured login keeps its card active with no label', () => {
    // Given a card whose issue carries no inclusion label but is assigned here
    const config = resolveRepoConfig({ owner: 'deepseek-ai', repository: 'dsh', assignee: 'zhu1090093659' })
    const issue = remoteIssue({ number: 5, labels: ['bug'], assignees: [{ login: 'zhu1090093659' }] })

    // When it is reconciled
    const task = reconcileIssueWithTask(plainTask('task-assigned'), issue, 200, config)

    // Then the card is not deactivated
    expect(readTaskGitHubMetadata(task)?.deactivated).toBeUndefined()
  })
})

describe('GitHub projection and label management', () => {
  it('operator sees DSH-owned labels recognized and the inclusion label left alone', () => {
    // Given a repository whose managed prefix, state labels and PR phase label are configured
    // When each label is classified for DSH ownership
    // Then the managed ones are owned, and the inclusion label is not, so write-back
    expect(isDshManagedLabel('dsh:state:todo', sampleConfig)).toBe(true)
    expect(isDshManagedLabel('dsh:state:done', sampleConfig)).toBe(true)
    expect(isDshManagedLabel('dsh:phase:pr', sampleConfig)).toBe(true)
    expect(isDshManagedLabel('dsh:custom', sampleConfig)).toBe(true)
    expect(isDshManagedLabel('bug', sampleConfig)).toBe(false)
    expect(isDshManagedLabel('security', sampleConfig)).toBe(false)
    expect(isDshManagedLabel('priority:high', sampleConfig)).toBe(false)
    expect(isDshManagedLabel('dsh', sampleConfig)).toBe(false)
  })

  it('operator moving a card writes back only DSH-owned labels and leaves repository labels intact', () => {
    // Given an issue carrying repository labels, the inclusion label and a stale state label
    const current = ['bug', 'security', 'dsh', 'dsh:state:todo', 'priority:high']

    // When the card moves to done
    const { labelsToAdd, labelsToRemove } = computeLabelWriteBack(current, 'done', false, sampleConfig)

    // Then only the DSH state label changes, and the repository labels are never touched
    expect(labelsToRemove).toEqual(['dsh:state:todo'])
    expect(labelsToAdd).toEqual(['dsh:state:done'])
    expect(labelsToRemove).not.toContain('bug')
    expect(labelsToRemove).not.toContain('security')
    expect(labelsToRemove).not.toContain('priority:high')
    expect(labelsToRemove).not.toContain('dsh')
  })

  it('operator with an active pull request sees the PR phase label added and removed with the PR', () => {
    // Given an issue whose card is running with no PR yet
    const current = ['bug', 'dsh', 'dsh:state:todo']

    // When the PR becomes active
    const withPr = computeLabelWriteBack(current, 'running', true, sampleConfig)

    // Then both the state label and the PR phase label are added
    expect(withPr.labelsToAdd).toContain('dsh:state:running')
    expect(withPr.labelsToAdd).toContain('dsh:phase:pr')

    const prActiveLabels = ['bug', 'dsh', 'dsh:state:running', 'dsh:phase:pr']
    const prSettled = computeLabelWriteBack(prActiveLabels, 'done', false, sampleConfig)
    expect(prSettled.labelsToRemove).toContain('dsh:state:running')
    expect(prSettled.labelsToRemove).toContain('dsh:phase:pr')
    expect(prSettled.labelsToAdd).toEqual(['dsh:state:done'])
  })

  it('operator importing an issue sees its remote state project onto a board column', () => {
    // Given issues carrying various remote states and DSH state labels
    // When each is projected into the local board
    // Then the remote closed state and the managed state labels decide the column
    expect(resolveStatusFromLabels(['bug', 'dsh'], 'open', sampleConfig)).toBe('todo')
    expect(resolveStatusFromLabels(['bug', 'dsh:state:backlog'], 'open', sampleConfig)).toBe('todo')
    expect(resolveStatusFromLabels(['dsh:state:failed'], 'open', sampleConfig)).toBe('failed')
    expect(resolveStatusFromLabels(['dsh:state:done'], 'open', sampleConfig)).toBe('done')
    expect(resolveStatusFromLabels(['bug'], 'closed', sampleConfig)).toBe('done')
  })

  it('operator importing an issue gets a card carrying the full provider metadata', () => {
    // Given a GitHub issue carrying the inclusion label and some repository labels
    const issue = remoteIssue({
      number: 42,
      node_id: 'I_node123',
      title: 'Fix issue 42',
      body: 'Detailed description of fix',
      labels: ['dsh', 'dsh:state:todo', 'component:ui'],
      updated_at: '2026-09-02T10:00:00Z',
      html_url: 'https://github.com/deepseek-ai/dsh/issues/42',
    })

    // When it is materialized as a card
    const task = materializeTaskFromIssue(issue, 'task-uuid', 100, sampleConfig)

    // Then the card carries the stable identity and the remote metadata
    expect(task.id).toBe('task-uuid')
    expect(task.title).toBe('Fix issue 42')
    expect(task.description).toBe('Detailed description of fix')
    expect(task.prompt).toContain('GitHub issue deepseek-ai/dsh#42')
    expect(task.prompt).toContain('task_board_github_comment')
    expect(task.prompt).toContain('https://github.com/deepseek-ai/dsh/issues/42')
    expect(task.prompt).not.toContain('Detailed description of fix')
    expect(task.status).toBe('todo')
    expect(task.integrations?.github).toEqual({
      provider: 'github',
      owner: 'deepseek-ai',
      repository: 'dsh',
      issueNumber: 42,
      issueNodeId: 'I_node123',
      issueUrl: 'https://github.com/deepseek-ai/dsh/issues/42',
      remoteTitle: 'Fix issue 42',
      remoteBody: 'Detailed description of fix',
      remoteState: 'open',
      remoteLabels: ['dsh', 'dsh:state:todo', 'component:ui'],
      lastSyncedAt: 100,
      lastRemoteUpdatedAt: Date.parse('2026-09-02T10:00:00Z'),
      promptHash: fingerprint(task.prompt),
    })
  })

  it('operator moving a card with the legacy backlog label to todo swaps only state labels', () => {
    // Given an open issue carrying the configured legacy backlog state label
    const current = ['bug', 'dsh:state:backlog']

    // When labels are written back for the todo column it maps to
    const { labelsToAdd, labelsToRemove } = computeLabelWriteBack(current, 'todo', false, sampleConfig)

    // Then the todo state label replaces the backlog label and repository labels stay untouched
    expect(labelsToAdd).toEqual(['dsh:state:todo'])
    expect(labelsToRemove).toEqual(['dsh:state:backlog'])
  })

  it('operator importing an issue with many labels is not truncated by the native tag limit', () => {
    // Given an issue carrying more labels than the native 8-tag limit allows
    const manyLabels = Array.from({ length: 12 }, (_, index) => `label-${String(index + 1)}`)
    const issue = remoteIssue({ number: 99, title: 'Many labels', body: '', labels: manyLabels })

    // When it is materialized as a card
    const task = materializeTaskFromIssue(issue, 'task-many-labels', 100, sampleConfig)

    // Then every remote label is retained as provider metadata, and none of them
    expect(readTaskGitHubMetadata(task)?.remoteLabels).toHaveLength(12)
    expect(task.tags).toBeUndefined()
  })

  it('operator sees a reconciled card propose the remote content it read', () => {
    // Given a card whose local text has drifted from the issue
    const existing = plainTask('task-1', { title: 'Old Title', description: 'Old Desc', prompt: 'Old Prompt' })

    // When the issue is reconciled against it
    const reconciled = reconcileIssueWithTask(
      existing,
      remoteIssue({ number: 101, title: 'New Remote Title', body: 'New Remote Body' }),
      20,
      sampleConfig,
    )

    // Then the proposal carries the remote content, and the board's own gate
    expect(reconciled.title).toBe('New Remote Title')
    expect(reconciled.description).toBe('New Remote Body')
    expect(reconciled.prompt).toContain('GitHub issue deepseek-ai/dsh#101')
    expect(reconciled.prompt).toContain('- 标题：New Remote Title')
    expect(reconciled.prompt).not.toContain('New Remote Body')
    expect(readTaskGitHubMetadata(reconciled)?.remoteTitle).toBe('New Remote Title')
    expect(readTaskGitHubMetadata(reconciled)?.issueNumber).toBe(101)
    expect(readTaskGitHubMetadata(reconciled)?.lastSyncedAt).toBe(20)
  })

  it('operator syncing again keeps the stored model analysis after the prompt is rendered from it', () => {
    // Given a synchronized card carrying a fresh analysis
    const first = reconcileIssueWithTask(plainTask('task-1'), remoteIssue(), 10, sampleConfig)
    const analysis = {
      goal: 'Keep the analysis',
      steps: ['Read the file'],
      acceptance: ['It stays'],
      needsCodeChange: true,
      sourceHash: issueSourceHash('Issue 101', 'Body'),
      model: 'test/model',
      generatedAt: 5,
    }
    const existing = {
      ...first,
      integrations: { ...first.integrations, github: { ...first.integrations?.github as Record<string, unknown>, analysis } },
    }

    // When the same issue is reconciled again
    const next = reconcileIssueWithTask(existing, remoteIssue(), 20, sampleConfig)

    // Then the analysis survives and the next prompt still carries it
    expect(readTaskGitHubMetadata(next)?.analysis).toEqual(analysis)
    expect(next.prompt).toContain('Keep the analysis')
  })

  it('operator removing the inclusion label keeps the task and its identity until it returns', () => {
    // Given an imported card whose issue carries the inclusion label
    const task = plainTask('task-1')

    // When the label is removed remotely
    const deactivated = reconcileIssueWithTask(task, remoteIssue({ labels: ['bug'] }), 20, sampleConfig)

    // Then the item is deactivated rather than deleted, and keeps its identity
    expect(readTaskGitHubMetadata(deactivated)?.deactivated).toBe(true)
    expect(deactivated.id).toBe('task-1')

    const restored = reconcileIssueWithTask(deactivated, remoteIssue({ labels: ['bug', 'dsh'] }), 30, sampleConfig)
    expect(readTaskGitHubMetadata(restored)?.deactivated).toBeUndefined()
    expect(restored.id).toBe('task-1')
  })

  it('operator sees a malformed stored payload dropped while a valid one is repaired', () => {
    // Given corrupted and whitespace-padded provider metadata
    // When each is normalized
    // Then unusable entries are dropped and the valid one is trimmed
    expect(normalizeGitHubMetadata(null)).toBeUndefined()
    expect(normalizeGitHubMetadata({})).toBeUndefined()
    expect(normalizeGitHubMetadata({ provider: 'gitlab' })).toBeUndefined()

    const valid = normalizeGitHubMetadata({
      provider: 'github',
      owner: '  deepseek-ai ',
      repository: ' dsh ',
      issueNumber: 15,
      issueUrl: 'https://github.com/deepseek-ai/dsh/issues/15',
      remoteLabels: ['dsh', 'bug'],
      pullRequest: {
        number: 200,
        url: 'https://github.com/deepseek-ai/dsh/pull/200',
        state: 'open',
        draft: true,
        headBranch: 'feat/test',
      },
    })

    expect(valid?.owner).toBe('deepseek-ai')
    expect(valid?.repository).toBe('dsh')
    expect(valid?.issueNumber).toBe(15)
    expect(valid?.pullRequest?.number).toBe(200)
    expect(valid?.pullRequest?.draft).toBe(true)
    expect(valid?.pullRequest?.headBranch).toBe('feat/test')
  })
})
