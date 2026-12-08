import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { arb, forAll } from '../../../shared/testing/pbt.ts'
import { checkParentLink } from '../src/core/subtask.ts'
import type { TaskRecord } from '../src/core/tasks.ts'
import { projectTaskForWire } from '../src/core/wire-projection.ts'
import { HostTaskLedger } from '../src/host-ledger.ts'

function fakeTask(id: string, parentId?: string): TaskRecord {
  return {
    id,
    title: `Task ${id}`,
    description: '',
    status: 'backlog',
    createdAt: 1,
    updatedAt: 1,
    ...(parentId === undefined ? {} : { parentId }),
  } as unknown as TaskRecord
}

function hasCycle(tasks: readonly TaskRecord[]): boolean {
  const byId = new Map(tasks.map((t) => [t.id, t.parentId]))
  for (const start of byId.keys()) {
    const seen = new Set<string>()
    let cur: string | undefined = start
    while (cur !== undefined) {
      if (seen.has(cur)) return true
      seen.add(cur)
      cur = byId.get(cur)
    }
  }
  return false
}

describe('task-board DAG, wire secrecy, and single-writer lock properties (F05/F09)', () => {
  it('operator never introduces a parent-link cycle across arbitrary link sequences including deep chains', () => {
    // Given random sequences of reparent attempts with depth limits above SUBTASK_DEPTH_MAX (3)
    const gen = arb.record({
      nodeCount: arb.integer(2, 8),
      maxDepth: arb.integer(1, 7),
      ops: arb.array(arb.record({ child: arb.integer(0, 7), parent: arb.integer(-1, 7) }), 1, 30),
    })

    // When applying every link accepted by checkParentLink
    const report = forAll(gen, ({ nodeCount, maxDepth, ops }) => {
      const tasks: TaskRecord[] = Array.from({ length: nodeCount }, (_, i) => fakeTask(`t${i}`))
      for (const op of ops) {
        const cIdx = op.child % nodeCount
        const childId = `t${cIdx}`
        const parentId = op.parent < 0 ? null : `t${op.parent % nodeCount}`
        const verdict = checkParentLink(tasks, childId, parentId, maxDepth)
        if (verdict.ok) {
          tasks[cIdx] = fakeTask(childId, parentId ?? undefined)
        }
        expect(hasCycle(tasks)).toBe(false)
      }
    }, { seed: 9001, runs: 250 })

    // Then the parent graph remains strictly acyclic after every step
    expect(report.passed).toBe(250)
  })

  it('user never observes secret credential bytes leaking into wire projections (non-interference)', () => {
    // Given tasks carrying arbitrary nested secrets under mixed-case credential keys
    const keyArb = arb.constantFrom('token', 'TOKEN', 'secret', 'Secret', 'password', 'apiKey', 'leaseToken', 'lease_token', 'credential')
    const gen = arb.record({
      secretKey: keyArb,
      secretA: arb.string('abcdef0123456789-_', 8, 24),
      secretB: arb.string('XYZ9876543210!@#', 8, 24),
      publicLabel: arb.string('abcdefgh ', 1, 16),
    })

    // When projecting two tasks that differ only in their secret values
    const report = forAll(gen, ({ secretKey, secretA, secretB, publicLabel }) => {
      const make = (secret: string): TaskRecord => ({
        ...fakeTask('t1'),
        integrations: {
          ext: {
            label: publicLabel,
            [secretKey]: secret,
            nested: [{ [secretKey]: secret, ok: true }],
          },
        },
      } as unknown as TaskRecord)
      const wireA = projectTaskForWire(make(secretA))
      const wireB = projectTaskForWire(make(secretB))
      expect(wireA).toEqual(wireB)
      expect(JSON.stringify(wireA)).not.toContain(secretA)
      expect(JSON.stringify(wireB)).not.toContain(secretB)
    }, { seed: 9002, runs: 250 })

    // Then projected snapshots are independent of every secret field
    expect(report.passed).toBe(250)
  })

  it('operator sees a host ledger refuse writes after losing its single-writer lock', () => {
    // Given an active HostTaskLedger whose lock file is taken over by another token
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tb-lock-pbt-'))
    const warnings: string[] = []
    const ledger = new HostTaskLedger(dir, () => 1_700_000_000_000, { warn: (m) => { warnings.push(m) } })
    try {
      writeFileSync(ledger.lockFile, JSON.stringify({ pid: process.pid + 1000, token: 'foreign-owner', startedAt: 1 }))

      // When renewLock detects takeover and the stale instance tries to apply a write
      ledger.renewLock()
      let errorMessage = ''
      try {
        ledger.applyRequest('req-after-loss', { kind: 'create', id: 'task-split-brain', input: { title: 'split-brain write', description: '', prompt: '' } })
      } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err)
      }

      // Then the takeover warning is emitted and the stale write is rejected specifically for lock loss
      expect(warnings.length).toBeGreaterThan(0)
      expect(errorMessage).toMatch(/ledger lock was lost/)
    } finally {
      ledger.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('operator starting two hosts against a dead lock never unlinks a lock while a sibling holds .reclaim', () => {
    // Given a directory with a dead-PID lock and a fresh .reclaim mutex held by a concurrent host
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tb-reclaim-pbt-'))
    const lockFile = join(dir, 'ledger-v2.lock')
    const reclaimFile = `${lockFile}.reclaim`
    const payload = JSON.stringify({ pid: 999999, token: 'winner-or-stale', startedAt: 1 })
    writeFileSync(lockFile, payload)
    writeFileSync(reclaimFile, '')
    try {
      // When a competing HostTaskLedger tries to acquire the lock using real current wall time
      let errorMessage = ''
      try {
        const contender = new HostTaskLedger(dir, () => Date.now(), {
          processProbe: { isAlive: () => false, startTimeMs: () => undefined },
        })
        contender.dispose()
      } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err)
      }
      // Then acquisition is cleanly refused and the existing lock file bytes stay untouched
      expect(errorMessage).toMatch(/ledger lock could not be acquired/)
      expect(readFileSync(lockFile, 'utf8')).toBe(payload)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('operator sees CAS raw recheck preserve a concurrent winner lock written between read and reclaim', () => {
    // Given a dead-PID lock that gets replaced by a live winner while the contender probes liveness
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tb-cas-pbt-'))
    const lockFile = join(dir, 'ledger-v2.lock')
    const stalePayload = JSON.stringify({ pid: 999998, token: 'dead-token', startedAt: 1 })
    const winnerPayload = JSON.stringify({ pid: process.pid, token: 'live-winner-token', startedAt: Date.now() })
    writeFileSync(lockFile, stalePayload)
    try {
      // When the winner replaces the lock file mid-probe before contender enters reclaimStaleLock
      let errorMessage = ''
      try {
        const contender = new HostTaskLedger(dir, () => Date.now(), {
          processProbe: {
            isAlive: () => {
              writeFileSync(lockFile, winnerPayload)
              return false
            },
            startTimeMs: () => undefined,
          },
        })
        contender.dispose()
      } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err)
      }
      // Then contender refuses instead of unlinking the concurrent winner's fresh lock
      expect(errorMessage).toMatch(/ledger lock could not be acquired/)
      expect(readFileSync(lockFile, 'utf8')).toBe(winnerPayload)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
