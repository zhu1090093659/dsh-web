import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TaskBoardExtension, TaskBoardExtensionHost } from '../src/core/contract.ts'
import type { TaskRecord } from '../src/core/task-record.ts'
import { computeLabelWriteBack, reconcileRemoteClose } from '../src/core/projection.ts'
import { readTaskGitHubMetadata, resolveRepoConfig, type GitHubRepoConfig } from '../src/core/types.ts'
import { GitHubApiClient } from '../src/host/client.ts'
import { GitHubSyncService } from '../src/host/service.ts'
import { FakeBoard, recordingTimers } from './support/fake-board.ts'
import { FakeGitHubBackend, issueFixture } from './support/fake-github.ts'

const REPO: GitHubRepoConfig = { owner: 'deepseek-ai', repository: 'dsh', inclusionLabel: 'dsh' }
const dirs: string[] = []
const services: GitHubSyncService[] = []

afterEach(() => {
  for (const service of services.splice(0)) service.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function faceOf(board: FakeBoard): TaskBoardExtensionHost {
  let face: TaskBoardExtensionHost | undefined
  const stub: TaskBoardExtension = { id: 'github', apiVersion: 1, start: host => { face = host } }
  board.admit(stub)
  if (face === undefined) throw new Error('fake board did not start provider')
  return face
}

function makeService(board: FakeBoard, backend: FakeGitHubBackend, extra: { stateFile?: string; now?: () => number } = {}): GitHubSyncService {
  const service = new GitHubSyncService({
    host: faceOf(board),
    client: new GitHubApiClient({ token: 'test-token', fetch: backend.fetch }),
    repositories: [REPO],
    now: extra.now ?? (() => 1_700_000_000_000),
    timers: recordingTimers().timers,
    ...(extra.stateFile === undefined ? {} : { stateFile: extra.stateFile }),
  })
  services.push(service)
  return service
}

function cards(board: FakeBoard): TaskRecord[] {
  return [...board.records.values()]
}

describe('GitHub issue sync tombstones, local edit protection, and updatedAt LWW', () => {
  it('operator skip tombstone persists across service restarts and blocks issue resurrection until cleared', async () => {
    // Given a synced issue card and a provider state file on disk
    const dir = mkdtempSync(join(tmpdir(), 'gh-skip-'))
    dirs.push(dir)
    const stateFile = join(dir, 'sync-state.json')
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    backend.issues = [issueFixture(501, ['dsh'])]
    const s1 = makeService(board, backend, { stateFile })
    await s1.syncRepository('deepseek-ai', 'dsh')
    const card = cards(board)[0] as TaskRecord

    // When the card is deleted and the event recorded, then a fresh service starts over the same state file
    board.records.delete(card.id)
    serviceDelete(board, s1, card.id)
    expect(readFileSync(stateFile, 'utf8')).toContain('501')
    const s2 = makeService(board, backend, { stateFile })
    await s2.syncRepository('deepseek-ai', 'dsh')

    // Then the issue is not resurrected after restart
    expect(cards(board)).toHaveLength(0)
    expect(s2.isIssueSkipped('deepseek-ai', 'dsh', 501)).toBe(true)

    // When the skip is explicitly cleared and synced again
    s2.clearIssueSkip('deepseek-ai', 'dsh', 501)
    await s2.syncRepository('deepseek-ai', 'dsh')

    // Then the issue imports again once
    expect(cards(board)).toHaveLength(1)
    expect(readTaskGitHubMetadata(cards(board)[0])?.issueNumber).toBe(501)
  })

  it('user locally edited title and description survive remote sync while lastRemoteUpdatedAt stays monotonic', async () => {
    // Given an imported issue card that the user edits locally in title and description
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    const first = issueFixture(502, ['dsh'], 'original body')
    first.title = 'Original remote title'
    first.updated_at = '2026-12-26T10:00:00Z'
    backend.issues = [first]
    const service = makeService(board, backend)
    await service.syncRepository('deepseek-ai', 'dsh')
    const card = cards(board)[0] as TaskRecord
    service.host.tasks.patchContent(card.id, { title: 'Local title edit', description: 'Local description notes' })

    // When GitHub reports new text and a newer updated_at
    first.title = 'Remote changed title'
    first.body = 'remote changed body'
    first.updated_at = '2026-12-26T11:00:00Z'
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then the local title and description edits were not clobbered
    const after = cards(board)[0] as TaskRecord
    expect(after.title).toBe('Local title edit')
    expect(after.description).toBe('Local description notes')

    // When an out-of-order stale remote snapshot with an older updated_at arrives
    const stale = issueFixture(502, ['dsh'], 'older body')
    stale.title = 'Older stale title'
    stale.updated_at = '2026-12-26T09:00:00Z'
    backend.issues = [stale]
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then stale content is ignored and lastRemoteUpdatedAt never moves backwards
    const afterStale = cards(board)[0] as TaskRecord
    expect(afterStale.title).toBe('Local title edit')
    expect(readTaskGitHubMetadata(afterStale)?.lastRemoteUpdatedAt).toBe(Date.parse('2026-12-26T11:00:00Z'))
  })

  it('operator a newer local movedAt beats an older remote updated_at and an older movedAt yields to newer remote', async () => {
    // Given a linked card and a closed issue whose updated_at predates a local move
    const board = new FakeBoard()
    const backend = new FakeGitHubBackend()
    const issue = issueFixture(503, ['dsh'])
    issue.updated_at = '2026-12-26T10:00:00Z'
    backend.issues = [issue]
    const service = makeService(board, backend)
    await service.syncRepository('deepseek-ai', 'dsh')
    const card = cards(board)[0] as TaskRecord

    // When the operator moved the card locally at 12:00 and issue closed with updated_at 10:00
    issue.state = 'closed'
    board.seed({ ...card, status: 'failed', movedAt: Date.parse('2026-12-26T12:00:00Z') })
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then the newer local move wins and card stays in failed
    expect(cards(board)[0]?.status).toBe('failed')

    // When remote issue updated_at advances past the local move (13:00)
    issue.updated_at = '2026-12-26T13:00:00Z'
    await service.syncRepository('deepseek-ai', 'dsh')

    // Then the newer remote write wins and completes the card
    expect(cards(board)[0]?.status).toBe('done')
  })

  it('operator sees done labels written back and a done close target held during running', () => {
    // Given repo config and a settled close record whose target column is done
    const config = resolveRepoConfig(REPO)
    const settledDone = { state: 'settled', executionId: 'e1', settledStatus: 'done' }
    const withClose = (status: TaskRecord['status']): TaskRecord => ({
      ...cardRecord(status),
      integrations: { github: { provider: 'github', owner: 'deepseek-ai', repository: 'dsh', issueNumber: 1, issueUrl: 'https://x/1', remoteLabels: [], remoteClose: settledDone } },
    })

    // When writing labels for a done move or reconciling the hold and post-hold columns
    const labels = computeLabelWriteBack([config.stateLabels.todo], 'done', false, config)
    const holding = reconcileRemoteClose(withClose('running'), 'closed')
    const completed = reconcileRemoteClose(withClose('done'), 'closed')

    // Then done labels replace todo and running holds until the hold lands in done as auto-done
    expect(labels.labelsToAdd).toEqual([config.stateLabels.done])
    expect(labels.labelsToRemove).toEqual([config.stateLabels.todo])
    expect(holding.status).toBe('running')
    expect(holding.remoteClose?.state).toBe('settled')
    expect(completed.status).toBe('done')
    expect(completed.remoteClose?.state).toBe('auto-done')
  })
})

function cardRecord(status: TaskRecord['status']): TaskRecord {
  return {
    id: 't', title: 't', description: '', prompt: '', status,
    createdAt: 1, updatedAt: 1, executions: [],
  }
}

function serviceDelete(board: FakeBoard, service: GitHubSyncService, taskId: string): void {
  void board
  service.handleTaskDeleted(taskId)
}
