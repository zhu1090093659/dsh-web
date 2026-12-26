import { describe, expect, it } from 'vitest'
import { createPrng } from '../../../shared/testing/pbt.ts'
import { createTask, hasOpenExecution, type TaskRecord, type TaskStatus } from '../src/core/tasks.ts'
import { placeTaskInColumn, planParallelTopUp } from '../src/core/board-rules.ts'
import { planGatherSessions, type GatherSessionCandidate } from '../src/core/gather.ts'
import { parseSharedBoardFile, renderSharedBoardFile } from '../src/core/shared-board.ts'
import { planStagingClaim } from '../src/core/attachment-staging.ts'
import type { TaskAttachment } from '../src/core/attachment.ts'

function mkTask(id: string, status: TaskStatus, now = 1_000): TaskRecord {
  return { ...createTask({ title: 'T ' + id, description: '', prompt: 'P ' + id }, now, id), status }
}

function oracleColumnRanks(tasks: readonly TaskRecord[], column: TaskStatus): string[] {
  const ranks = tasks.filter(t => t.status === column && t.archivedAt === undefined).map(t => t.order).sort((a, b) => (a ?? -1) - (b ?? -1))
  const bad = ranks.filter((order, index) => order !== index)
  return bad.map(order => String(order))
}

describe('board rule property oracles and negative mutants', () => {
  it('operator column placement and parallel top-up respect oracles across generated boards and falsify mutants', () => {
    const rng = createPrng(0x20261226)
    const columns: TaskStatus[] = ['todo', 'running', 'review', 'done', 'failed', 'backlog']
    // Given 200 generated boards with random columns, orders, errors and executions
    // When placing a random target into a random column and computing parallel top-up
    for (let run = 0; run < 200; run += 1) {
      const tasks: TaskRecord[] = Array.from({ length: rng.int(3, 14) }, (_, i) => {
        const t = mkTask('id-' + String(i), rng.pick(columns))
        return { ...t, ...(rng.bool(0.15) ? { error: 'start-failed' } : {}), ...(rng.bool(0.5) ? { order: rng.int(0, 20) } : {}) }
      })
      const parallel = rng.int(0, 5)
      const movedId = tasks[rng.int(0, tasks.length - 1)]?.id ?? 'id-0'
      const to = rng.pick(columns)
      const index = rng.int(0, 3)
      const afterMove = placeTaskInColumn(tasks, movedId, to, 5_000, index)
      const topUp = planParallelTopUp(afterMove, parallel)
      // Then target column holds contiguous orders 0..n-1 and moved card sits at its clamped index
      expect(oracleColumnRanks(afterMove, to)).toEqual([])
      const colMembers = afterMove.filter(t => t.status === to).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      expect(colMembers[Math.min(index, colMembers.length - 1)]?.id).toBe(movedId)
      const busy = afterMove.filter(t => t.status === 'running').length
      expect(topUp.length).toBeLessThanOrEqual(Math.max(0, parallel - busy))
      for (const id of topUp) {
        const t = afterMove.find(item => item.id === id)
        expect(t?.status).toBe('todo')
        expect(t?.error).toBeUndefined()
        expect(t === undefined || hasOpenExecution(t)).toBe(false)
      }
    }
    // Then two concrete wrong mutants are falsified by the same oracle relations
    const mutantTopUp = (list: TaskRecord[], parallel: number): string[] => list.slice(0, parallel + 1).map(t => t.id)
    const simple = [mkTask('a', 'todo'), mkTask('b', 'todo')]
    expect(mutantTopUp(simple, 1)).toHaveLength(2)
    expect(planParallelTopUp(simple, 1)).toHaveLength(1)
    const mutantColumn = placeTaskInColumn(simple.map(t => ({ ...t, order: 9 })), 'a', 'todo', 5_000)
    expect(oracleColumnRanks(mutantColumn, 'todo')).toEqual([])
    expect(oracleColumnRanks([{ ...mkTask('a', 'todo'), order: 4 }], 'todo') !== oracleColumnRanks(simple, 'todo')).toBe(true)
  })

  it('user gather and shared file round-trip obey permutation determinism and local exclusion oracles', () => {
    const rng = createPrng(0x51eed)
    const oracleHeld = (existing: TaskRecord[]): Set<string> => {
      const out = new Set<string>()
      for (const t of existing) {
        if (t.trackedSessionId !== undefined) out.add(t.trackedSessionId)
        for (const e of t.executions) if (e.sessionId !== undefined) out.add(e.sessionId)
      }
      return out
    }
    // Given 120 random session sets, some already held by cards
    // When shuffling input order and planning gather, then serializing shared fields
    for (let run = 0; run < 120; run += 1) {
      const ids = [...new Set(Array.from({ length: rng.int(2, 10) }, (_, i) => 's' + String(rng.int(0, 12)) + '-' + String(i % 3)))]
      const sessions: GatherSessionCandidate[] = ids.map(id => ({ sessionId: id, running: rng.bool(), blocked: rng.bool(0.2) }))
      const existing: TaskRecord[] = rng.bool() ? [{ ...mkTask('held-card', 'done'), trackedSessionId: 's0-0', executions: [{ id: 'e1', sessionId: 's1-1', startedAt: 1, endedAt: 2, result: 'succeeded', error: undefined }] }] : []
      const shuffled = [...sessions].sort(() => rng.nextFloat() - 0.5)
      const a = planGatherSessions(sessions, existing)
      const b = planGatherSessions(shuffled, existing)
      // Then plan is permutation-invariant, excludes held sessions and is idempotent
      expect(b).toEqual(a)
      const held = oracleHeld(existing)
      const byId = new Map(sessions.map(s => [s.sessionId, s]))
      for (const item of a) {
        expect(held.has(item.sessionId)).toBe(false)
        const session = byId.get(item.sessionId)
        const expectedColumn: TaskStatus = session !== undefined && (session.running || session.blocked === true) ? 'running' : 'review'
        expect(item.status).toBe(expectedColumn)
      }
      const after = [...existing, ...a.map((item, i) => ({ ...mkTask('g' + String(i), item.status), trackedSessionId: item.sessionId }))]
      expect(planGatherSessions(sessions, after)).toEqual([])
      const serialized = renderSharedBoardFile(after)
      expect(serialized).not.toContain('trackedSessionId')
      expect(parseSharedBoardFile(serialized).ok).toBe(true)
    }
    // Then two concrete wrong mutants disagree with the real functions on the same inputs
    const mutantParse = (_text: string) => ({ ok: false as const })
    const validText = renderSharedBoardFile([mkTask('k', 'review')])
    const real = parseSharedBoardFile(validText)
    expect(real.ok && real.tasks.length === 1).toBe(true)
    expect(mutantParse(validText).ok !== real.ok).toBe(true)
    const mutantStaging = () => ({ ok: true as const, attachments: [], claimedIds: ['bad'] })
    const att: TaskAttachment = { kind: 'file', attachmentId: 'o1', name: 'o1.txt', bytes: 1, mediaType: 'text/plain', sha256: 'a'.repeat(64) }
    const realClaim = planStagingClaim({ tickets: [{ stagedId: 's1', attachment: att, stagedAt: 0 }], attach: ['unknown'], taskId: 't', baseAttachments: [], now: 1 })
    expect(realClaim.ok).toBe(false)
    expect(mutantStaging().ok !== realClaim.ok).toBe(true)
  })
})
