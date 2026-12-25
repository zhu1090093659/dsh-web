import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HostTaskLedger } from '../../dsh-task-board/src/host-ledger.ts'
import { TaskBoardHostService } from '../../dsh-task-board/src/host-service.ts'
import { PowerInhibitor } from '../../dsh-task-board/src/power-inhibitor.ts'
import { fixtureWorkspaces } from '../../dsh-task-board/tests/workspace-fixture.ts'
import type { BoardCall, BoardFace, BoardMethodResult } from '../src/core/seam.ts'
import { createBoardMethods } from '../src/core/methods.ts'
import { METHOD_BOARD_SNAPSHOT } from '../src/protocol.ts'

const NOW = 1_793_321_200_000

const payload = {
  issueId: 'issue_01j7b5w8m4f9q2e3r6t1y8u4ib',
  issueNumber: 11,
  attemptId: 'attempt_01j7',
  leaseExpiresAt: 1_793_321_214_072,
  agentId: 'agent_01M6541Q9GHKET58MJY8G443SD',
  agentMemberId: 'b770f5a6-4553-4899-8760-daceda716d43',
  preset: 'liangshen',
  hubStatus: 'in_review',
}

const mirrorCard = {
  id: 'card-mirror-11',
  title: '#11 Confirm the hello capability name',
  description: 'Confirm the hello capability name',
  prompt: 'Team issue issue_01j7b5w8m4f9q2e3r6t1y8u4ib (issue #11) claimed for agent qa-bot.\n\nBody',
  status: 'running',
  createdAt: NOW - 60_000,
  updatedAt: NOW - 1_000,
  executions: [{ id: 'exec-1', startedAt: NOW - 30_000 }],
  integrations: { 'task-board-team': payload },
}

const localCard = {
  id: 'card-local',
  title: 'Write the release note',
  description: '',
  prompt: 'Write the release note',
  status: 'todo',
  createdAt: NOW - 5_000,
  updatedAt: NOW - 5_000,
  executions: [],
}

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-board-mirror-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function boardOver(cards: readonly Record<string, unknown>[]): { face: BoardFace; dispose: () => void } {
  const root = tempRoot()
  writeFileSync(join(root, 'ledger-v2.json'), JSON.stringify({
    schemaVersion: 6,
    revision: 3,
    tasks: cards,
    scheduler: {},
  }), 'utf8')
  const ledger = new HostTaskLedger(root, () => NOW)
  // Only the unreachable runner is replaced; the ledger and host service stay real.
  const gateway = { invoke: async () => ({}) } as unknown as ConstructorParameters<typeof TaskBoardHostService>[0]
  const service = new TaskBoardHostService(gateway, {
    ledger,
    power: new PowerInhibitor({ platform: 'linux' }),
    now: () => NOW,
    workspaceRegistry: fixtureWorkspaces([]),
  })
  return {
    face: service as unknown as BoardFace,
    dispose: () => { ledger.dispose?.() },
  }
}

function snapshotOf(board: BoardFace): Record<string, unknown> {
  const methods = createBoardMethods({ board: () => board })
  const call = { connectionId: 'connection-1' } as unknown as BoardCall
  const answer = methods[METHOD_BOARD_SNAPSHOT]?.({}, call) as BoardMethodResult
  expect(answer.ok).toBe(true)
  return (answer as { r: Record<string, unknown> }).r
}

function tasksOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  // Delta-capable clients read rows once from `tasks`; the legacy snapshot nests the same rows.
  const rows = body.tasks ?? (body.snapshot as Record<string, unknown> | undefined)?.tasks
  expect(Array.isArray(rows)).toBe(true)
  return rows as Array<Record<string, unknown>>
}

describe('a mirror card reaches the phone with its provider payload', () => {
  it('user receives the mirror card with its team payload unchanged inside board.snapshot', () => {
    // Given a ledger holding the mirror card the team provider created
    const { face, dispose } = boardOver([mirrorCard, localCard])
    try {
      // When the phone reads the board
      const body = snapshotOf(face)
      const tasks = tasksOf(body)
      const mirror = tasks.find(task => task.id === 'card-mirror-11')

      // Then the card carries the provider's payload as the ledger stored it
      expect(mirror?.integrations).toEqual({ 'task-board-team': payload })
      const team = (mirror!.integrations as Record<string, Record<string, unknown>>)['task-board-team']
      expect(team).toMatchObject({
        issueId: payload.issueId,
        issueNumber: payload.issueNumber,
        leaseExpiresAt: payload.leaseExpiresAt,
        agentId: payload.agentId,
        hubStatus: payload.hubStatus,
      })
      // Older clients still identify the mirror through this prompt line.
      expect(String(mirror?.prompt)).toContain(`Team issue ${payload.issueId} (issue #11)`)
    } finally {
      dispose()
    }
  })

  it('user receives a card that has no payload and nothing is invented for it', () => {
    // Given a board whose only card is local
    const { face, dispose } = boardOver([localCard])
    try {
      // When the phone reads the board
      const body = snapshotOf(face)
      const tasks = tasksOf(body)
      // Then nothing was invented for it: the bytes carry no container at all,
      // rather than an empty one a reader would have to tell apart from a payload
      expect(tasks).toHaveLength(1)
      const wire = JSON.parse(JSON.stringify(tasks[0])) as Record<string, unknown>
      expect(wire).not.toHaveProperty('integrations')
    } finally {
      dispose()
    }
  })
})
